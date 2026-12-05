#!/bin/bash
#
# Koolo Deck — first-run helper
#
# macOS Gatekeeper blocks unsigned apps downloaded from a browser with
# "…is damaged and can't be opened". This script:
#   1. Removes the quarantine flag from Koolo Deck.app (the real fix)
#   2. Moves it into /Applications if you launched from elsewhere
#   3. Launches the app so you don't need to hunt for it afterwards
#
# Double-click this file in Finder — Terminal will open and run it.
# If nothing happens on double-click, right-click → Open With → Terminal.

set -e

SCRIPT_DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" && pwd )"
APP_SRC="$SCRIPT_DIR/Koolo Deck.app"
APP_DST="/Applications/Koolo Deck.app"

echo ""
echo "=========================================="
echo "  Koolo Deck — first-run setup"
echo "=========================================="
echo ""

if [ ! -d "$APP_SRC" ]; then
  echo "❌ Can't find 'Koolo Deck.app' next to this script."
  echo "   Expected at: $APP_SRC"
  echo ""
  echo "   Make sure you unzipped the whole download and this .command file"
  echo "   sits alongside Koolo Deck.app."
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
    echo "📦 /Applications/Koolo Deck.app already exists."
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

echo ""
echo "🚀 Launching Koolo Deck..."
open "$APP_DST"
echo ""
echo "✅ All set. You can close this Terminal window."
echo ""
echo "   (If the app asks for Accessibility / Screen Recording permissions,"
echo "    grant them in System Settings → Privacy & Security.)"
echo ""
read -p "Press return to close this window..." _
