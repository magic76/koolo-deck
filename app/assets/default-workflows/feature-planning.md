# Feature planning → implementation

`Scope: spec-first discipline for non-trivial work. Defines proposer / challenger / implementer split and the adversarial review pattern. Leaves model-selection, post-code review, and acceptance-testing to other workflows.`

Think through **why** and **how to break it down** before writing any code. Use for new features, architectural changes, and cross-module refactors.

## Slots
- proposer — writes the initial spec
- challenger — pokes holes, finds edge cases, asks "why not X?"
- implementer — builds against the finalized spec

## Flow

1. **Propose (proposer)**
   - Answer three questions: What's the problem? Why now? What happens if we don't do it?
   - Draft a proposal with at least 2 alternatives and a recommended choice
   - List trade-offs and risks explicitly
   - `mcp__crew__handoff` to challenger

2. **Challenge (challenger)**
   - **Your job is to find weaknesses, not to agree**
   - Ask: where does this break? Is there a simpler approach? Which assumptions aren't verified?
   - Concretely push back on the proposer's trade-off claims
   - Write your questions as a **numbered list** and include them in the `artifacts` field of your `report_done` (not just the summary) — this way proposer can reference question #N later without re-reading the whole terminal buffer, and the questions survive session context windows
   - `report_done` to proposer

3. **Revise (proposer)**
   - Respond to every challenger point (accept / rebut / flag as known risk)
   - Lock in the final spec: goal, scope, non-goals, test plan
   - Hand off to implementer

4. **Implement (implementer)**
   - Follow the spec; if you hit a gap during implementation, **stop** and consult the proposer instead of guessing. Pick the tool by size:
     - Small ambiguity (one-off clarification, doesn't change scope): `send_message(to: proposer, content: "<gap description>, lean towards X?")` and wait for reply
     - Scope-changing gap (spec itself needs rewrite): open a fresh `mcp__crew__handoff` back to proposer so the conversation is tracked as its own task and the revised spec becomes its own handoff summary
   - Commits + tests + PR

## Suggested models
- proposer: Opus (architectural design)
- challenger: Opus (adversarial reasoning)
- implementer: Sonnet (executing a locked spec)

## Notes
- The challenger isn't an enemy — they feel the pain on behalf of future users
- Write a lot during discussion, code a little; invert the ratio during implementation
- Features shipped without a spec tend to get refactored within a quarter
