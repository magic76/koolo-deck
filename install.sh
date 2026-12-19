#!/bin/bash
# Install dependencies and build the UI and optional browser companion.
set -euo pipefail
PROJECT_DIR="$(cd "$(dirname "$0")" && pwd)"
for pkg in app app/renderer extension; do
  echo "Installing $pkg..."
  (cd "$PROJECT_DIR/$pkg" && npm ci --no-audit --no-fund)
done
npm --prefix "$PROJECT_DIR/app" run build
printf '\nDev launch: bash scripts/dev.sh\nLocal package (macOS, Rust and Tauri CLI required): bash pack.sh\n'
