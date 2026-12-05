# Architecture

## Overview

Koolo Deck is an Electron desktop app. The renderer is a multi-terminal
workspace; the main process hosts `pty-server` as an in-process library.
A single WebSocket hub (`localhost:18316`) fans out to three client kinds:

```
                     ┌─────────────────────────────────────┐
                     │  Electron main process              │
                     │  ┌────────────────────────────────┐ │
                     │  │ pty-server (library, not fork) │ │
                     │  │  • node-pty shells             │ │
                     │  │  • agent messaging + memory    │ │
                     │  │  • MCP relay                   │ │
                     │  └──┬──────────────┬──────────┬───┘ │
                     │     │ ws:18316      │ ws:18316  │     │
                     │  ┌──▼───────────┐  │          │     │
                     │  │ Renderer     │  │          │     │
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
        mcp-bridge.cjs ──────ws:18316──────┘          │
        (thin stdio→ws proxy, bundled in app.asar)   │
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

- **1 port, 1 hub.** pty-server is the single source of truth. Every
  client (renderer, mcp-bridge, companion) speaks the same JSON protocol.
- **Electron-first.** The app is useful with zero browser involvement.
  The Chrome companion only adds browser-scoped MCP tools
  (`get_current_page`, `take_screenshot`, `click_element`, …).
- **Same codebase, two shells.** The renderer bundle
  (`app/renderer/dist/`) is loaded by Electron. The companion bundle
  (`extension/dist/`) is a Manifest V3 Chrome extension. They share
  concepts but have divergent entry points since the manifest sidepanel
  was dropped — companion UI is a content-script-injected floating panel
  in a Shadow DOM.

## Data flow

### 1. Terminal I/O

```
Renderer (xterm.js)  ─ws:18316─►  pty-server  ─node-pty─►  shell/CLI
                     ◄──────                  ◄─────────
```

Each `TerminalInstance` has a stable `sessionId`. On ws disconnect the
PTY is orphaned for 60 s so reconnects can adopt the same process and
replay the last 200 lines.

### 2. Agent messaging

```
Worker A shell ─► MCP tool "send_message(to:B, content)"
                    ─► mcp-bridge ─ws─► pty-server.messaging
                                          ├─► append /tmp/crew-deck/messages.jsonl
                                          ├─► write "[from A | id:N] …" into B's PTY stdin
                                          └─► broadcast agent_message to all renderers
                                                 └─► Message Log panel repaints
```

`send_message` framing (`[from X | id:N]`) is the entire transport — B's
CLI treats it as a new user turn. No separate bus, no retries, no
delivery acks beyond ws backpressure.

### 3. Shared memory

```
recall() / remember()  ─► MCP ─► pty-server reads/writes:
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
  ─stdio─► mcp-bridge
    ─ws:18316─► pty-server
                 pickExtensionRoute(type):
                   if type ∈ BROWSER_MCP_TYPES → any companion ws
                   else                        → caller's own ws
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
      ─ws─► pty-server:
              sessionAutoTab.set(rec.sessionId, tabId)
Subsequent browser MCP call from same session
  ─► pty-server injects __watched_tab into request
    ─► resolveTabId() in mcp-handlers.ts picks it
```

Needed because `chrome.tabs.query({active:true, currentWindow:true})`
returns empty while Chrome is backgrounded (the user is looking at
Electron). Explicit binding sidesteps the focus guess.

### 6. Auto-start

`app.whenReady()` calls `ptyStartServer({ port: 18316 })`. If another
instance (or a legacy LaunchAgent) already binds the port, the library
flips into pure-client mode and the renderer just connects to whichever
server is already there — no fight for the port.

## Project structure

```
koolo-deck/
├── app/                            # Electron desktop app (primary)
│   ├── main.ts                     # Main: starts pty-server, registers MCP, wires IPC
│   ├── preload.ts                  # chrome.* shim + crewDeckAPI (file dialogs, memory IO)
│   ├── electron-builder.json
│   ├── renderer/                   # Vite/TS renderer, loaded by BrowserWindow
│   │   ├── sidepanel.html          # App shell
│   │   ├── sidepanel.ts            # Boot, mode switching, layout wiring
│   │   ├── terminal.ts             # xterm multi-terminal manager, ws client
│   │   ├── terminal-sidebar.ts     # Agent cards, team grouping, role picker
│   │   ├── terminal-grid.ts        # Grid layout + zoom
│   │   ├── terminal-badges.ts      # Unread badges, error flags, find bar
│   │   ├── terminal-agent-state.ts # Busy/idle/dispatch/completion animations
│   │   ├── teams.ts                # TeamGroup + tagLeaders entities
│   │   ├── roles.ts                # Role config editor (cwd, systemContext, leader)
│   │   ├── settings.ts             # Settings modal (roles, teams, headers, diagnostics)
│   │   ├── msglog.ts               # Slack-style message log (embed/float modes)
│   │   ├── office.ts               # Pixel-art office scene with per-team rooms
│   │   ├── annotator.ts            # Annotator panel (annotation display + send)
│   │   ├── bridge.ts               # Annotator ↔ terminal send bridge
│   │   ├── mcp.ts                  # Handles MCP requests forwarded from pty-server
│   │   ├── companion.ts            # Detection + chrome-ext-mode conditional UI
│   │   ├── memory-viewer.ts        # AGENTS.md / memory file browser + editor
│   │   ├── diagnostics.ts          # Diag collect, re-register MCP
│   │   ├── file-picker.ts          # Native dialog wrapper + project root
│   │   ├── headers.ts              # Request header profile UI
│   │   ├── cmdk.ts                 # Cmd-K role switcher
│   │   ├── lite.ts                 # Chat-input lite mode
│   │   └── welcome.ts              # First-run walkthrough
│   └── renderer-assets/            # avatars + office scene (copied to renderer/dist at build)
│
├── pty-server/                     # WS hub, shell host, agent plumbing
│   ├── server.ts                   # ws:18316 accept loop + message dispatch
│   ├── state.ts                    # Shared maps (terminals, clients, inbox, counters)
│   ├── messaging.ts                # agent_update coalescing, message log, marker scan
│   ├── pty.ts                      # spawnPty, orphan/adopt lifecycle
│   ├── mcp-handlers.ts             # 30+ MCP tools (terminal + agent + memory + browser relay)
│   ├── annotation-handlers.ts      # Annotation → prompt formatter, search_files, trace
│   ├── context-tracker.ts          # Claude/Codex transcript polling (context %)
│   ├── archive.ts                  # Cold-tier buffer archive on disk
│   └── pty-bridge.py               # Python fallback for systems without node-pty
│
├── mcp-bridge/                     # stdio ↔ ws proxy
│   └── server.ts                   # Registers crew MCP tools, forwards to :18316
│                                   # Bundled as app/dist/mcp-bridge.cjs
│
├── extension/                      # Chrome companion (optional)
│   ├── manifest.json               # MV3, action icon, content script, offscreen
│   ├── background/
│   │   ├── service-worker.ts       # ensureOffscreen, toggle_companion_panel, relay
│   │   └── mcp-handlers.ts         # 16 browser handlers (tabs, scripting, network)
│   ├── offscreen/
│   │   ├── offscreen.html
│   │   └── offscreen.ts            # Persistent ws to pty-server, relays to SW
│   ├── content/
│   │   ├── content.ts              # Shadow-DOM floating panel mount
│   │   └── api-interceptor.ts      # Main-world fetch/XHR capture
│   ├── lib/                        # drawing-canvas, element-selector, error-collector
│   └── sidepanel/                  # dead code — manifest no longer lists side_panel
│
├── install.sh                      # Dev: install deps + build everything
├── pack.sh                         # Build .dmg via electron-builder
└── AGENTS.md                       # Shared crew memory (readable by agents at runtime)
```

## MCP tool surface

All registered as the `crew` MCP server; ~30 tools in four families.

| Family | Tools |
|---|---|
| Terminal lifecycle | `list_terminals`, `spawn_worker`, `spawn_adhoc_worker`, `kill_worker` |
| Terminal I/O | `write_to_terminal`, `handoff`, `read_terminal_output`, `read_session_archive`, `wait_for_marker`, `wait_for_many_markers` |
| Agent coordination | `send_message`, `send_message_and_wait`, `get_peers`, `get_dispatches`, `emit_progress`, `get_progress`, `read_thread`, `search_messages`, `check_inbox`, `report_done` |
| Memory | `remember`, `recall` |
| Browser (companion-only) | `get_current_page`, `get_page_content`, `get_console_errors`, `take_screenshot`, `query_selector`, `get_open_tabs`, `get_api_requests`, `fill_input`, `click_element` (+ navigate/scroll/hover/press_key/select_option/watch_tab/evaluate) |

## Key design decisions

1. **pty-server as library, not subprocess.** One lifecycle (Electron's),
   no orphan node processes, no second port to defend.
2. **Single ws port.** Renderer, mcp-bridge, and companion all connect
   to `:18316`. `pickExtensionRoute` decides which client handles a given
   MCP request — browser-scoped tools prefer the companion; everything
   else stays in the caller's own process.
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
