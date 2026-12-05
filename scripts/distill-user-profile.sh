#!/usr/bin/env bash
# Distill the user's working style from observable signals (persistent memory
# files, recent git commits, recent assistant-conversation user prompts) into
# a single ~/.crew-deck/user-profile.md that other agents inject at session
# start so their behaviour matches the user without per-session corrections.
#
# Run: bash scripts/distill-user-profile.sh
# Output: ~/.crew-deck/user-profile.md
set -euo pipefail

PROFILE_OUT="${HOME}/.crew-deck/user-profile.md"
mkdir -p "$(dirname "$PROFILE_OUT")"

TMPDIR=$(mktemp -d)
trap 'rm -rf "$TMPDIR"' EXIT
INPUT="$TMPDIR/distill-input.txt"

echo "[distill] gathering signals…" >&2

{
  echo "================================================================"
  echo "Section 1: PERSISTENT MEMORY FILES (across all projects)"
  echo "================================================================"
  echo "These files are explicitly authored by agents at the user's"
  echo "direction — STRONG signals about preferences and rules."
  echo ""
  find "$HOME/.claude/projects" -path "*/memory/*.md" -type f 2>/dev/null | while read -r f; do
    echo ""
    echo "--- ${f#$HOME/} ---"
    cat "$f" 2>/dev/null
  done

  echo ""
  echo "================================================================"
  echo "Section 2: RECENT GIT COMMITS (user-authored, last 60 per repo)"
  echo "================================================================"
  echo "Commit messages reveal naming conventions, what the user ships,"
  echo "and how they describe changes."
  echo ""
  for repo in \
      "$HOME/koolo-deck" \
      "$HOME/git/mono" \
      "$HOME/git/be" \
      "$HOME/git/admin-ui" \
      "$HOME/git/bomni-crm" \
      "$HOME/git/skills" \
      "$HOME/git/growth-lens" \
      "$HOME/git/llm-lens" \
      "$HOME/git/growth-agent-marketplace" \
      "$HOME/git/qa-tool"; do
    if [ -d "$repo/.git" ]; then
      echo ""
      echo "--- $repo ---"
      # 120 commits per repo, last 6 months. Older commits drift further
      # from current habits, so a recency window is more useful than a
      # raw count.
      git -C "$repo" log --oneline -120 --since="6 months ago" --author="ly.x" 2>/dev/null || true
    fi
  done

  echo ""
  echo "================================================================"
  echo "Section 3: RECENT USER PROMPTS (rich sample)"
  echo "================================================================"
  echo "What the user actually said to agents. Reveals their voice,"
  echo "common patterns, things they push back on, and what they care"
  echo "about right now. This section is intentionally large — the"
  echo "model needs raw breadth to detect behavioural patterns."
  echo ""
  python3 <<'PYEOF'
import json, os, glob, re
from pathlib import Path

home = Path(os.environ['HOME'])
out = []
files = sorted(
    glob.glob(str(home / '.claude/projects/**/*.jsonl'), recursive=True),
    key=lambda p: -os.path.getmtime(p),
)[:60]  # 60 most recent jsonls (was 25)

# Patterns that flag user pushback / correction — these are the GOLD
# for a profile because they reveal what the user *rejects*. Surface
# them in their own bucket so the model definitely sees them.
PUSHBACK_RE = re.compile(
    r'(?:^|[\s　])'
    r'(?:不對|不是|錯了|不要|別|不需要|為什麼你|為何你|why are you|stop|停|'
    r'重做|redo|不行|沒有|wrong|don\'t|do not|不該|不應|別這樣|這不對|'
    r'我不|跟我老實|老實說|你瘋|崩|當掉)',
    re.IGNORECASE,
)

prompts = []
pushbacks = []
for f in files:
    try:
        with open(f) as fp:
            for line in fp:
                try:
                    o = json.loads(line)
                except Exception:
                    continue
                msg = o.get('message') or {}
                if msg.get('role') != 'user':
                    continue
                content = msg.get('content', '')
                text = ''
                if isinstance(content, str):
                    text = content
                elif isinstance(content, list):
                    for b in content:
                        if isinstance(b, dict) and b.get('type') == 'text':
                            text = b.get('text', '')
                            break
                text = (text or '').strip()
                # Filter: skip tool results, system reminders, very short, very long
                if not text:
                    continue
                if text.startswith('[') or text.startswith('<'):
                    continue
                # Length window widened — long messages often carry the most
                # context (instructions, corrections, dispatch templates).
                if len(text) < 8 or len(text) > 2000:
                    continue
                # Strip bracketed-paste markers
                text = text.replace('\x1b[200~', '').replace('\x1b[201~', '')
                if PUSHBACK_RE.search(text):
                    pushbacks.append(text)
                else:
                    prompts.append(text)
    except Exception:
        continue

def dedupe(seq):
    seen = set()
    out = []
    for t in seq:
        if t in seen: continue
        seen.add(t)
        out.append(t)
    return out

prompts = dedupe(prompts)
pushbacks = dedupe(pushbacks)

# Print pushbacks separately at the top so the model treats them as
# high-signal corrections, not lost in the prompt stream.
print("--- BUCKET A: USER PUSHBACK / CORRECTIONS (high signal) ---")
for t in pushbacks[-200:]:
    print(t)
    print('---')

print("")
print("--- BUCKET B: RECENT USER PROMPTS (general voice) ---")
# 800 most recent regular prompts (was 200)
for t in prompts[-800:]:
    print(t)
    print('---')
PYEOF

} > "$INPUT"

INPUT_BYTES=$(wc -c < "$INPUT" | tr -d ' ')
INPUT_LINES=$(wc -l < "$INPUT" | tr -d ' ')
echo "[distill] input collected: $INPUT_LINES lines, $INPUT_BYTES bytes" >&2

if [ "$INPUT_BYTES" -lt 1000 ]; then
  echo "[distill] ❌ input too small — no signal to distill from" >&2
  exit 1
fi

echo "[distill] calling Claude Code (this takes ~30-60s)…" >&2

PROMPT_FILE="$TMPDIR/prompt.txt"
cat > "$PROMPT_FILE" <<'EOF'
You are analysing data about a developer to produce a "How They Work" profile.
Other AI agents will read this profile at the start of every session and use
it to match the user's style automatically — so it must be CONCRETE,
ACTIONABLE, and free of platitudes.

Output STRICTLY this markdown format:

# How They Work

## Identity & Context
- (Their professional role, domain, what kind of code they ship)

## Communication Style
- (Length, tone, language preferences, formatting habits)
- AVOID list — things they have explicitly said NOT to do (cite real evidence
  from the data)

## Working Rhythm
- (Parallel vs serial dispatch, commit cadence, when they ship vs hold,
  how they delegate)

## Technical Preferences
- (Patterns / libraries / approaches they reach for)
- (Patterns / libraries / approaches they reject — cite real pushback)

## Decision Heuristics
- (How they trade off speed vs polish, surgical vs sweeping, ship vs perfect)

## Pet Peeves
- (Specific corrections they have made repeatedly — quote them when possible)

## Current Context
- (Active projects, recent themes, the things on their mind right now)

RULES:
- Concrete. Use REAL phrases / examples / repo names from the data.
  Quote the user verbatim when their actual words are punchier than your
  paraphrase ("跟我老實說", "為什麼你要分多次傳", etc.).
- Distinguish STRONG signals (explicitly stated, repeated 3+ times across
  the data) from MODERATE (clearly observed, 2 occurrences) from WEAK
  (single occurrence) — annotate as "(weak)" or "(repeated)" in line.
- Lean into the PUSHBACK / CORRECTIONS bucket — that's the highest-signal
  data. Treat anything that appears there as an explicit rule.
- Terse but THICK. Each bullet ≤ 18 words. No fluff. No clichés like
  "values quality". Pack each bullet with one concrete, actionable fact.
- Length budget: aim for 80-120 bullets total across all sections.
  Pet Peeves and Communication Style usually deserve more bullets than
  Identity. Don't pad weak sections to hit a number; better short and
  sharp than long and vague.
- Write in the language the user predominantly uses (繁體中文 if data is
  mostly Chinese, English otherwise, mixed if mixed). Code identifiers and
  file paths stay English regardless.
- Output ONLY the profile markdown. No preamble, no explanation, no closing.

The data follows this line:
=== DATA ===

EOF

# Concatenate prompt + data and send them to Claude Code. Keep the output
# from the first Markdown heading so the saved profile starts cleanly.
RAW="$TMPDIR/raw-output.txt"
{
  cat "$PROMPT_FILE"
  cat "$INPUT"
} | claude --model opus -p > "$RAW"

# awk: print starting from the first `# ` line.
awk '/^# / {found=1} found {print}' "$RAW" > "$PROFILE_OUT"

if [ ! -s "$PROFILE_OUT" ]; then
  # Heading-strip failed — fall back to raw to avoid empty file.
  cp "$RAW" "$PROFILE_OUT"
fi

PROFILE_BYTES=$(wc -c < "$PROFILE_OUT" | tr -d ' ')
echo "[distill] ✓ profile written: $PROFILE_OUT ($PROFILE_BYTES bytes)" >&2
echo "" >&2
echo "=== Preview ===" >&2
head -40 "$PROFILE_OUT" >&2
