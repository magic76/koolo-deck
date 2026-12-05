#!/usr/bin/env bash
# Restart Koolo Deck (Tauri dev build).
# Kill → wait port free → spawn → wait port bound. No fixed sleep.
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TAURI_DIR="$REPO_ROOT/src-tauri"
LOG=/tmp/koolo-deck/restart.log
mkdir -p /tmp/koolo-deck
exec > >(tee -a "$LOG") 2>&1
echo
echo "=== restart-koolo-deck $(date) ==="

step() { echo "[restart] $*"; }

step "1/3 killing app…"
pkill -9 -f "target/debug/app" 2>/dev/null || true
pkill -9 -f "target/release/app" 2>/dev/null || true
pkill -9 -f "Koolo Deck.app/Contents/MacOS/app" 2>/dev/null || true
pkill -9 -f "Crew Deck.app/Contents/MacOS/app" 2>/dev/null || true

step "2/3 waiting for :18316 to release…"
MAX=60
for i in $(seq 1 "$MAX"); do
  if ! lsof -iTCP:18316 -sTCP:LISTEN -t >/dev/null 2>&1; then
    step "✓ port free (after ${i}*0.5s)"
    break
  fi
  sleep 0.5
done

step "3/3 spawning app…"
cd "$TAURI_DIR"
nohup ./target/debug/app > /tmp/koolo-deck/tauri-app.log 2>&1 &
echo "[restart] app pid=$!"

step "waiting for :18316 to bind…"
for i in $(seq 1 "$MAX"); do
  if lsof -iTCP:18316 -sTCP:LISTEN -t >/dev/null 2>&1; then
    step "✅ restart complete (port bound after ${i}*0.5s)"
    exit 0
  fi
  sleep 0.5
done

step "✗ app did not come up after 30s"
tail -20 /tmp/koolo-deck/tauri-app.log
exit 1
