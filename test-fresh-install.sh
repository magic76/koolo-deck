#!/bin/bash
# Launch the built Raft Deck .app with a completely fresh HOME — simulates
# a first-time user install without touching your real settings or memory.
#
# Workflow:
#   1. sh pack.sh                  (build the .app)
#   2. sh test-fresh-install.sh    (launch with fresh HOME)
#   3. Test, then Cmd+Q
#   4. Nothing to restore — your real $HOME was never touched.
#      The temp dir is cleaned up on exit, or manually: rm -rf /tmp/raft-fresh-*
#
# What IS preserved from your real HOME:
#   - Claude CLI login credentials  (so you don't have to re-auth)
#   - Codex auth                    (same reason)
#
# What is intentionally blank (fresh-user state):
#   - ~/.crew-deck/                 (no saved settings, notification prefs, etc.)
#   - ~/.config/raft-deck/          (no legacy app config, user pages, or dispatch history)
#   - ~/.claude/crew/               (no agent memory)
#   - ~/Library/Application Support/Raft Deck/  (clean Electron userData)
#   - MCP registrations in ~/.claude.json / ~/.codex/config.toml

set -e

PROJECT_DIR="$(cd "$(dirname "$0")" && pwd)"

# ── Locate the built .app (prefer native arch) ──
ARCH="$(uname -m)"
if [ "$ARCH" = "arm64" ]; then
  APP="$PROJECT_DIR/app/release/mac-arm64/Raft Deck.app"
else
  APP="$PROJECT_DIR/app/release/mac/Raft Deck.app"
fi

if [ ! -d "$APP" ]; then
  echo "✗ .app not found at: $APP"
  echo "  Run  sh pack.sh  first to build it."
  exit 1
fi

# ── Create fresh HOME ──
FRESH="/tmp/raft-fresh-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$FRESH/.claude"
echo "🧼 Fresh HOME: $FRESH"

# Copy only CLI auth — no history, no memory, no settings.
for f in .credentials.json settings.json; do
  if [ -f "$HOME/.claude/$f" ]; then
    cp "$HOME/.claude/$f" "$FRESH/.claude/"
    echo "   ↪ copied ~/.claude/$f (auth only)"
  fi
done

if [ -d "$HOME/.codex" ]; then
  mkdir -p "$FRESH/.codex"
  for f in auth.json config.toml; do
    if [ -f "$HOME/.codex/$f" ]; then
      cp "$HOME/.codex/$f" "$FRESH/.codex/"
      echo "   ↪ copied ~/.codex/$f"
    fi
  done
fi

echo ""
echo "💡 Reminders:"
echo "   • Close any running Raft Deck dev instance first (port 18316 conflict)"
echo "   • For a true first-install, use a separate Chrome profile to load the"
echo "     extension from: $APP/Contents/Resources/extension/dist"
echo ""
echo "🚀 Launching: $APP"
echo ""

# Run the binary directly — 'open' doesn't forward env vars.
cleanup() {
  echo ""
  echo "🗑  Removing temp HOME..."
  rm -rf "$FRESH"
  echo "   Done — your real HOME was never touched."
}
trap cleanup EXIT

HOME="$FRESH" "$APP/Contents/MacOS/Raft Deck"
