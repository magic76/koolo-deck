// "+ New Plan" modal — human-initiated Jira-style ticket.
//
// Opens from the Plans-tab header button, shows a form with Goal /
// Context / Assignee, submits a single WS `plan_from_user` request that
// the pty-server handles as createPlan + auto-handoff. The server
// responds with `plan_from_user_result` carrying ok / planId / error,
// so the form can surface backend failures (e.g. assignee terminal
// down) inline without touching the sidebar broadcast path.
//
// Peer list comes from the renderer's own `terminals` map — same source
// the gossip-detector and office view use — so the dropdown always
// matches what's actually open in the sidebar.

interface PeerSummary {
  role: string;
  tag?: string;
}

interface PlanFromUserResult {
  type: 'plan_from_user_result';
  requestId?: string;
  ok?: boolean;
  planId?: string;
  stepId?: string;
  error?: string;
}

let pendingRequestId: string | null = null;
let pendingResolve: ((r: PlanFromUserResult) => void) | null = null;

// Module-level mode: null = creating a new draft (default), string = editing
// the pending plan with this id. Edit mode changes the submit path from
// plan_from_user (creates) to edit_plan_draft (mutates). Reset on close so
// the next "+ New Plan" click is a fresh create.
let editingPlanId: string | null = null;

// Available workflow templates, loaded once per modal open. The renderer
// doesn't parse the markdown — it's forwarded verbatim into the Context
// textarea when the user picks one, so they can preview/edit before the
// plan is dispatched. Slots come pre-extracted from main (ipc/workflows.ts
// parses the `## Slots` markdown section); [] = no parseable slots, the
// picker degrades to checkbox-only for that workflow.
interface WorkflowSummary { id: string; path: string; name: string; slots: string[]; }
interface WorkflowApi {
  workflowsList(): Promise<WorkflowSummary[]>;
  workflowsRead(args: { id: string }): Promise<{ ok: true; content: string } | { ok: false; reason: string }>;
}

// Per-workflow slot → peer-role assignment. Keyed by workflow id. Set
// when a workflow is ticked (auto-preselected), cleared when unticked.
// Rebuilt into the Context textarea on any checkbox/dropdown change.
const workflowSlotMaps = new Map<string, Map<string, string>>();
let peersCache: PeerSummary[] = [];

function el<T extends HTMLElement = HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}

function genRequestId(): string {
  return `ui-plan-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

async function loadPeers(): Promise<PeerSummary[]> {
  const mod = await import('./terminal.js');
  const list: PeerSummary[] = [];
  const seen = new Set<string>();
  for (const inst of mod.terminals.values()) {
    const role = inst.role?.trim();
    if (!role || seen.has(role)) continue;
    seen.add(role);
    list.push({ role, tag: (inst as unknown as { tag?: string }).tag });
  }
  list.sort((a, b) => a.role.localeCompare(b.role));
  return list;
}

function formatPeerOption(p: PeerSummary): string {
  return p.tag ? `${p.role} (${p.tag})` : p.role;
}

function fillPeerDropdown(peers: PeerSummary[]): void {
  const sel = el<HTMLSelectElement>('new-plan-assignee');
  const hint = el('new-plan-assignee-hint');
  if (!sel) return;
  sel.innerHTML = '';
  if (!peers.length) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = 'No peers online — spawn a terminal first';
    sel.appendChild(opt);
    sel.disabled = true;
    if (hint) hint.textContent = 'Open a role terminal so they can receive the dispatch.';
    return;
  }
  sel.disabled = false;
  const placeholder = document.createElement('option');
  placeholder.value = '';
  placeholder.textContent = 'Pick a role…';
  placeholder.disabled = true;
  placeholder.selected = true;
  sel.appendChild(placeholder);
  for (const p of peers) {
    const opt = document.createElement('option');
    opt.value = p.role;
    opt.textContent = formatPeerOption(p);
    sel.appendChild(opt);
  }
  if (hint) hint.textContent = `${peers.length} online — pick who handles this ticket.`;
}

async function loadWorkflows(): Promise<WorkflowSummary[]> {
  const api = (window as unknown as { crewDeckAPI?: Partial<WorkflowApi> }).crewDeckAPI;
  if (!api?.workflowsList) return [];
  try {
    return await api.workflowsList();
  } catch {
    return [];
  }
}

// Build the slot dropdown rows for a ticked workflow. Each slot is a
// <select> whose options are online peers + "(not assigned)". Options
// come from peersCache (loaded once at modal open).
function renderSlotRows(workflow: WorkflowSummary, container: HTMLElement): void {
  container.innerHTML = '';
  if (!workflow.slots.length) return;
  const slotMap = workflowSlotMaps.get(workflow.id);
  for (const slot of workflow.slots) {
    const row = document.createElement('div');
    row.className = 'workflow-slot-row';

    const label = document.createElement('label');
    label.className = 'workflow-slot-label';
    label.textContent = slot + ':';

    const sel = document.createElement('select');
    sel.className = 'workflow-slot-select';
    sel.dataset.workflowId = workflow.id;
    sel.dataset.slot = slot;

    const none = document.createElement('option');
    none.value = '';
    none.textContent = '(not assigned)';
    sel.appendChild(none);
    for (const p of peersCache) {
      const opt = document.createElement('option');
      opt.value = p.role;
      opt.textContent = formatPeerOption(p);
      sel.appendChild(opt);
    }

    const current = slotMap?.get(slot) || '';
    sel.value = current;
    if (!current) sel.classList.add('workflow-slot-unassigned');

    row.appendChild(label);
    row.appendChild(sel);
    container.appendChild(row);
  }
}

function fillWorkflowDropdown(workflows: WorkflowSummary[]): void {
  const field = el('new-plan-workflow-field');
  const list = el('new-plan-workflow-list');
  if (!field || !list) return;
  if (workflows.length === 0) {
    field.classList.add('hidden');
    list.innerHTML = '';
    return;
  }
  field.classList.remove('hidden');
  list.innerHTML = '';
  for (const w of workflows) {
    const row = document.createElement('div');
    row.className = 'new-plan-workflow-row';
    row.dataset.workflowId = w.id;

    const header = document.createElement('label');
    header.className = 'new-plan-workflow-header';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.value = w.id;
    cb.dataset.name = w.name;
    const txt = document.createElement('span');
    txt.textContent = w.name;
    header.appendChild(cb);
    header.appendChild(txt);
    row.appendChild(header);

    // Slot rows live under the header, hidden until the checkbox is
    // ticked so the picker isn't a wall of dropdowns when nothing is
    // selected. Slot-less workflows (parser found no `## Slots`) show
    // only the checkbox — picker degrades gracefully.
    const slotsBox = document.createElement('div');
    slotsBox.className = 'workflow-slots hidden';
    row.appendChild(slotsBox);

    list.appendChild(row);
  }
}

// Auto-preselect: if an online peer's role exactly equals the slot
// name, preselect it. Otherwise leave blank. Strict equality only —
// fuzzy matching is intentionally out of scope for v1.
function initSlotMapForWorkflow(w: WorkflowSummary): Map<string, string> {
  const m = new Map<string, string>();
  for (const slot of w.slots) {
    const match = peersCache.find((p) => p.role === slot);
    m.set(slot, match ? match.role : '');
  }
  return m;
}

function findWorkflow(id: string): WorkflowSummary | undefined {
  return loadedWorkflows.find((w) => w.id === id);
}

// The last list returned by workflowsList, kept so slot lookups during
// renders don't need another IPC hop.
let loadedWorkflows: WorkflowSummary[] = [];

// Syncs the picker UI (which workflows ticked, their slot dropdowns)
// with the in-memory `workflowSlotMaps` state. Used to be responsible
// for also writing the assembled workflow text into the Context
// textarea — that's gone now. Context is user-authored description
// only; the workflow text is assembled from state at submit time. See
// `assembleDispatchContext()`.
function onWorkflowChange(): void {
  const list = el('new-plan-workflow-list');
  if (!list) return;
  const rows = Array.from(list.querySelectorAll<HTMLElement>('.new-plan-workflow-row'));
  for (const row of rows) {
    const id = row.dataset.workflowId;
    if (!id) continue;
    const cb = row.querySelector('input[type="checkbox"]') as HTMLInputElement | null;
    const slotsBox = row.querySelector('.workflow-slots') as HTMLElement | null;
    if (!cb || !slotsBox) continue;
    const workflow = findWorkflow(id);
    if (!workflow) continue;
    if (cb.checked) {
      if (!workflowSlotMaps.has(id)) workflowSlotMaps.set(id, initSlotMapForWorkflow(workflow));
      slotsBox.classList.remove('hidden');
      if (slotsBox.childElementCount === 0) renderSlotRows(workflow, slotsBox);
    } else {
      workflowSlotMaps.delete(id);
      slotsBox.classList.add('hidden');
      slotsBox.innerHTML = '';
    }
  }
}

// Build the final dispatch context string that the assignee receives
// on handoff. Combines the user's plan description (from the Context
// textarea) with each ticked workflow's markdown body + slot
// assignments block. Called at submit time; kept pure so edit flow
// can call it the same way.
async function assembleDispatchContext(
  userDescription: string,
  checkedWorkflowIds: string[],
): Promise<string> {
  const api = (window as unknown as { crewDeckAPI?: Partial<WorkflowApi> }).crewDeckAPI;
  if (!api?.workflowsRead) return userDescription;
  const description = userDescription.trim();

  if (checkedWorkflowIds.length === 0) return description;

  const parts = await Promise.all(
    checkedWorkflowIds.map(async (id) => {
      // crewDeckAPI.workflowsRead goes through the ipcRenderer shim which
      // wraps non-object args as { __arg: ... }. Rust's workflows_read
      // expects args: { id: String }, so pass an object with `id` directly.
      const res = await api.workflowsRead!({ id });
      const workflow = findWorkflow(id);
      const name = workflow?.name || id;
      const slotMap = workflowSlotMaps.get(id);
      const assignmentsBlock = buildAssignmentsBlock(workflow, slotMap);
      if (!res.ok) {
        console.warn('[new-plan] workflow read failed:', id, res.reason);
        return `## ${name}\n\n_(failed to load: ${res.reason})_\n${assignmentsBlock}`;
      }
      return `## ${name}\n\n${res.content.trim()}\n${assignmentsBlock}`;
    }),
  );
  const workflowBlock = parts.join('\n---\n\n');
  if (!description) return workflowBlock;
  return `${description}\n\n---\n\n${workflowBlock}`;
}

// Collects the current picker state as structured selections for
// server round-trip. Server stashes these on the plan's
// pendingDispatch so Edit can rebuild the picker UI instead of the
// user seeing the assembled wall of md.
function collectWorkflowSelections(): Array<{ workflowId: string; slotMap: Record<string, string> }> {
  const list = el('new-plan-workflow-list');
  if (!list) return [];
  const checked = Array.from(list.querySelectorAll<HTMLInputElement>('input[type="checkbox"]:checked'));
  return checked.map((cb) => {
    const id = cb.value;
    const slotMap = workflowSlotMaps.get(id);
    const obj: Record<string, string> = {};
    if (slotMap) for (const [k, v] of slotMap) obj[k] = v;
    return { workflowId: id, slotMap: obj };
  });
}

// Append a human-readable slot → peer table so the receiving agent sees
// both the workflow body and the concrete assignments. Empty / slot-less
// workflows produce an empty string (no block emitted).
function buildAssignmentsBlock(workflow: WorkflowSummary | undefined, slotMap: Map<string, string> | undefined): string {
  if (!workflow || !workflow.slots.length) return '';
  const lines = workflow.slots.map((slot) => {
    const peer = slotMap?.get(slot) || '';
    if (!peer) return `- ${slot}: (not assigned — manager should cover)`;
    return `- ${slot}: ${peer}`;
  });
  return `\n## Slot assignments (auto-added by Crew Deck)\n${lines.join('\n')}\n`;
}

// Called when any slot <select> value changes. Updates the in-memory
// map, toggles the unassigned visual, then triggers a full Context
// rebuild.
function onSlotSelectChange(sel: HTMLSelectElement): void {
  const id = sel.dataset.workflowId;
  const slot = sel.dataset.slot;
  if (!id || !slot) return;
  let m = workflowSlotMaps.get(id);
  if (!m) { m = new Map(); workflowSlotMaps.set(id, m); }
  m.set(slot, sel.value);
  sel.classList.toggle('workflow-slot-unassigned', !sel.value);
  // Mapping change doesn't alter the visible Context textarea — the
  // workflow text is assembled at submit time. No re-render needed here.
}

function setModalMode(mode: 'create' | 'edit'): void {
  const title = el('new-plan-title');
  const submitBtn = el('btn-new-plan-submit');
  if (title) title.textContent = mode === 'edit' ? 'Edit draft' : 'New Plan';
  if (submitBtn) submitBtn.textContent = mode === 'edit' ? 'Update draft' : 'Save draft';
}

function openModal(): void {
  editingPlanId = null;
  const modal = el('new-plan-modal');
  if (!modal) return;
  modal.classList.remove('hidden');
  el<HTMLInputElement>('new-plan-goal')?.focus();
  // Clear prior state every open so a previous submission doesn't linger.
  const form = el<HTMLFormElement>('new-plan-form');
  form?.reset();
  const err = el('new-plan-error');
  if (err) { err.classList.add('hidden'); err.textContent = ''; }
  workflowSlotMaps.clear();
  setModalMode('create');
  // Peers first (populates peersCache used by slot-row rendering), then
  // workflows — otherwise the slot dropdowns would race and render with
  // empty peersCache on the first tick.
  void loadPeers().then((peers) => {
    peersCache = peers;
    fillPeerDropdown(peers);
    void loadWorkflows().then((ws) => {
      loadedWorkflows = ws;
      fillWorkflowDropdown(ws);
    });
  });
}

// Open the modal prefilled for editing an existing draft plan. Called by
// plans.ts when the user clicks ✏ Edit on a pending plan. Restores the
// structured picker state (ticked workflows + slot maps) so the user
// sees the same UI they left, rather than a wall-of-md Context.
//
// Migration path: legacy drafts from before userDescription /
// workflowSelections split only have `context`. In that case we load
// the raw context into the textarea (same as v1 edit behaviour) and
// leave the picker unticked. The user can re-tick workflows to get
// back the structured shape.
export async function openEditModal(args: {
  planId: string;
  goal: string;
  assignee: string;
  context: string;
  userDescription?: string;
  workflowSelections?: Array<{ workflowId: string; slotMap: Record<string, string> }>;
}): Promise<void> {
  const modal = el('new-plan-modal');
  if (!modal) return;
  editingPlanId = args.planId;
  modal.classList.remove('hidden');
  const form = el<HTMLFormElement>('new-plan-form');
  form?.reset();
  const err = el('new-plan-error');
  if (err) { err.classList.add('hidden'); err.textContent = ''; }
  workflowSlotMaps.clear();
  setModalMode('edit');

  const goalEl = el<HTMLInputElement>('new-plan-goal');
  const contextEl = el<HTMLTextAreaElement>('new-plan-context');
  if (goalEl) goalEl.value = args.goal;
  // Prefer the user-authored description if saved; fall back to the
  // full context (legacy drafts) so the user at least sees their old
  // text and can clean it up.
  if (contextEl) {
    contextEl.value = args.userDescription != null ? args.userDescription : args.context;
  }

  // Restore workflow selections into in-memory state BEFORE workflows
  // list loads, so the first render of the picker can pre-tick and
  // populate slot dropdowns in one pass.
  if (args.workflowSelections) {
    for (const sel of args.workflowSelections) {
      const m = new Map<string, string>();
      for (const [k, v] of Object.entries(sel.slotMap || {})) m.set(k, v);
      workflowSlotMaps.set(sel.workflowId, m);
    }
  }

  const peers = await loadPeers();
  peersCache = peers;
  fillPeerDropdown(peers);
  const sel = el<HTMLSelectElement>('new-plan-assignee');
  if (sel) {
    // Ensure the current assignee is selectable even if that peer isn't
    // in the live terminals map (closed / renamed). Add a fallback option.
    if (!peers.some((p) => p.role === args.assignee)) {
      const opt = document.createElement('option');
      opt.value = args.assignee;
      opt.textContent = `${args.assignee} (offline)`;
      sel.appendChild(opt);
    }
    sel.value = args.assignee;
  }
  void loadWorkflows().then((ws) => {
    loadedWorkflows = ws;
    fillWorkflowDropdown(ws);
    // Pre-tick the checkboxes + show slot rows for every restored
    // workflow selection. Done AFTER fillWorkflowDropdown since that's
    // what creates the DOM nodes.
    if (args.workflowSelections) {
      for (const selData of args.workflowSelections) {
        const cb = document.querySelector<HTMLInputElement>(
          `#new-plan-workflow-list input[type="checkbox"][value="${selData.workflowId}"]`,
        );
        if (cb) cb.checked = true;
      }
      onWorkflowChange(); // sync slot visibility from the checkbox state
    }
  });

  goalEl?.focus();
}

function closeModal(): void {
  el('new-plan-modal')?.classList.add('hidden');
  pendingRequestId = null;
  pendingResolve = null;
  editingPlanId = null;
}

function showError(message: string): void {
  const err = el('new-plan-error');
  if (!err) return;
  err.textContent = message;
  err.classList.remove('hidden');
}

// Called from terminal.ts WS handler on plan_from_user_result — we route
// the response to the waiting submit() promise via requestId match.
export function deliverPlanFromUserResult(msg: PlanFromUserResult): void {
  if (!pendingRequestId || msg.requestId !== pendingRequestId) return;
  const resolve = pendingResolve;
  pendingRequestId = null;
  pendingResolve = null;
  if (resolve) resolve(msg);
}

async function sendPlanFromUser(payload: {
  goal: string;
  context: string;
  assignee: string;
  userDescription: string;
  workflowSelections: Array<{ workflowId: string; slotMap: Record<string, string> }>;
}): Promise<PlanFromUserResult> {
  const requestId = genRequestId();
  pendingRequestId = requestId;

  const mod = await import('./terminal.js');
  const terminals = mod.terminals;
  let sent = false;
  for (const [, inst] of terminals) {
    const ws = inst.ws;
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify({ type: 'plan_from_user', requestId, ...payload }));
        sent = true;
        break;
      } catch (e) {
        console.warn('[new-plan] ws.send failed:', (e as Error).message);
      }
    }
  }
  if (!sent) {
    pendingRequestId = null;
    return { type: 'plan_from_user_result', ok: false, error: 'no healthy terminal WS — spawn a terminal and retry' };
  }

  return new Promise<PlanFromUserResult>((resolve) => {
    pendingResolve = resolve;
    // Fail-safe timeout: handoff internally does retries + 600ms waits.
    // 15s is generous and still bounded so a crashed backend doesn't
    // leave the Assign button stuck forever.
    setTimeout(() => {
      if (pendingRequestId === requestId) {
        pendingRequestId = null;
        pendingResolve = null;
        resolve({ type: 'plan_from_user_result', ok: false, error: 'backend did not respond within 15s' });
      }
    }, 15_000);
  });
}

async function onSubmit(e: Event): Promise<void> {
  e.preventDefault();
  const goalEl = el<HTMLInputElement>('new-plan-goal');
  const contextEl = el<HTMLTextAreaElement>('new-plan-context');
  const assigneeEl = el<HTMLSelectElement>('new-plan-assignee');
  const submitBtn = el<HTMLButtonElement>('btn-new-plan-submit');
  if (!goalEl || !contextEl || !assigneeEl || !submitBtn) return;

  const goal = goalEl.value.trim();
  const userDescription = contextEl.value.trim();
  const assignee = assigneeEl.value.trim();

  if (!goal) return showError('Goal is required.');
  if (!assignee) return showError('Pick an assignee.');

  // Collect structured picker state for round-trip, and assemble the
  // final dispatch text (description + workflow md + slot assignments).
  // The textarea now holds user-authored description only; workflow
  // content is attached automatically here.
  const workflowSelections = collectWorkflowSelections();
  const context = await assembleDispatchContext(
    userDescription,
    workflowSelections.map((s) => s.workflowId),
  );

  const isEdit = editingPlanId !== null;
  submitBtn.disabled = true;
  submitBtn.textContent = isEdit ? 'Updating…' : 'Saving draft…';

  if (isEdit && editingPlanId) {
    const mod = await import('./terminal.js');
    let sent = false;
    for (const [, inst] of mod.terminals) {
      const ws = inst.ws;
      if (ws && ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify({
            type: 'edit_plan_draft',
            planId: editingPlanId,
            goal,
            context,
            assignee,
            userDescription,
            workflowSelections,
          }));
          sent = true;
          break;
        } catch (e2) {
          console.warn('[new-plan] edit ws.send failed:', (e2 as Error).message);
        }
      }
    }
    submitBtn.disabled = false;
    submitBtn.textContent = 'Update draft';
    if (sent) {
      closeModal();
    } else {
      showError('no healthy terminal WS — spawn a terminal and retry');
    }
    return;
  }

  const result = await sendPlanFromUser({ goal, context, assignee, userDescription, workflowSelections });
  submitBtn.disabled = false;
  submitBtn.textContent = 'Save draft';

  if (result.ok) {
    closeModal();
  } else {
    showError(result.error || 'Unknown failure — check console.');
  }
}

export function initNewPlanModal(): void {
  el('btn-plans-new')?.addEventListener('click', openModal);
  el('btn-new-plan-close')?.addEventListener('click', closeModal);
  el('btn-new-plan-cancel')?.addEventListener('click', closeModal);
  el('new-plan-backdrop')?.addEventListener('click', closeModal);
  // Manage… link next to the Workflows label: close this modal and
  // jump straight to Settings → Workflows. Driven by existing DOM
  // clicks on #btn-settings + the data-pane="workflows" nav button so
  // settings.ts doesn't have to expose a new API.
  el('btn-new-plan-manage-workflows')?.addEventListener('click', () => {
    closeModal();
    el<HTMLButtonElement>('btn-settings')?.click();
    // Wait one frame for Settings to actually render, then click the
    // Workflows nav button to switch panes.
    requestAnimationFrame(() => {
      const navBtn = document.querySelector<HTMLButtonElement>(
        '.settings-nav-btn[data-pane="workflows"]',
      );
      navBtn?.click();
    });
  });
  el<HTMLFormElement>('new-plan-form')?.addEventListener('submit', onSubmit);
  // Delegated change listener covers both the workflow checkboxes and
  // each ticked workflow's slot <select> rows. Rebuilding listeners
  // per-element would churn on every modal open.
  el('new-plan-workflow-list')?.addEventListener('change', (e) => {
    const t = e.target as HTMLElement | null;
    if (!t) return;
    if (t.tagName === 'INPUT') {
      void onWorkflowChange();
      return;
    }
    if (t.tagName === 'SELECT' && (t as HTMLElement).classList.contains('workflow-slot-select')) {
      onSlotSelectChange(t as HTMLSelectElement);
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !el('new-plan-modal')?.classList.contains('hidden')) {
      closeModal();
    }
  });
}
