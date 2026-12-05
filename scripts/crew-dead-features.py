#!/usr/bin/env python3
"""
Dead-features finder for crew-deck — answers "which crew-deck MCP tools is
nobody using?" by scanning local Claude Code transcripts and diffing against
the registry of tools shipped by crew-deck.

WHAT IT DOES
  Scans ~/.claude/projects/**/*.jsonl over the last N days, counts every
  `mcp__crew__*` tool invocation, and compares against
  scripts/crew-mcp-tools.json. Anything in the registry that wasn't called
  in the window is flagged as a candidate for removal.

  Output: ~/crew-dead-features-YYYY-MM-DD.md (markdown, local only).

USAGE
  python3 crew-dead-features.py            # last 30 days, default report path
  python3 crew-dead-features.py --days 90
  python3 crew-dead-features.py --regenerate-registry
                                           # rescan the Rust mcp_proxy tool defs
                                           # to refresh the registry JSON

REGISTRY MAINTENANCE
  The registry lives at scripts/crew-mcp-tools.json (next to this script).
  --regenerate-registry parses src-tauri/src/bin/mcp_proxy/tools/*.rs for
  `name: "..."` tool declarations and rewrites the JSON. Run this whenever
  new tools land.

PRIVACY
  Reads only your own ~/.claude/projects/. Writes one markdown file to
  your home directory (or --out path). No network calls.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path

CREW_TOOL_PREFIX = "mcp__crew__"
REGISTRY_FILENAME = "crew-mcp-tools.json"


def load_registry(registry_path: Path) -> dict:
    if not registry_path.is_file():
        print(f"error: registry not found at {registry_path}.\n"
              f"Run with --regenerate-registry first to create it.",
              file=sys.stderr)
        sys.exit(1)
    return json.loads(registry_path.read_text(encoding="utf-8"))


def regenerate_registry(repo_root: Path, registry_path: Path) -> None:
    """Re-derive the tool list from the Rust mcp_proxy tool defs.

    Parses every `name: "..."` field inside a `ToolDef { ... }` literal in
    src-tauri/src/bin/mcp_proxy/tools/*.rs. Mirrors the runtime registration,
    so the registry stays in lockstep with what crew-deck actually ships.
    """
    tools_dir = repo_root / "src-tauri" / "src" / "bin" / "mcp_proxy" / "tools"
    if not tools_dir.is_dir():
        print(f"error: {tools_dir} does not exist. Run --regenerate-registry "
              f"from inside the crew-deck repo.", file=sys.stderr)
        sys.exit(1)
    pattern = re.compile(r"""\bname:\s*"([a-z_][a-z0-9_]*)\"""")
    tools: list[dict] = []
    for rs_file in sorted(tools_dir.glob("*.rs")):
        src = rs_file.read_text(encoding="utf-8", errors="replace")
        for m in pattern.finditer(src):
            tools.append({
                "name": m.group(1),
                "source": f"src-tauri/src/bin/mcp_proxy/tools/{rs_file.name}",
            })
    tools.sort(key=lambda t: t["name"])
    registry = {
        "generated_at": datetime.now().strftime("%Y-%m-%d"),
        "note": ("crew-deck MCP tool registry. Source-of-truth list. "
                 "Regenerate via: python3 scripts/crew-dead-features.py "
                 "--regenerate-registry"),
        "tools": tools,
    }
    registry_path.write_text(
        json.dumps(registry, indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )
    print(f"Wrote {registry_path}: {len(tools)} tools")


def iter_jsonl(path: Path):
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


def parse_ts(rec: dict) -> float | None:
    ts = rec.get("timestamp")
    if isinstance(ts, (int, float)):
        return float(ts) / 1000.0 if ts > 1e12 else float(ts)
    if isinstance(ts, str):
        try:
            return datetime.fromisoformat(ts.replace("Z", "+00:00")).timestamp()
        except ValueError:
            return None
    return None


def scan_usage(projects_root: Path, cutoff_ts: float) -> tuple[Counter[str], int, int]:
    """Walk every Claude Code session jsonl in projects_root and count
    `mcp__crew__*` tool invocations. Returns (counter, total_sessions,
    total_calls). Sessions with no qualifying calls still get counted in
    total_sessions so the report can show coverage."""
    counter: Counter[str] = Counter()
    sessions_seen = 0
    total_calls = 0
    for jsonl_path in projects_root.rglob("*.jsonl"):
        try:
            mtime = jsonl_path.stat().st_mtime
        except OSError:
            continue
        if mtime < cutoff_ts:
            continue
        saw_anything = False
        for rec in iter_jsonl(jsonl_path):
            saw_anything = True
            if rec.get("type") != "assistant":
                continue
            content = rec.get("message", {}).get("content")
            if not isinstance(content, list):
                continue
            for block in content:
                if not isinstance(block, dict) or block.get("type") != "tool_use":
                    continue
                name = block.get("name", "")
                if isinstance(name, str) and name.startswith(CREW_TOOL_PREFIX):
                    short = name[len(CREW_TOOL_PREFIX):]
                    counter[short] += 1
                    total_calls += 1
        if saw_anything:
            sessions_seen += 1
    return counter, sessions_seen, total_calls


def render_report(
    registry: dict,
    usage: Counter[str],
    days: int,
    sessions_seen: int,
    total_calls: int,
) -> str:
    out: list[str] = []
    today = datetime.now().strftime("%Y-%m-%d")
    registered = {t["name"]: t["source"] for t in registry.get("tools", [])}

    used = {name: count for name, count in usage.items() if name in registered}
    unused = sorted(set(registered) - set(used))
    unknown = sorted(set(usage) - set(registered))

    out.append(f"# Koolo Deck dead-features report — {today}")
    out.append("")
    out.append(f"_Window: last **{days} days** · {sessions_seen} sessions scanned · "
               "100% local — no network calls._")
    out.append("")
    out.append(f"_Registry generated {registry.get('generated_at', '?')}, "
               f"{len(registered)} tools registered._")
    out.append("")
    out.append("## Headline")
    out.append("")
    out.append(f"- **Registered tools:** {len(registered)}")
    out.append(f"- **Used in window:** {len(used)}  ({len(used) * 100 // max(1, len(registered))}%)")
    out.append(f"- **Never called in window:** {len(unused)}  ← removal candidates")
    out.append(f"- **Total `mcp__crew__*` calls:** {total_calls}")
    out.append("")

    if unused:
        out.append("## Never called in this window — removal candidates")
        out.append("")
        out.append("> A tool not called in the last "
                   f"{days} days *by you* doesn't mean it's dead team-wide. "
                   "Aggregate this report across coworkers (or run for a longer "
                   "window) before deleting.")
        out.append("")
        out.append("| Tool | Source |")
        out.append("|---|---|")
        for name in unused:
            out.append(f"| `{name}` | `{registered[name]}` |")
        out.append("")

    if used:
        out.append("## Used in this window")
        out.append("")
        out.append("| Tool | Calls | Source |")
        out.append("|---|---:|---|")
        for name, count in sorted(used.items(), key=lambda kv: -kv[1]):
            out.append(f"| `{name}` | {count} | `{registered[name]}` |")
        out.append("")

    if unknown:
        out.append("## Called but not in registry")
        out.append("")
        out.append("> These were invoked but aren't in `crew-mcp-tools.json`. "
                   "Either the registry is stale (run `--regenerate-registry`) "
                   "or these are tools from a different MCP server with a "
                   "`crew_` prefix, or new tools shipped after the last registry "
                   "regen.")
        out.append("")
        out.append("| Tool | Calls |")
        out.append("|---|---:|")
        for name in unknown:
            out.append(f"| `{name}` | {usage[name]} |")
        out.append("")

    out.append("## Suggested next steps")
    out.append("")
    if unused:
        out.append(f"- {len(unused)} tools have zero hits in the last {days} days. "
                   f"Before deleting any, **collect the same report from 3–5 "
                   "teammates** — a tool unused by you may still be load-bearing "
                   "for someone else.")
    if unknown:
        out.append(f"- {len(unknown)} called tools weren't in the registry. "
                   "Run with `--regenerate-registry` to refresh.")
    if not unused and not unknown:
        out.append("- Registry is in sync and every tool got at least one call. "
                   "Nothing to prune right now.")
    out.append("")

    return "\n".join(out)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--days", type=int, default=30,
                        help="How many days back to scan (default 30).")
    parser.add_argument("--projects", type=Path,
                        default=Path.home() / ".claude" / "projects",
                        help="Path to ~/.claude/projects.")
    parser.add_argument("--registry", type=Path, default=None,
                        help="Path to crew-mcp-tools.json. "
                             "Default: alongside this script.")
    parser.add_argument("--out", type=Path, default=None,
                        help="Output markdown path. "
                             "Default: ~/crew-dead-features-YYYY-MM-DD.md")
    parser.add_argument("--regenerate-registry", action="store_true",
                        help="Rescan mcp-bridge/tools/*.ts and rewrite the "
                             "registry JSON. No report is generated in this mode.")
    parser.add_argument("--quiet", action="store_true",
                        help="Don't print the output path on completion.")
    args = parser.parse_args()

    script_dir = Path(__file__).resolve().parent
    registry_path = (args.registry or script_dir / REGISTRY_FILENAME).expanduser()

    if args.regenerate_registry:
        # Walk up from the script dir to find the Rust mcp_proxy tool defs.
        candidate = script_dir.parent
        while candidate != candidate.parent:
            if (candidate / "src-tauri" / "src" / "bin" / "mcp_proxy" / "tools").is_dir():
                regenerate_registry(candidate, registry_path)
                return 0
            candidate = candidate.parent
        print("error: could not find src-tauri/src/bin/mcp_proxy/tools/ above "
              "this script. Run from a crew-deck checkout.", file=sys.stderr)
        return 1

    projects_root = args.projects.expanduser()
    if not projects_root.is_dir():
        print(f"error: {projects_root} does not exist.", file=sys.stderr)
        return 1

    registry = load_registry(registry_path)
    cutoff_ts = datetime.now(timezone.utc).timestamp() - args.days * 86400
    usage, sessions_seen, total_calls = scan_usage(projects_root, cutoff_ts)

    out_path = args.out or (Path.home() / f"crew-dead-features-{datetime.now():%Y-%m-%d}.md")
    out_path = out_path.expanduser()
    report = render_report(registry, usage, args.days, sessions_seen, total_calls)
    out_path.write_text(report, encoding="utf-8")

    if not args.quiet:
        registered = len(registry.get("tools", []))
        used = sum(1 for t in registry["tools"] if usage.get(t["name"], 0) > 0)
        print(f"Wrote {out_path}")
        print(f"  {used}/{registered} tools used in last {args.days} days "
              f"({total_calls} total crew calls across {sessions_seen} sessions)")
        print()
        print("Read it first, decide whether to share. Nothing left this machine.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
