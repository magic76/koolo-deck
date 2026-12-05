#!/usr/bin/env bash
# Run a fully isolated crew-deck instance on a custom port.
#
# Use case: test whether something on the default :18316 (codex / pty-server
# / hung process) is blocking. This script spins up a parallel instance
# with its own pty-server port, P2P port, and Electron userData dir, so
# you can run it next to the main crew-deck without conflict.
#
# Usage:
#   bash scripts/run-isolated.sh [port]
#
#   port  base WS port for pty-server (default 9516).
#         P2P port = port + 1.
#         Data dir = ~/.crew-deck-${port}.
#
# Example:
#   bash scripts/run-isolated.sh         # → :9516, P2P :9517, ~/.crew-deck-9516
#   bash scripts/run-isolated.sh 9616    # → :9616, P2P :9617, ~/.crew-deck-9616
#
# Cleanup: just close the Electron window. The pty-server it spawned was
# launched by the Electron process (no nohup), so it dies when Electron
# does. Data dir persists at ~/.crew-deck-<port> — delete by hand if you
# don't want to keep the isolated state for next run.

set -euo pipefail

PORT="${1:-9516}"
P2P_PORT=$((PORT + 1))
DATA_DIR="$HOME/.crew-deck-${PORT}"

cd "$(dirname "$0")/../app"

# Sanity: refuse if the port is already taken (would silently fall back to
# attaching to whatever is on it — not what you want when isolating).
if lsof -iTCP:"$PORT" -sTCP:LISTEN -t &>/dev/null; then
  echo "❌ port $PORT already in use by:"
  lsof -iTCP:"$PORT" -sTCP:LISTEN
  echo
  echo "Pick a different port: bash scripts/run-isolated.sh <other-port>"
  exit 1
fi

echo "▶ pty-server WS  :$PORT"
echo "▶ p2p listener   :$P2P_PORT"
echo "▶ Electron data  $DATA_DIR"
echo

# Build first so dist/main.js is current. Skip if you've already built and
# are iterating fast — just call the env+electron line directly.
npm run build

CREW_DECK_PORT="$PORT" \
CREW_DECK_P2P_PORT="$P2P_PORT" \
CREW_DECK_DATA_DIR="$DATA_DIR" \
  ./node_modules/.bin/electron dist/main.js
