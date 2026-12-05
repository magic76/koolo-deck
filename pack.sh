#!/bin/bash
# Build a distributable Raft Deck .dmg via electron-builder.
#
# Prereqs: Node 18+, deps installed (./install.sh once), macOS.
#
# Output:
#   app/release/Raft Deck-<version>-arm64.dmg  (Apple Silicon)
#   app/release/Raft Deck-<version>-x64.dmg    (Intel)

set -e

PROJECT_DIR="$(cd "$(dirname "$0")" && pwd)"

echo ""
echo "  ╔══════════════════════════════════╗"
echo "  ║    Raft Deck — building .dmg     ║"
echo "  ╚══════════════════════════════════╝"
echo ""

# ── Python shim ──
#
# node-gyp and electron-rebuild (and dmg-builder's dmgbuild) call `which
# python` (not python3). Modern macOS ships only python3, and Apple's
# /usr/bin/python3 is an argv[0]-sensitive stub: invoking it via a symlink
# named `python` makes it try to locate Xcode's python tool and fail. So
# the shim must be a wrapper script that execs python3 directly, NOT a
# symlink.
PY_SHIM_DIR="$PROJECT_DIR/app/.pack-tmp/bin"
if ! command -v python >/dev/null 2>&1; then
  PY3="$(command -v python3 || true)"
  if [ -z "$PY3" ]; then
    echo "  ✗ python3 not found — install Xcode Command Line Tools: xcode-select --install"
    exit 1
  fi
  mkdir -p "$PY_SHIM_DIR"
  rm -f "$PY_SHIM_DIR/python"
  cat > "$PY_SHIM_DIR/python" <<EOF
#!/bin/sh
exec "$PY3" "\$@"
EOF
  chmod +x "$PY_SHIM_DIR/python"
  export PATH="$PY_SHIM_DIR:$PATH"
  echo "  ✓ shimmed python → $PY3 (wrapper script)"
fi

# ── Clean up leftover dmg mounts from previous (failed) packs ──
#
# electron-builder mounts each dmg it writes; if a previous run crashed
# or raced, the mount stays attached and the next build fails with
# 'hdiutil detach /dev/diskN: Exit code 1'. Force-detach all mounted
# images (any user-session mount is fair game — we're about to build
# new ones anyway).
echo "  • Cleaning up leftover dmg mounts..."
DETACHED=0
for d in $(hdiutil info 2>/dev/null | awk '/^\/dev\/disk/{print $1}'); do
  # Heuristic: only detach disks whose mount path references our output dir
  # OR whose name looks like our product. Safer than nuking every mount.
  if hdiutil info 2>/dev/null | grep -B1 "$d" | grep -qi "crew deck\|electron"; then
    hdiutil detach -force "$d" 2>/dev/null && DETACHED=$((DETACHED + 1)) || true
  fi
done
# Absolute fallback: any dmg mount with 'Raft Deck' in its mount path.
mount | awk '/Raft Deck/{print $3}' | while read -r mp; do
  [ -n "$mp" ] && hdiutil detach -force "$mp" 2>/dev/null || true
done
if [ $DETACHED -gt 0 ]; then
  echo "    detached $DETACHED stale mount(s)"
fi

# ── Build ──
cd "$PROJECT_DIR/app"
npm run make

echo ""
echo "  ✓ Done. Artifacts in:"
echo "    $PROJECT_DIR/app/release/"
echo ""
ls -lh "$PROJECT_DIR/app/release/"*.dmg 2>/dev/null || true
echo ""
