// Task Timeline panel — renders per-task event cards on top of the data the
// `tasks:list` IPC reconstructs from dispatchMap + messages.jsonl + inbox.
// Four views:
//   - Active / Completed today: task cards
//   - Conversations: replyTo-chained chat threads
//   - Raw log: flat chronological message view
//
// Style mirrors digest.ts: read-only, recompute on open/refresh, no
// persistence, no filter UI on the task side.

type ViewMode = 'activity' | 'conversations' | 'raw';

// Activity feed types — mirror ipc/tasks.ts `tasks:activity` shape.
type ActivityEventKind =
  | 'dispatched-out' | 'dispatched-in'
  | 'reported' | 'report-received'
  | 'progress'
  | 'message-sent' | 'message-received';

interface ActivityEventAPI {
  kind: ActivityEventKind;
  ts: number;
  taskId?: string;
  peer?: string;
  summary?: string;
  status?: 'done' | 'failed';
}

interface RoleActivityFeedAPI {
  role: string;
  lastActivityAt: number;
  totalEvents: number;
  events: ActivityEventAPI[];
}

interface ActivityResultAPI {
  roles: RoleActivityFeedAPI[];
  generatedAt: number;
  windowSinceMs: number;
}

interface TaskEventAPI {
  type: 'dispatched' | 'message' | 'progress' | 'reported';
  ts: number;
  text?: string;
  rawText?: string;
  status?: string;
  reportStatus?: 'done' | 'failed';
  summary?: string;
  artifacts?: string[];
  error?: string;
}

interface TaskCardAPI {
  taskId: string;
  dispatcher: string;
  worker: string;
  summary: string;
  dispatchedAt: number;
  updatedAt: number;
  status: 'active' | 'done' | 'failed' | 'stale';
  attempt: number;
  replied: boolean;
  injected: boolean;
  artifacts?: string[];
  error?: string;
  events: TaskEventAPI[];
}

interface TasksListResult {
  tasks: TaskCardAPI[];
  generatedAt: number;
  counts: { active: number; done: number; failed: number; total: number };
}

interface ConversationMessageAPI {
  id: number;
  from: string;
  to: string;
  content: string;
  rawContent?: string;
  priority?: 'normal' | 'urgent';
  timestamp: number;
  replyTo?: number;
}

interface ConversationThreadAPI {
  rootMsgId: number;
  participants: string[];
  messageCount: number;
  firstTimestamp: number;
  lastTimestamp: number;
  firstContent: string;
  latestContent: string;
  members: ConversationMessageAPI[];
}

interface ConversationsListResultAPI {
  threads: ConversationThreadAPI[];
  generatedAt: number;
  totalMessages: number;
  participants: string[];
}

interface PreloadAPI {
  tasksList?: (args?: { status?: 'active' | 'completed' | 'all'; since?: number; role?: string }) => Promise<TasksListResult | { error: string }>;
  tasksMarkDone?: (taskId: string) => Promise<{ ok: boolean; error?: string }>;
  tasksActivity?: (args?: { sinceMs?: number; roleFilter?: string }) => Promise<ActivityResultAPI | { error: string }>;
  conversationsList?: (args?: { since?: number }) => Promise<ConversationsListResultAPI | { error: string }>;
}

const api: PreloadAPI | undefined = (window as unknown as { crewDeckAPI?: PreloadAPI }).crewDeckAPI;

let currentView: ViewMode = 'activity';
// Per-role expanded state for the Activity view — idle / stale lanes start
// collapsed; users toggle them open.
const expandedRoles = new Set<string>();
// Activity window: default 6h. Settable via the window select.
let activityWindowMs = 6 * 60 * 60 * 1000;
// Cache the last render so the "expand raw" click handlers don't have to
// re-fetch — the tasks list is small enough that a full refresh is what the
// ↻ button is for.
let lastTasks: TaskCardAPI[] = [];
// Per-card expanded state so refresh doesn't collapse everything the user
// just opened. Keyed by taskId.
const expanded = new Set<string>();

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
}

function fmtTime(ms: number): string {
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function statusIcon(s: TaskCardAPI['status']): string {
  if (s === 'done') return '✅';
  if (s === 'failed') return '❌';
  if (s === 'stale') return '⌛';
  return '🟡';  // active
}

function statusLabel(s: TaskCardAPI['status']): string {
  if (s === 'done') return 'done';
  if (s === 'failed') return 'failed';
  if (s === 'stale') return 'stale';
  return 'running';
}

function eventIcon(t: TaskEventAPI['type']): string {
  if (t === 'dispatched') return '📨';
  if (t === 'message') return '💬';
  if (t === 'progress') return '⏳';
  if (t === 'reported') return '🏁';
  return '·';
}

function renderEventBody(e: TaskEventAPI): string {
  if (e.type === 'reported') {
    const icon = e.reportStatus === 'failed' ? '❌' : '✅';
    const parts: string[] = [];
    parts.push(`${icon} ${esc(e.summary || '(no summary)')}`);
    if (e.error) parts.push(`<span class="tasks-err">error: ${esc(e.error)}</span>`);
    if (e.artifacts?.length) {
      parts.push(`<span class="tasks-artifacts">${e.artifacts.map((a) => linkify(a)).join(' · ')}</span>`);
    }
    return parts.join('<br/>');
  }
  if (e.type === 'progress') {
    const lines = (e.status || '').split('\n').filter(Boolean);
    return lines.map((l) => esc(l)).join('<br/>');
  }
  return linkifyText(e.text || '');
}

function linkify(url: string): string {
  return `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(url)}</a>`;
}

// Auto-linkify URL-ish tokens inside a text blob AFTER escaping.
function linkifyText(s: string): string {
  const escaped = esc(s);
  return escaped.replace(/https?:\/\/[^\s<)]+/g, (u) => `<a href="${u}" target="_blank" rel="noopener noreferrer">${u}</a>`);
}

// Stable DOM / expand-state key per card. Can't use card.taskId directly
// because write_to_terminal makes taskId optional — callers that omit it
// end up as `taskId: ''` in dispatchMap, which collided (multiple empty-
// tid cards sharing the same expand slot) AND triggered the `if (!tid)
// return;` guard in the click handler, which was the root cause of the
// Active tab arrows silently doing nothing. `${worker}:${attempt}` is
// the dispatchMap's own key format and is always unique per entry.
function cardKey(card: TaskCardAPI): string {
  return card.taskId || `${card.worker}:${card.attempt}`;
}

function renderCard(card: TaskCardAPI): string {
  const key = cardKey(card);
  const isOpen = expanded.has(key);
  const events = card.events;
  // Collapsed view: summary + single-line pipeline. Expanded: full events.
  const markDoneBtn = (card.status === 'active' || card.status === 'stale')
    ? `<button type="button" class="tasks-card-markdone" data-taskid="${esc(card.taskId)}" title="Mark as done">✓</button>`
    : '';
  const headerLine = `
    <div class="tasks-card-header">
      <span class="tasks-card-icon" title="${statusLabel(card.status)}">${statusIcon(card.status)}</span>
      <span class="tasks-card-summary">${esc(card.summary || '(untitled)')}</span>
      <span class="tasks-card-meta">${esc(card.dispatcher)} → ${esc(card.worker)}</span>
      ${markDoneBtn}
      <button type="button" class="tasks-card-toggle" data-tkey="${esc(key)}" title="${isOpen ? 'Collapse' : 'Expand'}">${isOpen ? '▾' : '▸'}</button>
    </div>
  `;
  const pipeline = events.map((e) => `
    <div class="tasks-event tasks-event-${e.type}">
      <span class="tasks-event-time">${fmtTime(e.ts)}</span>
      <span class="tasks-event-icon">${eventIcon(e.type)}</span>
      <span class="tasks-event-body">${renderEventBody(e)}</span>
    </div>
  `).join('');
  const details = isOpen
    ? `<div class="tasks-card-events">${pipeline}</div>`
    : `
      <div class="tasks-card-pipeline">
        <span class="tasks-pipeline-stage">dispatched ${fmtTime(card.dispatchedAt)}</span>
        ${events.some((e) => e.type === 'progress') ? `<span class="tasks-pipeline-stage tasks-pipeline-progress">progress ${fmtTime(latestOf(events, 'progress'))}</span>` : ''}
        ${events.some((e) => e.type === 'reported') ? `<span class="tasks-pipeline-stage tasks-pipeline-done">completed ${fmtTime(latestOf(events, 'reported'))}</span>` : ''}
        ${card.artifacts?.length ? `<span class="tasks-pipeline-stage tasks-pipeline-artifact">${card.artifacts.map((a) => linkify(a)).join(' · ')}</span>` : ''}
      </div>
    `;
  return `<div class="tasks-card tasks-card-${card.status}${isOpen ? ' tasks-card-open' : ''}">${headerLine}${details}</div>`;
}

function latestOf(events: TaskEventAPI[], type: TaskEventAPI['type']): number {
  let ts = 0;
  for (const e of events) if (e.type === type && e.ts > ts) ts = e.ts;
  return ts;
}

function renderList(tasks: TaskCardAPI[]): string {
  if (tasks.length === 0) {
    return '<div class="tasks-empty">No tasks in this view.</div>';
  }
  return tasks.map(renderCard).join('');
}

// Wires the ▸ / ▾ toggle on every task card inside `body`. Must re-run
// after each re-render because innerHTML replacement detaches the old
// button nodes. Keyed by data-tkey = cardKey(card); this stays unique
// even for dispatches without a caller-provided taskId.
function wireTaskCardToggles(body: HTMLElement): void {
  body.querySelectorAll<HTMLButtonElement>('.tasks-card-toggle[data-tkey]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const key = btn.dataset.tkey || '';
      if (expanded.has(key)) expanded.delete(key);
      else expanded.add(key);
      body.innerHTML = renderList(lastTasks);
      wireTaskCardToggles(body);
    });
  });
  body.querySelectorAll<HTMLButtonElement>('.tasks-card-markdone[data-taskid]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const taskId = btn.dataset.taskid || '';
      if (!taskId || !api?.tasksMarkDone) return;
      btn.disabled = true;
      const r = await api.tasksMarkDone(taskId);
      if (!r?.ok) {
        btn.disabled = false;
        console.warn('[tasks] markDone failed:', r?.error);
        return;
      }
      // Re-fetch so the card flips to the Completed tab (or disappears from Active).
      void loadAndRender();
    });
  });
}

// ---- Conversation rendering ----------------------------------------

// Per-thread expand state — keyed by rootMsgId.
const expandedThreads = new Set<number>();

function fmtDate(ms: number): string {
  const d = new Date(ms);
  const today = new Date();
  const isToday = d.toDateString() === today.toDateString();
  if (isToday) return fmtTime(ms);
  return `${d.getMonth() + 1}/${d.getDate()} ${fmtTime(ms)}`;
}

function renderConvMessage(m: ConversationMessageAPI, indent = 0): string {
  const pad = indent > 0 ? `style="margin-left:${Math.min(indent, 3) * 14}px"` : '';
  return `
    <div class="conv-msg" ${pad}>
      <span class="conv-msg-from">${esc(m.from)}</span>
      <span class="conv-msg-arrow">→</span>
      <span class="conv-msg-to">${esc(m.to)}</span>
      <span class="conv-msg-time">${fmtDate(m.timestamp)}</span>
      <div class="conv-msg-body">${linkifyText(m.content)}</div>
    </div>`;
}

function renderThread(t: ConversationThreadAPI): string {
  const isOpen = expandedThreads.has(t.rootMsgId);
  const participants = t.participants.join(' · ');
  const duration = t.lastTimestamp > t.firstTimestamp
    ? Math.round((t.lastTimestamp - t.firstTimestamp) / 60000) + 'm span'
    : '';
  const header = `
    <div class="conv-thread-header">
      <span class="conv-thread-participants">${esc(participants)}</span>
      <span class="conv-thread-count">${t.messageCount} msg${t.messageCount > 1 ? 's' : ''}</span>
      ${duration ? `<span class="conv-thread-dur">${esc(duration)}</span>` : ''}
      <span class="conv-thread-time">${fmtDate(t.lastTimestamp)}</span>
      <button class="tasks-card-toggle" data-cid="${t.rootMsgId}">${isOpen ? '▾' : '▸'}</button>
    </div>`;
  const preview = !isOpen ? `<div class="conv-thread-preview">${esc(t.latestContent)}</div>` : '';

  // Build indent map: each message's depth from root.
  const depthByMsgId = new Map<number, number>();
  for (const m of t.members) {
    if (m.replyTo == null || !depthByMsgId.has(m.replyTo)) {
      depthByMsgId.set(m.id, 0);
    } else {
      depthByMsgId.set(m.id, (depthByMsgId.get(m.replyTo) ?? 0) + 1);
    }
  }
  const body = isOpen ? t.members.map((m) =>
    renderConvMessage(m, depthByMsgId.get(m.id) ?? 0)
  ).join('') : '';

  return `<div class="conv-thread">${header}${preview}${body ? `<div class="conv-thread-body">${body}</div>` : ''}</div>`;
}

function renderThreadList(threads: ConversationThreadAPI[]): string {
  if (threads.length === 0) return '<div class="tasks-empty">No conversations in this range.</div>';
  return threads.map(renderThread).join('');
}

// ---- Raw log (inline — flat chronological messages) ----

async function renderRawLog(body: HTMLElement, summary: HTMLElement | null): Promise<void> {
  if (!api?.conversationsList) {
    body.innerHTML = '<div class="tasks-error">conversations:list IPC not available.</div>';
    return;
  }
  // Reuse the conversations IPC's window (last 7 d by default) and
  // flatten its threads into one chronological list. Avoids a second
  // read of messages.jsonl and keeps the Raw-log view consistent with
  // what the Conversations tab is showing.
  const r = await api.conversationsList({ since: Date.now() - 7 * 24 * 60 * 60 * 1000 });
  if ('error' in r) {
    body.innerHTML = `<div class="tasks-error">Failed: ${esc((r as { error: string }).error)}</div>`;
    return;
  }
  const all: ConversationMessageAPI[] = [];
  for (const t of r.threads) for (const m of t.members) all.push(m);
  all.sort((a, b) => a.timestamp - b.timestamp);

  if (summary) summary.textContent = `${all.length} messages · last 7 days`;
  if (all.length === 0) {
    body.innerHTML = '<div class="tasks-empty">No messages in the last 7 days.</div>';
    return;
  }
  body.innerHTML = `<div class="conv-thread-body">${all.map((m) => renderConvMessage(m, 0)).join('')}</div>`;
}

// ---- loadAndRender -------------------------------------------------

// ---------- Activity view helpers ----------

const ACTIVITY_INITIAL = 5;   // events shown per role before "show all"
const STREAK_MIN = 3;         // collapse N+ same-kind consecutive events

function activityIcon(k: ActivityEventKind): string {
  switch (k) {
    case 'dispatched-out':   return '→';
    case 'dispatched-in':    return '←';
    case 'reported':         return '✓';
    case 'report-received':  return '◈';
    case 'progress':         return '…';
    case 'message-sent':     return '»';
    case 'message-received': return '«';
  }
}

function activityLabel(k: ActivityEventKind): string {
  switch (k) {
    case 'dispatched-out':   return 'dispatched';
    case 'dispatched-in':    return 'received task';
    case 'reported':         return 'reported';
    case 'report-received':  return 'completion';
    case 'progress':         return 'progress';
    case 'message-sent':     return 'sent';
    case 'message-received': return 'msg from';
  }
}

// Collapse runs of same-kind events into a single summary row when the run
// length is >= STREAK_MIN. Returns an array of either ActivityEventAPI or a
// synthetic StreakGroup. Caller renders both shapes inline.
type StreakGroup = { streak: true; kind: ActivityEventKind; count: number; fromTs: number; toTs: number; peers: Set<string> };
function collapseStreaks(events: ActivityEventAPI[]): Array<ActivityEventAPI | StreakGroup> {
  const out: Array<ActivityEventAPI | StreakGroup> = [];
  let i = 0;
  while (i < events.length) {
    const run: ActivityEventAPI[] = [events[i]];
    let j = i + 1;
    while (j < events.length && events[j].kind === events[i].kind) { run.push(events[j]); j++; }
    if (run.length >= STREAK_MIN) {
      out.push({
        streak: true,
        kind: run[0].kind,
        count: run.length,
        fromTs: run[run.length - 1].ts,
        toTs: run[0].ts,
        peers: new Set(run.map((r) => r.peer).filter(Boolean) as string[]),
      });
    } else {
      for (const r of run) out.push(r);
    }
    i = j;
  }
  return out;
}

function renderActivityEvent(e: ActivityEventAPI): string {
  const icon = activityIcon(e.kind);
  const label = activityLabel(e.kind);
  const peer = e.peer ? ` <b>${esc(e.peer)}</b>` : '';
  const status = e.status ? ` <span class="task-ev-status task-ev-${e.status}">${e.status}</span>` : '';
  const summary = e.summary ? ` <span class="task-ev-summary">${esc(e.summary.slice(0, 120))}</span>` : '';
  return `
    <div class="task-ev task-ev-${e.kind}" title="${fmtTime(e.ts)}">
      <span class="task-ev-icon">${icon}</span>
      <span class="task-ev-label">${label}</span>${peer}${status}${summary}
      <span class="task-ev-ts">${fmtTime(e.ts)}</span>
    </div>`;
}

function renderStreak(g: StreakGroup): string {
  const peers = Array.from(g.peers).slice(0, 3).join(', ');
  return `
    <div class="task-ev task-ev-streak task-ev-${g.kind}" title="${fmtTime(g.fromTs)} → ${fmtTime(g.toTs)}">
      <span class="task-ev-icon">${activityIcon(g.kind)}</span>
      <span class="task-ev-label">${g.count}× ${activityLabel(g.kind)}${peers ? ` (${esc(peers)}${g.peers.size > 3 ? '…' : ''})` : ''}</span>
      <span class="task-ev-ts">${fmtTime(g.toTs)}</span>
    </div>`;
}

function renderActivityFeed(feeds: RoleActivityFeedAPI[], windowSinceMs: number): string {
  const now = Date.now();
  if (feeds.length === 0) return '<div class="tasks-empty">No roles configured yet.</div>';
  const parts: string[] = [];
  for (const f of feeds) {
    const hasInWindow = f.events.length > 0;
    const forceExpanded = expandedRoles.has(f.role);
    const open = hasInWindow || forceExpanded;
    const lastAgo = f.lastActivityAt ? fmtTime(f.lastActivityAt) : 'never';
    const title = f.lastActivityAt && f.lastActivityAt >= windowSinceMs
      ? `active ${lastAgo}`
      : `idle — last ${lastAgo}`;
    const badge = hasInWindow
      ? `<span class="task-role-badge active">${f.events.length}</span>`
      : '<span class="task-role-badge idle">—</span>';

    let body = '';
    if (hasInWindow) {
      const visibleCount = forceExpanded ? f.events.length : Math.min(f.events.length, ACTIVITY_INITIAL);
      const shown = f.events.slice(0, visibleCount);
      const collapsed = collapseStreaks(shown);
      body = collapsed.map((c) => 'streak' in c ? renderStreak(c) : renderActivityEvent(c)).join('');
      if (f.events.length > visibleCount) {
        body += `<button class="task-role-more" data-role="${esc(f.role)}">show all ${f.events.length}</button>`;
      }
    } else {
      body = `<div class="task-role-empty">No activity in the last ${Math.round((now - windowSinceMs) / 3_600_000)}h.</div>`;
    }

    parts.push(`
      <details class="task-role-card" ${open ? 'open' : ''} data-role="${esc(f.role)}">
        <summary>
          ${badge}
          <span class="task-role-name">${esc(f.role)}</span>
          <span class="task-role-meta">${title}</span>
        </summary>
        <div class="task-role-body">${body}</div>
      </details>`);
  }
  return parts.join('');
}

function wireActivityHandlers(body: HTMLElement): void {
  body.querySelectorAll<HTMLDetailsElement>('.task-role-card').forEach((d) => {
    d.addEventListener('toggle', () => {
      const role = d.dataset.role || '';
      if (d.open) expandedRoles.add(role);
      else expandedRoles.delete(role);
    });
  });
  body.querySelectorAll<HTMLButtonElement>('.task-role-more').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const role = btn.dataset.role || '';
      expandedRoles.add(role);
      loadAndRender();
    });
  });
}

async function loadAndRender() {
  const body = document.getElementById('tasks-body');
  const summary = document.getElementById('tasks-summary');
  if (!body) return;

  body.innerHTML = '<div class="tasks-loading">Loading…</div>';

  if (currentView === 'activity') {
    if (!api?.tasksActivity) {
      body.innerHTML = (window as any).__crewDeckBrowserTest
        ? '<div class="tasks-empty" role="status">Activity is not supported in browser verification mode. Use Messages to inspect the live event log.</div>'
        : '<div class="tasks-error">tasks:activity IPC not available.</div>';
      return;
    }
    try {
      const r = await api.tasksActivity({ sinceMs: Date.now() - activityWindowMs });
      if ('error' in r) {
        body.innerHTML = `<div class="tasks-error">Failed: ${esc(r.error)}</div>`;
        return;
      }
      const active = r.roles.filter((f) => f.events.length > 0);
      const idle   = r.roles.filter((f) => f.events.length === 0);
      if (summary) {
        const total = r.roles.reduce((n, f) => n + f.events.length, 0);
        summary.textContent = `${active.length} active · ${idle.length} idle · ${total} events`;
      }
      body.innerHTML = renderActivityFeed([...active, ...idle], r.windowSinceMs);
      wireActivityHandlers(body);
      return;
    } catch (e) {
      body.innerHTML = `<div class="tasks-error">Exception: ${esc(String(e))}</div>`;
      return;
    }
  }

  if (currentView === 'raw') {
    await renderRawLog(body, summary);
    return;
  }

  if (currentView === 'conversations') {
    if (!api?.conversationsList) {
      body.innerHTML = '<div class="tasks-error">conversations:list IPC not available.</div>';
      return;
    }
    const rangeSel = document.getElementById('tasks-conv-range') as HTMLSelectElement | null;
    const participantSel = document.getElementById('tasks-conv-participant') as HTMLSelectElement | null;
    const rangeVal = rangeSel?.value || '7d';
    const participantFilter = participantSel?.value || '';

    const now = Date.now();
    const sinceMs = rangeVal === 'today'
      ? new Date().setHours(0, 0, 0, 0)
      : rangeVal === 'all'
        ? 0
        : now - 7 * 24 * 60 * 60 * 1000;

    const r = await api.conversationsList({ since: sinceMs });
    if ('error' in r) {
      body.innerHTML = `<div class="tasks-error">Failed: ${esc((r as { error: string }).error)}</div>`;
      return;
    }

    // Populate participant dropdown (idempotent).
    if (participantSel) {
      const current = participantSel.value;
      while (participantSel.options.length > 1) participantSel.remove(1);
      for (const p of r.participants) {
        const opt = document.createElement('option');
        opt.value = p; opt.textContent = p;
        participantSel.appendChild(opt);
      }
      participantSel.value = current;
    }

    const threads = participantFilter
      ? r.threads.filter((t) => t.participants.includes(participantFilter))
      : r.threads;

    if (summary) summary.textContent = `${threads.length} thread${threads.length !== 1 ? 's' : ''} · ${r.totalMessages} msgs`;
    body.innerHTML = renderThreadList(threads);

    // Wire expand/collapse per thread.
    body.querySelectorAll<HTMLButtonElement>('[data-cid]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const cid = parseInt(btn.dataset.cid || '', 10);
        if (!cid) return;
        if (expandedThreads.has(cid)) expandedThreads.delete(cid);
        else expandedThreads.add(cid);
        loadAndRender();
      });
    });
    return;
  }

  // No other view modes — Active/Completed tabs were removed in favour of Activity.
}

export function initTasks() {
  // Activity is now a Crew-panel tab. Pinned to the 'activity' view —
  // Conversations / Raw log were duplicates of the Messages tab
  // (post-filter-B msglog) and were removed in the Crew migration.
  // Dead code for those view modes stays in this module for a release
  // cycle in case we need to bring them back; they're just unreachable
  // without the sub-tab UI.
  currentView = 'activity';

  document.getElementById('btn-tasks-refresh')?.addEventListener('click', loadAndRender);

  document.getElementById('tasks-activity-window')?.addEventListener('change', (e) => {
    const v = (e.target as HTMLSelectElement).value;
    const map: Record<string, number> = {
      '1h': 60 * 60 * 1000,
      '6h': 6 * 60 * 60 * 1000,
      '24h': 24 * 60 * 60 * 1000,
      'all': 7 * 24 * 60 * 60 * 1000,
    };
    activityWindowMs = map[v] ?? 6 * 60 * 60 * 1000;
    loadAndRender();
  });

  // Load when the user switches TO the Activity tab. The feed is
  // IPC-driven and not cheap, so we avoid loading it on boot if the
  // user is on Messages or Topic Board — it refreshes on activation instead.
  window.addEventListener('crew-tab-change', (e: Event) => {
    const tab = (e as CustomEvent).detail?.tab;
    if (tab === 'tasks') loadAndRender();
  });

  // If Activity happens to be the default tab on boot (e.g. user had
  // last-session state set to 'tasks'), trigger an initial load.
  // Deferred by a tick so crew.ts has settled state.
  setTimeout(() => {
    const pane = document.getElementById('crew-tasks-pane');
    if (pane && !pane.classList.contains('hidden')) loadAndRender();
  }, 0);
}
