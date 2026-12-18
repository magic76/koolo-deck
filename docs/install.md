# Koolo Deck — Installation Guide

## Prerequisites

| Requirement | Notes |
|---|---|
| macOS | Apple Silicon or Intel |
| [Claude Code CLI](https://claude.ai/code) (`claude` / `cc`) | For AI terminals |
| Codex CLI | Optional — for Codex-based terminals |
| OpenCode CLI (`opencode`) | Optional — for OpenCode-based terminals |
| Google Antigravity CLI (`agy`) | Optional — for Antigravity-based terminals |
| Chrome / Chromium | Optional — only if you want the companion extension |

---

## 1. Install the Desktop App

```sh
curl -fsSL https://raw.githubusercontent.com/magic76/koolo-deck/main/scripts/install.sh | sh
```

On Apple Silicon (arm64), this downloads the latest GitHub Release bundle and installs **Koolo Deck.app** into `/Applications`. You do not need Rust or Node.js. If the repository has no published Release yet, the installer stops with a clear message; use [Build from source](https://github.com/magic76/koolo-deck#build-from-source) until the first `v*` release is available. Intel Macs must build from source.

To install manually once a release is published:

1. Download the versioned `koolo-deck-<version>-arm64.dmg` from [GitHub Releases](https://github.com/magic76/koolo-deck/releases).
2. Open the `.dmg` and drag **Koolo Deck** into `/Applications`.
3. Clear the quarantine attribute:

   ```sh
   xattr -cr "/Applications/Koolo Deck.app"
   ```

The app is unsigned and not notarized. If macOS blocks its first launch, Control-click the app and choose **Open**. The app starts a local WebSocket server at `ws://localhost:18316` which all agents and (optionally) the browser extension connect to.

## 2. MCP Server Registration (automatic)

Koolo Deck ships a bundled MCP proxy (`mcp_proxy`) that gives Claude Code, Codex, OpenCode, and Google Antigravity CLI (`agy`) tools like `send_message`, `recall`, `handoff`, etc.

**You don't need to do anything** — every time the app launches, it:

- Resolves the bundled `mcp_proxy` sidecar binary (shipped alongside the app via Tauri `externalBin` — no separate copy)
- Registers a `crew` MCP server entry in Claude Code (`~/.claude.json`)
- Registers a `crew` MCP server entry in Codex (`~/.codex/config.toml`, with `env_vars = ["CREW_DECK_SESSION_ID"]`) — only if Codex is installed (`~/.codex/` exists)
- Registers a `crew` MCP server entry in OpenCode (`~/.config/opencode/opencode.jsonc`) — only if OpenCode is installed
- Registers a `crew` MCP server entry for agy in `~/.gemini/config/mcp_config.json` — only if `~/.gemini` exists

Verify Claude Code with `claude mcp list` — `crew` should show ✓. For agy, confirm `~/.gemini/config/mcp_config.json` contains `mcpServers.crew`.

If you install another CLI **after** Koolo Deck, or something looks wrong, use **Settings → Diagnostics → Re-register MCP** inside the app to force a re-install.

---

## 3. Create Your First Terminal

1. Click **+** in the sidebar to open a new terminal.
2. Type `claude` (or your configured start command) and hit Enter.
3. The terminal is now an AI agent. Assign it a **role** (e.g. `manager`, `dev`) via the role input at the top.

> Multiple terminals = multiple agents. They can communicate with each other via `send_message`, `handoff`, and `report_done` MCP tools.

---

## 4. Chrome Extension (optional)

Install only if you want agents to interact with the browser — inspect DOM, fill forms, read console errors, take screenshots, or drive admin pages via `window.__crewRpc`.

The extension is loaded as an **unpacked extension** (not on the Chrome Web Store).

1. Open Koolo Deck → click **⚙ Settings** → scroll to **Browser Extension**.
2. Click **Copy to folder…** and pick a stable location (e.g. `~/Documents`). This prevents the path from changing on app updates.
3. Open Chrome → go to `chrome://extensions` → enable **Developer mode** (top-right toggle).
4. Click **Load unpacked** → navigate to the folder you picked → select it.
5. Pin the **Koolo Deck** icon in the Chrome toolbar.

> On future app updates, Koolo Deck auto-syncs the extension bundle to the folder you picked. Return to `chrome://extensions` and click the **↺ reload** icon on the Koolo Deck card to pick up changes.

---

## 5. Telegram Notifications (optional)

Install only if you want a ping on your phone whenever an agent calls `send_message(to: "user", …)`.

1. Open Telegram → search `@BotFather` → send `/newbot` → follow the prompts → copy the **Bot Token**.
2. Open your new bot in Telegram and send it any message (e.g. `/start`).
3. In Koolo Deck → **Settings** → **Telegram Notifications**:
   - Paste the **Bot Token**.
   - Click **Auto-detect** to find your Chat ID automatically.
   - Check **Enabled** → **Save**.
   - Click **Send test ping** to verify your phone receives the message.

> Not sure about any step? Click **Need help? Ask AI** — the active terminal will guide you through the whole process.

---

## 6. Quick Start

```
Open Koolo Deck
 └─ New terminal → run `claude` → assign role "manager"
 └─ New terminal → run `claude` → assign role "dev"

Manager terminal:
  handoff({ to: "dev", summary: "implement login page", nextSteps: ["..."] })

Dev terminal works on task, then:
  report_done({ role: "dev", summary: "done, see PR #42" })

Manager receives inline: [report from dev | id:7 | done] done, see PR #42
```

---

## Troubleshooting

| Symptom | Fix |
|---|---|
| Agent shows "sender identity unknown" | Restart the Claude CLI terminal so it re-reads the `CREW_DECK_SESSION_ID` env var |
| Extension shows "Disconnected" | Make sure Koolo Deck desktop app is running (`ws://localhost:18316` must be reachable) |
| `browser_call` returns `origin-denied` | Add the page's origin to **Settings → browser_call allowlist** |
| MCP tools not found in Claude Code | Use **Settings → Diagnostics → Re-register MCP** to force a re-install |
| Telegram test ping fails | Double-check the Bot Token format (`123456:AAH-xxxx`) and that you've messaged the bot at least once |
