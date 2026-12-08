#!/usr/bin/env bash
# Trusted, loopback-only browser verification; never uses the desktop HOME.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
command -v cargo >/dev/null || { echo "Rust cargo is required" >&2; exit 1; }
command -v node >/dev/null || { echo "Node is required" >&2; exit 1; }
command -v npm >/dev/null || { echo "npm is required" >&2; exit 1; }
# Fail before launching anything if either dedicated port is in use.
node -e 'const net=require("node:net"); (async()=>{for(const port of [5174,18318]) await new Promise((ok,no)=>{const s=net.createServer();s.once("error",no);s.listen(port,"127.0.0.1",()=>s.close(ok))})})().catch(e=>{console.error(e.message);process.exit(1)})'
# Only the smoke runner reuses binaries it built earlier in the same run.
TARGET_DIR="$ROOT/src-tauri/target/browser-test"
case "${1:-}" in
  "")
    # Both independent npm projects are required (renderer imports app dependencies).
    npm --prefix app ci --registry=https://registry.npmjs.org/ --no-audit --no-fund
    npm --prefix app/renderer ci --registry=https://registry.npmjs.org/ --no-audit --no-fund
    # Real frontendDist, with packaging-only sidecar checks disabled for this build.
    npm --prefix app run build:app-ui
    TAURI_CONFIG='{"bundle":{"active":false,"externalBin":[]}}' CARGO_TARGET_DIR="$TARGET_DIR" \
      cargo build --locked --manifest-path src-tauri/Cargo.toml --features dev-tools --bin ws_hub_smoke --bin mcp_proxy
    ;;
  --reuse-build)
    [[ -x "$TARGET_DIR/debug/ws_hub_smoke" && -x "$TARGET_DIR/debug/mcp_proxy" && -x app/renderer/node_modules/.bin/vite && -d app/node_modules ]] || {
      echo "Browser test build is missing; run without --reuse-build first" >&2
      exit 1
    }
    ;;
  *) echo "Usage: bash scripts/browser-test.sh [--reuse-build]" >&2; exit 2 ;;
esac
TEST_HOME="$(mktemp -d "${TMPDIR:-/tmp}/deck-browser-test.XXXXXXXX")"
HUB_PID=""; UI_PID=""
cleanup() {
  [[ -z "$UI_PID" ]] || { kill "$UI_PID" 2>/dev/null || true; wait "$UI_PID" 2>/dev/null || true; }
  [[ -z "$HUB_PID" ]] || { kill "$HUB_PID" 2>/dev/null || true; wait "$HUB_PID" 2>/dev/null || true; }
  rm -rf -- "$TEST_HOME"
}
trap cleanup EXIT
trap 'exit 130' INT TERM
mkdir -p "$TEST_HOME/.koolo-deck/bin" "$TEST_HOME/tmp"
# Fake CLIs live exclusively in this round's temporary HOME. No real agent
# binary, account, model, token, or hook configuration is consulted.
cat > "$TEST_HOME/.koolo-deck/bin/persona-smoke-cli" <<'PERSONA_CLI'
#!/bin/sh
set -eu
[ "$CREW_DECK_BROWSER_TEST" = 1 ] && [ "$CREW_DECK_PORT" = 18318 ] || exit 2
stty -echo
printf 'DECK_PERSONA_CLI:%s\n' "$(basename "$0")"
printf 'DECK_PERSONA_SESSION:%s\n' "$CREW_DECK_SESSION_ID"
for arg in "$@"; do printf 'DECK_PERSONA_ARG:%s\n' "$arg"; done
printf 'DECK_PERSONA_WAITING\nWelcome back\n'
while IFS= read -r line; do
  case "$line" in
    'load_my_persona()') printf 'DECK_PERSONA_INPUT:load_my_persona()\n' ;;
    'persona-success') node "$DECK_PERSONA_MCP_SCRIPT" load_my_persona '{}' ;;
    'exit') exit 0 ;;
    *) printf 'DECK_PERSONA_OTHER_INPUT\n' ;;
  esac
done
PERSONA_CLI
chmod 700 "$TEST_HOME/.koolo-deck/bin/persona-smoke-cli"
for cli in claude codex opencode agy; do
  ln -s persona-smoke-cli "$TEST_HOME/.koolo-deck/bin/$cli"
done
STATE="$TEST_HOME/.koolo-deck/state.json"
ROUND_ID="${CREW_DECK_BROWSER_TEST_ROUND_ID:-manual-$$}"
[[ "$ROUND_ID" =~ ^[a-zA-Z0-9-]+$ ]] || { echo "Invalid browser-test round ID" >&2; exit 1; }
printf '{"welcomeDismissed":true,"helperBootstrapped":true,"agentRoles":[],"terminalCmd":"/bin/sh","startCmd":"/bin/sh","_deckSmokeRound":"%s"}\n' "$ROUND_ID" > "$STATE"
echo "Browser test round identity: $ROUND_ID"
# Strip inherited credentials; the test shell can use the built MCP proxy on PATH.
env -i HOME="$TEST_HOME" TMPDIR="$TEST_HOME/tmp" PATH="$TEST_HOME/.koolo-deck/bin:$TARGET_DIR/debug:$PATH" DECK_PERSONA_MCP_SCRIPT="$ROOT/scripts/browser-smoke-mcp.mjs" SHELL=/bin/sh LANG=en_US.UTF-8 CREW_DECK_BROWSER_TEST=1 CREW_DECK_BROWSER_TEST_ROUND_ID="$ROUND_ID" CREW_DECK_ROLE_BIND_TIMEOUT_MS="${CREW_DECK_ROLE_BIND_TIMEOUT_MS:-5000}" "$TARGET_DIR/debug/ws_hub_smoke" &
HUB_PID=$!
# Wait for the real listener (and fail if the child dies).
for i in {1..100}; do
  kill -0 "$HUB_PID" 2>/dev/null || { echo "Test hub exited" >&2; exit 1; }
  if node -e 'const s=require("node:net").connect(18318,"127.0.0.1",()=>{s.destroy();process.exit(0)});s.on("error",()=>process.exit(1));setTimeout(()=>process.exit(1),200)' 2>/dev/null; then break; fi
  if [[ "$i" == 100 ]]; then echo "Test hub did not become ready" >&2; exit 1; fi
  sleep .1
done
(
  cd "$ROOT/app/renderer"
  exec env -i HOME="$TEST_HOME" TMPDIR="$TEST_HOME/tmp" PATH="$PATH" CREW_DECK_BROWSER_TEST_STATE="$STATE" ./node_modules/.bin/vite --mode browser-test --host 127.0.0.1 --port 5174 --strictPort
) &
UI_PID=$!
echo "Browser verification: http://127.0.0.1:5174/sidepanel.html (fresh browser context)"
while kill -0 "$UI_PID" 2>/dev/null && kill -0 "$HUB_PID" 2>/dev/null; do sleep 1; done
echo "Browser verification service exited" >&2
exit 1
