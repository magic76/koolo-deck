// Plan tree (🎯) island state — every known plan, sorted newest-first,
// with live-updating step status. Data arrives as `plan_update` WS
// events (from pty-server/plans.ts) and a hydration dump on each new
// extension connection (sendAllPlansTo).
//
// External surface the legacy plans.ts shim re-exports so un-migrated
// callers keep working:
//   * pushPlan, removePlan — called from terminal.ts on plan_update /
//     plan_delete
//   * getVisiblePlanCount — called from crew.ts for the Plans tab badge
//   * Plan, PlanStep, PlanStatus, PlanStepStatus types — public
//
// State machine visible in the UI:
//   pending    — awaiting user approval (Approve + Abort buttons shown)
//   approved   — agents may dispatch; no step has started yet
//   executing  — at least one step dispatched/running
//   completed  — all steps done
//   failed     — at least one step failed (plan-level outcome)
//   aborted    — user cancelled; non-terminal steps marked skipped
//
// Step badges:
//   ⬛ pending    | 🔵 dispatched | 🟡 running (pulse) | 🟢 done | 🔴 failed | ⚪ skipped

import { writable, derived, get } from 'svelte/store';
import { persisted } from '../../stores/persisted';
import { subscribe as subscribeWs } from '../../stores/ws';
import { nativeConfirm } from '../../lib/confirm';

export type PlanStepStatus =
  | 'pending' | 'dispatched' | 'running' | 'done' | 'failed' | 'skipped';
export type PlanStatus =
  | 'pending' | 'approved' | 'executing' | 'completed' | 'failed' | 'aborted' | 'deleted';

export interface PlanStep {
  id: string;
  assignee: string;
  summary: string;
  depends_on?: string[];
  status: PlanStepStatus;
  dispatchedAt?: number;
  finishedAt?: number;
  taskId?: string;
  error?: string;
  createdBy?: string;
  appendedAt?: number;
  dispatchSummary?: string;
  replySummary?: string;
}

export interface Plan {
  id: string;
  goal: string;
  ownerRole: string;
  steps: PlanStep[];
  status: PlanStatus;
  createdAt: number;
  approvedAt?: number;
  completedAt?: number;
  statusBeforeDelete?: PlanStatus;
  deletedAt?: number;
  userDescription?: string;
  workflowSelections?: Array<{ workflowId: string; slotMap: Record<string, string> }>;
  // Draft-plan-only stashed handoff payload, consumed at approve.
  pendingDispatch?: {
    stepId: string;
    context?: string;
    nextSteps?: string[];
    fromRole: string;
  };
}

// ---- State ---------------------------------------------------------------

// Map-backed writable so lookups by id stay O(1). Callers that need a
// flat array subscribe to `allPlans` below.
export const plansById = writable<Map<string, Plan>>(new Map());

// Soft-deleted plans are hidden by default; header toggle flips this.
export const showDeleted = writable<boolean>(false);

// Per-plan collapse state — survives reloads via localStorage helper.
// Long plans can be folded to just the header to reclaim vertical space.
export const collapsedPlans = persisted<string[]>('crew-deck.plans.collapsed', []);

// ---- Derived -------------------------------------------------------------

export const allPlans = derived(plansById, ($m) =>
  Array.from($m.values()).sort((a, b) => b.createdAt - a.createdAt),
);

export const visiblePlans = derived([allPlans, showDeleted], ([$all, $sd]) =>
  $sd ? $all : $all.filter((p) => p.status !== 'deleted'),
);

export const deletedCount = derived(allPlans, ($all) =>
  $all.filter((p) => p.status === 'deleted').length,
);

// ---- Mutations -----------------------------------------------------------

export function pushPlan(plan: Plan): void {
  plansById.update((m) => {
    const next = new Map(m);
    next.set(plan.id, plan);
    return next;
  });
  window.dispatchEvent(new CustomEvent('plan-updated'));
}

export function removePlan(planId: string): void {
  plansById.update((m) => {
    if (!m.has(planId)) return m;
    const next = new Map(m);
    next.delete(planId);
    return next;
  });
  window.dispatchEvent(new CustomEvent('plan-updated'));
}

// ---- WS subscribers (s10 phase 2 MVP cutover) ----------------------------
// Self-register against the cross-island WS dispatcher so plan broadcasts
// land here without terminal.ts having to call pushPlan/removePlan
// manually. Multiple terminals firing the same broadcast is fine —
// pushPlan upserts by id (idempotent) and removePlan no-ops on missing
// id. Module-evaluation time is early enough: terminal.ts forwards into
// the dispatcher only once WS connections open, by which point this
// module has finished importing.
subscribeWs('plan_update', (msg) => {
  const plan = (msg as { plan?: Plan }).plan;
  if (plan) pushPlan(plan);
});
subscribeWs('plan_delete', (msg) => {
  const planId = (msg as { planId?: string }).planId;
  if (planId) removePlan(planId);
});

export function getVisiblePlanCount(): number {
  return get(visiblePlans).length;
}

export function toggleCollapsed(planId: string): void {
  collapsedPlans.update((arr) => {
    const set = new Set(arr);
    if (set.has(planId)) set.delete(planId);
    else set.add(planId);
    return Array.from(set);
  });
}

export function isCollapsed(planId: string): boolean {
  return get(collapsedPlans).includes(planId);
}

// ---- Server requests -----------------------------------------------------

// Piggy-back on any open terminal WS for plan control actions. The
// renderer itself doesn't hold a dedicated control socket — every
// extension client IS a terminal WS, so we iterate and send through
// the first healthy one. Server broadcasts plan_update back which
// fans out to every terminal (including the one we sent through) so
// the UI refresh happens uniformly.
//
// IMPORTANT: don't tag with `__mcp:true` — that flag is reserved for
// mcp-bridge ↔ pty-server response routing. An extension-client WS
// (which is what the renderer uses) that sends `__mcp:true` gets
// treated as a RESPONSE and dropped if no pending id matches. Plain
// type-based requests go through a dedicated server branch.
export function sendPlansRequest(payload: Record<string, unknown>): void {
  import('../../terminal').then(({ terminals }) => {
    for (const [, inst] of terminals) {
      const ws = inst.ws;
      if (ws && ws.readyState === WebSocket.OPEN) {
        try { ws.send(JSON.stringify(payload)); return; }
        catch (e) { console.warn('[plans] send failed on ws, trying next:', (e as Error).message); }
      }
    }
    console.warn('[plans] no healthy terminal WS — request dropped. Launch a terminal and retry.');
  }).catch((e) => console.warn('[plans] dynamic import failed:', (e as Error).message));
}

// ---- Helpers shared by card + step components ---------------------------

export function statusLabel(s: PlanStatus | PlanStepStatus): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export function fmtRelative(ts: number | undefined): string {
  if (!ts) return '';
  const diff = Date.now() - ts;
  if (diff < 10_000) return 'just now';
  if (diff < 60_000) return `${Math.floor(diff / 1000)}s ago`;
  if (diff < 3600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 24 * 3600_000) return `${Math.floor(diff / 3600_000)}h ago`;
  const d = new Date(ts);
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

// Display step ids as "Step N" where N is the 1-based position in the
// plan's steps array. Keeps user-created and agent-created plans
// visually consistent regardless of whether the id is numeric (`s1`),
// prefixed (`1-client-verify`), or semantic (`be-api`). Raw id is
// reachable via the host element's title tooltip and remains the key
// for depends_on linkage.
export function formatStepId(id: string, allSteps: readonly PlanStep[]): string {
  const idx = allSteps.findIndex((s) => s.id === id);
  return idx >= 0 ? `Step ${idx + 1}` : id;
}

// Derive unique expected participants from stashed workflow selections.
// role → array of "workflowId: slotName" labels. Pure display — this
// does not pre-dispatch, notify, or reserve anyone. The chip row shows
// one chip per role with the full (workflow, slot) list as tooltip.
export function expectedParticipants(plan: Plan): Map<string, string[]> {
  const roles = new Map<string, string[]>();
  const sel = plan.workflowSelections
    || (plan.pendingDispatch as unknown as { workflowSelections?: Plan['workflowSelections'] })?.workflowSelections;
  if (!sel || !sel.length) return roles;
  for (const ws of sel) {
    const wf = ws.workflowId || 'workflow';
    for (const [slot, role] of Object.entries(ws.slotMap || {})) {
      if (!role) continue;
      const arr = roles.get(role) || [];
      arr.push(`${wf}: ${slot}`);
      roles.set(role, arr);
    }
  }
  return roles;
}

// ---- Action wrappers (fire request + confirm where appropriate) ---------

export async function abortPlanAction(planId: string): Promise<void> {
  if (!(await nativeConfirm('Abort this plan? In-flight work is left alone; pending/running steps are marked skipped.'))) return;
  sendPlansRequest({ type: 'abort_plan', planId });
}

// Server handles approve + dispatch-stashed-handoff atomically (see
// handlers/plans.ts approve_plan) so there's no renderer-side race
// between flipping status and firing the handoff.
export function approvePlanAction(planId: string): void {
  sendPlansRequest({ type: 'approve_plan', planId });
}

// Open the New Plan modal in edit mode pre-filled with this plan's
// current goal / assignee / context. Server mutation is fire-and-
// forget; server broadcasts plan_update which re-renders the card.
export async function editDraftAction(plan: Plan): Promise<void> {
  const step = plan.steps[0];
  if (!step) return;
  // Top-level fields are the canonical location; fall back to
  // pendingDispatch for legacy drafts that still nest them.
  const legacyPD = plan.pendingDispatch as unknown as {
    userDescription?: string;
    workflowSelections?: Plan['workflowSelections'];
  } | undefined;
  const mod = await import('../../new-plan');
  mod.openEditModal({
    planId: plan.id,
    goal: plan.goal,
    assignee: step.assignee,
    context: plan.pendingDispatch?.context || '',
    userDescription: plan.userDescription ?? legacyPD?.userDescription,
    workflowSelections: plan.workflowSelections ?? legacyPD?.workflowSelections,
  });
}

export async function deletePlanAction(planId: string, planStatus: PlanStatus): Promise<void> {
  const inFlight = planStatus === 'approved' || planStatus === 'executing';
  const message = inFlight
    ? 'Hide this in-flight plan? Workers keep running — this only hides the card. Toggle "Show deleted" to restore.'
    : 'Hide this plan? The file stays on disk; toggle "Show deleted" to restore.';
  if (!(await nativeConfirm(message))) return;
  sendPlansRequest({ type: 'delete_plan', planId });
}

export function undeletePlanAction(planId: string): void {
  sendPlansRequest({ type: 'undelete_plan', planId });
}

export async function purgePlanAction(planId: string): Promise<void> {
  if (!(await nativeConfirm('Permanently purge this plan? The JSON file is removed — NOT recoverable.'))) return;
  sendPlansRequest({ type: 'purge_deleted_plan', planId });
}

export function markStepDoneAction(planId: string, stepId: string): void {
  sendPlansRequest({ type: 'mark_step_done', planId, stepId });
}

// Anything not currently running (approved/executing) or already
// hidden (deleted). Matches the backend clearFinishedPlans filter.
export async function clearFinishedAction(): Promise<void> {
  const finished = Array.from(get(plansById).values()).filter((p) =>
    p.status !== 'approved' && p.status !== 'executing' && p.status !== 'deleted',
  );
  if (finished.length === 0) {
    alert('Nothing to clear — all plans are either in-flight or already hidden.');
    return;
  }
  const plural = finished.length > 1 ? 's' : '';
  if (!(await nativeConfirm(`Hide ${finished.length} plan${plural}? Files stay on disk; toggle "Show deleted" to restore. In-flight plans are unaffected.`))) return;
  sendPlansRequest({ type: 'clear_finished_plans' });
}

export function toggleShowDeleted(): void {
  showDeleted.update((v) => !v);
}
