/**
 * The per-pane HUD card in a terminal's top-right corner.
 *
 * Replaces the four separately-positioned badges that used to live there (team
 * pill, role pill, zoom button, Launch button), which dodged each other with
 * hardcoded `top` values and still let Launch land on top of the role name.
 *
 * Content comes from two places. The role, team and task line are things the app
 * already knows; branch, uncommitted count, issue key, PR and listening ports
 * are derived in Rust from the pane's working directory (`pane_facts`), so a
 * plain shell or a vim pane resolves the same as an agent one.
 *
 * The card is pointer-transparent apart from its action row — it sits over real
 * terminal output, and clicks belong to the terminal underneath.
 */
import { terminals, availableRoles, type TerminalInstance } from './terminal.js';
import { teamForRole, teamColor } from './teams.js';
import { titleOf } from './mood.js';

export interface PaneFacts {
  project: string;
  issue: string | null;
  branch: string | null;
  dirty: number;
  prNumber: number | null;
  prState: string | null;
  prURL: string | null;
  ports: number[];
}

interface BulletinTask {
  taskId: string;
  worker: string;
  taskSummary: string;
  status: string;
  updatedAt: number;
}

interface PaneTaskSummary {
  task: BulletinTask;
  activeTasks: BulletinTask[];
}

/** How often a visible pane's facts are re-derived.
 *
 *  Every miss here costs three `git` processes for that pane's repo, one of them
 *  a `git status --porcelain` that stats the whole worktree — times the number
 *  of visible panes, forever. At the 4s this first shipped with, a six-pane grid
 *  across six repos held a sustained six processes a second for a card that says
 *  "main, 3 dirty". Nothing on the card moves that fast: a branch switch showing
 *  up within ten seconds is not a worse HUD, it is the same HUD for a fraction of
 *  the machine. `bumpPaneFacts` still refreshes a pane the moment something
 *  actually changes (new cwd, new role, reconnect), so the poll is a backstop,
 *  not the primary path. */
const POLL_MS = 10000;
const TASK_POLL_MS = 5000;

const factsByTerm = new Map<number, PaneFacts>();
const taskSummariesByRole = new Map<string, PaneTaskSummary>();
let taskSnapshotSignature = '';
let tasksInFlight = false;
let visibilityListenerInstalled = false;
/** Panes with a request in the air. Per-pane rather than one global flag: a slow
 *  `gh pr view` on one repo must not stop every other pane from refreshing,
 *  which is the stale-card bug ghostty-hud has. */
const inFlight = new Set<number>();
let pollTimer: ReturnType<typeof setInterval> | null = null;
let taskPollTimer: ReturnType<typeof setInterval> | null = null;

function tauriInvoke(cmd: string, args?: unknown): Promise<any> {
  const invoke = (window as any).__TAURI__?.core?.invoke;
  return invoke ? invoke(cmd, args) : Promise.reject(new Error('Tauri not available'));
}

/** The pane's working directory, shortened for a 216px card.
 *
 * This replaced the terminal title. The title is whatever the running program
 * puts there, which for a shell is the command it is running — "which pane is
 * this?" is not a question `npm` answers, and it churned on every command.
 * The directory is what actually identifies a pane.
 *
 * `inst.shellCwd` is the live one (OSC 7, emitted by macOS's system zshrc and
 * followed through every `cd`); `inst.cwd` is where the PTY was spawned and is
 * the fallback for shells that do not emit it. */
function pwdLine(inst: TerminalInstance): string {
  const raw = inst.shellCwd || inst.cwd || '';
  if (!raw) return '';
  // macOS-only app, so the home prefix is a fixed shape — no need to plumb
  // $HOME through to the renderer just to draw a tilde.
  const tilde = raw.replace(/^\/Users\/[^/]+/, '~');
  const parts = tilde.split('/').filter(Boolean);
  // Keep the last two segments — enough to tell sibling checkouts apart without
  // the leading path eating the width the branch needs.
  if (parts.length <= 2) return tilde;
  const lead = tilde.startsWith('~') ? '~/…/' : '…/';
  return lead + parts.slice(-2).join('/');
}

const STATUS_GLYPHS = ['◐', '◑', '◒', '◓', '✳', '✶', '✻', '✽', '✢', '·', '✓', '⏺', '✱'];

export function stripStatusGlyphs(title: string): string {
  let s = title.trim();
  for (;;) {
    const glyph = STATUS_GLYPHS.find((g) => s.startsWith(g));
    if (!glyph) break;
    s = s.slice(glyph.length).trim();
  }
  return s;
}

function el(tag: string, cls: string, text?: string): HTMLElement {
  const node = document.createElement(tag);
  node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** Build the card shell once per pane. Rows are rewritten in place by
 *  `renderCard`; the action row keeps its listeners across renders. */
export function createPaneCard(inst: TerminalInstance): HTMLElement {
  const card = el('div', 'pane-card');
  card.appendChild(el('div', 'pane-card-head'));
  card.appendChild(el('div', 'pane-card-title'));
  card.appendChild(el('div', 'pane-card-task'));
  const pathRow = el('div', 'pane-card-row pane-card-path');
  pathRow.appendChild(el('span', 'pane-card-path-text'));
  card.appendChild(pathRow);
  card.appendChild(el('div', 'pane-card-rows'));
  return card;
}

/** Repaint one pane's card from whatever is currently known about it. Safe to
 *  call on any change — it is cheap and idempotent. */
export function renderPaneCard(inst: TerminalInstance): void {
  const card = inst.termEl?.querySelector<HTMLElement>('.pane-card');
  if (!card) return;

  // A pane with no role and no repo has nothing worth a card; leaving an empty
  // shell over the terminal would be pure occlusion.
  const facts = factsByTerm.get(inst.id);
  const pwd = pwdLine(inst);
  if (!inst.role && !facts?.branch && !pwd) {
    card.style.display = 'none';
    return;
  }
  card.style.display = '';

  const team = inst.role ? teamForRole(inst.role) : null;
  card.style.setProperty('--pane-card-accent', team ? teamColor(team) : 'transparent');
  card.classList.toggle('has-team', !!team);

  const head = card.querySelector<HTMLElement>('.pane-card-head')!;
  head.replaceChildren();
  head.appendChild(el('span', 'pane-card-role', inst.role || facts?.project || inst.label));
  if (team) head.appendChild(el('span', 'pane-card-team', team.name));

  // The role's own title, if the user set one ("Set title…" in the pane's
  // context menu). Deliberately chosen by a human, so it beats anything derived
  // — but it sits under the role rather than replacing it, because the role name
  // is the address you dispatch to and has to stay visible.
  const titleEl = card.querySelector<HTMLElement>('.pane-card-title')!;
  const roleTitle = titleOf(inst.role);
  titleEl.textContent = roleTitle;
  titleEl.hidden = !roleTitle;
  titleEl.title = roleTitle;

  const assignment = inst.role ? taskSummariesByRole.get(inst.role) : undefined;
  const currentTask = assignment?.task;
  const taskStatusLabel = currentTask?.status === 'running' ? '進行中' : '已派工';
  const taskCount = assignment?.activeTasks.length || 0;
  const taskText = currentTask
    ? taskStatusLabel + '：' + (currentTask.taskSummary || '未命名任務') +
      (taskCount > 1 ? ' +' + (taskCount - 1) : '')
    : '';
  const taskEl = card.querySelector<HTMLElement>('.pane-card-task')!;
  taskEl.textContent = taskText;
  taskEl.hidden = !taskText;
  taskEl.title = assignment?.activeTasks
    .map((task) => (task.status === 'running' ? '進行中：' : '已派工：') + (task.taskSummary || '未命名任務') + ' (' + task.taskId + ')')
    .join('\n') || '';
  taskEl.classList.toggle('task-running', currentTask?.status === 'running');
  taskEl.classList.toggle('task-dispatched', currentTask?.status === 'dispatched');

  const pathText = card.querySelector<HTMLElement>('.pane-card-path-text')!;
  pathText.textContent = pwd;
  pathText.title = inst.shellCwd || inst.cwd || '';
  pathText.parentElement!.hidden = !pwd;
  card.classList.toggle('has-task', !!taskText || !!pwd);

  const rows = card.querySelector<HTMLElement>('.pane-card-rows')!;
  rows.replaceChildren();
  if (!facts) {
    publishCardHeight(inst, card);
    return;
  }

  if (facts.issue) {
    const row = el('div', 'pane-card-row');
    row.appendChild(el('span', 'pane-card-issue', facts.issue));
    rows.appendChild(row);
  }
  if (facts.branch) {
    const row = el('div', 'pane-card-row');
    row.appendChild(el('span', 'pane-card-branch', `⎇ ${facts.branch}`));
    if (facts.dirty > 0) row.appendChild(el('span', 'pane-card-dirty', `+${facts.dirty}`));
    rows.appendChild(row);
  }
  if (facts.prNumber != null) {
    const row = el('div', 'pane-card-row');
    row.appendChild(el('span', 'pane-card-dim', `PR #${facts.prNumber}`));
    const state = el('span', `pane-card-pr ${facts.prState || ''}`, facts.prState || '');
    row.appendChild(state);
    rows.appendChild(row);
  }
  const row = el('div', 'pane-card-row');
  const up = facts.ports.length > 0;
  row.appendChild(el('span', `pane-card-dot ${up ? 'up' : 'down'}`, up ? '●' : '○'));
  row.appendChild(el('span', 'pane-card-dim', up ? `:${facts.ports.join(' :')}` : '本地服務未啟動'));
  rows.appendChild(row);

  publishCardHeight(inst, card);
}

/** The zoom button sits under the card, whose height depends on how many fact
 *  rows resolved — publish it as a custom property rather than letting the CSS
 *  guess an offset, which is exactly what the old badge stack got wrong. */
function publishCardHeight(inst: TerminalInstance, card: HTMLElement): void {
  requestAnimationFrame(() => {
    if (!inst.termEl || !card.isConnected) return;
    const h = card.offsetHeight;
    if (h <= 0) return;
    const next = `${h}px`;
    // Writing the same value back still invalidates style for the subtree, and
    // this runs on every render — which OSC 7 makes once per shell prompt.
    if (inst.termEl.style.getPropertyValue('--pane-card-h') !== next) {
      inst.termEl.style.setProperty('--pane-card-h', next);
    }
  });
}

/** Facts for a pane, for callers that need them outside the card (the PR menu). */
export function paneFactsFor(termId: number): PaneFacts | undefined {
  return factsByTerm.get(termId);
}

async function refresh(inst: TerminalInstance): Promise<void> {
  if (inFlight.has(inst.id)) return;
  // Follow the shell, not the spawn point: `cd`-ing into another repo should
  // move the card's branch and PR with it.
  const cwd = inst.shellCwd || inst.cwd;
  if (!cwd) return;
  inFlight.add(inst.id);
  try {
    const facts = (await tauriInvoke('pane_facts', {
      cwd,
      title: stripStatusGlyphs(inst.paneTitle || '') || null,
    })) as PaneFacts;
    // The pane can be torn down while the command is in the air.
    if (!terminals.has(inst.id)) return;
    factsByTerm.set(inst.id, facts);
    renderPaneCard(inst);
  } catch {
    // No Tauri (browser dev), or the command failed. The card still shows the
    // role and task lines; leaving the last known git rows beats blanking them.
  } finally {
    inFlight.delete(inst.id);
  }
}

/** One Hub snapshot feeds all pane cards. Tasks are matched by worker role and
 *  taskId, so a report message cannot replace an unrelated assignment. */
async function refreshTaskSummaries(): Promise<void> {
  if (tasksInFlight || document.hidden) return;
  tasksInFlight = true;
  try {
    const snapshot = (await tauriInvoke('bulletin_snapshot')) as BulletinTask[];
    const activeTasks = (Array.isArray(snapshot) ? snapshot : [])
      .filter((task) => task.worker && (task.status === 'dispatched' || task.status === 'running'))
      .sort((a, b) => b.updatedAt - a.updatedAt || b.taskId.localeCompare(a.taskId));
    const signature = JSON.stringify(activeTasks.map((task) => [task.taskId, task.worker, task.status, task.taskSummary, task.updatedAt]));
    if (signature === taskSnapshotSignature) return;
    taskSnapshotSignature = signature;

    const grouped = new Map<string, BulletinTask[]>();
    for (const task of activeTasks) {
      const group = grouped.get(task.worker) || [];
      group.push(task);
      grouped.set(task.worker, group);
    }
    taskSummariesByRole.clear();
    for (const [worker, tasks] of grouped) {
      const task = tasks[0];
      if (task) taskSummariesByRole.set(worker, { task, activeTasks: tasks });
    }
    for (const inst of terminals.values()) renderPaneCard(inst);
  } catch {
    // Browser preview or an unavailable Hub snapshot: keep the last known state.
  } finally {
    tasksInFlight = false;
  }
}

/** Refresh the panes the user can actually see. Hidden panes in tab mode would
 *  otherwise each cost a `git status` every few seconds for a card nobody is
 *  looking at. */
function refreshVisible(): void {
  for (const inst of terminals.values()) {
    if (!inst.termEl || inst.termEl.style.display === 'none') continue;
    void refresh(inst);
  }
}

/** Fade a card out while the pointer is over or near it.
 *
 * The card covers terminal output that cannot be reclaimed — the pane has no
 * way to reserve the space — so reaching into that corner is taken as "I want
 * to read what is under this", the same trade ghostty-hud makes. Tracked on the
 * document rather than per-card hover so the card gets out of the way slightly
 * *before* the pointer lands on it.
 */
const NEAR_PADDING = 24;

let pointerX = 0;
let pointerY = 0;
let pointerFrame = 0;

/** Read the pointer position only; all layout work is deferred to one frame.
 *
 * The first version did the whole sweep inside the mousemove handler, and every
 * card it touched cost a `getBoundingClientRect` — a forced layout, once per
 * pane, per event, at pointer frequency. With a screenful of panes that is
 * enough to stop the UI responding at all. */
function trackPointer(e: MouseEvent): void {
  pointerX = e.clientX;
  pointerY = e.clientY;
  if (pointerFrame) return;
  pointerFrame = requestAnimationFrame(() => {
    pointerFrame = 0;
    updatePointerNear();
  });
}

function updatePointerNear(): void {
  for (const inst of terminals.values()) {
    const card = inst.termEl?.querySelector<HTMLElement>('.pane-card');
    // A pane that is not on screen cannot be under the pointer, and asking for
    // its rect would measure a hidden element for nothing.
    if (!card || card.style.display === 'none') continue;
    if (!inst.termEl || inst.termEl.style.display === 'none') continue;
    const r = card.getBoundingClientRect();
    if (r.width === 0) continue;
    const near =
      pointerX >= r.left - NEAR_PADDING &&
      pointerX <= r.right + NEAR_PADDING &&
      pointerY >= r.top - NEAR_PADDING &&
      pointerY <= r.bottom + NEAR_PADDING;
    // toggle() writes unconditionally; comparing first keeps a no-op move from
    // dirtying style on every card.
    if (card.classList.contains('pointer-near') !== near) {
      card.classList.toggle('pointer-near', near);
    }
  }
}

export function startPaneFacts(): void {
  if (pollTimer) return;
  document.addEventListener('mousemove', trackPointer, { passive: true });
  // Keep one lightweight Hub snapshot poll alongside the existing, slower git
  // facts poll. Both pause while the window is hidden.
  if (!visibilityListenerInstalled) {
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        stopPolling();
      } else if (!pollTimer) {
        refreshVisible();
        void refreshTaskSummaries();
        pollTimer = setInterval(refreshVisible, POLL_MS);
        taskPollTimer = setInterval(() => void refreshTaskSummaries(), TASK_POLL_MS);
      }
    });
    visibilityListenerInstalled = true;
  }
  refreshVisible();
  void refreshTaskSummaries();
  pollTimer = setInterval(refreshVisible, POLL_MS);
  taskPollTimer = setInterval(() => void refreshTaskSummaries(), TASK_POLL_MS);
}

function stopPolling(): void {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  if (taskPollTimer) {
    clearInterval(taskPollTimer);
    taskPollTimer = null;
  }
}

/** Force one pane to re-derive now — used when it switches branch-visible state
 *  (a new title, a fresh dispatch) rather than waiting out the poll. */
export function bumpPaneFacts(inst: TerminalInstance): void {
  renderPaneCard(inst);
  void refresh(inst);
}

export function dropPaneFacts(termId: number): void {
  factsByTerm.delete(termId);
  inFlight.delete(termId);
}

/** Role list arrives after connect, so a card built before then has no team
 *  accent and possibly no role name. Re-render every card once it lands. */
export function repaintAllPaneCards(): void {
  void availableRoles;
  for (const inst of terminals.values()) renderPaneCard(inst);
}
