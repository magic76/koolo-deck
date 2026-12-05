#!/bin/bash
set -e

GHE_HOST="git.toolsfdg.net"
SHELL_RC="$HOME/.zshrc"
MARKER="# >>> prlist >>>"
MARKER_END="# <<< prlist <<<"

echo ""
echo "  ╔═══════════════════════════════════╗"
echo "  ║      prlist - GHE PR Dashboard    ║"
echo "  ╚═══════════════════════════════════╝"
echo ""

# ─── Step 1: Check / Install gh CLI ───
if ! command -v gh &>/dev/null; then
  echo "  [1/3] gh CLI not found. Installing..."
  if command -v brew &>/dev/null; then
    brew install gh
  else
    echo ""
    echo "  Homebrew not found. Please install gh manually:"
    echo "    https://cli.github.com/"
    echo ""
    exit 1
  fi
else
  echo "  [1/3] gh CLI found: $(gh --version | head -1)"
fi

# ─── Step 2: Check / Auth GHE ───
if ! GH_HOST=$GHE_HOST gh auth status &>/dev/null 2>&1; then
  echo "  [2/3] Not logged in to $GHE_HOST. Starting auth..."
  echo ""
  echo "  Choose 'GitHub Enterprise Server' and enter: $GHE_HOST"
  echo "  Choose 'HTTPS' and 'Login with a web browser'"
  echo ""
  gh auth login --hostname "$GHE_HOST"
else
  local_user=$(GH_HOST=$GHE_HOST gh api user --jq '.login' 2>/dev/null || echo "authenticated")
  echo "  [2/3] Already logged in to $GHE_HOST ($local_user)"
fi

# ─── Step 3: Check python3 ───
if ! command -v python3 &>/dev/null; then
  echo ""
  echo "  python3 is required but not found."
  echo "  Install via: brew install python3"
  exit 1
fi

# ─── Step 4: Configure repos ───
echo "  [3/3] Configuring repos..."
echo ""

DEFAULT_REPOS="fe/bomni-crm be/admin-ui mono/mono"
echo "  Default repos: $DEFAULT_REPOS"
echo -n "  Enter repos (space-separated, or press Enter for defaults): "
read -r custom_repos

if [[ -n "$custom_repos" ]]; then
  REPOS="$custom_repos"
else
  REPOS="$DEFAULT_REPOS"
fi

# Build the repos array string
REPOS_ARRAY=""
for repo in $REPOS; do
  REPOS_ARRAY+="\"$repo\" "
done
REPOS_ARRAY=$(echo "$REPOS_ARRAY" | sed 's/ $//')

# ─── Step 5: Install to .zshrc ───

# Remove old installation if exists
if grep -q "$MARKER" "$SHELL_RC" 2>/dev/null; then
  sed -i '' "/$MARKER/,/$MARKER_END/d" "$SHELL_RC"
fi

cat >> "$SHELL_RC" << PRLIST_EOF
$MARKER
prlist() {
  local repos=($REPOS_ARRAY)
  local all_lines=()
  local idx=1
  local ghe_host="$GHE_HOST"
  local author="\${1:-@me}"
  local author_label=\$([[ "\$author" == "@me" ]] && echo "my" || echo "\$author's")

  _pr_render() {
    python3 -c "
import sys,json
data = json.load(sys.stdin)
for p in data:
    checks = p.get('statusCheckRollup') or []
    states = [c.get('state','') for c in checks]
    if any(s == 'FAILURE' or s == 'ERROR' for s in states):
        icon = '\033[31m✗\033[0m'
    elif any(s == 'PENDING' for s in states):
        icon = '\033[33m●\033[0m'
    elif any(s == 'SUCCESS' for s in states):
        icon = '\033[32m✓\033[0m'
    else:
        icon = '\033[90m○\033[0m'
    print(f'PR|{icon} {p[\"title\"]}  \033[90m{p[\"url\"]}\033[0m')
    for c in checks:
        s = c.get('state','')
        name = c.get('context','')
        desc = c.get('description','') or ''
        if s == 'SUCCESS':
            ci = '\033[32m✓\033[0m'
        elif s in ('FAILURE','ERROR'):
            ci = '\033[31m✗\033[0m'
        elif s == 'PENDING':
            ci = '\033[33m●\033[0m'
        else:
            ci = '\033[90m○\033[0m'
        desc_part = f' \033[90m— {desc}\033[0m' if desc else ''
        print(f'CK|      {ci} {name}{desc_part}')
" 2>/dev/null
  }

  echo ""
  for repo in "\${repos[@]}"; do
    local result=\$(GH_HOST=\$ghe_host gh pr list --repo "\$repo" --author "\$author" --json title,url,statusCheckRollup --limit 20 2>/dev/null)
    local rendered=\$(echo "\$result" | _pr_render)
    [[ -z "\$rendered" ]] && continue

    echo "  \033[36m[\$repo]\033[0m"
    while IFS= read -r line; do
      local type="\${line%%|*}"
      local content="\${line#*|}"
      if [[ "\$type" == "PR" ]]; then
        echo "    \033[33m\$idx.\033[0m \$content"
        all_lines+=("\$content")
        ((idx++))
      else
        echo "    \$content"
      fi
    done <<< "\$rendered"
    echo ""
  done

  if [[ \${#all_lines[@]} -eq 0 ]]; then
    echo "  No open PRs found for \$author_label."
    return
  fi

  trap "echo ''; return" INT
  while true; do
    echo -n "  Open PR # (Ctrl+C to quit): "
    read choice || break
    [[ -z "\$choice" ]] && continue

    local selected="\${all_lines[\$choice]}"
    local url=\$(echo "\$selected" | grep -oE 'https://[^ ]+' | sed 's/\x1b\[[0-9;]*m//g')
    if [[ -n "\$url" ]]; then
      open "\$url"
    else
      echo "  Invalid selection."
    fi
  done
  trap - INT
}
$MARKER_END
PRLIST_EOF

echo ""
echo "  ✓ prlist installed to $SHELL_RC"
echo "  Repos: $REPOS"
echo ""
echo "  Usage:"
echo "    prlist           # your PRs"
echo "    prlist <user>    # someone else's PRs"
echo ""
echo "  Run 'source ~/.zshrc' or open a new terminal to start."
echo ""
