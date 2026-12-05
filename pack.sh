#!/bin/bash
# Local Tauri app + bundle zip. Never tags, pushes or publishes.
set -euo pipefail
PROJECT_DIR="$(cd "$(dirname "$0")" && pwd)"
if [[ "$(uname -s)" != Darwin || "$(uname -m)" != arm64 ]]; then
  echo 'Local bundle helper currently supports Apple Silicon macOS only. See scripts/release.sh for the existing Intel build procedure (do not run it for local-only builds).' >&2
  exit 1
fi
cd "$PROJECT_DIR/src-tauri"
VERSION="$(node -p "require('./tauri.conf.json').version")"
cargo build --release --bin mcp_proxy
mkdir -p binaries
cp target/release/mcp_proxy binaries/mcp_proxy-aarch64-apple-darwin
cargo tauri build
cd "$PROJECT_DIR"
bash scripts/make-release-bundle.sh "$VERSION"
