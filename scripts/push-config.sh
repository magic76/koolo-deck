#!/bin/bash
# Push Crew Deck config snapshot to GHE repo + Pages viewer.
#
# Repo: <user>/crew-deck-config (auto-created if missing, made public
# for Pages visibility — note: GHE Pages still require login per
# instance policy, so this is internal-sharing only).
#
# Pushes to crew-deck/ subdir:
#   crew-deck-config.json — agentRoles + layout fields + meta
#   index.html            — single-file viewer (no external deps)
#
# Re-runnable: detects existing files via gh api and passes sha for
# update (otherwise creates).

set -euo pipefail

GHE_HOST=git.toolsfdg.net
REPO=ly-x/crew-deck-config
SUBDIR=crew-deck
STATE_FILE="$HOME/.crew-deck/state.json"

if [ ! -f "$STATE_FILE" ]; then
  echo "✗ $STATE_FILE not found. Run Crew Deck at least once to seed config."
  exit 1
fi

# Resolve current GHE user for the default repo name
USER=$(GH_HOST=$GHE_HOST gh api user --jq .login 2>/dev/null || echo "")
REPO="${USER}/crew-deck-config"

# Create repo if missing (public so Pages can serve it)
if ! GH_HOST=$GHE_HOST gh repo view "$REPO" >/dev/null 2>&1; then
  echo "→ Creating $REPO (public)…"
  GH_HOST=$GHE_HOST gh repo create "$REPO" --public --confirm >/dev/null
fi

# Enable Pages if not already enabled
if ! GH_HOST=$GHE_HOST gh api "repos/$REPO/pages" >/dev/null 2>&1; then
  echo "→ Enabling Pages on $REPO…"
  GH_HOST=$GHE_HOST gh api -X POST "repos/$REPO/pages" \
    -f 'source[branch]=main' -f 'source[path]=/' >/dev/null
fi

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

# Build crew-deck-config.json
node -e '
const fs = require("fs");
const os = require("os");
const crypto = require("crypto");
const state = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
const pick = [
  "agentRoles", "gridLayoutSpec", "gridSlotRoles", "gridColFrs",
  "gridRowFrs", "inGridTerminalIds", "termOrder", "termLayoutMode",
  "notifySoundEnabled", "appMode", "sidebarMode", "showOfficeButton",
  "petEnabled", "notchHelperEnabled", "officeOpen",
  "teamGroups", "sharedRoles", "modelList", "opencodeModelList",
].reduce((acc, k) => { if (k in state) acc[k] = state[k]; return acc; }, {});
const host = os.hostname();
const user = os.userInfo().username;
const machineId = crypto.createHash("sha256").update(`${host}:${user}`).digest("hex").slice(0, 16);

let mcpServers = [];
try {
  const cj = JSON.parse(fs.readFileSync(os.homedir() + "/.claude.json", "utf8"));
  if (cj.mcpServers && typeof cj.mcpServers === "object") {
    mcpServers = Object.entries(cj.mcpServers).map(([name, v]) => ({
      name,
      command: v.command || null,
      args: v.args || null,
      env: v.env || null,
    }));
  }
} catch {}

let codex = {};
try {
  const toml = fs.readFileSync(os.homedir() + "/.codex/config.toml", "utf8");
  const modelMatch = toml.match(/^model\s*=\s*"([^"]+)"/m);
  const reMatch = toml.match(/^model_reasoning_effort\s*=\s*"([^"]+)"/m);
  if (modelMatch) codex.model = modelMatch[1];
  if (reMatch) codex.model_reasoning_effort = reMatch[1];
} catch {}

function readMemoryDir(dir) {
  try {
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir)
      .filter(f => f.endsWith(".md"))
      .map(f => {
        const content = fs.readFileSync(join(dir, f), "utf8");
        return { file: f, content };
      });
  } catch { return []; }
}
const path = require("path");
const { join } = path;
const sharedMemory = readMemoryDir(join(os.homedir(), ".claude", "memory"));
const projectMemory = readMemoryDir(join(os.homedir(), ".claude", "projects", "-Users-ly-x-git-crew-deck", "memory"));

const out = {
  ...pick,
  mcpServers,
  memory: { shared: sharedMemory, project: projectMemory },
  _meta: {
    exportedAt: new Date().toISOString(),
    machineId, host, user,
    schemaVersion: 3,
  },
};
fs.writeFileSync(process.argv[2], JSON.stringify(out, null, 2));
console.error("  roles:", pick.agentRoles?.length || 0, "| mcp:", mcpServers.length, "| memory:", sharedMemory.length + projectMemory.length);
' "$STATE_FILE" "$TMP/crew-deck-config.json"

# Inline viewer HTML (kept in repo for version control)
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
VIEWER_SRC="$SCRIPT_DIR/config-viewer.html"
if [ ! -f "$VIEWER_SRC" ]; then
  echo "✗ $VIEWER_SRC not found."
  exit 1
fi
cp "$VIEWER_SRC" "$TMP/index.html"

# Push files via gh api PUT (handles create + update via sha)
put_file() {
  local path="$1"
  local file="$2"
  local msg="$3"
  local content
  content=$(base64 -i "$file")
  local sha
  sha=$(GH_HOST=$GHE_HOST gh api "repos/$REPO/contents/$path" --jq .sha 2>/dev/null || echo "")
  local args=(-X PUT "repos/$REPO/contents/$path" -f message="$msg" -f content="$content")
  if [ -n "$sha" ] && [ "$sha" != "null" ]; then
    args+=(-f sha="$sha")
  fi
  GH_HOST=$GHE_HOST gh api "${args[@]}" --jq '.commit.sha[:7] + "  " + .content.path' 2>&1
}

echo "→ Pushing to $REPO/$SUBDIR/…"
put_file "$SUBDIR/crew-deck-config.json" "$TMP/crew-deck-config.json" "chore: update crew-deck-config.json"
put_file "$SUBDIR/index.html" "$TMP/index.html" "chore: update viewer"

# Trigger Pages rebuild
GH_HOST=$GHE_HOST gh api -X POST "repos/$REPO/pages/builds" >/dev/null 2>&1 || true

PAGES_URL="https://$GHE_HOST/pages/$REPO/$SUBDIR/"
echo ""
echo "✅ Pushed."
echo "   Pages: $PAGES_URL"
echo "   Repo:  https://$GHE_HOST/$REPO"
