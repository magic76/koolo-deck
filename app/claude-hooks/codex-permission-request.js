#!/usr/bin/env node
// Crew Deck — Codex PermissionRequest hook → pty-server bridge
//
// Codex fires PermissionRequest when a tool needs user approval. We
// forward the request to pty-server's /permission endpoint, which holds
// the response open until the user decides via the Crew Deck UI. On
// decision we emit the Codex hook contract JSON. On ANY failure
// (pty-server down, timeout, bad JSON, non-200) we fail-open: print
// nothing and exit 0 so Codex falls through to its normal terminal
// approval prompt. NEVER block the user due to our infrastructure.
//
// Uses built-in http module — zero external dependencies.

const http = require('http');

const HOOK_PORT = Number(process.env.CREW_DECK_HOOK_PORT) || 18317;
const SESSION_ID = process.env.CREW_DECK_SESSION_ID || '';
const REQ_TIMEOUT_MS = Number(process.env.CREW_DECK_PERM_TIMEOUT_MS) || 290_000;
const DEADLINE_MS = Number(process.env.CREW_DECK_HOOK_DEADLINE_MS) || 300_000;

let stdinData = '';
const deadline = setTimeout(() => process.exit(0), DEADLINE_MS);
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => (stdinData += chunk));
process.stdin.on('end', () => {
  clearTimeout(deadline);

  let parsed = {};
  try { parsed = JSON.parse(stdinData); } catch {}

  const sessionId = SESSION_ID || parsed.session_id || '';
  const body = JSON.stringify({
    session_id: sessionId,
    codex_session_id: parsed.session_id,
    tool_name: parsed.tool_name,
    tool_input: parsed.tool_input,
    cwd: parsed.cwd,
    turn_id: parsed.turn_id,
  });

  const req = http.request({
    hostname: '127.0.0.1',
    port: HOOK_PORT,
    path: '/permission',
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    timeout: REQ_TIMEOUT_MS,
  }, (res) => {
    let data = '';
    res.setEncoding('utf8');
    res.on('data', (chunk) => (data += chunk));
    res.on('end', () => {
      try {
        const { decision } = JSON.parse(data);
        if (decision === 'allow' || decision === 'deny') {
          process.stdout.write(JSON.stringify({
            hookSpecificOutput: {
              hookEventName: 'PermissionRequest',
              decision: { behavior: decision },
            },
          }));
        }
      } catch {}
      process.exit(0);
    });
  });
  req.on('error', () => process.exit(0));
  req.on('timeout', () => { req.destroy(); process.exit(0); });
  req.write(body);
  req.end();
});
