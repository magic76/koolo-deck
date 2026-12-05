#!/usr/bin/env bash
# E2E smoke test: simulate an extension annotation via WS.
# Verifies the full path: WS connect → annotation → pty-server ack.
# Usage: bash scripts/test-annotation.sh [targetRole]
#   targetRole defaults to the active role.
set -euo pipefail

ROLE="${1:-}"
cd "$(dirname "$0")/../pty-server"

node -e "
const WebSocket = require('ws');
const role = '${ROLE}';

const ws = new WebSocket('ws://127.0.0.1:' + (process.env.CREW_DECK_PORT || '18316'));
let gotAck = false;

ws.on('open', () => {
  console.log('[test] connected to pty-server');
  ws.send(JSON.stringify({
    type: 'annotation',
    targetRole: role || undefined,
    description: 'E2E smoke test — auto-generated, ignore.',
    pageUrl: 'https://test.local/smoke',
    pageTitle: 'Smoke Test',
    screenshots: [],
  }));
  console.log('[test] annotation sent' + (role ? ' → role=' + role : ' → active role'));
});

ws.on('message', (raw) => {
  const msg = JSON.parse(raw.toString());
  if (msg.type === 'annotation_ack') {
    gotAck = true;
    console.log('[test] ✅ ack received — taskId=' + msg.taskId + ' worker=' + msg.worker + ' attempt=' + msg.attempt);
    ws.close();
  } else if (msg.type === 'annotation_error') {
    console.error('[test] ❌ error:', msg.error);
    ws.close();
    process.exit(1);
  }
});

ws.on('close', () => {
  if (!gotAck) {
    console.error('[test] ❌ WS closed without ack');
    process.exit(1);
  }
  process.exit(0);
});

ws.on('error', (e) => {
  console.error('[test] ❌ WS error:', e.message);
  process.exit(1);
});

setTimeout(() => {
  if (!gotAck) {
    console.error('[test] ❌ timeout (3s) — no ack received');
    ws.close();
    process.exit(1);
  }
}, 3000);
" 2>&1
