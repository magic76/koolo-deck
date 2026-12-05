# Codex CLI Integration Analysis

> Historical doc (pre-Tauri migration). Paths like pty-server/ and mcp-bridge/ no longer exist; see ARCHITECTURE.md.

Date: 2026-04-24

Scope: determine the smallest viable path to support `codex` alongside the existing Claude Code integration in Koolo Deck.

## Local state inspected

Observed on this machine:

- `codex --version` => `codex-cli 0.120.0`
- User config exists at `~/.codex/config.toml`
- Current `~/.codex/config.toml` only contains trusted-project entries, no MCP server entries
- `codex mcp list --json` => `[]`
- No repo-local `.codex/config.toml` exists yet
- Internal local state exists under `~/.codex/` including `history.jsonl`, `sessions/`, `log/codex-tui.log`

Implication: Codex is installed and has a standard `~/.codex` home, but MCP is not currently configured on this machine.

## Answers

### A. Does `codex` pass custom env vars from its own env down to stdio MCP subprocesses it spawns?

Answer: **Yes, but not safely assumable as implicit passthrough of all env vars.**

What the docs prove:

- Official Codex MCP docs say Codex supports stdio MCP servers and supports environment variables for them.
- Official config reference says `env_vars` is used for "additional environment variables to whitelist for an MCP stdio server", and string entries default to `source = "local"`.
- Local CLI help for `codex mcp add` exposes `--env KEY=VALUE` for stdio servers.

Evidence:

- OpenAI docs: `https://developers.openai.com/codex/mcp`
- OpenAI docs: `https://developers.openai.com/codex/config-reference`
- Local CLI: `codex mcp add --help`

Practical conclusion for Koolo Deck:

- Codex can launch the existing stdio bridge with injected env.
- The safest assumption is: **configure env forwarding explicitly**.
- Do not assume Codex forwards arbitrary inherited shell env by default the way Claude currently appears to for `CLAUDE_SESSION_ID`.

Recommended integration shape:

- Inject a generic env var into the PTY, for example `CREW_DECK_SESSION_ID`.
- In Codex MCP config, whitelist that variable via `env_vars = ["CREW_DECK_SESSION_ID"]`.
- Keep `CLAUDE_SESSION_ID` support as a backward-compatible fallback.

Confidence: **medium**

Reason for only medium confidence:

- Docs prove explicit env support.
- Docs do not clearly state whether arbitrary parent env is implicitly inherited without `env_vars`.
- That exact behavior still needs live testing.

### B. Where does Codex store MCP server config?

Answer: **Yes, known.**

User-level:

- `~/.codex/config.toml`

Project-level:

- `.codex/config.toml` in the repo or subfolder
- Project config is only loaded when Codex trusts the project

Evidence:

- OpenAI Config basics: user defaults in `~/.codex/config.toml`, project overrides in `.codex/config.toml`
- OpenAI Config reference: same paths
- Local machine: `~/.codex/config.toml` exists
- Local repo: no `.codex/config.toml` currently exists

Practical conclusion for Koolo Deck:

- Codex does **not** use the repo-root `.mcp.json` file that Koolo Deck currently ships for Claude.
- Codex support requires a TOML config path, not a JSON `.mcp.json` path.

### C. Does Codex support MCP tool calls the same way Claude does (stdio JSON-RPC)?

Answer: **Yes, effectively yes for this integration shape.**

What the docs prove:

- Codex supports MCP servers in the CLI and IDE extension.
- Supported transports include stdio servers started as local processes by command, plus streamable HTTP servers.
- Codex launches configured MCP servers automatically when a session starts and exposes their tools next to built-ins.

Why this is enough for Koolo Deck:

- Koolo Deck's bridge is already a standard MCP stdio server implemented with `StdioServerTransport`.
- Codex's documented stdio-MCP support matches that shape.

Evidence:

- OpenAI MCP docs: `https://developers.openai.com/codex/mcp`
- OpenAI CLI features docs: `https://developers.openai.com/codex/cli/features`
- Local CLI: `codex mcp-server --help` also confirms Codex understands MCP as a first-class interface

Practical conclusion:

- No protocol rewrite should be necessary.
- The existing `mcp-bridge/server.ts` is already on the right transport family.
- The main work is config and session identity, not MCP protocol compatibility.

Confidence: **high**

### D. Does Codex expose any session/instance identifier via env or stdin that we could use instead of `CLAUDE_SESSION_ID`?

Answer: **No documented MCP-child-facing identifier found.**

What I found:

- I found no official Codex docs describing an env var or stdin field automatically exposed to stdio MCP subprocesses that identifies the current Codex session/thread.
- Local Codex state clearly has internal identifiers:
  - `~/.codex/history.jsonl` stores `session_id`
  - `~/.codex/log/codex-tui.log` logs `thread_id`
- That is local persistence/debug state, not documented MCP subprocess API surface.

Important distinction:

- Codex appears to have internal run/session/thread identifiers.
- I found **no evidence** that Codex forwards one into MCP child env or passes one over the MCP stdio transport at process startup.

Implication for Koolo Deck:

- You should not design around a hidden Codex-native session identifier unless you verify it experimentally.
- For now, a Koolo Deck-owned env var such as `CREW_DECK_SESSION_ID` is the cleanest option.

Confidence: **medium-high**

Reason it is not absolute:

- Absence of documentation is not absolute proof of absence.
- But there is no official mechanism surfaced in the docs or local CLI help that matches what Koolo Deck needs.

### E. Any CLI flags relevant for headless/scripted operation?

Answer: **Yes.**

Relevant commands and flags:

- `codex exec` for non-interactive runs
- `--json` for JSONL event output
- `--output-last-message <file>` to write the final assistant message to a file
- `--output-schema <file>` for structured final output
- `--ephemeral` to avoid persisting rollout/session files
- `--skip-git-repo-check` to run outside a git repo
- `--full-auto` for low-friction sandboxed automation
- `--sandbox <mode>` for explicit sandbox control
- `--dangerously-bypass-approvals-and-sandbox` for externally sandboxed environments only
- `-C, --cd <dir>` to set working directory
- `--add-dir <dir>` to widen writable scope
- `--search` to enable live web search
- `-c, --config key=value` for one-off config overrides

Evidence:

- OpenAI Non-interactive docs: `https://developers.openai.com/codex/noninteractive`
- OpenAI CLI reference: `https://developers.openai.com/codex/cli/reference`
- Local CLI: `codex --help`, `codex exec --help`

## Proposed minimal changeset

This is the smallest plausible path to get Codex working without breaking Claude.

### 1. Generalize session identity env var

Files:

- `pty-server/server.ts`
- `mcp-bridge/server.ts`

Change:

- Stop treating `CLAUDE_SESSION_ID` as the only identity channel.
- Inject a generic env var at PTY spawn, for example:
  - `CREW_DECK_SESSION_ID=<sessionId>`
- Keep writing `CLAUDE_SESSION_ID=<sessionId>` too for backward compatibility.
- In `mcp-bridge/server.ts`, read in priority order:
  - `CREW_DECK_SESSION_ID`
  - `CODEX_SESSION_ID` if you decide to add one later
  - `CLAUDE_SESSION_ID`

Why:

- Claude can continue working unchanged.
- Codex can be wired explicitly via `env_vars = ["CREW_DECK_SESSION_ID"]`.

### 2. Add Codex MCP config support

Files:

- `install.sh`
- new repo file: `.codex/config.toml` or installer-generated `~/.codex/config.toml` entry

Change:

- Keep the current Claude registration in `~/.claude.json` and `~/.claude/.mcp.json`.
- Add Codex registration in TOML under `mcp_servers`.
- Prefer writing a user-level entry into `~/.codex/config.toml` during install.
- Optionally also add a repo-local `.codex/config.toml` example for project-scoped setup.

Approximate TOML shape:

```toml
[mcp_servers.crew]
command = "bash"
args = ["-lc", "cd /ABS/PATH/TO/mcp-bridge && ./node_modules/.bin/tsx server.ts"]
env_vars = ["CREW_DECK_SESSION_ID"]
```

Notes:

- If Codex expects `enabled = true` or other optional keys in newer versions, verify against the current docs at implementation time.
- `.mcp.json` should remain for Claude only; Codex will ignore it.

### 3. Add a Codex start command path in the extension UI

Files:

- `extension/sidepanel/sidepanel.ts`
- possibly `extension/sidepanel/settings.ts`

Change:

- Replace the hardcoded start overlay default from `claude` to either:
  - a saved preferred CLI, or
  - a provider-aware default (`claude` vs `codex`)

Why:

- Current code falls back to `claude` if the input is empty.
- That blocks zero-config Codex usage.

### 4. Make role templates provider-neutral

Files:

- `extension/sidepanel/roles.ts`

Change:

- Remove Anthropic-specific default model IDs from template defaults, or split presets by provider.
- Rename `claudeFlags` to something provider-neutral such as `cliFlags`, or add a parallel field.
- Keep the MCP tool instructions mostly as-is; those are already tool-centric rather than Claude-specific.

Why:

- The orchestration prompt content is portable.
- The baked-in model IDs are not.

### 5. Add Codex project config instead of relying on `.mcp.json`

Files:

- new `.codex/config.toml`
- existing `.mcp.json`

Change:

- Keep `.mcp.json` for Claude compatibility.
- Add `.codex/config.toml` for Codex compatibility.
- Do not try to reuse `.mcp.json` for both.

Why:

- Codex and Claude are reading different config formats/locations.

## Existing integration points mapped to Codex

1. `pty-server/server.ts:41`
   - Today: injects only `CLAUDE_SESSION_ID`
   - Codex change: inject generic `CREW_DECK_SESSION_ID` too

2. `mcp-bridge/server.ts:15`
   - Today: reads only `CLAUDE_SESSION_ID`
   - Codex change: read generic/fallback env chain

3. `install.sh:113-145`
   - Today: writes only Claude MCP config
   - Codex change: also write `~/.codex/config.toml` MCP entry

4. `.mcp.json:1-9`
   - Today: Claude project-level MCP config
   - Codex change: add parallel `.codex/config.toml`

5. `extension/sidepanel/roles.ts:15-76`
   - Today: role defaults include Anthropic model IDs and Claude-oriented field naming
   - Codex change: neutralize model defaults and CLI field naming

6. `extension/sidepanel/sidepanel.ts:226`
   - Today: empty command defaults to `claude`
   - Codex change: provider-aware default or saved preferred CLI

## Unknowns that still need human testing

These are the items docs did not settle conclusively.

### 1. Exact env forwarding behavior for stdio MCP children

Test:

- Start a terminal with `CREW_DECK_SESSION_ID=abc123`
- Configure Codex MCP server with `env_vars = ["CREW_DECK_SESSION_ID"]`
- Launch `codex`
- Trigger any Crew tool
- Verify `mcp-bridge` receives `process.env.CREW_DECK_SESSION_ID === "abc123"`

Why it matters:

- This is the key assumption that lets the existing session-routing design survive mostly unchanged.

### 2. Whether explicit `env_vars` is required, or whether parent env is inherited automatically

Test:

- Repeat the same test with and without `env_vars`

Why it matters:

- If whitelist is required, installer/config generation must always emit it.

### 3. MCP server lifecycle granularity

Test:

- Determine whether Codex launches the stdio MCP bridge:
  - once per CLI session
  - once per conversation/thread
  - lazily on first tool call

Why it matters:

- Koolo Deck's session-to-role mapping assumes a stable association between one CLI session and one bridge process.

### 4. Whether Codex exposes any hidden session/thread identifier to MCP children

Test:

- Instrument `mcp-bridge` to log all env vars and any unusual startup metadata
- Compare interactive `codex` vs `codex exec`

Why it matters:

- If a native Codex thread identifier exists, it could become a better long-term identity source than a Koolo Deck-owned env var.

### 5. Trusted-project behavior for repo-local `.codex/config.toml`

Test:

- Add `.codex/config.toml`
- Launch `codex` inside the repo before and after trust is granted

Why it matters:

- Project-level MCP setup may silently not apply unless trust is already established.

## Bottom line

Codex support looks feasible with a small compatibility layer rather than a rewrite.

The main architectural difference from Claude is not MCP protocol support; it is configuration shape and env handling:

- Claude path today: `.mcp.json` plus implicit-looking `CLAUDE_SESSION_ID` flow
- Codex path likely: `~/.codex/config.toml` or `.codex/config.toml` plus explicit `env_vars` forwarding

If you implement only one enabling change first, make it this:

- introduce a generic `CREW_DECK_SESSION_ID` env var and wire Codex MCP config to whitelist it

That gives the highest chance of preserving the existing peer-to-peer routing model with minimal code churn.
