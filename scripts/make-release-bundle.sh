#!/bin/bash
#
# make-release-bundle.sh — wrap Tauri's built .app + Gatekeeper helpers
# into a user-facing "bundle zip" suitable for upload to the installer repo.
#
# Input  (from `cargo tauri build`):
#   src-tauri/target/release/bundle/macos/Crew Deck.app/
#
# Output:
#   app/release/crew-deck-<version>-arm64-bundle.zip
#       ├── Crew Deck.app/
#       ├── first-run.command     (double-clickable quarantine remover)
#       └── READ ME FIRST.txt     (manual instructions)
#
# Usage:  bash scripts/make-release-bundle.sh <version>
#         e.g.  bash scripts/make-release-bundle.sh 0.9.0
#
# The bundle zip is what users download. Unzipping gives them a folder with
# the app + setup helpers side-by-side; first-run.command handles the
# quarantine flag that every browser-downloaded .zip triggers on macOS.
# Bundle name is lowercase/hyphenated (URL-safe) to match ASSET_SLUG in
# src-tauri/src/ws_hub/auto_download.rs — the GHE fallback URL builds from
# this exact name.

set -e

VERSION="${1:?usage: $0 <version>}"

REPO_ROOT="$( cd "$( dirname "${BASH_SOURCE[0]}" )/.." && pwd )"
RELEASE_DIR="$REPO_ROOT/app/release"
HELPERS_DIR="$REPO_ROOT/scripts/release-helpers"
TAURI_APP="$REPO_ROOT/src-tauri/target/release/bundle/macos/Crew Deck.app"
STAGING="$RELEASE_DIR/_bundle-staging-$VERSION"
OUT_ZIP="$RELEASE_DIR/crew-deck-$VERSION-arm64-bundle.zip"

if [ ! -d "$TAURI_APP" ]; then
  echo "❌ Tauri-built .app not found: $TAURI_APP"
  echo "   Run 'cd src-tauri && cargo tauri build' first."
  exit 1
fi
if [ ! -d "$HELPERS_DIR" ]; then
  echo "❌ Helpers dir missing: $HELPERS_DIR"
  exit 1
fi

echo "→ Staging in: $STAGING"
rm -rf "$STAGING"
mkdir -p "$STAGING"

echo "→ Copying Crew Deck.app..."
cp -R "$TAURI_APP" "$STAGING/"

echo "→ Adding helper files..."
cp "$HELPERS_DIR/first-run.command" "$STAGING/"
cp "$HELPERS_DIR/READ ME FIRST.txt" "$STAGING/"
chmod +x "$STAGING/first-run.command"

# Notch-helper (dynamic island) — pre-built binary + sprite asset.
NOTCH_BIN="$REPO_ROOT/notch-helper/CrewNotch"
if [ -f "$NOTCH_BIN" ]; then
  echo "→ Including CrewNotch binary..."
  cp "$NOTCH_BIN" "$STAGING/"
  chmod +x "$STAGING/CrewNotch"
fi
SPRITE_SRC="$REPO_ROOT/notch-helper/Sources/CrewNotchApp/crew-sprite.png"
if [ -f "$SPRITE_SRC" ]; then
  cp "$SPRITE_SRC" "$STAGING/"
fi

# Strip any existing quarantine attrs on the staged .app so the USER's
# copy doesn't ship pre-quarantined (defense in depth — their download
# will still re-apply quarantine, but at least we don't ship it that way).
xattr -dr com.apple.quarantine "$STAGING/Crew Deck.app" 2>/dev/null || true

echo "→ Packaging bundle zip..."
rm -f "$OUT_ZIP"
# `ditto -c -k --sequesterRsrc --keepParent` matches macOS-native zip
# format; using plain `zip` can produce a bundle that macOS won't open
# cleanly.
( cd "$STAGING" && ditto -c -k --sequesterRsrc . "$OUT_ZIP" )

rm -rf "$STAGING"

echo ""
echo "✅ Bundle created:"
echo "   $OUT_ZIP"
ls -lh "$OUT_ZIP"
