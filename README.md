# Koolo Deck

English | [繁體中文](./README.zh-TW.md)

*A raft of AI agents, right at your desk.*

A desktop multi-agent terminal workspace. Run Claude Code, Codex CLI,
OpenCode, Google Antigravity CLI (agy), and plain shells side by side; let a
manager agent dispatch tasks to workers,
share memory across sessions, and optionally pair with a Chrome extension
that captures page context for your AI.

## Install

### 1. Get the app

```sh
curl -fsSL https://raw.githubusercontent.com/magic76/koolo-deck/main/scripts/install.sh | sh
```

The installer detects your Mac's architecture (Apple Silicon arm64 or Intel x86_64), downloads the matching release, and places **Koolo Deck.app** in `/Applications`; Rust and Node.js are not needed.

To install manually when a release is available, download the versioned `.dmg` for your architecture (arm64 or x86_64) from [GitHub Releases](https://github.com/magic76/koolo-deck/releases), open it, and drag **Koolo Deck** to `/Applications`. Then clear the download quarantine attribute:

```sh
xattr -cr "/Applications/Koolo Deck.app"
codesign --force --deep --sign - "/Applications/Koolo Deck.app"
```

The one-line installer clears quarantine and ad-hoc signs the app on your Mac. The app is not notarized; if macOS still blocks its first launch, Control-click the app and choose **Open**.

First launch will:

1. Start the embedded WS hub (`ws_hub`) on `127.0.0.1:18316`.
2. Register the bundled `mcp_proxy` sidecar as the `crew` MCP server in
   `~/.claude.json`, `~/.codex/config.toml` (if Codex is installed),
   `~/.config/opencode/opencode.jsonc` (if OpenCode is installed), and
   `~/.gemini/config/mcp_config.json` (if `~/.gemini` exists; for agy).
3. Open a window with your terminal sidebar.

Restart any running Claude Code, Codex, OpenCode, or agy CLI so they pick up the new MCP entry.

### 2. (Optional) Install the browser companion

The companion adds browser-scoped MCP tools (live page inspection,
screenshot, element click/fill, console errors, API capture) and a
"Select Element → Ask Claude" flow from any webpage.

1. Open `chrome://extensions/` → enable **Developer mode**.
2. Click **Load unpacked** → pick `.../Koolo Deck.app/Contents/Resources/extension/dist/`
   (or the `extension/dist/` folder if you cloned the repo).
3. Click the Koolo Deck icon on any page → a floating panel (Shadow DOM)
   appears in that tab.

The companion keeps a persistent WebSocket to the same `:18316` the app
runs via a hidden offscreen document, so the connection survives the
Manifest V3 service-worker sleep cycle.

### Prerequisites

You need **at least one** of these CLIs installed. The app coordinates them —
it doesn't provide them itself:

- **Claude Code** — [docs](https://docs.anthropic.com/en/docs/claude-code)
- **Codex CLI** — [docs](https://developers.openai.com/codex)
- **OpenCode** — optional
- **Google Antigravity CLI** (agy) — optional

## Build from source

Requires Rust + the Tauri CLI (`cargo install tauri-cli`) and Node.

```bash
git clone https://github.com/magic76/koolo-deck.git
cd koolo-deck
./install.sh                 # installs deps, builds everything
bash scripts/dev.sh          # builds renderer + Rust, launches the app
```

Or run the Tauri dev loop directly (hot-reload renderer via
`CREW_DECK_DEV_URL`):

```bash
cd src-tauri && cargo tauri dev
```

Build a local Tauri app and bundle ZIP on Apple Silicon macOS (requires Rust, the Tauri CLI, and installed dependencies). This does not publish a release:

```bash
./pack.sh
# → src-tauri/target/release/bundle/macos/Koolo Deck.app
# → app/release/koolo-deck-<version>-arm64-bundle.zip
```

## Telegram remote commands

In Settings → Notifications → Telegram, configure the existing bot token and **private** chat ID, enable notifications, then opt in to remote commands and save. Use a dedicated bot: another poller or an existing webhook will conflict. No cloud service or additional database is needed. Deck must be running.

- `/help` (`/h`, `/?`, `/start`) — localized command list
- `/peers` (`/p`, `/agents`, `/status`) — online roles, working/stuck/idle state, context %, and current task
- `/list` (`/l`) — compact numbered role list (`[1]..[N]`) for quick targeting
- `/send <role|#> <message>` — send a user message to one already-running supported AI CLI (also supports `to <role|#> <message>` and `@<role> <message>`)
- `/screenshot [role]` (`/screen`, `/s`) — capture the agent terminal pane and send it as a photo
- `/dashboard [role] [width]` (`/d`, `/d stop`) — live-updating terminal monitor (edits message in-place every 2s, auto-stops when idle)
- `/check [role] [lines]` (`/tail`) — show pending consensus decisions or the last N lines of terminal output
- `/press [role] [text]` — send text + Enter (or Enter alone) to a running foreground agent
- `/explain [role] [question]` — ask a running agent to draw a Markdown card and send it back as a photo
- `/cancel [role]` (`/k`) — send ESC to interrupt the agent's current generation
- `/model <role> <model>` (`/m`) — request a model switch for a role
- `/restart [role]` — restart a role's terminal
- `/sticky [role|off]` — set, view, or clear the default role used by commands when `[role]` is omitted
- `/plans` — list active and recent plans with step status
- `/retro [days]` — generate a local retrospective report (1–90 days, default 7)

Only the configured private chat's matching sender ID is accepted (forwarded messages, group chats, and stale backlog updates are rejected). Plain-text replies without `/`, `@`, or `to ` are not routed. PTY-writing commands require an already-running foreground Claude, Codex, OpenCode, or Google Antigravity CLI agent (no raw shell execution, broadcast, or group control). Turn off remote commands and save before changing bot configuration or using auto-detect. Verify with a dedicated bot before relying on remote control.

## Browser verification (local development only)

Run `bash scripts/browser-test.sh` on Linux or macOS (Rust 1.88+, Node/npm; Ubuntu needs `libwebkit2gtk-4.1-dev`, `libayatana-appindicator3-dev`, `librsvg2-dev`, `libxdo-dev`, `libssl-dev`, `build-essential` and `pkg-config`). The script installs both npm projects, builds the UI and the headless Rust binaries without desktop sidecar packaging. Open **http://127.0.0.1:5174/sidepanel.html** in a fresh browser context (e.g. Playwright). This uses the real Svelte renderer, Rust hub on 18318, PTY and coordination protocol; browser settings are backed by a temporary test state file. The native Tauri IPC is intentionally unavailable, so native dialogs, screen capture, filesystem tools and Telegram are not validated here. The shell starts in the temporary HOME, without inherited API tokens or login-shell startup. Deck has no hook listener. Press Ctrl+C to stop both services and discard test state. This is data isolation, not an OS security sandbox; run trusted tests only, on loopback or a disposable development machine. Do not expose either port publicly. Real CLI authentication and macOS-native acceptance still require separate testing.

Browser regression: `node scripts/browser-smoke.mjs` runs ten fresh isolated rounds by default (set `DECK_SMOKE_ROUNDS=1` for a quick local run). CI requires `DECK_SMOKE_ROUNDS=10 DECK_SMOKE_BATCHES=2` (two consecutive complete sets). The first round builds dependencies and binaries, subsequent rounds reuse that build but recreate HOME, hub and browser context. Each round verifies a unique matching hub/Vite identity, empty role reservations, and fresh session IDs; it fails if the previous services have not shut down. It exercises a disconnected orphan and a displaced but still-connected recipient, independently delays sender and recipient bindings, checks real PTY delivery, Handoff filtering and history after reload, and repeats dispatch after WebSocket adoption. A replacement session reserves its role before binding; disconnected shells can be adopted during the grace period but cannot receive role dispatches. Any failed round fails the run; no retries.

## Usage highlights

**Sidebar** groups terminals into Team / Ephemeral / Shells. Each agent
card shows status (idle / dispatched / running / error), unread badges,
and context %. Click the role name to pick a new role; drag to reorder.
Cmd+1..9 switches, Cmd+W closes, Cmd+Shift+R force-reloads a blank
terminal.

**Teams** — group roles into explicit `TeamGroup`s (e.g. *Alpha Squad =
manager + dev + reviewer*) with a named leader, or rely on the default
tag-based grouping to drive sidebar headers.

**Agent roles** — configured in Settings → Agent Roles. Each role has a
cwd, system context, startup command, and optional tags/leader flag.
Drop a manager onto one terminal and have it orchestrate workers.

**Dynamic workers** — `spawn_adhoc_worker({ roleName, cwd })` from a
manager creates a one-off worker without pre-configuring the role.

**Shared memory** — `remember()` / `recall()` read and write
`AGENTS.md` (shared, per cwd) and `.claude/memory/<role>.md` (private).
Both are browsable and editable in-app via the memory viewer.

**Cross-agent messaging** — `send_message(to, content)` writes
`[from <role> | id:N] …` into the target's PTY stdin, which their CLI
treats as a new user turn. Tag groups (`tag:<name>`) are supported;
broadcast (`*`) was removed — send to each role instead.
The Message Log panel replays the whole stream, with markdown, code
fences, spill-file expansion, team filter, and search. Panel can be
floated or docked.

**Browser companion (optional)** — when loaded, the same MCP server
exposes `get_current_page`, `take_screenshot`, `query_selector`,
`click_element`, `fill_input`, `get_api_requests`, etc.
The `BROWSER_TOOLS` route in `ws_hub` sends browser-scoped tools to the
companion WebSocket so they keep working even when the caller is a app
terminal with no real `chrome.tabs`.

## Crew MCP tools

Auto-registered with Claude Code, Codex, OpenCode, and Google Antigravity CLI as `crew`. For agy, the entry is stored in `~/.gemini/config/mcp_config.json`. Grouped by family:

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
| `report_done(role)` | Signal task completion |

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

Single WebSocket hub on `:18316`; three client kinds.

```
Claude Code / Codex CLI / OpenCode / Google Antigravity CLI (`agy`)
   │ stdio
mcp_proxy (sidecar) ────ws:18316────┐
                                    │      Tauri app (src-tauri/)
Chrome extension (optional)         │      ┌──────────────────────┐
 offscreen doc (persistent ws)      │      │ ws_hub (Rust)        │
   └─► service-worker               ├──►   │  Rust PTY shells     │
         ├─ chrome.tabs             │      │  agent messaging     │
         └─ chrome.scripting        │      │  MCP relay + memory  │
                                    │      │  Telegram bridge     │
Webview (renderer) ─ws:18316────────┘      └──────────────────────┘
 (terminals, sidebar, msglog,
  annotator)
```

See [ARCHITECTURE.md](./ARCHITECTURE.md) for data-flow diagrams, module
map, and design-decision notes.

## FAQ

**Does it run on Windows?**
Not currently. Koolo Deck is a macOS app (Apple Silicon and Intel).
The browser UI in this repo is for local development and verification,
not a supported Windows/web version.

**What happens when a CLI stops at a permission prompt?**
There is no Deck-specific approval mechanism. Switch to that agent's
terminal and approve or deny there, exactly as you would in the CLI
itself — Deck does not override each CLI's native permission settings.
If you set up Telegram, you can also check with `/check <role>` and
release it from your phone with `/press <role> yes`.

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
  src-tauri/         Tauri (Rust) app: ws_hub, commands, mcp_proxy sidecar
    src/bin/mcp_proxy/  stdio→ws MCP bridge (shipped via externalBin)
  app/renderer/      Renderer (TS + Svelte islands, built by Vite)
  extension/         Chrome companion (MV3): background, offscreen, content
  scripts/           dev.sh, browser-test.sh, browser-smoke.mjs, local helpers
  docs/              Design notes and integration reports
  install.sh         Dev setup — install deps + build everything
  pack.sh            Local Tauri app + bundle ZIP (Apple Silicon)
```

## Retired desktop add-ons

Office, Desktop Pet, Dynamic Island and Deck-specific permission approval are retired. Approve or deny tools directly in the Claude Code, Codex or OpenCode terminal; Deck does not override native permission settings. Deck no longer installs or uses Claude, Codex or agy hooks; statusline remains unchanged. Agy reads the Persona from the role workspace AGENTS.md (or a role-specific custom agent for shared workspaces), and resumes the saved role conversation ID obtained from root MCP tool-call metadata. Without a confirmed ID Deck starts a new conversation rather than guessing the workspace's latest conversation.

## Local-only distribution

No hosted updater, usage telemetry or remote configuration sharing is bundled. Build with `./pack.sh` on Apple Silicon macOS and manually install the resulting app. Workspace settings can still be exported and imported locally in Settings.


### Agent screen detection (A3)

Deck observes the PTY screen with its existing vt100 parser, not CLI hooks or
probe prompts. The MCP tool `explain_agent_state(role, screen?)` reports the
observed state, winning rule, source, matching region, snippet and evaluation.
An optional sample screen is evaluated without modifying the live terminal.
Local TOML overrides at `~/.koolo-deck/agent-detection/<agent>.toml` replace
built-in rules when valid; Diagnostics reports invalid files and fallback.
There is no remote rule update. Automated prompts are rejected with
`agent_blocked` while a recognized approval/input modal is visible; nothing is
queued or retried. If the screen becomes blocked after paste, the distinct
`agent_blocked_after_paste` result warns that residual text may remain; inspect
and clear or deliberately submit it before retrying. Explicit user terminal keys, Telegram /press and /cancel
remain available. Unknown screens retain the existing time-based idle policy.
Built-in CLI screen examples require verification on real Mac CLIs.
