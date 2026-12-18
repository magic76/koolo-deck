# Koolo Deck — project-level agent instructions

Loaded by every Claude Code session whose cwd sits under this tree. Rules
here override memory defaults (memory is pull-model; this is push).

## Channel model — app is truth, every `to:"user"` may buzz the phone

Koolo Deck runs as a desktop app with a terminal-per-role layout. Users
also reach agents from mobile via Telegram. Mental model:

1. **Normal prose → your terminal.** Analysis, status updates, "I'm
   done" — write it to stdout. The Claude Code TUI handles this. The
   app's terminal buffer is the source of truth for the conversation.

2. **Pinging the human → `send_message(to:"user", content)`.** App flash
   and Telegram fanout happen off the same broadcast.

3. **Presence does NOT pick the channel.**
   `get_user_presence()` has one consumer: a `"presence"` field written
   onto the logged message (`messaging.rs`). It gates nothing. If a
   message doesn't need to reach the phone, don't send it — put it on
   stdout.

4. **`notify_user` no longer exists.** Zero registrations in
   `src-tauri/src/ws_hub/` or `src-tauri/src/bin/mcp_proxy/` — use
   `send_message`.

5. **Broadcast is disabled.** `to:"*"` returns an error
   (`messaging.rs:91`). Send to each role, or use `tag:<name>` for a
   preconfigured group. Old `to:"*"` rows are still readable in the
   message log — seeing one there does not mean the call still works.

## Where rules live

- **This file (`CLAUDE.md`)** — project-wide, always loaded.
- **`~/.claude/crew/shared/crew-deck.md`** — cross-project crew-deck
  memory, loaded by `recall()` for any cwd touching crew-deck.
- **`~/.claude/crew/shared/*.md`** — other shared memories.
- **Your own role memory** under `~/.claude/projects/<cwd-slug>/memory/`
  — role-specific, loaded by your own `recall()`.

## Session bootstrap — required first action

Every session, before responding to ANYTHING else (including before
greeting the user, before reading any file, before grep / search), call:

```
load_my_persona()
```

Reasons it MUST be first:

- It loads your role-specific persona, behavior rules, prior decisions,
  and team context from per-role memory. Without it you respond as
  vanilla Claude Code, ignoring the assignment you were spawned for.
- It is per-role: every role spawned in this cwd gets its OWN memory
  via this call. The first turn shapes the entire session.
- /clear and /compact reset the context window. Re-call after either —
  the persona is not magically remembered across resets.

Equivalent to `recall()` with no keyword. The renamed alias is purely a
prompt-engineered nudge so this critical step doesn't get forgotten.

If `load_my_persona()` returns "no memory yet for this role", proceed
with default behavior — that role hasn't been profiled yet, and the
absence of memory is itself information.

## Coordination read ops

Three hot-path coord ops are MCP tools, called direct:
`recall`, `get_peers`, `get_dispatches`.

Four cold-path coord ops are shell CLI, pipe-friendly:
`crew thread <roleA> [roleB]`, `crew archive <query>`,
`crew output <role>`, `crew terminals`. Pipe with `| jq` / `| grep` to
narrow before data hits your context.

## UI work — locate code from screen, don't grep

When the user points at something on the screen ("move that button right",
"this padding is too tight", or via the companion drawing tool 📐), you can
resolve any rendered element to its source file:line directly — no grepping,
no fiber-walking by hand.

### Tools

- `mcp__crew__inspect_source({ selector })` — DOM element → `{ framework,
  file, line, column, componentName }`. Walks React `_debugSource`, Svelte
  `__svelte_meta`, Vue `__vueParentComponent.type.__file`, or
  `data-source-loc` attribute. Dev / HMR / staging only.
- `mcp__crew__visual_diff({ referencePath, candidatePath })` — pixel diff
  between two images (Figma node screenshot vs DOM screenshot).
  Returns matchPct + hot zones.
- `mcp__crew__style_diff({ computedStyles, sourcePath, selector })` —
  diff a live element's computed styles against its source CSS rule.
  Returns a minimal patch.
- `mcp__crew__apply_style_patch({ patch, write })` — write the patch
  back to source. Preserves formatting.

### When the user uses the 📐 companion drawing tool

The annotation payload arrives with a `drawings` array:
```
drawings: [
  {
    bbox: { x, y, width, height },
    element: { selectorPath, computedStyles, classes, ... },
    note: "this padding is too small"
  },
  ...
]
```

Don't grep. The flow is:

1. For each drawing, call `inspect_source({ selector: drawing.element.selectorPath })`.
2. Read the resolved file with `Read` (you now know which file).
3. If the change is **style-only** (padding, color, spacing, border, radius):
   call `style_diff` with the user's intended new values + the source file
   + the selector → call `apply_style_patch` with `write: true`.
4. If the change is **structural** (markup, JSX/Svelte template, conditionals):
   use `Edit` directly at the resolved file:line.
5. Re-screenshot via `take_screenshot` and verify.

### When the user describes an element verbally

Same flow without the drawing — derive the selector from the description
(or `query_selector` to confirm), then `inspect_source` → `Read` → edit.
Don't fall back to repo-wide grep until `inspect_source` returns
`{ error: 'no-debug-info' }`.

### Production detection

If `inspect_source` returns `{ error: 'no-debug-info' }`, you're on a
prod-stripped build. Tell the user this is a prod environment, ask whether
they want you to look at the dev / staging URL instead, and only then fall
back to grep / `inspect_react` / reading by component name.

### Don't

- Don't `take_screenshot` of a UI bug to "see what to change". The pixels
  don't tell you which file to edit. Use `inspect_source` first; screenshot
  only for visual verification AFTER the change.
- Don't write hardcoded hex colors without checking `style_diff` for token
  drift. If your project has design tokens, prefer `var(--name)`.
- Don't use `mcp__playwright__*` for inspecting what the user is looking
  at — those open a separate headless browser without the user's session.
  Use the crew browser tools (which see the bound tab).

## Repo structure & build (crew-deck)

Tauri desktop app. The Electron shell (`pty-server/`, `mcp-bridge/`,
`app/main.ts`, `app/preload.ts`, `app/ipc/`) was removed in the migration —
do not look for those dirs; they no longer exist.

Dirs with their own `package.json` (installed separately, non-workspace —
no root `workspaces` field / `.yarnrc.yml` / `yarn.lock`): root, `app/`,
`app/renderer/`, `extension/`. Do NOT `npm install` dirs without one.

- `src-tauri/`   Tauri (Rust) app. Entry `src/main.rs` → `lib.rs`.
                 - `lib.rs` — window setup, `save_state`/`load_state`, file/IPC
                   commands, and the `crewDeckAPI`/`chrome.storage` compat
                   shim injected as an initialization script.
                 - `src/ws_hub.rs` + `src/ws_hub/` — WS hub on 127.0.0.1:18316,
                   Rust PTY shells, agent messaging, memory, Telegram, dispatch.
                 - `src/bin/mcp_proxy` — the MCP stdio↔ws bridge sidecar
                   (shipped as `binaries/mcp_proxy` via `externalBin`).
- `app/renderer/` Renderer (xterm.js + Svelte islands), built by Vite to
                 `app/renderer/dist/`. NOT a top-level `/renderer/`.
- `extension/`   Chrome companion extension.

Other dirs (`shared/ docs/ scripts/`) have NO `package.json`.

- Dev run:  `bash scripts/dev.sh`  (builds renderer + Rust, launches app)
- Local bundle: `./pack.sh` (Apple Silicon Tauri build + local bundle ZIP)
- Full file-level layout & diagrams: see `ARCHITECTURE.md` — read it before
  exploring structure with `ls`/`find`; don't re-derive from scratch.

## Hot-file summaries (read these instead of re-reading the files)

These files are read 80-400x per month. Key facts extracted so you don't
need to open them from scratch.

### `src-tauri/src/ws_hub.rs` + `src-tauri/src/ws_hub/` (~725 lines + submodules)

The Rust WebSocket hub on `127.0.0.1:18316` (replaced Node `pty-server`).
- `pub fn start(addr)` — bind the TcpListener, accept WS connections, dispatch by message `type`. Spawned from `lib.rs` on a dedicated tokio runtime.
- `SessionStore` (`session.rs`) — terminals, dispatch state machine, `broadcast_json()` (the channel the renderer's `stores/ws.ts` consumes). `spawn_pump` pipes a PTY into the session.
- `pty.rs` — Rust PTY shells (replaced node-pty).
- `handlers/` — one module per family (messaging, dispatch, plans, consensus, screenshot, retro, cards…).
- `telegram.rs` — opt-in Telegram notification + remote command poller.
- `hook_migration.rs` — conservative removal of legacy Deck-owned hook entries; no hooks are installed. Agy Persona uses workspace AGENTS.md or a selected role-specific custom agent, and per-role resume uses root MCP conversation metadata.
- `BROWSER_TOOLS` — the set that must route to the companion extension first; falls through to the terminal ws when no companion is online.
- `dispatchStatus` state machine: `idle → dispatched → running → idle`; first PTY output after dispatch triggers `dispatched → running`.
- Browser-tool routing lives in `src/bin/mcp_proxy/tools.rs` (`HIDDEN_TOOLS`, `BROWSER_TOOLS`).

### `src/bin/mcp_proxy/`

The MCP stdio↔ws sidecar (what agents actually talk to). `tools.rs` +
`tools/*.rs` declare every `mcp__crew__*` tool; `dispatch.rs` forwards each
call over the WS to the hub. Shipped as `binaries/mcp_proxy` via
`tauri.conf.json` `externalBin`.

### `app/renderer/terminal.ts` (~2400 lines)

Renderer-side terminal lifecycle. Key exports:
- `terminals: Map<number, TerminalInstance>` — all live terminals
- `activeTermId` — currently focused terminal ID
- `createTerminal(opts?)` — spawn new terminal, wire up xterm.js + WS
- `removeTerminal(id)` — teardown + cleanup
- `saveTerminalState()` / `restoreTerminalState()` — persist/restore layout to chrome.storage (shim-backed)
- `connectTerminalWs(inst)` — connects inst to the ws_hub WS (port 18316; `CREW_DECK_WS_URL`/`CREW_DECK_PORT`)
- `waitForTerminalReady(inst)` — resolves when terminal emits readiness marker (`❯`, `Welcome back`, `Shift+Tab`)
- `availableRoles: RoleConfig[]` — sidebar role list; populated from ws_hub on connect
- `setSidebarFilter` — exported from stores/terminals

### `src-tauri/src/lib.rs` (~1200 lines)

Tauri app shell + the Electron-compat shim. Key facts:
- `run()` — `setup()` spawns the ws_hub, registers MCP with the CLIs, starts the
  annotate HTTP server, builds the `main` webview (`sidepanel.html`), and
  registers every `#[tauri::command]`.
- `build_state_seed_script()` — on boot, writes each `~/.koolo-deck/state.json`
  key into `localStorage` before the renderer loads.
- `save_state` / `load_state` — merge-write / read of `~/.koolo-deck/state.json`.
  `save_state` refuses to overwrite a populated array with `[]`
  (`GUARDED_ARRAYS`); the same guard is mirrored in
  `commands_misc::merge_state_entries`.
- `INIT_SCRIPT` — the injected compat layer: defines `window.crewDeckAPI`
  (a Proxy → `ipc:channel` → Tauri `invoke`), `window.ipcRenderer`, and a
  `window.chrome.storage` shim over `localStorage`. `stateKeys` is the
  persistence whitelist; `Storage.prototype.setItem` is wrapped so every write
  schedules a debounced `save_state`.
- Renderer event listeners arrive as `crewDeckAPI.onXxx`; the shim maps them to
  Tauri `event.listen` names by camel→kebab (`onUpdateProgress` →
  `update-progress`). **Emitted names must match** — an underscore emitter
  (`update_progress`) will never fire an `onUpdateProgress` listener.

### `app/renderer/sidepanel.ts` (~690 lines)

Top-level renderer entry. Coordinates islands, stores, and boot sequence. Imports from `terminal.ts` and mounts Svelte islands. Not usually the right file to edit — prefer the specific island file (`islands/*/`).
