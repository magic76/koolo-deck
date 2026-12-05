#!/bin/sh
# Hook bridge for CrewNotch — reads JSON from stdin, POSTs to pty-server.
# Arg $1 = event type. Stdin = hook JSON payload from Claude Code.
EVENT="${1:-unknown}"
SCRIPT_DIR="$(CDPATH= cd "$(dirname "$0")" && pwd)"
exec /usr/bin/python3 "$SCRIPT_DIR/crew-notch-hook.py" "$EVENT"
