#!/usr/bin/env python3
"""CrewNotch hook bridge — reads Claude Code hook JSON from stdin, POSTs to pty-server."""
import sys, json, os, urllib.request

EVENT = sys.argv[1] if len(sys.argv) > 1 else "unknown"

try:
    raw = sys.stdin.read()
    data = json.loads(raw) if raw.strip() else {}
except:
    data = {}

data["event"] = EVENT
data["session_id"] = os.environ.get("CLAUDE_SESSION_ID", data.get("session_id", "unknown"))
data["cwd"] = os.getcwd()

# Normalize field names
if "tool_name" not in data and "toolName" in data:
    data["tool_name"] = data["toolName"]

# Extract prompt from UserPromptSubmit
if EVENT == "UserPromptSubmit" and "prompt" not in data:
    data["prompt"] = data.get("content", data.get("message", ""))

# Extract message from Notification
if EVENT == "Notification" and "message" not in data:
    data["message"] = data.get("content", data.get("text", ""))

payload = json.dumps(data).encode()

# PermissionRequest — use blocking /permission endpoint, output decision to stdout
if EVENT == "PermissionRequest":
    with open('/tmp/crew-notch-hook-debug.log', 'a') as f:
        f.write(f"EVENT=PermissionRequest KEYS={list(data.keys())[:10]} tool={data.get('tool_name','?')}\n")
    try:
        req = urllib.request.Request(
            "http://127.0.0.1:18317/permission",
            data=payload,
            headers={"Content-Type": "application/json"},
            method="POST"
        )
        resp = urllib.request.urlopen(req, timeout=330)
        result = json.loads(resp.read().decode())
        raw_decision = result.get("decision", "deny")
        behavior = "allow" if raw_decision == "approve" else "deny"
        with open('/tmp/crew-notch-hook-debug.log', 'a') as f:
            f.write(f"  PERM_RESULT: raw={raw_decision} behavior={behavior}\n")
        # Claude Code requires nested hookSpecificOutput format
        output = json.dumps({
            "hookSpecificOutput": {
                "hookEventName": "PermissionRequest",
                "decision": {"behavior": behavior}
            }
        })
        print(output)
    except Exception as e:
        with open('/tmp/crew-notch-hook-debug.log', 'a') as f:
            f.write(f"  PERM_ERROR: {e}\n")
        pass
    sys.exit(0)

# All other events — fire and forget
try:
    req = urllib.request.Request(
        "http://127.0.0.1:18317/",
        data=payload,
        headers={"Content-Type": "application/json"},
        method="POST"
    )
    urllib.request.urlopen(req, timeout=1)
except:
    pass
