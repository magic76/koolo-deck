#!/usr/bin/env python3
"""
Claude Code friction finder — analyze your local Claude Code transcripts to
surface where you keep getting stuck.

WHAT IT DOES
  Scans ~/.claude/projects/**/*.jsonl from the last N days (default 30) and
  writes a markdown report to ~/claude-friction-YYYY-MM-DD.md. The report
  is local-only — nothing is sent over the network.

WHAT IT FINDS
  - Correction patterns ("no", "wrong", "stop", "actually", "不對" ...) — how
    often you have to push back on Claude
  - /clear and /compact frequency — context-overflow proxy
  - Tool error rate
  - Long sessions (likely thrash)
  - API errors
  - Files you keep re-reading (CLAUDE.md candidates)
  - Top tools used
  - Slash commands invoked
  - Suggested next steps

USAGE
  python3 claude-friction-finder.py            # last 30 days, default report path
  python3 claude-friction-finder.py --days 7   # last 7 days
  python3 claude-friction-finder.py --out /tmp/foo.md
  python3 claude-friction-finder.py --quiet    # don't print path at end

PRIVACY
  - Reads only your own ~/.claude/projects directory.
  - Writes one markdown file to your home directory (or --out path).
  - Does NOT make any network calls.
  - Excerpts in the report are first 200 chars of your own messages — review
    before sharing.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable

# --- Friction signal patterns -------------------------------------------------

# Words that strongly signal user is correcting / pushing back. Case-insensitive,
# matched on the FIRST 80 chars of a user message so we don't false-positive on
# the word "no" appearing 500 chars deep in a paste.
CORRECTION_TOKENS = [
    r"\bno\b",
    r"\bnope\b",
    r"\bwrong\b",
    r"\bstop\b",
    r"\bdon'?t\b",
    r"\bnot that\b",
    r"\bactually\b",
    r"\bthat'?s wrong\b",
    r"\bbad\b",
    r"\bredo\b",
    r"\bundo\b",
    r"\bback out\b",
    r"\bnever mind\b",
    r"不對",
    r"不對啦",
    r"不行",
    r"錯了",
    r"重來",
    r"等等",
    r"我說的不是",
    r"停",
    r"不是這個",
]
CORRECTION_RE = re.compile("|".join(CORRECTION_TOKENS), re.IGNORECASE)

# Slash-command-like turns we want to count separately. We only count a leading
# `/word` if it's terminated by whitespace or end-of-line (so file paths like
# `/Users/...` or `/tmp/foo.txt` don't get counted as slash commands), and we
# require lowercase start since real Claude Code commands are lowercase.
SLASH_RE = re.compile(r"^\s*/([a-z][a-z0-9_:-]{0,30})(?:\s|$)")

# Long-session threshold: turns above this are surfaced as candidates for thrash.
LONG_SESSION_TURNS = 80

# Permission-denial markers in tool_result content. Claude Code surfaces these
# when the user rejects a permission prompt — actionable signal because it
# means that tool keeps interrupting the user; consider allowlisting.
PERMISSION_DENIAL_RE = re.compile(
    r"user (?:rejected|cancelled|declined|did not (?:approve|allow))|"
    r"permission denied by user|"
    r"tool use was denied|"
    r"the user (?:doesn'?t|does not) want to proceed",
    re.IGNORECASE,
)


def iter_jsonl(path: Path) -> Iterable[dict]:
    try:
        with path.open("r", encoding="utf-8", errors="replace") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    yield json.loads(line)
                except json.JSONDecodeError:
                    continue
    except OSError:
        return


def extract_text_from_user_msg(rec: dict) -> str:
    """Return concatenated user-typed text for a 'user' record. Skips
    tool_result blocks (those are responses to Claude's tool calls, not the
    user's words)."""
    msg = rec.get("message")
    if not isinstance(msg, dict):
        return ""
    content = msg.get("content")
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for block in content:
            if not isinstance(block, dict):
                continue
            if block.get("type") == "text":
                parts.append(block.get("text", ""))
        return "\n".join(parts)
    return ""


def extract_assistant_text(rec: dict) -> str:
    msg = rec.get("message")
    if not isinstance(msg, dict):
        return ""
    content = msg.get("content")
    if isinstance(content, list):
        parts = []
        for block in content:
            if isinstance(block, dict) and block.get("type") == "text":
                parts.append(block.get("text", ""))
        return "\n".join(parts)
    return ""


def normalise_for_match(text: str) -> str:
    # Strip leading framing tags like "[from user | id:N]" so they don't push
    # the corrective word past the 80-char window.
    return re.sub(r"^\[[^\]]+\]\s*", "", text or "").strip()


def is_correction(text: str) -> bool:
    head = normalise_for_match(text)[:120]
    return bool(CORRECTION_RE.search(head))


def is_command_message(text: str) -> bool:
    """Ignore typed slash commands (/help, /clear, ...) and command-stdout
    blocks — they're not friction signals on their own."""
    head = (text or "").lstrip()
    if not head:
        return False
    return head.startswith("<command-name>") or head.startswith("<local-command")


# --- Per-session aggregation --------------------------------------------------

class SessionStats:
    def __init__(self, path: Path):
        self.path = path
        self.session_id: str | None = None
        self.cwd: str | None = None
        self.first_ts: float | None = None
        self.last_ts: float | None = None
        self.user_turns = 0
        self.assistant_turns = 0
        self.tool_use = 0
        self.tool_results = 0
        self.tool_errors = 0
        self.api_errors = 0
        self.tool_counter: Counter[str] = Counter()
        self.tool_error_counter: Counter[str] = Counter()    # per-tool failure count
        self.tool_error_samples: dict[str, str] = {}         # tool_name → first error text
        self.permission_denials: Counter[str] = Counter()    # per-tool denial count
        self.slash_counter: Counter[str] = Counter()
        self.file_reads: Counter[str] = Counter()
        self.corrections: list[str] = []  # excerpts (first 200 chars)
        self.has_compact = False

    @property
    def total_turns(self) -> int:
        return self.user_turns + self.assistant_turns

    @property
    def duration_min(self) -> float | None:
        if self.first_ts and self.last_ts:
            return (self.last_ts - self.first_ts) / 60.0
        return None


def parse_ts(rec: dict) -> float | None:
    ts = rec.get("timestamp")
    if not ts:
        return None
    if isinstance(ts, (int, float)):
        # Some records use ms epoch.
        return float(ts) / 1000.0 if ts > 1e12 else float(ts)
    if isinstance(ts, str):
        try:
            return datetime.fromisoformat(ts.replace("Z", "+00:00")).timestamp()
        except ValueError:
            return None
    return None


def _tool_result_text(block: dict) -> str:
    """Extract human-readable text from a tool_result block. Content is sometimes
    a string and sometimes a list of {type, text} dicts."""
    c = block.get("content")
    if isinstance(c, str):
        return c
    if isinstance(c, list):
        parts = []
        for sub in c:
            if isinstance(sub, dict) and sub.get("type") == "text":
                parts.append(sub.get("text", ""))
        return "\n".join(parts)
    return ""


def analyse_session(path: Path) -> SessionStats | None:
    stats = SessionStats(path)
    # Per-session map of tool_use_id → tool_name. Tool_result blocks reference
    # the id but not the name, so we resolve via this lookup.
    tool_id_to_name: dict[str, str] = {}
    saw_any = False
    for rec in iter_jsonl(path):
        saw_any = True
        rtype = rec.get("type")
        ts = parse_ts(rec)
        if ts is not None:
            stats.first_ts = ts if stats.first_ts is None else min(stats.first_ts, ts)
            stats.last_ts = ts if stats.last_ts is None else max(stats.last_ts, ts)
        if not stats.session_id:
            stats.session_id = rec.get("sessionId")
        if not stats.cwd:
            cwd = rec.get("cwd")
            if cwd:
                stats.cwd = cwd

        if rtype == "user":
            text = extract_text_from_user_msg(rec)
            if text and not is_command_message(text):
                stats.user_turns += 1
                if is_correction(text):
                    stats.corrections.append(text[:200].replace("\n", " "))
                m = SLASH_RE.match(text)
                if m:
                    stats.slash_counter[m.group(1)] += 1
                    if m.group(1) in {"clear", "compact"}:
                        stats.has_compact = True
            # tool_results live inside user records
            content = rec.get("message", {}).get("content")
            if isinstance(content, list):
                for block in content:
                    if not isinstance(block, dict) or block.get("type") != "tool_result":
                        continue
                    stats.tool_results += 1
                    tool_name = tool_id_to_name.get(block.get("tool_use_id", ""), "?")
                    text_content = _tool_result_text(block)
                    if block.get("is_error"):
                        stats.tool_errors += 1
                        stats.tool_error_counter[tool_name] += 1
                        if tool_name not in stats.tool_error_samples:
                            stats.tool_error_samples[tool_name] = text_content[:160].replace("\n", " ")
                    if PERMISSION_DENIAL_RE.search(text_content):
                        stats.permission_denials[tool_name] += 1
        elif rtype == "assistant":
            stats.assistant_turns += 1
            if rec.get("isApiErrorMessage"):
                stats.api_errors += 1
            content = rec.get("message", {}).get("content")
            if isinstance(content, list):
                for block in content:
                    if isinstance(block, dict) and block.get("type") == "tool_use":
                        stats.tool_use += 1
                        name = block.get("name", "?")
                        stats.tool_counter[name] += 1
                        tu_id = block.get("id")
                        if isinstance(tu_id, str):
                            tool_id_to_name[tu_id] = name
                        if name in {"Read", "NotebookRead"}:
                            inp = block.get("input", {}) or {}
                            fp = inp.get("file_path") or inp.get("notebook_path")
                            if isinstance(fp, str):
                                stats.file_reads[fp] += 1
        elif rtype == "system":
            sub = rec.get("subtype")
            if sub == "api-error" or sub == "api_error":
                stats.api_errors += 1
    return stats if saw_any else None


# --- Aggregation across sessions ----------------------------------------------

def project_label(jsonl_path: Path, projects_root: Path, cwd: str | None) -> str:
    if cwd:
        return cwd
    try:
        rel = jsonl_path.relative_to(projects_root)
        # Top-level dir under projects/ is a slugified cwd.
        return rel.parts[0].replace("-", "/", 1).replace("--", "/")
    except ValueError:
        return str(jsonl_path.parent)


def collect(projects_root: Path, cutoff_ts: float) -> list[SessionStats]:
    sessions: list[SessionStats] = []
    for p in projects_root.rglob("*.jsonl"):
        try:
            mtime = p.stat().st_mtime
        except OSError:
            continue
        if mtime < cutoff_ts:
            continue
        s = analyse_session(p)
        if s is None or s.total_turns == 0:
            continue
        sessions.append(s)
    return sessions


# --- Report rendering ---------------------------------------------------------

def percentile(sorted_vals: list[float], pct: float) -> float | None:
    if not sorted_vals:
        return None
    k = max(0, min(len(sorted_vals) - 1, int(pct / 100 * (len(sorted_vals) - 1))))
    return sorted_vals[k]


def fmt_pct(n: int, total: int) -> str:
    if not total:
        return "0%"
    return f"{n / total * 100:.1f}%"


def render_report(sessions: list[SessionStats], days: int, projects_root: Path) -> str:
    if not sessions:
        return "# Claude Code friction report\n\nNo sessions found in the requested window.\n"

    total_user = sum(s.user_turns for s in sessions)
    total_assistant = sum(s.assistant_turns for s in sessions)
    total_tool_use = sum(s.tool_use for s in sessions)
    total_tool_results = sum(s.tool_results for s in sessions)
    total_tool_errors = sum(s.tool_errors for s in sessions)
    total_api_errors = sum(s.api_errors for s in sessions)
    total_corrections = sum(len(s.corrections) for s in sessions)

    durations = sorted([s.duration_min for s in sessions if s.duration_min is not None])
    p50 = percentile(durations, 50)
    p90 = percentile(durations, 90)

    tool_counter: Counter[str] = Counter()
    slash_counter: Counter[str] = Counter()
    file_counter: Counter[str] = Counter()
    project_turns: Counter[str] = Counter()
    tool_error_counter: Counter[str] = Counter()
    tool_error_samples: dict[str, str] = {}
    permission_denials: Counter[str] = Counter()
    for s in sessions:
        tool_counter.update(s.tool_counter)
        slash_counter.update(s.slash_counter)
        file_counter.update(s.file_reads)
        project_turns[project_label(s.path, projects_root, s.cwd)] += s.total_turns
        tool_error_counter.update(s.tool_error_counter)
        for tool, sample in s.tool_error_samples.items():
            tool_error_samples.setdefault(tool, sample)
        permission_denials.update(s.permission_denials)

    # Long sessions split into two flavours:
    #   thrash  = high turn count in a single sitting (≤24h)
    #   resumed = reopened across days; turn count is cumulative, not friction
    long_thrash = sorted(
        [s for s in sessions
         if s.total_turns >= LONG_SESSION_TURNS
         and s.duration_min is not None
         and s.duration_min <= 24 * 60],
        key=lambda s: s.total_turns,
        reverse=True,
    )[:10]
    long_resumed = sorted(
        [s for s in sessions
         if s.total_turns >= LONG_SESSION_TURNS
         and s.duration_min is not None
         and s.duration_min > 24 * 60],
        key=lambda s: s.total_turns,
        reverse=True,
    )[:5]

    # Sessions with the most corrections
    correction_sessions = sorted(
        [s for s in sessions if s.corrections],
        key=lambda s: len(s.corrections),
        reverse=True,
    )[:10]

    out: list[str] = []
    today = datetime.now().strftime("%Y-%m-%d")
    out.append(f"# Claude Code friction report — {today}")
    out.append("")
    out.append(f"_Window: last **{days} days** · {len(sessions)} sessions analysed · "
               "100% local — no network calls were made._")
    out.append("")
    out.append("Read this first. The excerpts below are pulled from your own messages — "
               "review them before sharing with anyone.")
    out.append("")
    out.append("## Headline numbers")
    out.append("")
    out.append(f"- **Sessions:** {len(sessions)}")
    out.append(f"- **User turns:** {total_user}  ·  **Assistant turns:** {total_assistant}")
    out.append(f"- **Tool calls:** {total_tool_use}  ·  **Tool errors:** {total_tool_errors} "
               f"({fmt_pct(total_tool_errors, total_tool_results)} of results)")
    out.append(f"- **API errors (assistant):** {total_api_errors}")
    out.append(f"- **Correction-style messages:** {total_corrections} "
               f"({fmt_pct(total_corrections, total_user)} of user turns)")
    if p50 is not None and p90 is not None:
        out.append(f"- **Session length:** p50 {p50:.1f} min  ·  p90 {p90:.1f} min")
    out.append("")

    out.append("## Friction signals")
    out.append("")

    # Re-read files first — usually the highest-ROI insight in the report.
    # If the same file is being read 5+ times across sessions, summarising it
    # into a CLAUDE.md eliminates a lot of redundant context loading.
    if file_counter:
        repeated = [(p, n) for p, n in file_counter.most_common(15) if n >= 3]
        if repeated:
            out.append("### Files Claude re-read 3+ times — write a `CLAUDE.md`")
            out.append("")
            out.append("> The fastest fix in this whole report: drop a `CLAUDE.md` "
                       "near these files with a one-line summary of each, and Claude "
                       "stops re-loading them every session. Concentrate on the top 5.")
            out.append("")
            out.append("| Reads | File |")
            out.append("|---:|---|")
            for path, n in repeated:
                out.append(f"| {n} | `{path}` |")
            out.append("")

    if total_corrections:
        rate = total_corrections / max(1, total_user) * 100
        verdict = "🟢 low" if rate < 3 else ("🟡 moderate" if rate < 8 else "🔴 high")
        out.append(f"### Corrections — {verdict} ({rate:.1f}% of user turns)")
        out.append("")
        out.append("> Higher rate = you're pushing back on Claude more often. Sessions "
                   "below produced the most corrections in this window:")
        out.append("")
        for s in correction_sessions[:5]:
            label = project_label(s.path, projects_root, s.cwd)
            out.append(f"- **{len(s.corrections)} corrections** — {label}")
            for ex in s.corrections[:2]:
                out.append(f"  - _{ex.strip()[:160]}_")
        out.append("")
    else:
        out.append("### Corrections — 🟢 none detected")
        out.append("")

    if slash_counter:
        out.append("### Slash-command frequency")
        out.append("")
        out.append("| Command | Count |")
        out.append("|---|---:|")
        for cmd, n in slash_counter.most_common(10):
            out.append(f"| `/{cmd}` | {n} |")
        out.append("")
        clear_n = slash_counter.get("clear", 0) + slash_counter.get("compact", 0)
        if clear_n >= 3:
            out.append(f"> ⚠️ `/clear` + `/compact` fired **{clear_n}×** — context window "
                       "may be running hot. Likely fixes: tighter task scope, more `--dangerously-skip-permissions`-…no wait, "
                       "more focused CLAUDE.md hints, or smaller per-turn artefact reads.")
            out.append("")

    if total_tool_errors:
        out.append("### Tool errors")
        out.append("")
        out.append(f"{total_tool_errors} of {total_tool_results} tool results were errors "
                   f"({fmt_pct(total_tool_errors, total_tool_results)}). Sessions with the "
                   "most errors:")
        out.append("")
        err_sessions = sorted(sessions, key=lambda s: s.tool_errors, reverse=True)[:5]
        for s in err_sessions:
            if s.tool_errors == 0:
                break
            label = project_label(s.path, projects_root, s.cwd)
            out.append(f"- **{s.tool_errors} errors** — {label}")
        out.append("")

    # Per-tool failure breakdown — actionable because it names the specific
    # tool that keeps failing, plus a sample error message for diagnosis.
    if tool_error_counter:
        out.append("### Top failing tools")
        out.append("")
        out.append("> Which specific tool is failing most. Top 5 with a sample error so you "
                   "can tell at a glance whether it's a typo, a missing dependency, or a tool "
                   "that doesn't exist in your env.")
        out.append("")
        out.append("| Tool | Failures | Sample error |")
        out.append("|---|---:|---|")
        for tool, n in tool_error_counter.most_common(5):
            sample = tool_error_samples.get(tool, "")
            sample = sample.replace("|", "\\|")[:120] or "—"
            out.append(f"| `{tool}` | {n} | _{sample}_ |")
        out.append("")

    # Permission denials — strong signal that those tools should be allowlisted
    # to stop interrupting the user with prompts they consistently reject.
    if permission_denials:
        out.append("### Permission denials — allowlist candidates")
        out.append("")
        out.append("> Tool calls the user explicitly rejected. If the same tool keeps getting "
                   "denied, either the user trusts it now (allowlist it via `/permissions`) "
                   "or the tool shouldn't be reached for at all (remove from CLAUDE.md hints).")
        out.append("")
        out.append("| Tool | Denials |")
        out.append("|---|---:|")
        for tool, n in permission_denials.most_common(10):
            out.append(f"| `{tool}` | {n} |")
        out.append("")

    # Real thrash: high turn count in one sitting → goal was probably vague.
    if long_thrash:
        out.append("### Long single-sitting sessions (≥ 80 turns, ≤ 24h)")
        out.append("")
        out.append("> One continuous session with this many turns usually means the goal "
                   "wasn't pinned down. Define a success criterion up front next time "
                   "(\"write a test that fails, then make it pass\").")
        out.append("")
        out.append("| Turns | Duration | Project |")
        out.append("|---:|---:|---|")
        for s in long_thrash:
            label = project_label(s.path, projects_root, s.cwd)
            dur = f"{s.duration_min:.0f} min" if s.duration_min is not None else "?"
            out.append(f"| {s.total_turns} | {dur} | {label} |")
        out.append("")

    out.append("## Where time goes")
    out.append("")
    if project_turns:
        out.append("### Top projects by turn volume")
        out.append("")
        out.append("| Project | Turns |")
        out.append("|---|---:|")
        for label, n in project_turns.most_common(10):
            out.append(f"| `{label}` | {n} |")
        out.append("")

    if tool_counter:
        out.append("### Top tools used")
        out.append("")
        out.append("| Tool | Count |")
        out.append("|---|---:|")
        for tool, n in tool_counter.most_common(15):
            out.append(f"| `{tool}` | {n} |")
        out.append("")

    # Resumed projects (≥80 turns spread across multiple days) — informational
    # only, not friction. Lives under "Where time goes" because it's about
    # what occupied your time, not where you got stuck.
    if long_resumed:
        out.append("### Main projects (≥ 80 turns, sessions resumed across days)")
        out.append("")
        out.append("> Long-running work, not thrash. Listed here so the friction "
                   "section above doesn't conflate \"my main project\" with \"I got stuck\".")
        out.append("")
        out.append("| Turns | Span | Project |")
        out.append("|---:|---:|---|")
        for s in long_resumed:
            label = project_label(s.path, projects_root, s.cwd)
            dur = f"{s.duration_min / 60:.0f} h" if s.duration_min is not None else "?"
            out.append(f"| {s.total_turns} | {dur} | {label} |")
        out.append("")

    out.append("## Suggested next steps")
    out.append("")
    suggestions: list[str] = []
    if total_corrections and total_user:
        rate = total_corrections / total_user * 100
        if rate >= 8:
            suggestions.append(
                "Correction rate is high. Look at the top correction sessions — "
                "is there a pattern (wrong file, wrong style, wrong scope)? "
                "If yes, write that rule into the project's `CLAUDE.md`."
            )
    if slash_counter.get("clear", 0) + slash_counter.get("compact", 0) >= 5:
        suggestions.append(
            "`/clear` / `/compact` fired often. Smaller task scopes per session "
            "or fewer per-turn `Read` calls usually help more than longer prompts."
        )
    if total_tool_errors / max(1, total_tool_results) > 0.10:
        suggestions.append(
            "Tool error rate >10%. The 'Top failing tools' table above names the "
            "specific culprit — usually one tool dominates the count."
        )
    if permission_denials and permission_denials.most_common(1)[0][1] >= 3:
        top_tool, top_count = permission_denials.most_common(1)[0]
        suggestions.append(
            f"`{top_tool}` was denied permission {top_count}× — either allowlist it via "
            f"`/permissions` if you actually trust it, or stop suggesting it in `CLAUDE.md`."
        )
    if any(n >= 5 for _, n in file_counter.most_common(5)):
        suggestions.append(
            "Same files are being re-read across sessions. Promote the relevant "
            "facts into `CLAUDE.md` so Claude already knows them on session start."
        )
    if long_thrash:
        suggestions.append(
            f"{len(long_thrash)} single-sitting session(s) crossed 80 turns. "
            "Long sessions in one go usually mean the goal was vague — define a "
            "success criterion up front (\"write a test that fails, then make it pass\")."
        )
    if not suggestions:
        suggestions.append(
            "Nothing alarming jumped out. If you still feel slow, share this report "
            "with someone who can spot patterns you've normalised."
        )
    for s in suggestions:
        out.append(f"- {s}")
    out.append("")

    out.append("## Want a deeper read? Paste this into a fresh Claude session")
    out.append("")
    out.append("```")
    out.append("I'm sharing my Claude Code friction report. Read it carefully and:")
    out.append("1. Identify the top 3 patterns where I'm losing the most time.")
    out.append("2. For each, propose a concrete fix (CLAUDE.md addition, workflow change, "
               "or tooling).")
    out.append("3. Be honest if the data is too noisy to draw a conclusion — don't invent "
               "patterns to please me.")
    out.append("")
    out.append("Report follows:")
    out.append("```")
    out.append("")
    out.append("_Then paste the rest of this file._")
    out.append("")
    return "\n".join(out)


# --- Entry point --------------------------------------------------------------

def main() -> int:
    parser = argparse.ArgumentParser(description="Analyse local Claude Code transcripts.")
    parser.add_argument("--days", type=int, default=30,
                        help="How many days back to scan (default 30).")
    parser.add_argument("--projects", type=Path,
                        default=Path.home() / ".claude" / "projects",
                        help="Path to ~/.claude/projects.")
    parser.add_argument("--out", type=Path, default=None,
                        help="Output markdown path. Default: ~/claude-friction-YYYY-MM-DD.md")
    parser.add_argument("--quiet", action="store_true",
                        help="Don't print the output path on completion.")
    args = parser.parse_args()

    projects_root = args.projects.expanduser()
    if not projects_root.is_dir():
        print(f"error: {projects_root} does not exist or is not a directory.",
              file=sys.stderr)
        return 1

    cutoff_ts = datetime.now(timezone.utc).timestamp() - args.days * 86400
    sessions = collect(projects_root, cutoff_ts)

    out_path = args.out or (Path.home() / f"claude-friction-{datetime.now():%Y-%m-%d}.md")
    out_path = out_path.expanduser()
    report = render_report(sessions, args.days, projects_root)
    out_path.write_text(report, encoding="utf-8")

    if not args.quiet:
        print(f"Wrote {out_path}")
        print(f"  {len(sessions)} sessions analysed (last {args.days} days)")
        print()
        print("Read it first, decide whether to share. Nothing left this machine.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
