#!/bin/bash
set -e

SHELL_RC="$HOME/.zshrc"
MARKER="# >>> gitr >>>"
MARKER_END="# <<< gitr <<<"

echo ""
echo "  ╔═══════════════════════════════════╗"
echo "  ║   gitr - Quick Branch Switcher    ║"
echo "  ╚═══════════════════════════════════╝"
echo ""

# ─── Check git ───
if ! command -v git &>/dev/null; then
  echo "  git is required but not found."
  exit 1
fi
echo "  ✓ git found: $(git --version)"

# ─── Install to .zshrc ───

# Remove old installation if exists
if grep -q "$MARKER" "$SHELL_RC" 2>/dev/null; then
  sed -i '' "/$MARKER/,/$MARKER_END/d" "$SHELL_RC"
fi

cat >> "$SHELL_RC" << 'GITR_EOF'
# >>> gitr >>>
gitr() {
  local branches=($(git reflog --format='%gs' | grep 'checkout: moving' | sed 's/checkout: moving from .* to //' | awk '!seen[$0]++' | head -15))

  if [[ ${#branches[@]} -eq 0 ]]; then
    echo "  No branch switches found."
    return
  fi

  local current=$(git branch --show-current 2>/dev/null)
  echo ""
  local i=1
  for b in "${branches[@]}"; do
    if [[ "$b" == "$current" ]]; then
      echo "  \033[33m$i.\033[0m \033[32m$b (current)\033[0m"
    else
      echo "  \033[33m$i.\033[0m $b"
    fi
    ((i++))
  done
  echo ""
  echo -n "  Switch to # (Enter to cancel): "
  read choice
  [[ -z "$choice" ]] && return

  local target="${branches[$choice]}"
  if [[ -n "$target" ]]; then
    git checkout "$target"
  else
    echo "  Invalid selection."
  fi
}
# <<< gitr <<<
GITR_EOF

echo ""
echo "  ✓ gitr installed to $SHELL_RC"
echo ""
echo "  Usage: cd into any git repo, then type:"
echo ""
echo "    gitr"
echo ""
echo "  Shows recent branches, pick a number to switch."
echo ""
echo "  Run 'source ~/.zshrc' or open a new terminal to start."
echo ""
