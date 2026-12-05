#!/bin/bash
# Pack only the source code as a tarball — no build artifacts, no
# node_modules, no .git, no Swift build cache, no stray bundles.
#
# Source of truth is `git ls-files`: whatever git tracks IS the code,
# everything else (node_modules, dist, app/release, .build, untracked
# stray files like ./main.js) is excluded by construction. This avoids
# maintaining an exclude list that drifts as the project grows new
# build outputs. Compare the old approach (hand-rolled --exclude list)
# which silently shipped a 76MB Swift .build cache.
#
# Output: ../<project>-src-<version>-<stamp>.tar.gz (sibling of the
# repo so the archive doesn't land inside itself). Expect ~2MB.
#
# Recipient flow:
#   1. tar xzf <archive>
#   2. cd <project>
#   3. ./install.sh        # installs deps + builds
#   4. cd app && npm start # run the app (or ./pack.sh for a .dmg)

set -e

PROJECT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_NAME="$(basename "$PROJECT_DIR")"

# Pull version from app/package.json; fall back to 'dev' if node isn't
# around or the file is malformed.
VERSION="$(node -p "require('./app/package.json').version" 2>/dev/null || echo dev)"
STAMP="$(date +%Y%m%d-%H%M%S)"
OUT="$PROJECT_DIR/../${PROJECT_NAME}-src-${VERSION}-${STAMP}.tar.gz"

echo ""
echo "  ╔══════════════════════════════════╗"
echo "  ║   Koolo Deck — pack source code   ║"
echo "  ╚══════════════════════════════════╝"
echo ""
echo "  Source:  $PROJECT_DIR"
echo "  Output:  $OUT"
echo ""

cd "$PROJECT_DIR"

# Whitelist = git-tracked files (working tree, so uncommitted edits are
# included). Piped NUL-delimited into tar so paths with spaces survive.
# Then drop the few git-tracked-but-not-actually-source entries:
#   dist/main.js              — stale esbuild bundle, superseded by app/dist at runtime
#   .omo/run-continuation/*   — runtime session-state JSON (agent idle records),
#                               not source; tracked by accident despite .gitignore
# BSD grep supports -z (NUL-delimited) unlike BSD sed.
#
# BSD tar -s '|^|crew-deck/|' prepends the project dir so the archive
# extracts into a single crew-deck/ folder (matches the old pack-code.sh
# behavior the recipient instructions expect), rather than scattering
# files into the cwd.
git ls-files -z \
  | grep -zv -E '^dist/main\.js$|^\.omo/' \
  | tar --null --no-recursion -T - -s "|^|${PROJECT_NAME}/|" -cf - \
  | gzip -n > "$OUT"

SIZE="$(du -h "$OUT" | cut -f1)"
FILES="$(tar tzf "$OUT" | grep -v '/$' | wc -l | tr -d ' ')"

echo "  ✓ Done."
echo "    size:  $SIZE"
echo "    files: $FILES"
echo ""
echo "  Send the archive to the recipient. They should:"
echo "    1. tar xzf $(basename "$OUT")"
echo "    2. cd $PROJECT_NAME"
echo "    3. ./install.sh      # installs deps + builds"
echo "    4. cd app && npm start  # run the app"
echo ""
