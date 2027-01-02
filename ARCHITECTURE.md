# Architecture

## Overview

Koolo Deck is a Tauri desktop app. The renderer is a multi-terminal
workspace; the Rust shell (`src-tauri/`) hosts `ws_hub` on a tokio runtime.
A single WebSocket hub (`127.0.0.1:18316`) fans out to three client kinds:

```
                     ┌─────────────────────────────────────┐
                     │  Tauri app (src-tauri/, Rust)       │
                     │  ┌────────────────────────────────┐ │
                     │  │ ws_hub.rs + ws_hub/            │ │
                     │  │  • Rust PTY shells             │ │
                     │  │  • agent messaging + memory    │ │
                     │  │  • MCP relay                   │ │
                     │  └──┬──────────────┬──────────┬───┘ │
                     │     │ ws:18316      │ ws:18316  │     │
                     │  ┌──▼───────────┐  │          │     │
                     │  │ Webview      │  │          │     │
                     │  │ (xterm.js,   │  │          │     │
                     │  │ sidebar,     │  │          │     │
                     │  │ msglog,      │  │          │     │
                     │  │ office view) │  │          │     │
                     │  └──────────────┘  │          │     │
                     └────────────────────┼──────────┼─────┘
                                          │          │
        Claude Code / Codex CLI           │          │ (optional)
              │ stdio                     │          │
              ▼                           │          │
        mcp_proxy (sidecar) ────ws:18316──┘          │
        (thin stdio→ws proxy, shipped via externalBin)│
                                                     │
                          Chrome extension           │
                         (companion, optional)       │
                     ┌──────────────────────────┐    │
                     │ offscreen.html (keeps    │    │
                     │   persistent ws alive)   ◄────┘
                     │      │ runtime msg
                     │ service-worker
                     │   ├─ chrome.tabs
                     │   ├─ chrome.scripting
                     │   └─ mcp-handlers.ts
                     │      │ content script
                     │ floating panel (Shadow DOM)
                     └──────────────────────────┘
```

- **1 port, 1 hub.** `ws_hub` is the single source of truth. Every client
  (renderer, mcp_proxy, companion) speaks the same JSON protocol.
- **Tauri-first.** The app is useful with zero browser involvement. The
  Chrome companion only adds browser-scoped MCP tools (`get_current_page`,
  `take_screenshot`, `click_element`, …).
- **Same codebase, two shells.** The renderer bundle
  (`app/renderer/dist/`) is loaded by the Tauri webview. The companion
  bundle (`extension/dist/`) is a Manifest V3 Chrome extension. They share
  concepts but have divergent entry points since the manifest sidepanel
  was dropped — companion UI is a content-script-injected floating panel
  in a Shadow DOM.

## Data flow

### 1. Terminal I/O

```
Webview (xterm.js)  ─ws:18316─►  ws_hub  ─Rust PTY─►  shell/CLI
                    ◄────────           ◄──────────
```

Each `TerminalInstance` has a stable `sessionId`. On ws disconnect the
PTY is orphaned for 60 s so reconnects can adopt the same process and
replay the last 200 lines.

### 2. Agent messaging

```
Worker A shell ─► MCP tool "send_message(to:B, content)"
                    ─► mcp_proxy ─ws─► ws_hub handlers::messaging
                                          ├─► append ~/.koolo-deck/messages/*.jsonl
                                          ├─► write "[from A | id:N] …" into B's PTY stdin
                                          └─► broadcast agent_message to all renderers
                                                 └─► Message Log panel repaints
```

`send_message` framing (`[from X | id:N]`) is the entire transport — B's
CLI treats it as a new user turn. No separate bus, no retries, no
delivery acks beyond ws backpressure.

### 3. Shared memory

```
recall() / remember()  ─► MCP ─► ws_hub reads/writes:
                                 • <role.cwd>/AGENTS.md                    (project shared)
                                 • <role.cwd>/.claude/memory/<role>.md     (project role private)
                                 • ~/.claude/crew/AGENTS.md                (crew cross-project shared)
                                 • ~/.claude/crew/roles/<role>.md          (crew cross-project role)
```

Four layers, spanning two axes: **shared vs per-role** and
**project-scoped vs cross-project**. `remember` takes a `scope` param
selecting one; `recall` reads all four in one go, section-headed by source.

File-based, deliberately. No database, no indexing — `git` and the
filesystem are the audit trail. The two Crew cross-project files live in
`~/.claude/`, separate from per-project `AGENTS.md` so each project's repo
stays self-contained.

### 4. Browser MCP (companion path)

```
Agent (claude/codex)
  ─stdio─► mcp_proxy
    ─ws:18316─► ws_hub
                 picks route by type:
                   if type ∈ BROWSER_TOOLS → any companion ws
                   else                    → caller's own ws
      ─ws─► offscreen.html
              (hidden page, keeps ws alive while SW sleeps)
        ─chrome.runtime.sendMessage─► service-worker
                                        mcp-handlers.ts
                                        ├─ chrome.tabs
                                        └─ chrome.scripting
        ◄─ reply ────────────────────────┘
      ◄─ {__mcp, id, data}
    ◄─ routed via pendingMcpRequests ──┘
  ◄─ stdio reply
```

**Why an offscreen doc:** MV3 kills a service worker after ~30 s idle.
A ws held in the SW drops and reconnects constantly. Offscreen pages
stay alive for the lifetime of the declared reason (`WORKERS`), so the
ws is stable; SW is used only for its `chrome.tabs` / `chrome.scripting`
privileges via `runtime.sendMessage`.

### 5. Tab binding

```
User clicks "share" in floating panel
  ─► content script sends annotation to SW
    ─► SW injects sender.tab.id as msg.tabId
      ─ws─► ws_hub:
              sessionAutoTab.set(rec.sessionId, tabId)
Subsequent browser MCP call from same session
  ─► ws_hub injects __watched_tab into request
    ─► resolveTabId() in mcp-handlers.ts picks it
```

Needed because `chrome.tabs.query({active:true, currentWindow:true})`
returns empty while Chrome is backgrounded (the user is looking at
Koolo Deck). Explicit binding sidesteps the focus guess.

### 6. Auto-start

`lib.rs::setup()` calls `spawn_ws_hub()`, which binds `127.0.0.1:18316`
if free; if another instance already holds the port it logs and skips, and
the renderer just connects to whichever server is already there — no fight
for the port. Deck uses no Claude, Codex or agy hooks; the annotate HTTP server listens on `:18382`.
Agy uses workspace AGENTS.md (or a selected per-role custom agent in shared workspaces) for Persona, and root MCP conversation metadata for explicit per-role resume. Statusline is unchanged.

## Project structure

```
crew-deck/
├── src-tauri/                      # Tauri (Rust) app — the primary shell
│   ├── src/main.rs                 # Tauri entry → lib::run()
│   ├── src/lib.rs                  # Window setup, commands, INIT_SCRIPT compat shim
│   ├── src/ws_hub.rs + ws_hub/     # Rust WS hub (:18316): PTY, messaging, memory, Telegram
│   │   ├── session.rs              # SessionStore, terminals, dispatch state, broadcast_json
│   │   ├── pty.rs                  # Rust PTY shells
│   │   ├── telegram.rs             # Telegram notification + remote command bridge
│   │   └── handlers/               # messaging, dispatch, plans, consensus, screenshot, …
│   ├── src/hook_migration.rs       # Remove Deck-owned legacy hooks; backup and retry
│   ├── src/commands_*.rs           # #[tauri::command] families (fs, net, mem, spawn, misc)
│   ├── src/bin/mcp_proxy/          # MCP stdio↔ws sidecar (tools.rs + tools/*.rs)
│   ├── src/bin/mcp_proxy_chatgpt/  # ChatGPT-flavored variant
│   ├── capabilities/default.json   # Tauri permissions
│   └── tauri.conf.json             # productName, frontendDist, externalBin
│
├── app/
│   └── renderer/                   # Vite/TS renderer, loaded by the webview
│       ├── sidepanel.html / .ts    # App shell + boot
│       ├── terminal.ts             # xterm multi-terminal manager, ws client
│       ├── terminal-grid.ts        # Grid layout + zoom
│       ├── terminal-sidebar.ts     # Agent cards, team grouping, role picker
│       ├── teams.ts                # TeamGroup + tagLeaders entities
│       ├── roles.ts                # Role config editor (cwd, systemContext, leader)
│       ├── islands/                # Svelte islands (msglog, plans, terminal, settings…)
│       ├── stores/                 # ws dispatcher, persisted store helper
│       └── memory-viewer.ts        # AGENTS.md / memory file browser + editor
│
├── extension/                      # Chrome companion (optional)
│   ├── manifest.json               # MV3, action icon, content script, offscreen
│   ├── background/service-worker.ts# ensureOffscreen, toggle panel, relay
│   ├── offscreen/                   # Persistent ws to ws_hub, relays to SW
│   └── content/                     # Shadow-DOM floating panel, api-interceptor
│
├── scripts/                        # dev.sh, browser-test.sh, local helpers
└── docs/                           # design notes
```

## MCP tool surface

Deck injects the `crew` MCP server per managed Claude, Codex and OpenCode invocation; ordinary shells retain the user's native CLI configuration. agy uses a config-file fallback prepared only at its launch. The full list lives in
`src-tauri/src/bin/mcp_proxy/tools/*.rs`. Four families plus browser tools:

| Family | Tools |
|---|---|
| Terminal lifecycle | `list_terminals`, `spawn_worker`, `spawn_adhoc_worker`, `kill_worker` |
| Terminal I/O | `write_to_terminal`, `handoff`, `read_terminal_output`, `read_session_archive`, `wait_for_marker`, `wait_for_many_markers` |
| Agent coordination | `send_message`, `send_message_and_wait`, `get_peers`, `get_dispatches`, `emit_progress`, `get_progress`, `read_thread`, `search_messages`, `check_inbox`, `report_done` |
| Memory | `remember`, `recall` |
| Browser (companion-only) | `get_current_page`, `get_page_content`, `get_console_errors`, `take_screenshot`, `query_selector`, `get_open_tabs`, `get_api_requests`, `fill_input`, `click_element`, `navigate_to`, `evaluate_script`, `inspect_react`, `mock_api`, … |

## Key design decisions

1. **`ws_hub` in-process on a tokio runtime, not a subprocess.** One
   lifecycle (the Tauri app's), no orphan node processes, no second port
   to defend. Spawned from `lib.rs::spawn_ws_hub()`.
2. **Single ws port.** Renderer, mcp_proxy, and companion all connect to
   `:18316`. The hub decides which client handles a given MCP request —
   browser-scoped tools prefer the companion; everything else stays in
   the caller's own process.
3. **Message passing via PTY stdin.** `send_message` writes
   `[from X | id:N] …` into the target's shell; the CLI on the other
   end treats it as a new user turn. No bus, no queue, no retries
   beyond ws backpressure.
4. **File-based four-layer memory.** Project-scoped: `AGENTS.md` (shared)
   and `.claude/memory/<role>.md` (private). Cross-project: `~/.claude/crew/AGENTS.md`
   (team-wide) and `~/.claude/crew/roles/<role>.md` (role's global experience).
   `remember(scope)` writes to one layer; `recall()` reads all four. `git log`
   is the history; the renderer has an in-app editor (`memory-viewer.ts`).
5. **Completion marker is `🏁🏁🏁`.** Three identical emoji survive
   Markdown rendering intact. `AGENT_DONE:` is deprecated; never emit it.
6. **Offscreen doc for ws persistence.** MV3 SW sleeps; offscreen pages
   don't while `WORKERS` is declared. The ws lives there, the SW does
   the `chrome.tabs` work on demand.
7. **Explicit tab binding, not focus guessing.** `sessionAutoTab` maps a
   Koolo Deck session to a tab once the user has annotated from that
   tab — decouples MCP routing from "which Chrome window is frontmost".
8. **TeamGroup vs tag grouping.** Two coexisting models: a `TeamGroup`
   is an explicit user-named bucket of roles with a leader; tags are
   free-form strings on a role. The sidebar/office prefer `TeamGroup`
   when a role is in one, and fall back to tags otherwise.
9. **Coalesced agent_update.** High-frequency state ticks (activity,
   context %, markers) merge into a 33 ms batch; event-like deltas
   (`completed`, `dispatched`, `incomingFrom`) flush immediately so
   one-shot animations fire without delay.
10. **Electron compatibility shim.** The renderer still calls
    `window.crewDeckAPI.*` (a Proxy that maps to `ipc:channel` → Tauri
    `invoke`), `window.ipcRenderer`, and `window.chrome.storage`. The
    `INIT_SCRIPT` in `lib.rs` defines these and translates `onXxx`
    listeners to Tauri `event.listen` names by camel→kebab. Emitted event
    names must match or the listener silently never fires.


### Screen-only agent state and write guard (A3)

Each PTY owns a vt100 parser and OSC title for its lifetime, including orphan
adoption. The reader feeds raw output; resize updates the parser dimensions
in place. The parser can rebuild from buffered chunks. Dirty screens are
sampled periodically and evaluated on queries and automated writes. Agent
identity uses recognized foreground process, then the launch command (including
Deck's known worker prelude), then shell. Rules are bundled TOML or a complete
valid local replacement at `~/.koolo-deck/agent-detection/<agent>.toml`;
invalid/unreadable overrides fall back and appear in Diagnostics.

A manifest contains `[[rules]]` with id, state, priority, region, description,
and contains/any/all/not conditions. Regions are whole_screen, osc_title, or
bottom_non_empty_lines(N); line_any (line prefix, ignoring known decorative glyphs), last_any and
ends_with can constrain visible lines. Highest priority wins, then blocked > working > idle. No hit is unknown.
Done means an observed working→idle transition while inactive; selection or
input clears it (rapid transitions between observations may be missed).

`explain_agent_state(role, screen?)` exposes the matching rule and evaluation.
Automated PTY writes re-evaluate the current screen with the writer locked,
including each separate Enter. Blocked writes return agent_blocked, no queue
or retry. Rejected sends with zero delivered recipients remove their dedup key; partial tag
sends retain and refresh the tag key for 30s, and must be retried individually.
Explicit user keys/paste and non-text control sequences bypass the guard.
Idle/done/working/unknown retain the existing 2s quiet/30s wait policy.
There are no hooks, PTY probe prompts, remote rule downloads or new runtime
dependencies. Screen inference is not a transactional signal from the CLI:
output not yet read cannot be detected, and a modal appearing after paste
will suppress subsequent Enter, not undo already submitted bytes. The distinct
agent_blocked_after_paste result has pasted=true and enter_sent=false (true
if a first Enter was already sent by the existing double-Enter annotation
flow). Inspect/clear residual input before retry; do not blindly press Enter.
Automated writes do not clear unread done; user input/selection does.
