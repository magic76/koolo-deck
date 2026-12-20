#!/bin/bash
# Local Tauri app + bundle zip. Never tags, pushes or publishes.
set -euo pipefail
PROJECT_DIR="$(cd "$(dirname "$0")" && pwd)"
if [[ "$(uname -s)" != Darwin ]]; then
  echo 'Local bundle helper supports macOS only.' >&2
  exit 1
fi
ARCH="${PACK_ARCH:-$(uname -m)}"
case "$ARCH" in
  arm64)  TARGET_TRIPLE="aarch64-apple-darwin" ;;
  x86_64) TARGET_TRIPLE="x86_64-apple-darwin" ;;
  *)
    echo "Unsupported macOS architecture: $ARCH (expected arm64 or x86_64)." >&2
    exit 1
    ;;
esac
# Build the frontend first: plain `cargo build` (sidecars below) does not
# run tauri.conf.json beforeBuildCommand, and the Tauri proc macro fails
# on a clean checkout because frontendDist (app/renderer/dist) is missing.
# Requires npm deps installed (./install.sh locally; CI installs them).
npm --prefix "$PROJECT_DIR/app" run build
cd "$PROJECT_DIR/src-tauri"
VERSION="$(node -p "require('./tauri.conf.json').version")"
# Bootstrap: the Tauri build script requires the externalBin sidecars to
# already exist, so build them first with externalBin disabled, then copy
# them into binaries/ for the real `cargo tauri build --target "$TARGET_TRIPLE"` below. Without this
# a clean checkout (CI) fails with "resource path binaries/mcp_proxy-...
# doesn't exist" while a dev machine with stale binaries/ passes.
TAURI_CONFIG='{"bundle":{"externalBin":[]}}' cargo build --release --target "$TARGET_TRIPLE" --bin mcp_proxy --bin crew
mkdir -p binaries
cp "target/${TARGET_TRIPLE}/release/mcp_proxy" "binaries/mcp_proxy-${TARGET_TRIPLE}"
cp "target/${TARGET_TRIPLE}/release/crew" "binaries/crew-${TARGET_TRIPLE}"
cargo tauri build --target "$TARGET_TRIPLE"
cd "$PROJECT_DIR"
bash scripts/make-release-bundle.sh "$VERSION" "$ARCH"
