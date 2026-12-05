#!/bin/bash
# Restart pty-server to pick up code changes.
# mcp-bridge is started on-demand by Claude CLI via .mcp.json — no restart needed.

set -e

LABEL="com.crewdeck"
PORT=18316
LOG=/tmp/crew-deck/pty-server.log

echo "→ Restarting pty-server (LaunchAgent: $LABEL)..."
launchctl kickstart -k "gui/$(id -u)/$LABEL"

# Wait for port to come up (max 5s)
for i in 1 2 3 4 5; do
  sleep 1
  if lsof -i :$PORT >/dev/null 2>&1; then
    echo "✓ pty-server listening on :$PORT"
    break
  fi
  [ $i -eq 5 ] && { echo "✗ pty-server failed to start — check $LOG"; tail -20 "$LOG"; exit 1; }
done

echo ""
echo "Recent log:"
echo "---"
tail -5 "$LOG" 2>/dev/null || echo "(no log yet)"
echo "---"
echo ""
echo "Next:"
echo "  1. Reload the Chrome extension (chrome://extensions → Reload)"
echo "  2. Open side panel, Settings → Agent Roles → configure client/admin"
echo "  3. Start 'orba claude' in terminals, assign roles via tab dropdowns"
echo ""
echo "Tail log live:  tail -f $LOG"
