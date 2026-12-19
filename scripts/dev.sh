#!/usr/bin/env bash
# Start Koolo Deck dev mode.
# 1. Always builds UI (vite build → dist/) — no diff-checking; the cost
#    of a missed build is a silent stale-binary regression.
# 2. Always builds Rust binary (cargo build) — same reason.
# 3. Launches app via restart.sh
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TAURI_DIR="$REPO_ROOT/src-tauri"

step() { echo "[dev] $*"; }

cd "$REPO_ROOT"

# 1. Build UI → dist/
step "building UI (npm run build:app-ui)…"
npm --prefix app run build:app-ui 2>&1 | tail -5
if [ ! -f "$REPO_ROOT/app/renderer/dist/sidepanel.js" ]; then
  step "✗ UI build failed — no sidepanel.js in dist/"
  exit 1
fi
step "✓ UI built to dist/"

# 2. Build Rust binary
step "cargo check (fail fast on compile errors)…"
if command -v sccache >/dev/null 2>&1; then
  export RUSTC_WRAPPER=sccache
fi
cd "$TAURI_DIR"
cargo check 2>&1 | tail -5
if [ ${PIPESTATUS[0]} -ne 0 ]; then
  step "✗ cargo check failed — fix errors before restart"
  cd "$REPO_ROOT"
  exit 1
fi
step "✓ cargo check passed"

step "cargo build…"
cargo build 2>&1 | tail -5
cd "$REPO_ROOT"

# 3. Launch app (restart.sh handles kill + spawn)
step "launching app…"
bash scripts/restart.sh
