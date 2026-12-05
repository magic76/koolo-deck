# Spike investigation

`Scope: exploratory research → decision memo. Output is a document, not code. Leaves downstream implementation + review layers to separate workflows.`

Timeboxed research to answer a question before committing to any build. Use when the team is uncertain about an approach, a library, a performance claim, or an architectural direction. **No implementer** — the deliverable is a writeup.

## Slots
- requester — the person who needs the answer (usually manager, PM, or tech lead)
- investigator — does the research and writes the memo

## Flow

1. **Frame (requester)**
   - State the decision that depends on this answer
   - Explicit non-goals: "I do NOT want a prototype / production code / a full spec"
   - Set a **time box** (e.g. "half a day", "2 days max")
   - `mcp__crew__handoff` to investigator with the question, decision context, and time box

2. **Investigate (investigator)**
   - Stay inside the time box — if you blow it, stop and report what you have
   - Permitted outputs: throwaway scripts to verify a claim, benchmark runs, reading source of a library, calling APIs to confirm behavior
   - Forbidden outputs: "real" code intended for production, PRs, long refactors
   - If the question unfolds into multiple sub-questions, ask requester which to prioritize rather than expanding unilaterally

3. **Writeup (investigator)**
   - Deliver a short memo, not a dump:
     - **Question** — one line restating what was asked
     - **Answer** — the decision / recommendation in 1–3 sentences
     - **Evidence** — links, code snippets, benchmark numbers supporting the answer
     - **Risks & unknowns** — what's still uncertain
     - **Alternatives considered** — briefly, with why rejected
   - `report_done` to requester with the memo attached as the summary

4. **Decide (requester)**
   - Accept, reject, or ask for a follow-up spike on a narrower question
   - If accepted, hand off to a separate workflow (e.g. `feature-planning` or `dev-qa-cycle`) for execution — **do not reuse this workflow for the build**

## Suggested models
- investigator: Opus (comprehension + reasoning across docs and code)
- requester: whichever they already are

## Notes
- Investigator's job is to compress information, not to implement. A spike that ships to production is a failed spike.
- "I couldn't find the answer in the time box" is a valid outcome — report it, don't fake confidence.
- Throwaway code is fine for verification; mark it explicitly as throwaway so no one accidentally ships it.
