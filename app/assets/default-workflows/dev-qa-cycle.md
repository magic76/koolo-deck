# Dev → QA iteration

`Scope: team roles (manager / dev / qa) + acceptance gate. Leaves model, branch, and review format open — compose with dual-model-review / code-review / feature-planning as needed.`

Classic manager-driven cycle: manager defines the work, one dev implements, qa verifies.

## Slots (assignees)
- manager — plans & defines acceptance criteria
- dev — implements the feature
- qa — verifies end-to-end

## Flow

0. **Branch base smoke check (manager)** *— do this BEFORE handing off, not after*
   - Confirm dev will target the intended **base branch** (e.g. `origin/main` at a specific commit)
   - Confirm the files dev is supposed to touch actually exist on that base (a stale base where a module was renamed = dev silently works on phantom paths)
   - Confirm dev can `git fetch && git checkout <base>` cleanly before starting
   - Skip this and you'll discover mid-QA that dev was compiling a different world than you thought. Hard-won lesson, don't shortcut.

1. **Plan (manager)**
   - Write the acceptance criteria as a bullet list
   - Break the work into concrete tasks
   - `mcp__crew__handoff` to dev, including the confirmed base branch + starting commit from Step 0
   - Prefer Opus for planning discussions; the richer reasoning pays off here

2. **Implement (dev)**
   - Works against the acceptance criteria
   - Sonnet is usually enough for raw impl once the plan is solid
   - Commit when the feature works locally; report back via `report_done`

3. **Verify (qa)**
   - Run through the acceptance criteria end-to-end
   - On pass: `report_done`, workflow complete
   - On fail: include specific repro steps, send back to manager

4. **Loop on failure (manager)**
   - Decide whether to re-dispatch to dev for the same scope or rewrite the acceptance criteria first
   - If the criteria themselves were wrong, fix them before the next implementation round

## Notes
- No enforcement: this is a team convention, agents respect it because they read it.
- If the feature genuinely needs two implementers (FE + BE split, paired work), ignore this template and write your own — stacking two `dev` slots here would just hide the real shape.
- Feel free to edit this file to match your team's actual practice.
