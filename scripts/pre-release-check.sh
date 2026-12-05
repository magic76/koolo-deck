#!/bin/bash
# Pre-release check — run BEFORE build. Fail fast.
# Usage: bash scripts/pre-release-check.sh <version>
# Exit 0 = pass, 1 = fail.
set -uo pipefail

VERSION="${1:?usage: $0 <version>}"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

FAIL=0
warn() { echo "❌ $*"; FAIL=1; }
ok() { echo "✓ $*"; }

# 1. Version sync: app/package.json + root package.json must match
APP_VER=$(grep -m1 '"version"' app/package.json | sed -E 's/.*"([0-9.]+)".*/\1/')
ROOT_VER=$(grep -m1 '"version"' package.json | sed -E 's/.*"([0-9.]+)".*/\1/')
if [ "$APP_VER" = "$VERSION" ] && [ "$ROOT_VER" = "$VERSION" ]; then
  ok "version sync: $VERSION (app=$APP_VER, root=$ROOT_VER)"
else
  warn "version mismatch: target=$VERSION app=$APP_VER root=$ROOT_VER"
fi

# 1b. Tauri versions must also match (src-tauri/Cargo.toml + tauri.conf.json)
TAURI_CARGO_VER=$(grep -m1 '^version' src-tauri/Cargo.toml | sed -E 's/.*"([0-9.]+)".*/\1/')
TAURI_CONF_VER=$(python3 -c "import json; print(json.load(open('src-tauri/tauri.conf.json'))['version'])" 2>/dev/null)
if [ "$TAURI_CARGO_VER" = "$VERSION" ] && [ "$TAURI_CONF_VER" = "$VERSION" ]; then
  ok "tauri version sync: $VERSION (cargo=$TAURI_CARGO_VER, conf=$TAURI_CONF_VER)"
else
  warn "tauri version mismatch: target=$VERSION cargo=$TAURI_CARGO_VER conf=$TAURI_CONF_VER"
fi

# 2. git status clean
if [ -z "$(git status --short)" ]; then
  ok "git clean"
else
  warn "git dirty:\n$(git status --short | head -5)"
fi

# 3. branch = main
BRANCH=$(git branch --show-current)
if [ "$BRANCH" = "main" ] || [ "$BRANCH" = "master" ]; then
  ok "on main"
else
  warn "on $BRANCH, not main"
fi

# 4. no debug code residue (console.log, __debug, debug endpoints)
DEBUG_HITS=$(grep -rn "console\.log\['__i18n\|__debug\|overlay-debug\|/region?debug" app/main.ts app/renderer/i18n/ app/renderer/i18n-apply.ts 2>/dev/null | grep -v node_modules | wc -l | tr -d ' ')
if [ "$DEBUG_HITS" = "0" ]; then
  ok "no debug residue"
else
  warn "debug code found ($DEBUG_HITS hits):\n$(grep -rn "console\.log\['__i18n\|__debug\|overlay-debug\|/region?debug" app/main.ts app/renderer/i18n/ app/renderer/i18n-apply.ts 2>/dev/null | grep -v node_modules | head -3)"
fi

# 5. key files exist
for f in app/renderer/dist/sidepanel.html app/renderer/dist/annotation-overlay.html; do
  if [ -f "$REPO_ROOT/$f" ]; then
    ok "exists: $f"
  else
    warn "missing: $f"
  fi
done

# 6. tag doesn't already exist
if git rev-parse -q --verify "refs/tags/v$VERSION" >/dev/null; then
  warn "tag v$VERSION already exists"
else
  ok "tag v$VERSION available"
fi

echo "---"
if [ $FAIL -eq 0 ]; then
  echo "✅ Pre-release check passed"
  exit 0
else
  echo "❌ Pre-release check FAILED"
  exit 1
fi
