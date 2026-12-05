#!/bin/bash
#
# make-release-bundle.sh — wrap Tauri's built .app + Gatekeeper helpers
# into a user-facing "bundle zip" suitable for upload to the installer repo.
#
# Input  (from `cargo tauri build`):
#   src-tauri/target/release/bundle/macos/Koolo Deck.app/
#
# Output:
#   app/release/koolo-deck-<version>-<arch>-bundle.zip  (arch: arm64 or x86_64)
#       ├── Koolo Deck.app/
#       ├── first-run.command     (double-clickable quarantine remover)
#       └── READ ME FIRST.txt     (manual instructions)
#
# Usage:  bash scripts/make-release-bundle.sh <version> [arm64|x86_64]
#         e.g.  bash scripts/make-release-bundle.sh 0.9.0
#
# The bundle zip is what users download. Unzipping gives them a folder with
# the app + setup helpers side-by-side; first-run.command handles the
# quarantine flag that every browser-downloaded .zip triggers on macOS.

set -e

VERSION="${1:?usage: $0 <version> [arm64|x86_64]}"
ARCH="${2:-$(uname -m)}"
case "$ARCH" in
  arm64|x86_64) ;;
  *)
    echo "❌ Unsupported macOS architecture: $ARCH (expected arm64 or x86_64)" >&2
    exit 1
    ;;
esac

REPO_ROOT="$( cd "$( dirname "${BASH_SOURCE[0]}" )/.." && pwd )"
RELEASE_DIR="$REPO_ROOT/app/release"
HELPERS_DIR="$REPO_ROOT/scripts/release-helpers"
case "$ARCH" in
  arm64)  TARGET_TRIPLE="aarch64-apple-darwin" ;;
  x86_64) TARGET_TRIPLE="x86_64-apple-darwin" ;;
esac
if [ -d "$REPO_ROOT/src-tauri/target/$TARGET_TRIPLE/release/bundle/macos/Koolo Deck.app" ]; then
  TAURI_APP="$REPO_ROOT/src-tauri/target/$TARGET_TRIPLE/release/bundle/macos/Koolo Deck.app"
else
  TAURI_APP="$REPO_ROOT/src-tauri/target/release/bundle/macos/Koolo Deck.app"
fi
STAGING="$RELEASE_DIR/_bundle-staging-$VERSION-$ARCH"
OUT_ZIP="$RELEASE_DIR/koolo-deck-$VERSION-$ARCH-bundle.zip"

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

echo "→ Copying Koolo Deck.app..."
cp -R "$TAURI_APP" "$STAGING/"

echo "→ Adding helper files..."
cp "$HELPERS_DIR/first-run.command" "$STAGING/"
cp "$HELPERS_DIR/READ ME FIRST.txt" "$STAGING/"
chmod +x "$STAGING/first-run.command"

# Strip any existing quarantine attrs on the staged .app so the USER's
# copy doesn't ship pre-quarantined (defense in depth — their download
# will still re-apply quarantine, but at least we don't ship it that way).
xattr -dr com.apple.quarantine "$STAGING/Koolo Deck.app" 2>/dev/null || true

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
