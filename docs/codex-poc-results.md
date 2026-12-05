# Codex MCP POC Results

> Historical doc (pre-Tauri migration). Paths like pty-server/ and mcp-bridge/ no longer exist; see ARCHITECTURE.md.

Date: 2026-04-24

Scope: live validation of the assumptions in `docs/codex-integration-analysis.md` using temporary startup logging in `mcp-bridge/server.ts`, then full cleanup.

## Test setup

- Temporary startup logs were added to `mcp-bridge/server.ts` and later reverted.
- Temporary `[mcp_servers.crew]` was added to `~/.codex/config.toml` and later removed by restoring the original file.
- Codex version on this machine: `codex-cli 0.120.0`
- The interactive Codex TUI was used because it eagerly booted the MCP server and wrote bridge stderr into `~/.codex/log/codex-tui.log`.

Important limitation:

- Model backend calls were unstable in this environment and often hit upstream `502` errors.
- Because of that, I could not reliably complete real tool executions across multiple turns.
- However, Codex clearly booted the `crew` MCP server at session startup, which was enough to validate env forwarding and process lifecycle at bridge start.

## Test 1: env var passthrough

### Variant A: whitelist ON, env set

Config state:

- `~/.codex/config.toml` contained:

```toml
[mcp_servers.crew]
command = "bash"
args = ["-c", "cd /path/to/crew-deck/mcp-bridge && ./node_modules/.bin/tsx server.ts"]
env_vars = ["CREW_DECK_SESSION_ID"]
```

Launch:

- `CREW_DECK_SESSION_ID=poc-abc123 codex --no-alt-screen`

Raw observed data from `~/.codex/log/codex-tui.log`:

- `2026-04-24T15:29:06.844864Z [POC] PID= 13112`
- `2026-04-24T15:29:06.844889Z [POC] CREW_SEEN= poc-abc123`
- `2026-04-24T15:29:06.844893Z [POC] CLAUDE_SEEN= undefined`
- `2026-04-24T15:29:06.844926Z [POC] ALL_ENV_KEYS= CREW_DECK_SESSION_ID,HOME,LANG,LC_ALL,LOGNAME,OLDPWD,PATH,PWD,SHELL,SHLVL,TERM,TMPDIR,USER,_,__CF_USER_TEXT_ENCODING`

Result:

- `CREW_DECK_SESSION_ID` reached the bridge: **yes**
- `CLAUDE_SESSION_ID` reached the bridge: **no**

### Variant B: whitelist ON, env NOT set

Config state:

- Same as Variant A, including `env_vars = ["CREW_DECK_SESSION_ID"]`

Launch:

- `codex --no-alt-screen`

Raw observed data:

- `2026-04-24T15:28:02.109378Z [POC] PID= 10695`
- `2026-04-24T15:28:02.109406Z [POC] CREW_SEEN= undefined`
- `2026-04-24T15:28:02.109425Z [POC] CLAUDE_SEEN= undefined`
- `2026-04-24T15:28:02.109444Z [POC] ALL_ENV_KEYS= HOME,LANG,LC_ALL,LOGNAME,OLDPWD,PATH,PWD,SHELL,SHLVL,TERM,TMPDIR,USER,_,__CF_USER_TEXT_ENCODING`

Result:

- `CREW_DECK_SESSION_ID` reached the bridge: **no**, as expected
- `CLAUDE_SESSION_ID` reached the bridge: **no**

### Variant C: whitelist OFF, env set

Config state:

- Same `mcp_servers.crew` block, but the `env_vars` line was removed

Launch:

- `CREW_DECK_SESSION_ID=poc-abc123 codex --no-alt-screen`

Raw observed data:

- `2026-04-24T15:29:50.174529Z [POC] PID= 14814`
- `2026-04-24T15:29:50.174558Z [POC] CREW_SEEN= undefined`
- `2026-04-24T15:29:50.174571Z [POC] CLAUDE_SEEN= undefined`
- `2026-04-24T15:29:50.174592Z [POC] ALL_ENV_KEYS= HOME,LANG,LC_ALL,LOGNAME,OLDPWD,PATH,PWD,SHELL,SHLVL,TERM,TMPDIR,USER,_,__CF_USER_TEXT_ENCODING`

Result:

- `CREW_DECK_SESSION_ID` reached the bridge: **no**
- `CLAUDE_SESSION_ID` reached the bridge: **no**

## Test 1 conclusions

- "CREW_DECK_SESSION_ID reaches bridge when whitelisted": **Yes**
- "Whitelist is required (env not forwarded without it)": **Yes**

Interpretation:

- Codex does not forward arbitrary shell env vars into this stdio MCP child by default.
- Explicit `env_vars` whitelisting is required for Koolo Deck's session-ID env design.

## Test 2: bridge lifecycle

### Observed startup behavior

For interactive sessions, Codex eagerly booted the MCP server during session init. The TUI visibly showed:

- `Booting MCP server: crew`

And the log showed:

- `session_init.mcp_manager_init ... enabled_mcp_server_count=1`

This means the bridge process is started at Codex session startup, not deferred until the first successful tool call.

### Session 1

Used the Variant C interactive session as the lifecycle baseline.

Startup PID:

- `2026-04-24T15:29:50.174529Z [POC] PID= 14814`

Then, within the same Codex session, I submitted three additional turns:

- `What MCP tools are available?`
- `Call any one crew tool if possible.`
- `Try list_terminals.`

Observed result:

- No additional `[POC] PID=` lines appeared after those extra turns.
- No second bridge startup was logged for that same session.

Conclusion for session 1:

- PID stayed the same across multiple turns in the same Codex session: **Yes, observed**

### Session 2

Started a separate fresh Codex session afterward.

Startup PID:

- `2026-04-24T15:31:13.143246Z [POC] PID= 17853`

Comparison:

- Session 1 PID: `14814`
- Session 2 PID: `17853`

Conclusion for session 2:

- The second Codex session got a different bridge PID: **Yes**

## Test 2 conclusions

- Distinct PIDs observed across fresh Codex sessions: `10695`, `13112`, `14814`, `17853`
- "One bridge process per codex session": **Yes, based on startup behavior and no respawn across additional turns in the same session**

Caveat:

- Because of upstream model/backend instability in this environment, I was not able to confirm three completed MCP tool executions.
- The stronger statement I can support from live data is:
  - Codex boots one `crew` bridge at session startup
  - that bridge persisted across multiple additional turns in the same session
  - a fresh Codex session started a fresh bridge process

## Final answers

- `CREW_DECK_SESSION_ID reaches bridge when whitelisted`: **Yes**
- `Whitelist is required (env not forwarded without it)`: **Yes**
- `One bridge process per codex session`: **Yes, with the caveat above**

## Recommendation

The proposed design in `docs/codex-integration-analysis.md` still works and does not require redesign.

Recommended implementation stance:

- Introduce a Koolo Deck-owned generic env var such as `CREW_DECK_SESSION_ID`
- Keep `CLAUDE_SESSION_ID` only as a Claude-compat fallback
- For Codex MCP registration, always emit:

```toml
env_vars = ["CREW_DECK_SESSION_ID"]
```

This POC materially strengthens the original recommendation:

- explicit `env_vars` is not just "safer"; it is **required** for this session-identity approach with Codex on this machine

## Cleanup status

Completed:

- Temporary `console.error` lines were removed from `mcp-bridge/server.ts`
- Temporary `[mcp_servers.crew]` was removed by restoring the original `~/.codex/config.toml`
