#!/usr/bin/env node
// Crew Deck — SessionStart hook: inject load_my_persona()
//
// Fires on new session (startup) and /clear. Asks pty-server to inject
// load_my_persona() into this terminal's PTY after a short delay.
//
// Skips: resume (context still has persona), compact (summary retains it).
// Uses built-in http module — zero external dependencies.

const http = require('http');

const HOOK_PORT = 18317;
const SESSION_ID = process.env.CREW_DECK_SESSION_ID || '';

// Must consume stdin to avoid Claude Code blocking.
let stdinData = '';
const deadline = setTimeout(() => process.exit(0), 5000);
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => (stdinData += chunk));
process.stdin.on('end', () => {
  clearTimeout(deadline);
  if (!SESSION_ID) process.exit(0);

  // Only fire on startup + clear. Skip resume + compact.
  let source = '';
  try {
    const payload = JSON.parse(stdinData);
    source = payload.source || '';
  } catch {}
  if (source === 'resume' || source === 'compact') process.exit(0);

  // Say why it fired: the hub debounces a duplicate `startup` (a second copy of
  // this hook, a respawning terminal) but always lets `clear` through.
  const body = JSON.stringify({ sessionId: SESSION_ID, source });
  const req = http.request({
    hostname: '127.0.0.1',
    port: HOOK_PORT,
    path: '/inject-persona',
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    timeout: 3000,
  }, (res) => {
    res.resume();
    res.on('end', () => process.exit(0));
  });
  req.on('error', () => process.exit(0));
  req.on('timeout', () => { req.destroy(); process.exit(0); });
  req.write(body);
  req.end();
});
