// Tests for codex-permission-request.js
// Run: node --test app/claude-hooks/src/__tests__/codex-permission-request.test.js
//
// Uses only Node built-ins (node:test, node:assert, http, child_process).
// Each test spawns the hook script as a real child process, feeding it
// Codex-shaped stdin and asserting on stdout + exit code.

const { test } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const http = require('node:http');
const path = require('node:path');

const SCRIPT = path.join(__dirname, '..', 'codex-permission-request.js');

const STDIN = JSON.stringify({
  session_id: 'codex-test-session',
  turn_id: 'turn-1',
  tool_name: 'Bash',
  tool_input: { command: 'ls -la' },
  cwd: '/tmp',
  hook_event_name: 'PermissionRequest',
  model: 'gpt-5',
  permission_mode: 'default',
});

function runScript(env, stdin = STDIN) {
  return new Promise((resolve) => {
    const child = spawn('node', [SCRIPT], {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => (stdout += c));
    child.stderr.on('data', (c) => (stderr += c));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.write(stdin);
    child.stdin.end();
  });
}

function mockServer(port, handler) {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => handler(req, res, body));
    });
    srv.listen(port, '127.0.0.1', () => resolve(srv));
  });
}

test('B1: pty-server returns allow → stdout has allow JSON + exit 0', async () => {
  const srv = await mockServer(18399, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ decision: 'allow' }));
  });
  try {
    const { code, stdout } = await runScript({
      CREW_DECK_HOOK_PORT: '18399',
      CREW_DECK_SESSION_ID: 'crew-session-1',
      CREW_DECK_PERM_TIMEOUT_MS: '5000',
      CREW_DECK_HOOK_DEADLINE_MS: '10000',
    });
    assert.strictEqual(code, 0, `exit code should be 0, got ${code}`);
    const parsed = JSON.parse(stdout);
    assert.strictEqual(parsed.hookSpecificOutput.hookEventName, 'PermissionRequest');
    assert.strictEqual(parsed.hookSpecificOutput.decision.behavior, 'allow');
  } finally {
    srv.close();
  }
});

test('B1 variant: pty-server returns deny → stdout has deny JSON + exit 0', async () => {
  const srv = await mockServer(18398, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ decision: 'deny' }));
  });
  try {
    const { code, stdout } = await runScript({
      CREW_DECK_HOOK_PORT: '18398',
      CREW_DECK_PERM_TIMEOUT_MS: '5000',
      CREW_DECK_HOOK_DEADLINE_MS: '10000',
    });
    assert.strictEqual(code, 0, `exit code should be 0, got ${code}`);
    const parsed = JSON.parse(stdout);
    assert.strictEqual(parsed.hookSpecificOutput.hookEventName, 'PermissionRequest');
    assert.strictEqual(parsed.hookSpecificOutput.decision.behavior, 'deny');
  } finally {
    srv.close();
  }
});

test('B2: pty-server down (connection refused) → stdout empty + exit 0', async () => {
  const { code, stdout } = await runScript({
    CREW_DECK_HOOK_PORT: '18397',
    CREW_DECK_PERM_TIMEOUT_MS: '5000',
    CREW_DECK_HOOK_DEADLINE_MS: '10000',
  });
  assert.strictEqual(code, 0, `exit code should be 0, got ${code}`);
  assert.strictEqual(stdout, '', `stdout should be empty, got: ${stdout}`);
});

test('B3: timeout (server never responds) → stdout empty + exit 0', async () => {
  const srv = await mockServer(18396, (_req, _res) => {
    // Never respond — hold the connection open.
  });
  try {
    const { code, stdout } = await runScript({
      CREW_DECK_HOOK_PORT: '18396',
      CREW_DECK_PERM_TIMEOUT_MS: '500',
      CREW_DECK_HOOK_DEADLINE_MS: '3000',
    });
    assert.strictEqual(code, 0, `exit code should be 0, got ${code}`);
    assert.strictEqual(stdout, '', `stdout should be empty, got: ${stdout}`);
  } finally {
    srv.close();
  }
});
