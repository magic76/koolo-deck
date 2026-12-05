# Koolo Deck

*A raft of AI agents, right at your desk.*

A desktop multi-agent terminal workspace. Run Claude Code, Codex CLI, and
plain shells side by side; let a manager agent dispatch tasks to workers,
share memory across sessions, and optionally pair with a Chrome extension
that captures page context for your AI.

## Install

### 1. Get the app

Build the app locally using the instructions below. Open the generated bundle ZIP, install **Koolo Deck** into Applications, and launch it. First launch will:

1. Start the embedded pty-server on `localhost:18316`.
2. Deploy `mcp-bridge.cjs` to `~/Library/Application Support/Crew Deck/mcp/`.
3. Register the `crew` MCP server in `~/.claude.json` and, if present,
   `~/.codex/config.toml`.
4. Open a window with your terminal sidebar.

Restart any running `claude` / `codex` CLI so they pick up the new MCP entry.

### 2. (Optional) Install the browser companion

The companion adds browser-scoped MCP tools (live page inspection,
screenshot, element click/fill, console errors, API capture) and a
"Select Element → Ask Claude" flow from any webpage.

1. Open `chrome://extensions/` → enable **Developer mode**.
2. Click **Load unpacked** → pick `.../Koolo Deck.app/Contents/Resources/extension/dist/`
   (or the `extension/dist/` folder if you cloned the repo).
3. Click the Koolo Deck icon on any page → a floating panel (Shadow DOM)
   appears in that tab.

The companion keeps a persistent WebSocket to the same `:18316` the
Electron app runs via a hidden offscreen document, so the connection
survives the Manifest V3 service-worker sleep cycle.

### Prerequisites

You need **at least one** of these CLIs installed. The app coordinates them —
it doesn't provide them itself:

- **Claude Code** — [docs](https://docs.anthropic.com/en/docs/claude-code)
- **Codex CLI** — [docs](https://developers.openai.com/codex)

## Build from source

```bash
git clone https://github.com/magic76/koolo-deck.git
cd koolo-deck
./install.sh         # installs deps, builds everything
bash scripts/dev.sh # build the Tauri UI and Rust app, then launch
```

Or build a local Tauri app and bundle ZIP on Apple Silicon macOS (requires Rust, the Tauri CLI and installed dependencies). This does not publish a release:

```bash
./pack.sh
# → src-tauri/target/release/bundle/macos/Koolo Deck.app
# → app/release/koolo-deck-<version>-arm64-bundle.zip
```

## Telegram remote commands (MVP)

In Settings → Notifications → Telegram, configure the existing bot token and **private** chat ID, enable notifications, then opt in to remote commands and save. Use a dedicated bot: another poller or an existing webhook will conflict. No cloud service or additional database is needed. Deck must be running.

- `/help` — available commands
- `/agents` or `/status` — roles and foreground-agent availability
- `/send ROLE MESSAGE` — send a user message to exactly one already-running supported AI CLI. The agent may respond using its existing `send_message(to:"user")` tool. No raw terminal command, auto-launch, group control or permission approval.

Only the configured private chat's matching sender ID is accepted. Commands queued before enabling or restarting are intentionally skipped. Plain-text replies are not routed; use /send. Turn off remote commands and save before changing bot configuration or using auto-detect. Foreground-process detection is conservative and best-effort; unrecognized launchers are rejected. Verify with a dedicated bot before relying on remote control.

## Browser verification (local development only)

Run `bash scripts/browser-test.sh` on Linux or macOS (Rust 1.88+, Node/npm; Ubuntu needs libwebkit2gtk-4.1-dev, libayatana-appindicator3-dev, librsvg2-dev, libxdo-dev, libssl-dev, build-essential and pkg-config). The script installs both npm projects, builds the UI and the headless Rust binaries without desktop sidecar packaging. Open **http://127.0.0.1:5174/sidepanel.html** in a fresh browser context (e.g. Playwright). This uses the real Svelte renderer, Rust hub on 18318, PTY and coordination protocol; browser settings are backed by a temporary test state file. The native Tauri IPC is intentionally unavailable, so native dialogs, screen capture, filesystem tools and Telegram are not validated here. The shell starts in the temporary HOME, without inherited API tokens or login-shell startup. No desktop hook listener is started. Press Ctrl+C to stop both services and discard test state. This is data isolation, not an OS security sandbox; run trusted tests only, on loopback or a disposable development machine. Do not expose either port publicly. Real CLI authentication and macOS-native acceptance still require separate testing. Activity is explicitly unsupported in this mode. Role names are normalized to lowercase. In browser verification, messages, handoffs and reports are printed as literal text in real /bin/sh PTYs, not evaluated as commands. Linux CI exercises the real MCP stdio calls with Playwright and isolated credentials.

## Usage highlights

**Sidebar** groups terminals into Team / Ephemeral / Shells. Each agent
card shows status (idle / dispatched / running / error), unread badges,
and context %. Click the role name to pick a new role; drag to reorder.
Cmd+1..9 switches, Cmd+W closes, Cmd+Shift+R force-reloads a blank
terminal.

**Teams** — group roles into explicit `TeamGroup`s (e.g. *Alpha Squad =
manager + dev + reviewer*) with a named leader, or rely on the default
tag-based grouping. Teams drive sidebar headers and role grouping.

**Agent roles** — configured in Settings → Agent Roles. Each role has a
cwd, system context, startup command, and optional tags/leader flag.
The Create Role form requires a non-empty working directory beginning with
`/` (absolute path) or `~` (home-relative path); bare relative paths are rejected.
Drop a manager onto one terminal and have it orchestrate workers.

**Dynamic workers** — `spawn_adhoc_worker({ roleName, cwd })` from a
manager creates a one-off worker without pre-configuring the role.

**Shared memory** — `remember()` / `recall()` read and write
`AGENTS.md` (shared, per cwd) and `.claude/memory/<role>.md` (private).
Both are browsable and editable in-app via the memory viewer.

**Cross-agent messaging** — `send_message(to, content)` writes
`[from <role> | id:N] …` into the target's PTY stdin, which their CLI
treats as a new user turn. Tag groups and broadcast (`*`) supported.
The Message Log panel replays the whole stream, with markdown, code
fences, spill-file expansion, team filter, and search. Panel can be
floated or docked.

**Browser companion (optional)** — when loaded, the same MCP server
exposes `get_current_page`, `take_screenshot`, `query_selector`,
`click_element`, `fill_input`, `get_api_requests`, etc.
`pickExtensionRoute` in pty-server sends browser-scoped tools to the
companion WebSocket so they keep working even when the caller is an
Electron terminal with no real `chrome.tabs`.

## Crew MCP tools

Auto-registered with Claude Code and Codex as `crew`. Grouped by family:

### Terminal lifecycle & I/O
| Tool | Purpose |
|---|---|
| `list_terminals` | Enumerate active terminals |
| `spawn_worker(role)` | Start a pre-configured role's terminal |
| `spawn_adhoc_worker(name, cwd, …)` | Start an ephemeral worker without pre-config |
| `kill_worker(role)` | Close a worker terminal |
| `write_to_terminal(role, text)` | Dispatch a prompt to another agent |
| `handoff(to, payload)` | Structured hand-off of a task |
| `read_terminal_output(role, lines)` | Peek at a worker's output |
| `read_session_archive(role, …)` | Read cold-tier archived output |
| `wait_for_marker(role, marker, fromPosition)` | Block until worker emits a marker |
| `wait_for_many_markers([…])` | Same, across multiple workers |

### Agent coordination
| Tool | Purpose |
|---|---|
| `send_message(to, content)` | Agent-to-agent messaging (framed into PTY stdin) |
| `send_message_and_wait(to, content, …)` | Send, block for a reply |
| `get_peers()` | Discover other agents |
| `get_dispatches()` | List current hand-offs |
| `emit_progress(text)` | Heartbeat for a long-running task |
| `get_progress(role)` | Read another agent's progress ring |
| `read_thread(from, to, …)` | Replay a conversation |
| `search_messages(query)` | Full-text search the message log |
| `check_inbox(role)` | Drain queued messages |
| `report_done(role)` | Signal task completion; the caller must match the role, and a known taskId must belong to that worker (unknown or worker-mismatched IDs are rejected before inbox/history writes) |

### Memory
| Tool | Purpose |
|---|---|
| `remember(scope, key, value)` | Persist to `AGENTS.md` or `.claude/memory/<role>.md` |
| `recall(keyword?)` | Load role + shared memory |

### Browser (companion-only)
| Tool | Purpose |
|---|---|
| `get_current_page` | URL + title of the active tab |
| `get_page_content(selector?)` | Page text / DOM dump |
| `get_console_errors` | Recent console errors |
| `take_screenshot` | Base64 PNG of the active tab |
| `query_selector(selector)` | DOM queries |
| `get_open_tabs` | List all tabs |
| `get_api_requests` | Captured fetch/XHR |
| `fill_input` / `click_element` / `navigate`, `scroll`, `hover`, `press_key`, `select_option`, `watch_tab`, `evaluate` | Page automation |

## Architecture at a glance

> Historical Electron architecture below; the current desktop runtime is Tauri (`src-tauri/`).

Single WebSocket hub on `:18316`; three client kinds.

```
Claude Code / Codex CLI
   │ stdio
mcp-bridge.cjs  ────ws:18316────┐
                               │
Chrome extension (optional)    │      Electron main process
 offscreen doc (persistent ws) │      ┌──────────────────────┐
   └─► service-worker          ├──►   │ pty-server (library) │
         ├─ chrome.tabs        │      │  node-pty shells     │
         └─ chrome.scripting   │      │  agent messaging     │
                               │      │  MCP relay + memory  │
Electron renderer ─ws:18316─────┘      └──────────────────────┘
 (terminals, sidebar, msglog,
  annotator)
```

See [ARCHITECTURE.md](./ARCHITECTURE.md) for data-flow diagrams, module
map, and design-decision notes.

## Troubleshooting

| Problem | Fix |
|---|---|
| Right-side terminal blank | `Cmd+Shift+R` to force-reload xterm |
| "sender identity unknown" in MCP | Restart the AI CLI so it re-reads env (esp. Codex, which needs `env_vars = ["CREW_DECK_SESSION_ID"]`) |
| Claude can't find `crew` MCP | Quit and relaunch Claude; verify with `claude mcp list` |
| Port 18316 occupied | `lsof -ti:18316 \| xargs kill -9`, relaunch the app |
| Browser MCP returns "No active tab" | Send an annotation from the companion panel first — that binds the session to the tab. Or install the companion if you haven't. |
| Companion ws not reconnecting | Disable + re-enable the extension in `chrome://extensions`. The offscreen doc recreates on load. |
| macOS "Can't verify developer" | Right-click app → Open (first time only — we don't ship notarized builds) |
| Legacy LaunchAgent from old install | `launchctl bootout gui/$(id -u)/com.crewdeck 2>/dev/null; rm -f ~/Library/LaunchAgents/com.crewdeck.plist` |

## Directory layout

```
koolo-deck/
  app/               Electron: main, preload, renderer (TS+Vite), builder config
  extension/         Chrome companion (MV3): background, offscreen, content
  pty-server/        WS hub + PTY host + MCP handlers (bundled into app)
  mcp-bridge/        stdio→ws proxy (bundled into app.asar as .cjs)
  docs/              Design notes, integration reports, demo material
  install.sh         Dev setup — install deps + build everything
  pack.sh            Local Tauri app + bundle ZIP (Apple Silicon)
  AGENTS.md          Shared crew memory (read by agents at runtime)
```

## Retired desktop add-ons

Office, Desktop Pet, Dynamic Island and Deck-specific permission approval are retired. Approve or deny tools directly in the Claude Code, Codex or OpenCode terminal; Deck does not override native permission settings. Stop/SessionStart hooks and statusline remain for agent coordination. If you manually installed an older `crew-notch-hook.py`, `crew-notch-hook.sh`, `crew-notch-codex-hook.py` or `crewnotch-bridge.ts`, remove only its PermissionRequest registration or replace the manually installed script/plugin with the telemetry-only version under `notch-helper/`. Do not change unrelated hooks or native CLI approval policies. Restart existing CLI sessions after the change. Quit any previously running CrewNotch helper manually; no old user files are deleted.

## Local-only distribution

No hosted updater, usage telemetry or remote configuration sharing is bundled. Build with `./pack.sh` on Apple Silicon macOS and manually install the resulting app. Workspace settings can still be exported and imported locally in Settings.

Browser regression: `node scripts/browser-smoke.mjs` runs ten fresh isolated rounds by default (set `DECK_SMOKE_ROUNDS=1` for a quick local run). CI requires `DECK_SMOKE_ROUNDS=10 DECK_SMOKE_BATCHES=2` (two consecutive complete sets). The first round builds dependencies and binaries, subsequent rounds reuse that build but recreate HOME, hub and browser context. Each round verifies a unique matching hub/Vite identity, empty role reservations, and fresh session IDs; it fails if the previous services have not shut down. It exercises a disconnected orphan and a displaced but still-connected recipient, independently delays sender and recipient bindings, checks real PTY delivery, Handoff filtering and history after reload, and repeats dispatch after WebSocket adoption. A replacement session reserves its role before binding; disconnected shells can be adopted during the grace period but cannot receive role dispatches. Any failed round fails the run; no retries.
