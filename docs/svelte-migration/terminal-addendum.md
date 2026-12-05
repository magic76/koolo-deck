# Terminal Migration Addendum (s10)

Supplement to `CONVENTION.md` for the s10 terminal surface. Written
during s10-prep (before s8/s9 finish) so the shape is agreed before
the heavy cut-over lands.

## Scope

`terminal.ts` (1667L) + `terminal-sidebar.ts` (628L) + `terminal-badges.ts` (172L) — ~2500 lines covering:

- **xterm.js lifecycle** per terminal: create / destroy / fit / resize / theme
- **WS per terminal**: connection open/close, inbound data chunks, outbound resize, reconnect
- **Terminal registry**: `terminals: Map<number, TerminalInstance>`, `activeTermId`, `termOrder`, grid participation flags
- **WS broadcast fanout**: `plan_update`, `agent_message`, `plan_from_user_result`, `agent_update`, `shell_spawned`, `shell_adopted`, `shell_exited` — currently routed via big if/else in terminal.ts
- **Layout mode**: tab vs grid, grid zoom, focus handling
- **Agent sidebar**: list of terminal cards, drag reorder, badges (unread / error), filters, context menu
- **Terminal tab bar controls**: window-wiggle, mode-toggle, (hidden) terminal-tabs row
- **Find-in-scrollback**: `#term-find-bar` floats over the active terminal
- **Error detection + unread badge machinery** (terminal-badges.ts)
- **Startup orchestration**: `restoreTerminalState()`, auto-launch CLI, shell spawn/adopt

## Migration shape

Two-layer. The xterm.js layer stays imperative (Svelte rendering a canvas + DOM nodes managed by an external lib = wasted cycles). The orchestration layer moves to Svelte reactive state + components.

### Stays imperative (lives in `lib/terminal-core.ts`, extracted from today's terminal.ts)

- xterm `Terminal` + `FitAddon` + `SearchAddon` + `WebglAddon` creation, destruction, resize
- Per-terminal WebSocket connection (open, close, reconnect backoff)
- Shell data flow: `inst.ws.send({type:'input', data})`, `inst.term.onData`, pty echo
- Focus management (`inst.term.focus()`)
- Scroll / selection state on xterm's side

Signature: `createTerminalCore(opts) → TerminalCore` returns the xterm-bound object. Callers (Svelte components) treat it as an opaque handle.

### Moves to Svelte (`islands/terminal/`)

- **`TerminalPanel.svelte`** — root, owns layout mode (tab vs grid), holds the imperative core instances by id, renders `TerminalTabBar` + `TerminalBody`
- **`TerminalTabBar.svelte`** — top bar with window-wiggle, mode-toggle, (hidden) tabs row
- **`TerminalBody.svelte`** — chooses between `TerminalTabLayout` and `TerminalGridLayout` based on reactive `termLayoutMode` store
- **`TerminalTile.svelte`** — one terminal pane: host div that the imperative core attaches to, plus per-pane overlay (launch button, status, Rerun)
- **`AgentSidebar.svelte`** — the entire left rail (terminals list, role dropdown, filter input, footer buttons)
- **`AgentSidebarFooter.svelte`** — split out because it holds cross-island anchors (token chip mount, digest button, settings button)
- **`FindBar.svelte`** — Cmd+F overlay. Re-parented to active terminal's host div (same trick as vanilla) but driven by store state; **pre-migrated during s10-prep** as a leaf test of the pattern.
- **`AgentCard.svelte`** — one row in the sidebar terminal list. Reads plan status, unread count, error flag, dispatch badge from cross-island stores; emits click/drag events upward.

### Cross-island stores (`renderer/stores/`)

New during s10:
- **`stores/ws.ts`** — single WebSocket fanout. Subscribes to inbound messages from every terminal's ws; dispatches by type to plans store, msglog store, budget store, token-chip store. During s10-prep it's a **passive observer** — terminal.ts still owns actual fanout; stores/ws.ts just mirrors in preparation. At cutover terminal.ts's handler shrinks to forwarding chunks to the store dispatcher.
- **`stores/terminals.ts`** — the `terminals` Map becomes a writable. Migration shim: imperative getters (`getActiveTerminal`, `terminalById`) stay as thin wrappers around `get(terminalsStore)`.
- **`stores/presence.ts`** — user presence + sidebar filter + layout mode (small shared-UI slice per CONVENTION.md §Store pattern).
- **`stores/ui.ts`** — `activeView`: 'annotator' | 'terminal' | 'settings' | 'user-page'. Replaces the imperative classList toggling that's currently duplicated in sidepanel.ts, user-pages, settings, office. Resolves the s5 / s8 technical-debt comments.

## Dependency on s9 (plans)

`terminal.ts`'s WS handler currently calls:
- `pushPlan(plan)` from `plans.ts` — will be replaced by the s9 plans store's ingestion function
- `removePlan(planId)` from `plans.ts` — same
- `deliverPlanFromUserResult(msg)` from `new-plan.ts` — couples to plan creation flow

s9 will reshape these into reactive store updates. Any terminal.ts migration that rewires plan ingestion BEFORE s9 lands is a rewrite-twice scenario. Therefore:

- s10-prep (now): safe to scaffold + migrate non-plan-coupled parts (find-bar, possibly window-wiggle, mode-toggle).
- s10 phase 2 (post-s9): cut over terminal.ts WS handler to stores/ws.ts; migrate AgentSidebar; migrate AgentCard (which reads plan status).

## Dual-write during s10

Convention rule: "both legacy imperative handler AND store wiring run simultaneously for the same events (dual-write). We only remove the imperative path after the island consuming it is fully migrated."

Concretely for terminal.ts WS handler at s10 cutover:

```ts
// terminal.ts — inst.ws.onmessage becomes:
inst.ws.onmessage = (event) => {
  const data = event.data;
  // NEW: let the fanout dispatcher route broadcasts to stores
  dispatchWsInbound(data);
  // LEGACY: keep the old handler for anything the dispatcher hasn't
  // claimed yet — removed file-by-file as each island's store takes
  // ownership of its event type
  legacyDispatchInbound(inst, data);
};
```

At s11 cleanup, `legacyDispatchInbound` is deleted.

## Startup orchestration

`restoreTerminalState()` is a 200+ line async flow: rehydrate terminal records from `chrome.storage.local`, recreate xterm instances, reconnect WebSockets, adopt orphan PTYs, reapply grid layout. This is NOT reactive-UI work. It stays in `lib/terminal-core.ts`'s boot module and is called once from `sidepanel.ts` at startup. The Svelte components come up AFTER the cores are ready; each TerminalTile binds to its core via a store lookup.

## Naming

- `TerminalInstance` interface stays — now lives in `stores/terminals.ts`
- `terminals` (the Map) — exported as a writable store
- `activeTermId` — writable, drives which pane is visible / gets input focus
- `termLayoutMode` — writable, drives tab vs grid

## Open questions (defer to s10 cutover)

- Does AgentCard's plan-status badge subscribe to the plans store directly, or does TerminalInstance carry a denormalised `planStatus` field updated by ws.ts? — decide when s9 shape lands.
- Drag-reorder: native HTML5 DnD kept imperatively, or port to a Svelte action wrapping it? — no current pain, defer.
- Context menu (right-click on agent card): the handler is imperative + 80 lines. Can be a `<ContextMenu>` atom under `components/`. Defer to s11 cleanup.

## What s10-prep (this PR) delivers

1. This addendum.
2. `islands/terminal/` scaffold — directory with `FindBar.svelte` (first leaf), `store.ts` skeleton.
3. `stores/ws.ts` — passive observer scaffold. Commented with "dual-write not active yet" so the reader knows it's a placeholder.
4. Find-bar migration: `#term-find-bar` HTML → mount div; `terminal-badges.ts`'s find-bar section → `islands/terminal/FindBar.svelte` + store exports. `openFindBar` / `closeFindBar` re-exported from the store so existing callers (`sidepanel.ts`) don't change.

Everything else in this addendum is FUTURE s10 phase 2 work, done after s9 finishes.
