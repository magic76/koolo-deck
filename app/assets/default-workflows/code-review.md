# Code review loop

`Scope: post-implementation review of a diff. Defines author/reviewer split, severity classes (MUST / nit), and who merges. Leaves model-selection policy + dispatch shape to other workflows.`

Author ships a diff, reviewer reads it, author decides what (if anything) to change.

## Slots
- author — the person who wrote the code / opened the PR
- reviewer — reads the diff and raises suggestions

## Flow

1. **Prep (author)**
   - Only hand off once tests pass and typecheck is clean
   - Commit messages should explain **why** the change exists, not what it does
   - `mcp__crew__handoff` to reviewer with the PR link and key file paths

2. **Review (reviewer)**
   - Re-run the tests yourself — don't take the author's word for it
   - Read the diff hunting for: logic bugs, races, unnecessary abstractions, missing edge cases
   - Tag each suggestion:
     - **MUST**: broken behavior, security concerns, policy violations
     - **nit**: style, naming, cosmetics — author may decline without argument
   - `report_done` back to author with line numbers and concrete repros

3. **Decide (author)**
   - MUSTs must change; nits are judgment calls
   - If you disagree with a reviewer suggestion on technical grounds, push back — no performative agreement
   - After changes, pick the right tool to re-engage the reviewer:
     - Small tweaks (one-liners, renames, cosmetic): `send_message(to: reviewer, content: "pushed X, Y — any remaining concerns?")`
     - Substantial changes (new files, logic rewrites): new `mcp__crew__handoff` so the conversation is tracked as its own task
   - **Merge default**: Author merges once all reviewer MUSTs are resolved. Nits can be left open; reviewer doesn't hold the merge button. Override only if your team has a specific convention (e.g. reviewer merges, or code owner must press the button) — in that case add a one-line note below and tell the assignee.

## Suggested models
- author: Sonnet (writes code, responds to review)
- reviewer: Opus (bug hunting, race detection, and architectural feedback benefit from its reasoning)

## Notes
- The reviewer is a second pair of eyes, not a gatekeeper
- If a disagreement needs the code owner, escalate once and let them decide — don't drag review across three days
