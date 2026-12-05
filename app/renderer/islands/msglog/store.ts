// Msglog island state — agent-to-agent message stream.
//
// Cross-island state (terminals map, presence) lives in app/renderer/stores/;
// this file is local to the Messages tab. Shape: the message list, the
// three filter dimensions (hideAcks, teamFilter, participant tokens), and
// one boot-time history-loaded flag. Mutations are plain functions —
// components call them directly.
//
// `agent_message` WS events are ingested via a subscribeWs() handler
// at the bottom of this file — terminal.ts forwards the raw broadcast
// into stores/ws.ts and this module owns dedup + push + badge
// increment. `pushMessage` remains exported for history merging and
// test harnesses, but no imperative caller needs to drive it directly.

import { writable, derived, get } from 'svelte/store';
import { persisted } from '../../stores/persisted';
import { teamGroups, type TeamGroup } from '../../teams';
import { subscribe as subscribeWs } from '../../stores/ws';
import { isSeenAgentMessage, incrementUnreadBadges } from '../../terminal-badges';

export interface AgentMessage {
  id: number;
  from: string;
  to: string;
  content: string;
  rawContent?: string;
  priority: 'normal' | 'urgent';
  replyTo?: number;
  timestamp: number;
  delivered: number;
  // Pty-server stamps this on synthesised events so the timeline can
  // visually distinguish handoffs/reports from regular send_message.
  // Missing on legacy log entries — treat undefined as 'message'.
  kind?: 'message' | 'handoff' | 'report' | 'progress';
  // Set only on kind='report' — mirrors worker self-reported status so
  // the row can highlight failed reports without re-parsing content.
  status?: 'done' | 'failed';
  taskId?: string | null;
}

// Type chip filter — Set of enabled kinds. Default = show everything
// (empty Set sentinel that matchesFilter treats as "no filter applied").
// Persisted across sessions so user's preference sticks.
export type MsgKind = 'message' | 'handoff' | 'report';
const KIND_DEFAULTS: MsgKind[] = ['message', 'handoff', 'report'];
export const kindFilter = persisted<MsgKind[]>('msglog.kindFilter', KIND_DEFAULTS);

export type MsgType = 'reply' | 'handoff' | 'broadcast';
export type TypeFilter = 'all' | MsgType;
export const typeFilter = persisted<TypeFilter>('msglog.typeFilter', 'all');

export function classifyType(m: AgentMessage): MsgType {
  if (m.to === '*') return 'broadcast';
  if (m.kind === 'handoff' || m.kind === 'report') return 'handoff';
  const c = (m.rawContent || m.content || '').toLowerCase();
  if (c.startsWith('handoff:') || c.includes('nextsteps')) return 'handoff';
  return 'reply';
}

export interface RoleConfigLite {
  role: string;
  avatar?: string;
  sprite?: string;
  tag?: string;
}

export interface MsglogApi {
  msglogLoadHistory(a: { limit?: number }): Promise<{ messages: AgentMessage[] }>;
  msglogClearHistory(): Promise<{ ok: boolean }>;
  msglogPrune(): Promise<{ ok: boolean; before?: number; after?: number }>;
  msglogReadSpill(a: { path: string }): Promise<{ content?: string; error?: string }>;
}

export function getApi(): MsglogApi | null {
  const api = (window as unknown as { crewDeckAPI?: MsglogApi }).crewDeckAPI;
  if (!api) {
    // One warn per page load — the repeated-null null check in callers
    // throttles downstream noise.
    console.warn('[msglog] crewDeckAPI missing — island mounted outside Electron?');
  }
  return api ?? null;
}

// ---- Constants --------------------------------------------------------

const MAX_IN_MEMORY = 500;

// ---- Message buffer + role cache --------------------------------------

// Writable holding the live list. Mutations go through functions below
// (pushMessage, clearAll, setHistory) so the MAX_IN_MEMORY trim stays in
// one place.
export const messages = writable<AgentMessage[]>([]);
export const roleCache = writable<RoleConfigLite[]>([]);

// Preload's storage hook is async (queueMicrotask); trigger a reload
// whenever the renderer dispatches agent-roles-changed. Wired once at
// module load so every mounted panel sees the same cache.
chrome.storage?.local?.get('agentRoles', (r) => {
  roleCache.set((r as { agentRoles?: RoleConfigLite[] })?.agentRoles || []);
  // Fire the cross-module event so any other listener (team filter
  // dropdown, sidebar) can sync. Matches legacy msglog.ts behaviour.
  window.dispatchEvent(new CustomEvent('agent-roles-changed', { detail: get(roleCache) }));
});
window.addEventListener('agent-roles-changed', ((e: CustomEvent) => {
  roleCache.set(e.detail || []);
}) as EventListener);

export function getRoleCfg(roleName: string): RoleConfigLite | null {
  return get(roleCache).find((r) => r.role === roleName) || null;
}

// ---- Filter state -----------------------------------------------------

// Comma-separated search tokens (case-insensitive substring match on
// from/to/content). Empty = no filter.
export const participantFilter = writable<string[]>([]);

// '' = All; 'team:<id>' for explicit TeamGroups; 'tag:<name>' for tag-based
// sidebar groups.
export const teamFilter = writable<string>('');

// Hide short ack-like replies by default — the readability problem the
// msglog's been solving since v0.3.x. Persisted across sessions.
export const hideAcks = persisted<boolean>('msglog.hideAcks', true);

function isAckNoise(m: AgentMessage): boolean {
  const clean = (m.content || '').trim();
  if (m.kind === 'handoff' || m.kind === 'report') return false;
  if (m.replyTo != null && clean.length <= 20) return true;
  return false;
}

function teamContainsRole(team: TeamGroup | undefined, role: string): boolean {
  return !!team && team.roles.includes(role);
}

function matchesFilter(
  m: AgentMessage,
  hide: boolean,
  team: string,
  tokens: string[],
  roles: RoleConfigLite[],
  kinds: MsgKind[],
  type: TypeFilter,
): boolean {
  if (hide && isAckNoise(m)) return false;
  if (type !== 'all' && classifyType(m) !== type) return false;
  // Kind chip filter — empty array means "no kinds selected" so nothing
  // matches; full default array contains all kinds. Treat undefined kind
  // as 'message' for backward compat with pre-feature log entries.
  if (kinds.length < KIND_DEFAULTS.length) {
    const k = (m.kind || 'message') as MsgKind;
    if (!kinds.includes(k)) return false;
  }
  if (team) {
    if (team.startsWith('team:')) {
      const id = team.slice(5);
      const t = teamGroups.find((x) => x.id === id);
      if (t && !teamContainsRole(t, m.from) && !teamContainsRole(t, m.to)) return false;
    } else if (team.startsWith('tag:')) {
      const tag = team.slice(4);
      const inTag = new Set(roles.filter((r) => r.tag === tag).map((r) => r.role));
      if (!inTag.has(m.from) && !inTag.has(m.to)) return false;
    }
  }
  if (tokens.length === 0) return true;
  const fromL = m.from.toLowerCase();
  const toL = m.to.toLowerCase();
  const contentL = (m.content || '').toLowerCase();
  return tokens.every((p) => fromL.includes(p) || toL.includes(p) || contentL.includes(p));
}

// Derived visible list — recomputes when any filter dim or the buffer
// changes. Components subscribe via `$visible`.
export const visible = derived(
  [messages, hideAcks, teamFilter, participantFilter, roleCache, kindFilter, typeFilter],
  ([$m, $h, $t, $p, $r, $k, $tf]) => $m.filter((x) => matchesFilter(x, $h, $t, $p, $r, $k, $tf)),
);

// ---- Mutations --------------------------------------------------------

export function pushMessage(m: AgentMessage): void {
  messages.update((arr) => {
    if (arr.some(existing => existing.id === m.id && existing.timestamp === m.timestamp)) return arr;
    arr.push(m);
    if (arr.length > MAX_IN_MEMORY) arr.splice(0, arr.length - MAX_IN_MEMORY);
    return arr;
  });
}

// WS subscriber (s10 phase 2). Every terminal WS receives an
// agent_message broadcast, so dedup by monotonic msg.id — pushMessage
// + badge increment must run exactly once per unique message, not
// once per connected terminal. Logic lifted 1:1 from terminal.ts's
// legacy branch; splitting it out lets terminal.ts drop the branch
// entirely and fan everything through the dispatcher.
subscribeWs('agent_message', (msg) => {
  // Rust hub broadcasts {type:"agent_message", message:{...}}.
  const m = (msg.message ?? msg) as unknown as AgentMessage;
  if (typeof m.id !== 'number' || isSeenAgentMessage(m.id)) return;
  pushMessage(m);
  incrementUnreadBadges(m.to, m.from);
  // Agent replied — clear its thinking indicator if active.
  if (m.from && m.from !== 'user') {
    thinkingEntries.update((map) => {
      if (map.has(m.from)) { map.delete(m.from); }
      return map;
    });
  }
});

// --- Thinking indicators (transient "xxx is thinking…" entries) ---
//
// Pure frontend: set when user sends a message from the chat input,
// cleared when agent_update shows the role's Stop hook fired (lastStopAt
// updated) or when the role sends an agent_message back. No backend
// involvement — progress is derived from local agent events.

export interface ThinkingEntry {
  role: string;
  content: string;
  timestamp: number;
}

export const thinkingEntries = writable<Map<string, ThinkingEntry>>(new Map());

// Clear thinking on agent_update with lastStopAt (role finished its turn).
subscribeWs('browser_test_history_result', (msg) => {
  if (Array.isArray(msg.messages)) mergeHistory(msg.messages as AgentMessage[]);
});

subscribeWs('agent_update', (msg: any) => {
  const role = msg.role as string;
  if (!role) return;
  if (msg.lastStopAt != null) {
    thinkingEntries.update((m) => {
      if (m.has(role)) m.delete(role);
      return m;
    });
  }
});

// Update thinking content with live tool calls from backend.
subscribeWs('agent_thinking', (msg: any) => {
  const role = msg.role as string;
  if (!role) return;
  thinkingEntries.update((m) => {
    const existing = m.get(role);
    if (existing) {
      existing.content = msg.content || existing.content;
      existing.timestamp = msg.timestamp || Date.now();
    }
    return m;
  });
});

// Safety: clear after 120s even if no Stop fires (agent crashed, etc.)
setInterval(() => {
  const now = Date.now();
  thinkingEntries.update((m) => {
    for (const [role, entry] of m) {
      if (now - entry.timestamp > 120_000) m.delete(role);
    }
    return m;
  });
}, 10_000);

export function clearAll(): void {
  messages.set([]);
}

// Merge historical messages on boot. Dedupes against any live entries
// already pushed via WS during initial fetch, trims back to MAX_IN_MEMORY
// from the newest end, ensures chronological order.
export function mergeHistory(hist: AgentMessage[]): void {
  if (!hist.length) return;
  messages.update((arr) => {
    const key = (m: AgentMessage) => `${m.id}:${m.timestamp}`;
    const seen = new Set(arr.map(key));
    const prepend: AgentMessage[] = [];
    for (const m of hist) {
      if (seen.has(key(m))) continue;
      seen.add(key(m));
      prepend.push(m);
    }
    const merged = [...prepend, ...arr];
    if (merged.length > MAX_IN_MEMORY) merged.splice(0, merged.length - MAX_IN_MEMORY);
    merged.sort((a, b) => a.timestamp - b.timestamp || a.id - b.id);
    return merged;
  });
}

// ---- Presentation helpers --------------------------------------------

export function fmtTime(ts: number): string {
  const d = new Date(ts);
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function fmtRelative(ts: number): string {
  const diff = Date.now() - ts;
  if (diff < 10_000) return 'now';
  if (diff < 60_000) return `${Math.floor(diff / 1000)}s ago`;
  if (diff < 3600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 24 * 3600_000) return `${Math.floor(diff / 3600_000)}h ago`;
  return fmtTime(ts);
}

export function roleHue(role: string): number {
  let h = 0;
  for (let i = 0; i < role.length; i++) h = (h * 31 + role.charCodeAt(i)) >>> 0;
  return h % 360;
}

// Head-merge window — consecutive msgs with same (from, to) within 60s
// collapse their header into the previous entry for tighter threads.
const MERGE_WINDOW_MS = 60_000;
export function canMergeHead(prev: AgentMessage | null, curr: AgentMessage): boolean {
  if (!prev) return false;
  if (prev.from !== curr.from) return false;
  if (prev.to !== curr.to) return false;
  if (curr.timestamp - prev.timestamp > MERGE_WINDOW_MS) return false;
  if (curr.priority !== prev.priority) return false;
  return true;
}
