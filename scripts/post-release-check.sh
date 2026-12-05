#!/bin/bash
# Post-release check — run AFTER all uploads. Fail = don't send the Telegram release notification.
# Usage: bash scripts/post-release-check.sh <version> <bundle_zip_path>
# Exit 0 = pass, 1 = fail.
set -uo pipefail

VERSION="${1:?usage: $0 <version> <bundle_zip_path>}"
ZIP_PATH="${2:?usage: $0 <version> <bundle_zip_path>}"
REPO="ly-x/crew-deck-installer"
APPS_SCRIPT="https://script.google.com/macros/s/AKfycbyZS7jmqpPA3McN9bp9cLHvJ5aO3lDeavRQkkXIAjmkPc6ypOsPaBst8HCp4FZUfCgQ/exec"
CF_PAGE=560548802

FAIL=0
warn() { echo "❌ $*"; FAIL=1; }
ok() { echo "✓ $*"; }

# 1. Apps Script: version + url ends with .zip
APPS_JSON=$(curl -sL "$APPS_SCRIPT")
APPS_VER=$(echo "$APPS_JSON" | python3 -c "import sys,json; print(json.load(sys.stdin).get('version',''))" 2>/dev/null)
APPS_URL=$(echo "$APPS_JSON" | python3 -c "import sys,json; print(json.load(sys.stdin).get('url',''))" 2>/dev/null)

if [ "$APPS_VER" = "$VERSION" ]; then
  ok "Apps Script version: $APPS_VER"
else
  warn "Apps Script version: $APPS_VER (expected $VERSION)"
fi

if [[ "$APPS_URL" == *.zip ]]; then
  ok "Apps Script url ends .zip: $APPS_URL"
else
  warn "Apps Script url not .zip: $APPS_URL"
fi

# 2. Confluence: current versioned install URL exists. Method 2 is a
# manual GHE-download path and intentionally has no transfer URL.
CT=$(python3 -c "import json; print(json.load(open('/Users/ly.x/.claude.json'))['mcpServers']['mcp-confluence']['headers']['X-Confluence-Token'])" 2>/dev/null)
CF_URLS=$(python3 -c "
import json,re,urllib.request
CT='$CT'; PAGE=$CF_PAGE
req=urllib.request.Request(f'https://confluence.toolsfdg.net/rest/api/content/{PAGE}?expand=body.storage', headers={'Authorization': f'Bearer {CT}'})
resp=urllib.request.urlopen(req)
storage=json.loads(resp.read().decode())['body']['storage']['value']
urls=set(re.findall(r'https://transfer\.toolsfdg\.net/[^\"<\s]+crew-deck[^\"<\s]*', storage))
print(len(urls))
for u in urls: print(u)
" 2>/dev/null)

URL_COUNT=$(echo "$CF_URLS" | head -1)
if [ "$URL_COUNT" -ge 1 ] && echo "$CF_URLS" | tail -n +2 | grep -q "crew-deck-$VERSION-install.sh"; then
  ok "Confluence: versioned install URL present"
else
  warn "Confluence: versioned install URL missing:\n$CF_URLS"
fi

# 3. Bundle zip integrity
if [ -f "$ZIP_PATH" ] && unzip -tq "$ZIP_PATH" >/dev/null 2>&1; then
  ok "zip integrity: $ZIP_PATH"
else
  warn "zip corrupt or missing: $ZIP_PATH"
fi

# 4. GHE release has attachment
ASSET_COUNT=$(GH_HOST=git.toolsfdg.net gh release view "v$VERSION" --repo "$REPO" --json assets --jq '.assets | length' 2>/dev/null)
if [ -n "$ASSET_COUNT" ] && [ "$ASSET_COUNT" -ge 1 ]; then
  ok "GHE release v$VERSION: $ASSET_COUNT asset(s)"
else
  warn "GHE release v$VERSION: no assets"
fi

# 5. transfer bundle URL reachable (HEAD)
BUNDLE_URL="$APPS_URL"
HTTP_CODE=$(curl -sI -o /dev/null -w "%{http_code}" "$BUNDLE_URL" 2>/dev/null)
if [ "$HTTP_CODE" = "200" ]; then
  ok "transfer bundle reachable (HTTP $HTTP_CODE)"
else
  warn "transfer bundle unreachable (HTTP $HTTP_CODE): $BUNDLE_URL"
fi

echo "---"
if [ $FAIL -eq 0 ]; then
  echo "✅ Post-release check passed"
  exit 0
else
  echo "❌ Post-release check FAILED — do NOT send the Telegram release notification"
  exit 1
fi
