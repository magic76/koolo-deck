# Koolo Deck — project-level agent instructions

Loaded by every Claude Code session whose cwd sits under this tree. Rules
here override memory defaults (memory is pull-model; this is push).

## Channel model — app conversation, Telegram notifications

Koolo Deck runs as a desktop app with a terminal-per-role layout.

1. **Normal prose → your terminal.** Analysis, status updates, and completion summaries go to stdout. The app terminal remains the source of truth for the conversation.
2. **Pinging the human → `send_message(to:"user", content)`.** The message appears in the app log and is sent to the configured Telegram chat when Telegram is enabled. Delivery does not depend on app presence.
3. **Telegram is outbound-only.** Replies sent in Telegram do not reach an agent. Ask the user to reply from Koolo Deck when you need an answer; then continue from that app message.
4. **Do not wait for a human turn.** Never use `send_message_and_wait` with `to:"user"`; send the notification and end your turn.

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

Non-workspace monorepo — 4 dirs have their own `package.json`, installed
separately. Do NOT look for a root `workspaces` field, `.yarnrc.yml`, or
`yarn.lock`; none exist. Do NOT `npm install` dirs without a package.json.

- `app/`        Electron main + renderer. The renderer lives at
               `app/renderer/` (NOT a top-level `/renderer/`). App entry.
- `pty-server/` WS hub (:18316), node-pty shells, agent messaging, memory.
- `mcp-bridge/` MCP bridge bundle (copied into `app/dist/` at build).
- `extension/`  Chrome companion extension.

Other dirs (`demo/ shared/ spike/ tools/ notch-helper/ docs/`) have NO
`package.json` — never `npm install` them.

- Install everything:  `./install.sh`   (4 dirs + codesign native modules)
- Dev run:            `cd app && npm start`  (builds all, launches Electron)
- Full file-level layout & diagrams: see `ARCHITECTURE.md` — read it before
  exploring structure with `ls`/`find`; don't re-derive from scratch.

## Hot-file summaries (read these instead of re-reading the files)

These files are read 80-400x per month. Key facts extracted so you don't
need to open them from scratch.

### `pty-server/server.ts` (~1600 lines)

The WebSocket server on `:9316`. Key facts:
- `startServer(opts)` — main entry; starts WS on opts.port (default 9316)
- `handleConnection(ws)` — dispatches by message type to mcp-handlers / dispatch
- `BROWSER_MCP_TYPES` Set — tools that MUST route to companion extension first (take_screenshot, evaluate_script, mock_api, fill_input, etc.). Falls through to terminal ws if no companion online.
- `RELOADABLE_MODULES` — hot-reloadable handler files (mcp-handlers, dispatch, etc.)
- `dispatchStatus` state machine: `idle → dispatched → running → idle`; first PTY output after dispatch triggers `dispatched → running`
- `mcpClients` — terminals (claude CLI); `companionExtensionClients` — Chrome extension; `extensionClients` — legacy

### `app/renderer/terminal.ts` (~1800 lines)

Renderer-side terminal lifecycle. Key exports:
- `terminals: Map<number, TerminalInstance>` — all live terminals
- `activeTermId` — currently focused terminal ID
- `createTerminal(opts?)` — spawn new terminal, wire up xterm.js + WS
- `removeTerminal(id)` — teardown + cleanup
- `saveTerminalState()` / `restoreTerminalState()` — persist/restore layout to chrome.storage
- `connectTerminalWs(inst)` — connects inst to pty-server WS on `PTY_WS_URL` (ws://localhost:18316 default)
- `waitForTerminalReady(inst)` — resolves when terminal emits readiness marker (`❯`, `Welcome back`, `Shift+Tab`)
- `availableRoles: RoleConfig[]` — sidebar role list; populated from pty-server on connect
- `setSidebarFilter` — exported from stores/terminals

### `app/main.ts` (~920 lines)

Electron main process. Key facts:
- Spawns pty-server as child process on startup; pipes stdout to electron terminal
- `resourcePath(...rel)` — resolves paths relative to packaged app root (use this, not `__dirname` joins)
- `RENDERER_HTML` = `app/renderer/dist/sidepanel.html` — loaded in BrowserWindow
- `patchStateFile(patch)` — safe merge-write for `~/.crew-deck/state.json`; must throw on parse failure
- `createWindow()` — creates BrowserWindow (1200x800 default), loads RENDERER_HTML
- `buildMenu()` — app menu with keyboard shortcuts
- `autoSyncModelListIfFirstRun()` — fetches available models on first launch
- IPC handlers registered via `ipc/` directory modules
- **Packaged asar**: don't `readFileSync` files from inside the package — they silently fail. Inline small resources into this file.

### `app/renderer/sidepanel.ts` (~500 lines)

Top-level renderer entry. Coordinates islands, stores, and boot sequence. Imports from `terminal.ts` and mounts Svelte islands. Not usually the right file to edit — prefer the specific island file (`islands/*/`).
