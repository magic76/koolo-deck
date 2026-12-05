#!/bin/bash
# Release Crew Deck (Tauri build) — one-shot script.
#
# Sister to scripts/release.sh (Electron). This one builds the Tauri MVP:
#   cargo build mcp_proxy + stage sidecar + cargo-tauri build → .app + .dmg
#   → wrap .app into bundle zip + helpers → tag → push → GHE release
#   → transfer upload → install script → Apps Script → Confluence → post-check
#
# Differences from Electron release.sh:
#   - Build: cargo-tauri build (not `npm run make` / electron-builder)
#   - Product: "Crew Deck Tauri.app" / id com.crewdeck.tauri (NOT "Crew Deck.app")
#     → install target is ~/Applications/Crew Deck Tauri.app (separate from old
#       Electron install; different bundle id won't overwrite)
#   - Bundle zip source: src-tauri/target/release/bundle/macos/Crew Deck Tauri.app
#     (not app/release/Crew Deck-<ver>-<arch>.zip)
#   - Requires mcp_proxy sidecar staged with target-triple suffix before
#     cargo-tauri build (Tauri CLI doesn't auto-copy)
#
# Usage: bash scripts/release-tauri.sh <version> <notes_file> [--dmg-only] [--skip-check]
# Example: bash scripts/release-tauri.sh 0.9.0 /tmp/release-notes-0.9.0.md --dmg-only
#   --dmg-only    skip tag/push/GHE/transfer/Apps Script/Confluence/post-check.
#                Builds + produces .dmg + bundle zip locally for manual
#                distribution (AirDrop/USB to beta testers). No channel pollution.
#   --skip-check skip pre-release check (version match + git clean + notes).
#                For ad-hoc beta builds when worktree is dirty. Not for stable.
set -euo pipefail

VERSION="${1:?usage: $0 <version> <notes_file> [--dmg-only] [--skip-check]}"
NOTES_FILE="${2:?usage: $0 <version> <notes_file> [--dmg-only] [--skip-check]}"
DMG_ONLY=0
SKIP_CHECK=0
for arg in "${@:3}"; do
  case "$arg" in
    --dmg-only) DMG_ONLY=1 ;;
    --skip-check) SKIP_CHECK=1 ;;
  esac
done
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

REPO="ly-x/crew-deck-installer"
APPS_SCRIPT="https://script.google.com/macros/s/AKfycbyZS7jmqpPA3McN9bp9cLHvJ5aO3lDeavRQkkXIAjmkPc6ypOsPaBst8HCp4FZUfCgQ/exec"
APPS_TOKEN="CHANGE_ME_SECRET"
CF_PAGE=560548802
HELPERS_DIR="$REPO_ROOT/scripts/release-helpers"

# Tauri product name + bundle layout (from src-tauri/tauri.conf.json).
PRODUCT="Crew Deck Tauri"
APP_NAME="Crew Deck Tauri.app"
TARGET_TRIPLE="aarch64-apple-darwin"   # host triple; for x86_64 add a second pass

BUNDLE_DIR="$REPO_ROOT/src-tauri/target/release/bundle"
APP_PATH="$BUNDLE_DIR/macos/$APP_NAME"
# DMG path resolved after build (glob the dmg Tauri produced) — Tauri names
# it "<productName>_<version>_aarch64.dmg", version read from tauri.conf.json.
DMG_PATH=""

# Asset slug MUST match auto_download.rs ASSET_SLUG (GHE fallback URL template).
ASSET_SLUG="crew-deck-tauri"
ZIP_NAME="${ASSET_SLUG}-${VERSION}-arm64-bundle.zip"
STAGING="$REPO_ROOT/app/release/_tauri-staging-$VERSION"
ZIP_PATH="$REPO_ROOT/app/release/$ZIP_NAME"

step() { echo ""; echo "═══ $* ═══"; }
abort() { echo "❌ ABORT: $*"; exit 1; }

# ── 1. Pre-check ──
if [ "$SKIP_CHECK" = 1 ]; then
  step "Pre-release check (SKIPPED via --skip-check)"
else
  step "Pre-release check (Tauri)"
  FAIL=0
  # 1. tauri.conf.json version matches arg
  TAURI_VER=$(grep -m1 '"version"' src-tauri/tauri.conf.json | sed -E 's/.*"([0-9.]+)".*/\1/')
  if [ "$TAURI_VER" = "$VERSION" ]; then echo "✓ tauri.conf.json version: $VERSION"; else echo "❌ tauri.conf.json version=$TAURI_VER expected=$VERSION"; FAIL=1; fi
  # 2. git clean
  if [ -z "$(git status --short)" ]; then echo "✓ git clean"; else echo "❌ git dirty"; git status --short | head -5; FAIL=1; fi
  # 3. notes file exists
  [ -f "$NOTES_FILE" ] || { echo "❌ notes file missing: $NOTES_FILE"; FAIL=1; }
  [ "$FAIL" = 0 ] || abort "pre-check failed (use --skip-check for ad-hoc beta builds)"
  # Note: branch check skipped — Tauri MVP may ship from feat/tauri-mvp before merge to main.
  echo "  branch: $(git branch --show-current) (not enforced)"
fi

# ── 2. Build mcp_proxy sidecar + stage with target-triple suffix ──
step "Build mcp_proxy sidecar"
cd "$REPO_ROOT/src-tauri"
cargo build --release --bin mcp_proxy || abort "cargo build mcp_proxy failed"
mkdir -p binaries
cp "target/release/mcp_proxy" "binaries/mcp_proxy-${TARGET_TRIPLE}" || abort "stage sidecar failed"
echo "✓ sidecar: src-tauri/binaries/mcp_proxy-${TARGET_TRIPLE}"

# ── 3. Tauri build (.app + .dmg) ──
step "Tauri build"
cargo-tauri build || abort "cargo-tauri build failed"
cd "$REPO_ROOT"

[ -d "$APP_PATH" ] || abort "app not found: $APP_PATH"
echo "✓ app: $APP_PATH"

# Re-resolve dmg path after build (glob overwrote before build ran).
DMG_PATH="$(ls "$BUNDLE_DIR/dmg/"*.dmg 2>/dev/null | head -1)"
[ -f "$DMG_PATH" ] || abort "dmg not found in $BUNDLE_DIR/dmg/"
echo "✓ dmg: $DMG_PATH ($(du -h "$DMG_PATH" | cut -f1))"

# ── 4. Wrap .app into bundle zip with helpers (first-run.command + READ ME) ──
step "Bundle zip"
[ -d "$HELPERS_DIR" ] || abort "helpers dir missing: $HELPERS_DIR"
rm -rf "$STAGING"
mkdir -p "$STAGING"
cp -R "$APP_PATH" "$STAGING/"
cp "$HELPERS_DIR/first-run.command" "$STAGING/" 2>/dev/null || echo "  (no first-run.command helper)"
cp "$HELPERS_DIR/READ ME FIRST.txt" "$STAGING/" 2>/dev/null || echo "  (no READ ME helper)"
# xattr clean the staged app so the bundle zip itself isn't quarantined.
xattr -cr "$STAGING/$APP_NAME" 2>/dev/null || true

( cd "$REPO_ROOT/app/release" && zip -qr "$ZIP_NAME" "$(basename "$STAGING")" ) || abort "zip failed"
rm -rf "$STAGING"
[ -f "$ZIP_PATH" ] || abort "bundle zip not found: $ZIP_PATH"
echo "✓ bundle: $ZIP_PATH ($(du -h "$ZIP_PATH" | cut -f1))"

# --dmg-only: stop here. No tag/push/upload — distribute .dmg + bundle zip
# manually (AirDrop/USB). Beta channel isolation: stable Electron feed
# untouched.
if [ "$DMG_ONLY" = 1 ]; then
  step "Done (--dmg-only)"
  echo "══════════════════════════════════════════════════"
  echo "Crew Deck $VERSION (Tauri) built locally — manual distribution"
  echo ""
  echo "📦 .app:    $APP_PATH"
  echo "📦 .dmg:    $DMG_PATH ($(du -h "$DMG_PATH" | cut -f1))"
  echo "📦 bundle:  $ZIP_PATH"
  echo ""
  echo "  Give the .dmg to beta testers. After mount+drag to /Applications:"
  echo "    xattr -cr \"/Applications/$APP_NAME\""
  echo "  (or run the bundle zip's first-run.command helper)"
  echo ""
  echo "  No GHE release, no Apps Script, no Confluence — stable Electron"
  echo "  auto-update feed untouched."
  echo "══════════════════════════════════════════════════"
  exit 0
fi

# ── 5. Tag + push ──
step "Tag + push"
git tag "v$VERSION"
git push origin main
git push origin "v$VERSION"

# ── 6+7. Parallel: GHE release + Transfer upload ──
step "Upload (GHE + Transfer in parallel)"
HIGHLIGHT=$(head -1 "$NOTES_FILE" | sed 's/^## //')
GHE_LOG=$(mktemp)
TRANSFER_LOG=$(mktemp)

GH_HOST=git.toolsfdg.net gh release create "v$VERSION" \
  --repo "$REPO" \
  --title "Crew Deck v$VERSION (Tauri)" \
  --notes-file "$NOTES_FILE" \
  "$ZIP_PATH" "$DMG_PATH" >"$GHE_LOG" 2>&1 &
GHE_PID=$!

curl -s -H "Max-Downloads: 10000" -H "Max-Days: 365" \
  --upload-file "$ZIP_PATH" \
  "https://transfer.toolsfdg.net/crew-deck-$VERSION.zip" >"$TRANSFER_LOG" &
TRANSFER_PID=$!

wait $GHE_PID || { cat "$GHE_LOG"; rm -f "$GHE_LOG" "$TRANSFER_LOG"; abort "gh release create failed"; }
wait $TRANSFER_PID || { cat "$TRANSFER_LOG"; rm -f "$GHE_LOG" "$TRANSFER_LOG"; abort "transfer upload failed"; }

BUNDLE_URL=$(cat "$TRANSFER_LOG")
rm -f "$GHE_LOG" "$TRANSFER_LOG"
echo "BUNDLE_URL=$BUNDLE_URL"

# ── 8. Create + upload install script ──
TMP_INSTALL=$(mktemp /tmp/crew-deck-$VERSION-install.XXXXXX.sh)
cat > "$TMP_INSTALL" << INSTALL_EOF
#!/bin/bash
set -e
ZIP_URL="$BUNDLE_URL"
APP_NAME="$APP_NAME"
INSTALL_DIR="\${HOME}/Applications"
mkdir -p "\$INSTALL_DIR"
TMP=\$(mktemp -d)
cd "\$TMP"
echo "Downloading Crew Deck $VERSION (Tauri)..."
curl -sL "\$ZIP_URL" -o crew-deck.zip
echo "Extracting..."
unzip -q crew-deck.zip -d crew-deck-extracted
APP_PATH=\$(find crew-deck-extracted -name "\$APP_NAME" -maxdepth 3 -type d | head -1)
[ -z "\$APP_PATH" ] && echo "❌ app not found" && exit 1
echo "Installing to \$INSTALL_DIR..."
rm -rf "\$INSTALL_DIR/\$APP_NAME"
cp -R "\$APP_PATH" "\$INSTALL_DIR/"
xattr -cr "\$INSTALL_DIR/\$APP_NAME" 2>/dev/null || true
rm -rf "\$TMP"
echo "✅ Crew Deck $VERSION (Tauri) installed"
INSTALL_EOF
SCRIPT_URL=$(curl -s -H "Max-Downloads: 10000" -H "Max-Days: 365" \
  --upload-file "$TMP_INSTALL" \
  "https://transfer.toolsfdg.net/crew-deck-$VERSION-install.sh")
rm -f "$TMP_INSTALL"
echo "SCRIPT_URL=$SCRIPT_URL"

# ── 9. Update Apps Script (URL must end .zip for auto-update) ──
step "Apps Script"
NOTES_ENC=$(python3 -c "import urllib.parse; print(urllib.parse.quote('$HIGHLIGHT'))")
curl -sL "$APPS_SCRIPT?action=updateVersion&token=$APPS_TOKEN&version=$VERSION&url=$BUNDLE_URL&notes=$NOTES_ENC"
echo ""
echo "verify:"
curl -sL "$APPS_SCRIPT"

# ── 10. Update Confluence (only first crew-deck-X.X.X-install.sh URL) ──
step "Confluence"
python3 << PYEOF
import json, re, urllib.request
CT = json.load(open('/Users/ly.x/.claude.json'))['mcpServers']['mcp-confluence']['headers']['X-Confluence-Token']
PAGE = $CF_PAGE
NEW_URL = '$SCRIPT_URL'
req = urllib.request.Request(f'https://confluence.toolsfdg.net/rest/api/content/{PAGE}?expand=version,body.storage', headers={'Authorization': f'Bearer {CT}'})
resp = urllib.request.urlopen(req)
data = json.loads(resp.read().decode())
version = data['version']['number']
storage = data['body']['storage']['value']
# Replace only crew-deck-X.X.X-install.sh (versioned), NOT crew-deck-install.sh (unversioned Method 2)
new_storage = re.sub(r'https://transfer\.toolsfdg\.net/[^"<\s]+crew-deck-[0-9.]+-install\.sh', NEW_URL, storage)
new_storage = re.sub(r'v0\.\d+\.\d+', 'v$VERSION', new_storage)
body = json.dumps({'id': str(PAGE), 'type': 'page', 'title': data['title'], 'version': {'number': version + 1}, 'body': {'storage': {'value': new_storage, 'representation': 'storage'}}}).encode('utf-8')
req = urllib.request.Request(f'https://confluence.toolsfdg.net/rest/api/content/{PAGE}', data=body, headers={'Authorization': f'Bearer {CT}', 'Content-Type': 'application/json'}, method='PUT')
resp = urllib.request.urlopen(req)
print(f'Confluence updated: version {json.loads(resp.read().decode())["version"]["number"]}')
PYEOF

# ── 11. Post-check ──
step "Post-release check"
bash scripts/post-release-check.sh "$VERSION" "$ZIP_PATH" || abort "post-check failed — do NOT send the Telegram release notification"

# ── 12. Done ──
step "Done"
echo "══════════════════════════════════════════════════"
echo "Crew Deck v$VERSION (Tauri) released!"
echo ""
echo "1️⃣  Auto-update (in-app):"
echo "    Self-built updater (version_check + auto_download + apply_swap),"
echo "    parameterized via productName — see memory project_tauri_updater_research."
echo ""
echo "2️⃣  No-auth install:"
echo "    curl -sL $SCRIPT_URL | bash"
echo ""
echo "3️⃣  Manual download:"
echo "    https://git.toolsfdg.net/$REPO/releases/tag/v$VERSION"
echo "══════════════════════════════════════════════════"
echo ""
echo "GHE_URL=https://git.toolsfdg.net/$REPO/releases/tag/v$VERSION"
echo "INSTALL_URL=$SCRIPT_URL"
echo "BUNDLE_URL=$BUNDLE_URL"
echo "DMG_PATH=$DMG_PATH"
