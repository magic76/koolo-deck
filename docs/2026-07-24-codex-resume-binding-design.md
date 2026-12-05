# Codex resume binding

## Goal

Prevent concurrently launched Codex roles in the same working directory from
persisting the same guessed rollout ID as their resume session.

## Design

- A role may persist a Codex session ID only when it comes from an explicit
  `codex resume <id>` command or the MCP bridge's `_meta.threadId`.
- The server must not use the `cwd + spawnedAt` rollout lookup to set
  `codexSessionId` or emit it to the renderer.
- Existing saved mappings are retained. A user can manually resume a role to
  its intended Codex session; its next Crew MCP tool call reports the
  authoritative thread ID and replaces that role's mapping.

## Validation

Add a regression test covering two fresh roles sharing one cwd: the fallback
rollout lookup must not result in a persisted resume ID for either role.
