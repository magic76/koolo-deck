#!/usr/bin/env python3
"""CrewNotch hook bridge for Codex CLI — reads Codex hook JSON from stdin, POSTs to pty-server.

Codex CLI emits the same hook event names as Claude Code (UserPromptSubmit,
PreToolUse, PostToolUse, Stop, PermissionRequest) and sends the JSON payload
via stdin. The shape is compatible with crew-notch-hook.py — session_id,
prompt, tool_name, cwd all arrive via stdin JSON (no env var).

Register in ~/.codex/config.toml:

    [hooks.UserPromptSubmit]
    [[hooks.UserPromptSubmit.hooks]]
    type = "command"
    command = "python3 ~/.codex/crew-notch-codex-hook.py"
    timeout = 5

    [[hooks.PreToolUse]]
    matcher = "*"
    [[hooks.PreToolUse.hooks]]
    type = "command"
    command = "python3 ~/.codex/crew-notch-codex-hook.py"
    timeout = 5

    [[hooks.Stop]]
    [[hooks.Stop.hooks]]
    type = "command"
    command = "python3 ~/.codex/crew-notch-codex-hook.py"
    timeout = 5

First run: open codex TUI and run /hooks to approve the hook (trust gate).
"""
import sys, json, os, urllib.request

try:
    raw = sys.stdin.read()
    data = json.loads(raw) if raw.strip() else {}
except Exception:
    data = {}

# Codex passes session_id inside stdin JSON (not as an env var like CLAUDE_SESSION_ID).
# Fall back to env var CODEX_SESSION_ID if upstream ever sets it.
session_id = data.get("session_id") or os.environ.get("CODEX_SESSION_ID", "unknown")
data["session_id"] = session_id
data["event"] = data.get("hook_event_name") or (sys.argv[1] if len(sys.argv) > 1 else "unknown")
data.setdefault("cwd", os.getcwd())

# Codex UserPromptSubmit carries `prompt` directly — no normalization needed.

payload = json.dumps(data).encode()

# PermissionRequest — blocking /permission endpoint, decision back via stdout.
# Codex expects a `hookSpecificOutput` envelope identical to Claude Code's.
if data["event"] == "PermissionRequest":
    try:
        req = urllib.request.Request(
            "http://127.0.0.1:18317/permission",
            data=payload,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        resp = urllib.request.urlopen(req, timeout=330)
        result = json.loads(resp.read().decode())
        raw_decision = result.get("decision", "deny")
        behavior = "allow" if raw_decision == "approve" else "deny"
        print(json.dumps({
            "hookSpecificOutput": {
                "hookEventName": "PermissionRequest",
                "decision": {"behavior": behavior},
            }
        }))
    except Exception:
        pass
    sys.exit(0)

# All other events — fire and forget.
try:
    req = urllib.request.Request(
        "http://127.0.0.1:18317/",
        data=payload,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    urllib.request.urlopen(req, timeout=1)
except Exception:
    pass
