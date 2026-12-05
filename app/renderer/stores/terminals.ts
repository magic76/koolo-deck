// Terminals view-state store. Pairs with the Svelte AgentSidebar island
// (s10 phase 2).
//
// We DO NOT mirror the full `terminals: Map<number, TerminalInstance>`
// here — the Map is still the source of truth in terminal.ts, and every
// mutation path there already calls `renderAgentSidebar()` after it
// updates instance fields. That call now becomes `bumpTerminals()` — a
// single writable<number> tick increment — and the Svelte view re-reads
// the Map synchronously on tick change.
//
// Why a tick instead of mirroring: the sidebar view touches ~15 fields
// per terminal (wsConnected, lastTask, contextPercent, unreadMessages,
// completedMarker, …). Wiring each field through Svelte reactivity
// would require touching every mutation site in terminal.ts. A tick
// counter keeps the existing imperative mutation paths intact and
// moves only the render path into Svelte.
//
// Filter query + collapsedGroups live here too so the view can subscribe
// without threading them through props. `collapsedGroups` persists via
// the `persisted` helper — same localStorage key format as other
// per-island prefs.
//
// Exports consumed by renderer plumbing:
//   * bumpTerminals() — replaces `renderAgentSidebar()` at every
//     mutation call site in terminal.ts + terminal-sidebar.ts.
//   * collapsedGroups — writable<Record<string, boolean>>; group-header
//     click toggles via toggleGroup().

import { writable } from 'svelte/store';
import { persisted } from './persisted';

// Bumped by any path that used to call renderAgentSidebar(). Svelte
// subscribers re-derive groupings synchronously. Wrap-around at
// Number.MAX_SAFE_INTEGER is not a concern — user would need to mutate
// 9e15 times in one session.
export const terminalsTick = writable(0);

export function bumpTerminals(): void {
  terminalsTick.update((n) => n + 1);
}

// Per-group-key collapsed flag. Keys include:
//   * `team:<team-id>` for user-defined teams
//   * `tag:<tag-name>` for default tag buckets
//   * `ephemeral` / `shells` for the two bottom buckets
// Legacy code used a plain object and never persisted state. We persist
// now so a user's collapse choices survive reloads — matches the pattern
// we used for plans collapse.
export const collapsedGroups = persisted<Record<string, boolean>>(
  'crew-deck.sidebar.groups.collapsed',
  { team: false, ephemeral: false, shells: false },
);

export function toggleGroup(key: string): void {
  collapsedGroups.update((m) => ({ ...m, [key]: !m[key] }));
}

// Legacy cross-module refresh events. `team-groups-changed` comes from
// teams.ts when the user edits team membership; `agents-changed` comes
// from terminal.ts when the terminals Map mutates in a way the sidebar
// should react to. Both historically lived in terminal-sidebar.ts when
// the sidebar rendered imperatively; migrated here so that file can be
// deleted. Attaching at module-load time is safe — stores/ modules are
// imported eagerly by the islands that consume them, well before any
// teams/terminal module emits these events.
window.addEventListener('team-groups-changed', () => bumpTerminals());
window.addEventListener('agents-changed', () => bumpTerminals());
