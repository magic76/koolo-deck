#!/bin/bash
# Raft Deck — dev setup.
#
# End users don't run this — they download the .dmg. This script is only for
# developers who cloned the repo and want to run from source or build their
# own installer. It installs npm deps in each package, builds the extension
# renderer, and leaves you ready to:
#   * cd app && npm start   — run the Electron app in dev mode
#   * ./pack.sh             — build a .dmg distributable
#
# No LaunchAgent, no MCP registration, no system state changes. The embedded
# Electron app handles all of that on first launch.

set -e

PROJECT_DIR="$(cd "$(dirname "$0")" && pwd)"

echo ""
echo "  ╔══════════════════════════════════╗"
echo "  ║     Raft Deck — dev setup        ║"
echo "  ╚══════════════════════════════════╝"
echo ""

# ── 1. Prerequisites ──
echo "[1/4] Checking prerequisites..."

if ! command -v node >/dev/null 2>&1; then
  echo "  ✗ Node.js not found — install 18+ from https://nodejs.org/"
  exit 1
fi
NODE_MAJOR=$(node -v | sed 's/v//' | cut -d. -f1)
if [ "$NODE_MAJOR" -lt 18 ]; then
  echo "  ✗ Node.js $(node -v) too old — need 18+"
  exit 1
fi
echo "  ✓ Node.js $(node -v)"

if ! command -v python3 >/dev/null 2>&1; then
  echo "  ✗ python3 not found — install Xcode Command Line Tools: xcode-select --install"
  exit 1
fi
echo "  ✓ python3 $(python3 --version 2>&1 | cut -d' ' -f2)"

# ── 2. npm install in each package ──
echo ""
echo "[2/4] Installing dependencies..."

for pkg in pty-server mcp-bridge extension app; do
  echo "  • $pkg"
  (cd "$PROJECT_DIR/$pkg" && npm install --no-audit --no-fund --silent 2>/dev/null)
done

# ── 3. macOS gatekeeper / codesign fixes for native modules ──
if [[ "$OSTYPE" == "darwin"* ]]; then
  echo ""
  echo "[3/4] Clearing macOS quarantine + signing local binaries..."
  xattr -r -d com.apple.quarantine "$PROJECT_DIR/extension/node_modules" "$PROJECT_DIR/pty-server/node_modules" "$PROJECT_DIR/mcp-bridge/node_modules" "$PROJECT_DIR/app/node_modules" 2>/dev/null || true
  SIGNED=0
  while IFS= read -r f; do
    if file -b "$f" | grep -q "Mach-O" && ! codesign -v "$f" 2>/dev/null; then
      codesign -f -s - "$f" 2>/dev/null && SIGNED=$((SIGNED+1))
    fi
  done < <(find "$PROJECT_DIR" -path "*/node_modules/*" -type f \( -name "*.node" -o -name "esbuild" \) 2>/dev/null)
  echo "  ✓ quarantine cleared, $SIGNED binaries ad-hoc signed"
fi

# ── 4. Build renderer + main ──
echo ""
echo "[4/4] Building extension renderer + Electron main..."
(cd "$PROJECT_DIR/app" && npm run build --silent)
echo "  ✓ app/dist/ ready"

echo ""
echo "  ╔══════════════════════════════════════════════╗"
echo "  ║              Dev setup done!                 ║"
echo "  ╚══════════════════════════════════════════════╝"
echo ""
echo "  Run the app in dev mode:"
echo "    cd app && npm start"
echo ""
echo "  Build a .dmg distributable:"
echo "    ./pack.sh"
echo ""
echo "  Load the Chrome companion extension (optional):"
echo "    chrome://extensions/ → Developer mode → Load unpacked"
echo "    → select: $PROJECT_DIR/extension/dist"
echo ""
