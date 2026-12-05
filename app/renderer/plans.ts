// Thin shim for un-migrated callers of the plans module. The panel +
// rendering now live at app/renderer/islands/plans/ (Svelte 5
// migration, s9); this file only exists so:
//
//   * terminal.ts can keep importing `pushPlan` / `removePlan` on WS
//     events until it migrates (s10).
//   * crew.ts can keep importing `getVisiblePlanCount` for the Plans
//     tab badge until it migrates.
//   * Callers relying on the public types (`Plan`, `PlanStep`,
//     `PlanStatus`, `PlanStepStatus`) keep compiling.
//
// The old imperative renderer, initPlansPanel(), and the private
// action helpers are all gone — if anyone was importing them outside
// this repo, they need to come through the island's public surface.
// Do NOT add new logic here.

export {
  pushPlan,
  removePlan,
  getVisiblePlanCount,
  type Plan,
  type PlanStep,
  type PlanStatus,
  type PlanStepStatus,
} from './islands/plans/store.js';
