// Terminal island — find-bar state + the agent_update WS subscriber.
//
// find-bar: openFindBar / closeFindBar / runFindBarSearch drive the
// overlay floating inside the active terminal's host div.
//
// agent_update: self-registers a subscribeWs handler that mutates
// per-terminal fields in-place (still plain JS for now), bumps the
// sidebar tick to refresh affected cards, and fires travel / message
// / completion animations + office broadcast events. Logic lifted
// 1:1 from terminal.ts's legacy branch.

import { writable, get } from 'svelte/store';
import { subscribe as subscribeWs } from '../../stores/ws';
import { bumpTerminals } from '../../stores/terminals';
import { pendingPermissions, type PendingPermission } from '../../stores/pending-permissions';
import { sendUserPropose } from '../consensus/store';
import { spawnConfetti, drawDispatchFlow } from '../../ux-effects';

// ---- Find-in-scrollback state --------------------------------------------
//
// Cmd+F from sidepanel.ts calls `openFindBar()` below. `closeFindBar()`
// closes. State is surfaced as stores so FindBar.svelte binds to them;
// the imperative guts (calling SearchAddon, re-parenting the bar into
// the active terminal's host div) stay here because they touch xterm
// internals that live imperatively per addendum §Stays imperative.

export const findBarOpen = writable<boolean>(false);
export const findBarQuery = writable<string>('');
export const findBarStatus = writable<string>('');       // empty or 'no match'
export const findBarStatusNoMatch = writable<boolean>(false);

/**
 * Open the find bar, re-parenting the mount div to the currently-
 * active terminal's host element so the overlay floats inside the
 * terminal rather than at the panel root. Matches the vanilla
 * behaviour exactly — we're just driving it from store state.
 *
 * Safe to call at any time; the component handles its own focus.
 */
export async function openFindBar(): Promise<void> {
  const mount = document.getElementById('term-find-bar-mount');
  if (!mount) {
    // Svelte island isn't mounted yet (or build is stale) — no-op;
    // the vanilla fallback covers this case during the prep phase.
    return;
  }
  // Lazy import to avoid pulling terminal.ts into the store's eager
  // dependency graph and creating a cycle.
  const mod = await import('../../terminal.js');
  const target = mod.getActiveTerminal()?.termEl ?? mod.terminalContainer;
  if (target && mount.parentElement !== target) target.appendChild(mount);
  findBarOpen.set(true);
}

/**
 * Close the find bar + clear decorations on the active terminal's
 * SearchAddon, then move focus back to the terminal.
 */
export async function closeFindBar(): Promise<void> {
  findBarOpen.set(false);
  findBarQuery.set('');
  findBarStatus.set('');
  findBarStatusNoMatch.set(false);
  const mod = await import('../../terminal.js');
  const inst = mod.getActiveTerminal();
  try { inst?.searchAddon?.clearDecorations(); } catch { /* addon may be stale */ }
  inst?.term?.focus();
}

// ---- Propose-topic bar (active-terminal `＋ 議題` flow) -----------------
//
// Mirrors the find-bar reparenting pattern: openProposeBar() re-parents
// #term-propose-mount into the active terminal's host div so the bar
// floats inside the terminal. submitProposeTopic() reads the active
// terminal's role as ownerRole and calls sendUserPropose over the
// consensus WS path. The server creates a userProposed decision with
// empty options and notifies the owner terminal; the existing
// topic-board-update listener in crew.ts auto-opens the Topic Board.

export const proposeBarOpen = writable<boolean>(false);
export const proposeBarQuery = writable<string>('');

export async function openProposeBar(): Promise<void> {
  const mount = document.getElementById('term-propose-mount');
  if (!mount) return;
  const mod = await import('../../terminal.js');
  const target = mod.getActiveTerminal()?.termEl ?? mod.terminalContainer;
  if (target && mount.parentElement !== target) target.appendChild(mount);
  proposeBarQuery.set('');
  proposeBarOpen.set(true);
}

export async function closeProposeBar(): Promise<void> {
  proposeBarOpen.set(false);
  proposeBarQuery.set('');
  const mod = await import('../../terminal.js');
  mod.getActiveTerminal()?.term?.focus();
}

export async function submitProposeTopic(): Promise<void> {
  const query = get(proposeBarQuery).trim();
  if (!query) return;
  const mod = await import('../../terminal.js');
  const inst = mod.getActiveTerminal();
  const ownerRole = inst?.role || '';
  if (!ownerRole) return;
  sendUserPropose(query, ownerRole);
  window.dispatchEvent(new CustomEvent('topic-board-update'));
  await closeProposeBar();
}

/**
 * Run a search on the active terminal's SearchAddon. Direction matches
 * the vanilla API — 'next' = findNext, 'prev' = findPrevious. Updates
 * the status stores; caller (component) renders them.
 */
export async function runFindBarSearch(direction: 'next' | 'prev'): Promise<void> {
  const query = get(findBarQuery);
  if (!query) return;
  const mod = await import('../../terminal.js');
  const inst = mod.getActiveTerminal();
  if (!inst?.searchAddon) return;
  // Decoration colours preserved from terminal-badges.ts for visual
  // parity — amber match / orange active.
  const opts = {
    caseSensitive: false,
    wholeWord: false,
    regex: false,
    decorations: {
      matchBackground: '#ffd54f',
      matchOverviewRuler: '#ffd54f',
      activeMatchBackground: '#ff9800',
      activeMatchColorOverviewRuler: '#ff9800',
    },
  };
  const found = direction === 'next'
    ? inst.searchAddon.findNext(query, opts)
    : inst.searchAddon.findPrevious(query, opts);
  findBarStatus.set(found ? '' : 'no match');
  findBarStatusNoMatch.set(!found);
}

// ---- agent_update WS ingestion (s10 phase 2) -----------------------------
//
// pty-server pushes agent_update on every PTY chunk (lastActivityAt), on
// detected dispatches (write_to_terminal / send_message(expectCompletion)),
// on Claude-CLI context percent parses, and on completion-marker finds.
// Each frame is fanned out to every extensionClient, so a single match
// by sessionId || role resolves to one terminal at most.
//
// This subscriber mutates the matched terminal's fields in-place
// (TerminalInstance is still plain JS), then bumps the sidebar tick so
// AgentCard re-reads the latest values. The `onlyActivity` fast-path
// from the vanilla handler is preserved — lastActivityAt-only updates
// skip the bump entirely because AgentCard doesn't depend on that
// field for any visible output (the periodic setInterval in
// terminal.ts already updates status dots from lastActivityAt without
// touching the sidebar tree).
//
// Animation + office broadcast fire AFTER the tick bump so the card
// position is stable when the travel / message / completion effects
// launch.
//
// terminal.ts is imported eagerly (no cycle — terminal.ts doesn't
// import anything from islands/).

interface AgentUpdateMsg {
  type: 'agent_update';
  sessionId?: string;
  role?: string;
  lastActivityAt?: number;
  dispatched?: string;
  dispatchedFrom?: string;
  completed?: string;
  contextPercent?: number | null;
  lastStopAt?: number;
  hasCrewStatusline?: boolean;
  transcriptSizeBytes?: number;
  claudeTranscriptPath?: string;
  codexRolloutPath?: string | null;
  codexSessionId?: string | null;
  openCodeSessionId?: string | null;
  activeSubagents?: Array<{ id: string; description: string; startedAt: number | null }>;
  isMessage?: boolean;
  incomingPriority?: 'normal' | 'urgent';
}

// Lazy require-on-first-message to avoid the import cycle trap that
// FindBar's openFindBar hit — terminal.ts holds a Map of TerminalInstance
// plus the animation helpers, and we only need a reference at message
// time, not at module-evaluation time. Cached after first resolve.
let _term: typeof import('../../terminal') | null = null;
let _agentState: typeof import('../../terminal-agent-state') | null = null;
async function ensureDeps(): Promise<void> {
  if (!_term) _term = await import('../../terminal');
  if (!_agentState) _agentState = await import('../../terminal-agent-state');
}

// Exact source lookup from the vanilla handler. Keep in-module so the
// subscriber doesn't need to re-import terminal.ts's private helper.
function findDispatchSource(activeTermId: number, targetTermId: number): number | null {
  return activeTermId && activeTermId !== targetTermId ? activeTermId : null;
}

subscribeWs('agent_update', (raw) => {
  const msg = raw as unknown as AgentUpdateMsg;
  // Schedule async to keep the dispatcher's synchronous fan-out fast.
  // Single-frame delay is imperceptible for activity updates (they're
  // already throttled server-side to ~1/s per terminal).
  void (async () => {
    await ensureDeps();
    const term = _term!;
    const agentState = _agentState!;

    for (const t of term.terminals.values()) {
      if (t.sessionId !== msg.sessionId && !(msg.role && t.role === msg.role)) continue;

      // Pure activity update: no state-visible-in-card change, so skip
      // the tick bump. The periodic setInterval in terminal.ts updates
      // status dots without re-rendering the tree.
      const onlyActivity =
        !!msg.lastActivityAt &&
        !msg.dispatched &&
        !msg.completed &&
        msg.contextPercent === undefined &&
        msg.hasCrewStatusline === undefined;

      // contextPercent is the reliable "Claude/Codex CLI is live"
      // signal — lastActivityAt fires on any PTY chunk including the
      // shell's boot prompt, so using it here would hide the Launch
      // button before the user could see it.
      if (typeof msg.contextPercent === 'number') {
        t.hasLaunchedCli = true;
        term.refreshLaunchButton(t);
      }
      if (msg.lastActivityAt) t.lastActivityAt = msg.lastActivityAt;
      if (msg.lastStopAt) t.lastStopAt = msg.lastStopAt;
      if (msg.dispatched) {
        t.lastTask = msg.dispatched;
        t.taskStartedAt = Date.now();
        t.taskEndedAt = 0;
      }
      if (typeof msg.contextPercent === 'number') t.contextPercent = msg.contextPercent;
      else if (msg.contextPercent === null) t.contextPercent = null;
      if (typeof msg.hasCrewStatusline === 'boolean') t.hasCrewStatusline = msg.hasCrewStatusline;
      if (typeof msg.transcriptSizeBytes === 'number') t.transcriptSizeBytes = msg.transcriptSizeBytes;
      if (typeof msg.codexSessionId === 'string' && msg.codexSessionId) {
        t.codexSessionId = msg.codexSessionId;
        if (t.role) term.saveRoleCodexSession(t.role, msg.codexSessionId);
      }
      else if (msg.codexSessionId === null) t.codexSessionId = undefined;
      if (typeof msg.claudeSessionId === 'string' && msg.claudeSessionId) {
        if (t.claudeSessionId !== msg.claudeSessionId) {
          t.claudeSessionId = msg.claudeSessionId;
          if (t.role) term.saveRoleClaudeSession(t.role, msg.claudeSessionId);
        }
      }
      else if (msg.claudeSessionId === null) t.claudeSessionId = undefined;
      if (typeof msg.openCodeSessionId === 'string' && msg.openCodeSessionId) {
        t.openCodeSessionId = msg.openCodeSessionId;
        // Persist per-role so a respawn (app restart / close+reopen) can
        // auto-resume the same opencode session, mirroring roleClaudeSessions.
        if (t.role) term.saveRoleOpencodeSession(t.role, msg.openCodeSessionId);
      }
      else if (msg.openCodeSessionId === null) {
        t.openCodeSessionId = undefined;
        // Clear persisted session so next launch starts fresh (no -s resume).
        if (t.role) term.clearRoleOpencodeSession(t.role);
      }
      if (typeof msg.codexRolloutPath === 'string' && msg.codexRolloutPath) t.codexRolloutPath = msg.codexRolloutPath;
      else if (msg.codexRolloutPath === null) t.codexRolloutPath = undefined;
      if (msg.activeSubagents) t.activeSubagents = msg.activeSubagents;
      if (typeof msg.claudeTranscriptPath === 'string' && msg.claudeTranscriptPath) {
        const m = msg.claudeTranscriptPath.match(/([^/]+)\.jsonl$/);
        if (m && t.claudeSessionId !== m[1]) {
          t.claudeSessionId = m[1];
          console.log(`[image-hover] bound role='${t.role}' claudeSessionId=${m[1]}`);
          if (t.role) term.saveRoleClaudeSession(t.role, m[1]);
        }
      }
      if (msg.completed) {
        // Treat completed as end-of-task only if an active task was
        // in flight — avoids false "task ended" flashes when a
        // manager echoes the marker while instructing a worker.
        const hadActiveTask = t.taskStartedAt > t.taskEndedAt;
        if (hadActiveTask) {
          t.taskEndedAt = Date.now();
          t.completedMarker = msg.completed;
          setTimeout(() => {
            t.completedMarker = '';
            bumpTerminals();
          }, 10_000);
        }
      }
      if (!onlyActivity) bumpTerminals();

      // Dispatch animations (fire AFTER paint settles).
      if (msg.dispatched) {
        let sourceId: number | null = null;
        if (msg.dispatchedFrom) {
          for (const srcT of term.terminals.values()) {
            if (srcT.role === msg.dispatchedFrom) { sourceId = srcT.id; break; }
          }
          // No fallback when dispatchedFrom is set but unresolvable —
          // target still bounces via fireDispatchAnimation below.
        } else {
          sourceId = findDispatchSource(term.activeTermId, t.id);
        }
        const isMessage = !!msg.isMessage;
        const urgent = msg.incomingPriority === 'urgent';
        requestAnimationFrame(() =>
          requestAnimationFrame(() => {
            if (isMessage) {
              const summary = typeof msg.dispatched === 'string' ? msg.dispatched : '';
              if (sourceId !== null) agentState.fireMessageAnimation(sourceId, t.id, urgent, summary);
              agentState.fireDispatchAnimation(t.id);
            } else {
              if (sourceId !== null) agentState.fireTravelAnimation(sourceId, t.id);
              agentState.fireDispatchAnimation(t.id);
            }
            // UX7: animated SVG flow line from dispatcher → worker.
            // Resolves the source role from dispatchedFrom (preferred)
            // or the active terminal when dispatchedFrom is absent.
            let flowFromRole = msg.dispatchedFrom || '';
            if (!flowFromRole && sourceId !== null) {
              const srcT = term.terminals.get(sourceId);
              if (srcT) flowFromRole = srcT.role || '';
            }
            if (flowFromRole && t.role) drawDispatchFlow(flowFromRole, t.role);
            // office.ts picks different animations: walk for dispatch,
            // fly for message. Only fires when the office panel is open.
            window.dispatchEvent(
              new CustomEvent('agent-dispatch', {
                detail: {
                  sourceId,
                  targetId: t.id,
                  isMessage,
                  urgent,
                  summary: msg.dispatched || '',
                },
              }),
            );
          }),
        );
      }

      // Completion sparkle + worker→manager report-back broadcast.
      // Gated on the same hadActiveTask check above (t.taskEndedAt
      // was just set within the last ~0ms if it flipped).
      if (msg.completed && t.taskEndedAt > 0 && Date.now() - t.taskEndedAt < 500) {
        requestAnimationFrame(() =>
          requestAnimationFrame(() => agentState.fireCompletionAnimation(t.id)),
        );
        const managerId = findDispatchSource(term.activeTermId, t.id);
        window.dispatchEvent(
          new CustomEvent('agent-complete', {
            detail: { completedId: t.id, managerId },
          }),
        );
      }

      return; // first match wins — there's at most one binding per sessionId
    }
  })();
});

// ---- permission_update + permission_decide_result WS ingestion -------
//
// pty-server broadcasts `permission_update` (full snapshot replacement)
// to all extensionClients on every new pending request / resolve /
// timeout, and pushes the current snapshot on terminal_init. We replace
// the store's contents verbatim — the server is the single source of
// truth for the pending list.
//
// `permission_decide_result` is the reply to an outbound
// `permission_decide` frame (sent by sendPermissionDecide below). Logged
// for debugging; Wave 3 may surface a toast on failure.

interface PermissionUpdateMsg {
  type: 'permission_update';
  permissions: PendingPermission[];
}

interface PermissionDecideResultMsg {
  type: 'permission_decide_result';
  ok: boolean;
  id: string;
}

subscribeWs('permission_update', (raw) => {
  const msg = raw as unknown as PermissionUpdateMsg;
  pendingPermissions.set(Array.isArray(msg.permissions) ? msg.permissions : []);
});

subscribeWs('permission_decide_result', (raw) => {
  const msg = raw as unknown as PermissionDecideResultMsg;
  console.log('[pending-permissions] decide result:', msg.ok, msg.id);
});

/**
 * Send a `permission_decide` frame to pty-server. Uses sendToPtyServer
 * (any live terminal WS) so the frame lands even if no terminal is
 * "active" — pty-server correlates by the pending permission id, not by
 * session. Returns true if the frame was sent, false if no live WS was
 * available.
 *
 * Wave 3's approval modal calls this on Allow/Deny click.
 */
export async function sendPermissionDecide(
  id: string,
  decision: 'allow' | 'deny',
): Promise<boolean> {
  await ensureDeps();
  return _term!.sendToPtyServer({ type: 'permission_decide', id, decision });
}

// ---- task_completion WS ingestion (UX6 confetti) ------------------------
//
// pty-server pushes task_completion when a worker calls report_done.
// The TaskCard island already subscribes for its toast UI; this second
// subscriber fires the confetti burst on the worker's sidebar card.
// Multiple subscribers per type are supported by stores/ws.ts.

interface TaskCompletionMsg {
  type: 'task_completion';
  worker: string;
  status: string;
  summary?: string;
  error?: string;
  timestamp?: number;
}

subscribeWs('task_completion', (raw) => {
  const msg = raw as unknown as TaskCompletionMsg;
  if (!msg.worker) return;
  requestAnimationFrame(() =>
    requestAnimationFrame(() => spawnConfetti(msg.worker)),
  );
});
