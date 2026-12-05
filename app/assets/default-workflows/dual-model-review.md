# Dual-model plan review

`Scope: model-selection policy + plan-review gate. Compose with any role-shape workflow (dev-qa-cycle, feature-planning, etc.) — this layer sits between "plan written" and "work starts".`

**Before any crew member starts work, a peer running a *different* model reviews their plan.**

Core observation: the same model shares the same blind spots. When Opus reviews an Opus-authored plan, both quietly agree on the same mistakes. Swap in GPT, Sonnet, or a different-vendor model as reviewer and you tend to surface complementary issues.

## Slots
- implementer — writes the plan and executes it
- reviewer — challenges the plan, **must run a different model from the implementer**

## Flow

1. **Plan (implementer)**
   - Before touching any code, write the plan: goal, steps, risks, alternatives considered
   - This is "how I intend to build it", not the build itself
   - `mcp__crew__handoff` to reviewer. The handoff **summary's first line must be `Model: <your-model-name>`** (e.g. `Model: claude-opus-4-7`) — this is the enforcement point, without it the cross-model rule is honor-system only
   - Also include: the plan, and the assumptions you most want challenged

2. **Challenge (reviewer)**
   - **First check**: read the `Model:` line in the handoff summary. If it's the same model family as yours, **do not review** — immediately `send_message` back to the manager asking them to reassign to a different-model peer. Reviewing a same-model plan defeats the whole workflow.
   - Once cross-model is confirmed, deliberately use your **different model** to read (e.g. implementer on Opus → reviewer on Sonnet or GPT)
   - Focus on:
     - Missing edge cases or failure modes
     - Whether architectural trade-offs were actually weighed rather than defaulted
     - Simpler alternatives the implementer overlooked
     - Verifiability of assumptions ("should work" doesn't count)
   - Spell out concrete disagreements and reasoning
   - `report_done` back to implementer

3. **Consult (can iterate)**
   - Implementer responds to each point: amend plan, push back, or acknowledge as known risk
   - On substantive disagreements, take at least 1–2 rounds before locking in
   - Move forward only once there's **consensus or an explicit agreed-to-disagree**

4. **Execute (implementer)**
   - Follow the final plan
   - If a gap appears mid-execution, pause and re-consult the reviewer rather than silently changing direction
   - After completion, optionally run the diff through the `code-review` workflow

## Model pairing rules (shape, not specific models)

Specific model names age fast — by the time you read this, today's "best reasoner" may have been replaced. So pair at the **shape** level:

- **One strong reasoner + one adversarial reader**, both from **different vendors** (Anthropic / OpenAI / Google / Meta — pick any two)
- **Tier parity matters more than absolute tier** — mid-tier Claude + mid-tier GPT is fine for routine features; reach for top-tier on both only when the task genuinely demands it
- **Avoid**: same vendor, same family, same version — even if nominally different tiers, shared training data leaks the same blind spots
- **Also avoid**: one top-tier + one tiny model — the tiny model rubber-stamps because it can't engage with the reasoning

## Notes
- This is a slower process; use it for **high-risk** or **low-reversibility** work (schema migrations, refactors, security-related changes)
- Routine fixes don't need two models — use `code-review` instead
- A reviewer who never raises anything either didn't review carefully or got a task too trivial for this workflow
- Community-shared wisdom: running two different models and consulting before action produces noticeably more robust results
