#!/bin/bash
#
# Crew Deck — first-run helper
#
# macOS Gatekeeper blocks unsigned apps downloaded from a browser with
# "…is damaged and can't be opened". This script:
#   1. Removes the quarantine flag from Crew Deck.app (the real fix)
#   2. Moves it into /Applications if you launched from elsewhere
#   3. Launches the app so you don't need to hunt for it afterwards
#
# Double-click this file in Finder — Terminal will open and run it.
# If nothing happens on double-click, right-click → Open With → Terminal.

set -e

SCRIPT_DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" && pwd )"
APP_SRC="$SCRIPT_DIR/Crew Deck.app"
APP_DST="/Applications/Crew Deck.app"

echo ""
echo "=========================================="
echo "  Crew Deck — first-run setup"
echo "=========================================="
echo ""

if [ ! -d "$APP_SRC" ]; then
  echo "❌ Can't find 'Crew Deck.app' next to this script."
  echo "   Expected at: $APP_SRC"
  echo ""
  echo "   Make sure you unzipped the whole download and this .command file"
  echo "   sits alongside Crew Deck.app."
  echo ""
  read -p "Press return to close..." _
  exit 1
fi

echo "🔓 Removing macOS quarantine flag..."
xattr -dr com.apple.quarantine "$APP_SRC" 2>/dev/null || true
echo "   ✓ Done."
echo ""

# Move to /Applications if not already there. User may have downloaded
# into ~/Downloads and just ran the script — moving keeps the install
# tidy and lets subsequent launches find a stable path.
if [ "$APP_SRC" != "$APP_DST" ]; then
  if [ -d "$APP_DST" ]; then
    echo "📦 /Applications/Crew Deck.app already exists."
    read -p "   Replace it? [y/N] " REPLY
    if [[ "$REPLY" =~ ^[Yy]$ ]]; then
      rm -rf "$APP_DST"
      cp -R "$APP_SRC" "$APP_DST"
      echo "   ✓ Replaced."
    else
      echo "   Kept existing version. Skipping move."
      APP_DST="$APP_SRC"
    fi
  else
    echo "📦 Moving to /Applications..."
    cp -R "$APP_SRC" "$APP_DST"
    echo "   ✓ Done."
  fi
  # Remove quarantine on the copy too, just in case cp preserved xattrs.
  xattr -dr com.apple.quarantine "$APP_DST" 2>/dev/null || true
fi

# Install CrewNotch (dynamic island) binary + assets if present in bundle.
NOTCH_SRC="$SCRIPT_DIR/CrewNotch"
NOTCH_DST="$HOME/.crew-deck/CrewNotch"
if [ -f "$NOTCH_SRC" ]; then
  mkdir -p "$HOME/.crew-deck"
  cp "$NOTCH_SRC" "$NOTCH_DST"
  chmod +x "$NOTCH_DST"
  xattr -dr com.apple.quarantine "$NOTCH_DST" 2>/dev/null || true
  echo "🏝  Installed CrewNotch (dynamic island) → ~/.crew-deck/CrewNotch"
fi
SPRITE_SRC="$SCRIPT_DIR/crew-sprite.png"
if [ -f "$SPRITE_SRC" ]; then
  mkdir -p "$HOME/.crew-deck/assets"
  cp "$SPRITE_SRC" "$HOME/.crew-deck/assets/sprout.png"
  echo "   Installed sprite → ~/.crew-deck/assets/sprout.png"
fi

echo ""
echo "🚀 Launching Crew Deck..."
open "$APP_DST"
echo ""
echo "✅ All set. You can close this Terminal window."
echo ""
echo "   (If the app asks for Accessibility / Screen Recording permissions,"
echo "    grant them in System Settings → Privacy & Security.)"
echo ""
read -p "Press return to close this window..." _
