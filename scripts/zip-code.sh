#!/usr/bin/env bash
# Zip the crew-deck source code (excluding build artifacts + node_modules).
# Usage: bash scripts/zip-code.sh [output.zip]
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUTPUT="${1:-/tmp/crew-deck-code-$(date +%Y%m%d).zip}"

cd "$REPO_ROOT"
zip -r -X "$OUTPUT" . \
  -x "src-tauri/target/*" \
  -x "src-tauri/binaries/*" \
  -x "app/node_modules/*" \
  -x "app/renderer/node_modules/*" \
  -x "app/renderer/dist/*" \
  -x "extension/node_modules/*" \
  -x "extension/dist/*" \
  -x "mcp-bridge/node_modules/*" \
  -x "notch-helper/.build/*" \
  -x "node_modules/*" \
  -x ".git/*" \
  -x "app/release/*" \
  -x ".omo/*" \
  -x "*.log" \
  -x "*.pcm" \
  -x "*.DS_Store" \
  2>&1 | tail -3

echo "✅ Code zipped: $OUTPUT"
ls -lh "$OUTPUT" | awk '{print "Size:", $5}'
