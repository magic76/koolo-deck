#!/bin/bash
# Release Crew Deck — one-shot script (Tauri).
# LLM runs this after bumping version + commit. Script handles:
#   pre-check → tauri build → bundle → tag → push → GHE release → transfer upload
#   → Apps Script → Confluence → post-check
# Exit 0 = all pass, 1 = any check fail (abort).
#
# Usage: bash scripts/release.sh <version> <notes_file>
# Example: bash scripts/release.sh 0.9.0 /tmp/release-notes-0.9.0.md
set -euo pipefail

VERSION="${1:?usage: $0 <version> <notes_file>}"
NOTES_FILE="${2:?usage: $0 <version> <notes_file>}"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

REPO="ly-x/crew-deck-installer"
APPS_SCRIPT="https://script.google.com/macros/s/AKfycbyZS7jmqpPA3McN9bp9cLHvJ5aO3lDeavRQkkXIAjmkPc6ypOsPaBst8HCp4FZUfCgQ/exec"
APPS_TOKEN="CHANGE_ME_SECRET"
CF_PAGE=560548802
# URL-safe bundle name. Must match ASSET_SLUG in
# src-tauri/src/ws_hub/auto_download.rs (GHE fallback URL builds from this).
ZIP_NAME="crew-deck-$VERSION-arm64-bundle.zip"
ZIP_PATH="app/release/$ZIP_NAME"

step() { echo ""; echo "═══ $* ═══"; }
abort() { echo "❌ ABORT: $*"; exit 1; }

# ── 1. Pre-check ──
step "Pre-release check"
bash scripts/pre-release-check.sh "$VERSION" || abort "pre-check failed"

# ── 2. Tauri build (renderer + Rust + bundle .app + .dmg) ──
step "Tauri build"
export RUSTC_WRAPPER=sccache
cd src-tauri && cargo tauri build || abort "cargo tauri build failed"
cd "$REPO_ROOT"

# ── 2b. Wrap .app into user-facing bundle zip ──
step "Bundle"
bash scripts/make-release-bundle.sh "$VERSION" || abort "bundle script failed"
[ -f "$ZIP_PATH" ] || abort "bundle zip not found: $ZIP_PATH"

# ── 3. Tag + push ──
step "Tag + push"
git tag "v$VERSION"
git push origin main
git push origin "v$VERSION"

# ── 4+5. Parallel: GHE release + Transfer upload ──
step "Upload (GHE + Transfer in parallel)"
HIGHLIGHT=$(head -1 "$NOTES_FILE" | sed 's/^## //')
GHE_LOG=$(mktemp)
TRANSFER_LOG=$(mktemp)

GH_HOST=git.toolsfdg.net gh release create "v$VERSION" \
  --repo "$REPO" \
  --title "Crew Deck v$VERSION" \
  --notes-file "$NOTES_FILE" \
  "$ZIP_PATH" >"$GHE_LOG" 2>&1 &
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

# ── 6. Create + upload install script ──
TMP_INSTALL=$(mktemp /tmp/crew-deck-$VERSION-install.XXXXXX.sh)
cat > "$TMP_INSTALL" << INSTALL_EOF
#!/bin/bash
set -e
ZIP_URL="$BUNDLE_URL"
# Detect existing install location — prefer system /Applications over
# ~/Applications so the update lands where the user actually launches
# from (Dock, Spotlight, Finder all point to the first match).
if [ -d "/Applications/Crew Deck.app" ]; then
  INSTALL_DIR="/Applications"
elif [ -d "\${HOME}/Applications/Crew Deck.app" ]; then
  INSTALL_DIR="\${HOME}/Applications"
else
  INSTALL_DIR="\${HOME}/Applications"
  mkdir -p "\$INSTALL_DIR"
fi
TMP=\$(mktemp -d)
cd "\$TMP"
echo "Downloading Crew Deck $VERSION..."
curl -sL "\$ZIP_URL" -o crew-deck.zip
echo "Extracting..."
unzip -q crew-deck.zip -d crew-deck-extracted
APP_PATH=\$(find crew-deck-extracted -name "Crew Deck.app" -maxdepth 3 -type d | head -1)
[ -z "\$APP_PATH" ] && echo "❌ app not found" && exit 1
echo "Installing to \$INSTALL_DIR..."
rm -rf "\$INSTALL_DIR/Crew Deck.app"
cp -R "\$APP_PATH" "\$INSTALL_DIR/"
xattr -cr "\$INSTALL_DIR/Crew Deck.app" 2>/dev/null || true
rm -rf "\$TMP"
echo "✅ Crew Deck $VERSION installed at \$INSTALL_DIR/Crew Deck.app"
echo "💡 If the app is running, quit it (Cmd+Q) and relaunch to pick up the new version."
INSTALL_EOF
SCRIPT_URL=$(curl -s -H "Max-Downloads: 10000" -H "Max-Days: 365" \
  --upload-file "$TMP_INSTALL" \
  "https://transfer.toolsfdg.net/crew-deck-$VERSION-install.sh")
rm -f "$TMP_INSTALL"
echo "SCRIPT_URL=$SCRIPT_URL"

# ── 7. Update Apps Script (URL must end .zip for auto-update) ──
step "Apps Script"
NOTES_ENC=$(python3 -c "import urllib.parse; print(urllib.parse.quote('$HIGHLIGHT'))")
curl -sL "$APPS_SCRIPT?action=updateVersion&token=$APPS_TOKEN&version=$VERSION&url=$BUNDLE_URL&notes=$NOTES_ENC"
echo ""
echo "verify:"
curl -sL "$APPS_SCRIPT"

# ── 8. Update Confluence (only first crew-deck-X.X.X-install.sh URL) ──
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

# ── 8b. Build + upload x86_64 bundle (for Intel Macs, no Confluence) ──
step "x86_64 bundle (Intel Mac)"
X86_BINARIES="$REPO_ROOT/src-tauri/binaries/mcp_proxy-x86_64-apple-darwin"
if [ ! -f "$X86_BINARIES" ]; then
  cp "$REPO_ROOT/src-tauri/binaries/mcp_proxy-aarch64-apple-darwin" "$X86_BINARIES"
fi
cd "$REPO_ROOT/src-tauri"
RUSTC_WRAPPER=sccache cargo build --target x86_64-apple-darwin --bin mcp_proxy 2>&1 | tail -3
cp target/x86_64-apple-darwin/debug/mcp_proxy "$X86_BINARIES"
cargo tauri build --target x86_64-apple-darwin 2>&1 | tail -3
X86_APP="$REPO_ROOT/src-tauri/target/x86_64-apple-darwin/release/bundle/macos/Crew Deck.app"
X86_ZIP="$REPO_ROOT/app/release/crew-deck-$VERSION-x86_64.zip"
cd "$(dirname "$X86_APP")"
zip -r -X "$X86_ZIP" "Crew Deck.app" 2>&1 | tail -3
X86_URL=$(curl -s -H "Max-Downloads: 10000" -H "Max-Days: 365" \
  --upload-file "$X86_ZIP" \
  "https://transfer.toolsfdg.net/crew-deck-$VERSION-x86_64.zip")
echo "X86_BUNDLE_URL=$X86_URL"

cd "$REPO_ROOT"

# ── 9. Post-check ──
step "Post-release check"
bash scripts/post-release-check.sh "$VERSION" "$ZIP_PATH" || abort "post-check failed — do NOT send the Telegram release notification"

# ── 10. Print install methods ──
step "Done"
echo "══════════════════════════════════════════════════"
echo "Crew Deck v$VERSION released!"
echo ""
echo "1️⃣  Auto-update (in-app):"
echo "    Settings → Check now → Download → Restart"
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
echo "X86_BUNDLE_URL=$X86_URL"
