#!/usr/bin/env node
// Crew Deck — Stop hook → idle tracker
//
// Claude Code fires the Stop hook when the model finishes a turn (no
// more tool calls / output coming). We forward an `agent_stopped`
// frame to pty-server so it can mark the role as idle with an explicit
// signal instead of inferring from "no PTY output for N seconds".
//
// Pure observational. Stop hooks can't block — we shadow the event
// for our own bookkeeping.
//
// Channel: ws://localhost:18316 — pty-server. Message type:
//   { type: "agent_stopped", sessionId, role, at }
//
// Fail-silent: any error swallowed (Claude Code's session is
// independent of this hook).

const WS = require('ws');

const PTY_WS_URL = process.env.CREW_DECK_WS_URL || 'ws://localhost:18316';
const SESSION_ID =
  process.env.CREW_DECK_SESSION_ID ||
  process.env.CLAUDE_SESSION_ID ||
  '';
const ROLE_NAME = process.env.CREW_DECK_ROLE_NAME || '';
const CONNECT_TIMEOUT_MS = 1500;

let stdinData = '';
const stdinDeadline = setTimeout(() => process.exit(0), 3000);
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => (stdinData += chunk));
process.stdin.on('end', () => {
  clearTimeout(stdinDeadline);

  // Stop hook stdin contains the same common fields as Notification.
  // We don't actually need them — sessionId / role come from env. Just
  // ensure we read stdin so Claude Code doesn't deadlock waiting for
  // the hook to consume the frame.
  void stdinData;

  let ws;
  let settled = false;
  const finish = () => {
    if (settled) return;
    settled = true;
    try { ws && ws.close(); } catch { /* ignore */ }
    process.exit(0);
  };

  try {
    ws = new WS(PTY_WS_URL);
  } catch {
    process.exit(0);
  }

  const connectTimer = setTimeout(finish, CONNECT_TIMEOUT_MS);

  ws.on('open', () => {
    clearTimeout(connectTimer);
    try {
      ws.send(JSON.stringify({
        type: 'agent_stopped',
        sessionId: SESSION_ID,
        role: ROLE_NAME,
        at: Date.now(),
      }), () => finish());
    } catch {
      finish();
    }
  });
  ws.on('error', finish);
  ws.on('close', finish);
});
