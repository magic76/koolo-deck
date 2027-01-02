import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parsePersonaLaunch,
  isPersonaResume,
  withoutPersonaResume,
  withClaudePersonaFile,
  withAgyResume,
  withAgyAgent,
  sessionMcpCli,
  withSessionMcp,
} from './persona-launch.ts';

test('parses supported CLIs across shell prefixes and rejects unsafe shell syntax', () => {
  assert.equal(parsePersonaLaunch('source ~/.zshrc && agy --dangerously-skip-permissions')?.cli, 'agy');
  assert.equal(parsePersonaLaunch('hash -r 2>/dev/null; env A=1 /usr/local/bin/claude --model sonnet')?.cli, 'claude');
  assert.equal(parsePersonaLaunch('agy | tee log'), undefined);
  assert.equal(parsePersonaLaunch('claude "unterminated'), undefined);
});

test('resume detection and stripping handles claude, codex, opencode, and agy', () => {
  for (const cmd of [
    'claude --resume x', 'claude -r x', 'claude --continue', 'claude -c',
    'codex resume x', 'codex --resume x',
    'opencode -s x', 'opencode --session x',
    'agy -c', 'agy --continue', 'agy --conversation x', 'agy -r x', 'agy --resume x',
    'source ~/.zshrc && agy -c --dangerously-skip-permissions',
  ]) {
    assert.equal(isPersonaResume(cmd), true, cmd);
  }
  for (const cmd of [
    'codex -c model=x', 'codex --model resume',
    'agy --mode plan', 'agy --project myproj', 'agy -i "hello --continue"',
  ]) {
    assert.equal(isPersonaResume(cmd), false, cmd);
  }
  assert.equal(withoutPersonaResume('agy -c --dangerously-skip-permissions'), 'agy --dangerously-skip-permissions');
  assert.equal(withoutPersonaResume('agy --conversation abc --model x'), 'agy --model x');
  assert.equal(withoutPersonaResume('agy -r abc --model x'), 'agy --model x');
  assert.equal(withoutPersonaResume('claude --resume abc --model sonnet'), 'claude --model sonnet');
});

test('withClaudePersonaFile injects --append-system-prompt-file only for interactive claude without explicit prompt flags', () => {
  assert.equal(
    withClaudePersonaFile('claude --model sonnet', '/Users/home/.koolo-deck/personas/helper.md'),
    "claude --append-system-prompt-file '/Users/home/.koolo-deck/personas/helper.md' --model sonnet",
  );
  assert.equal(
    withClaudePersonaFile('claude --append-system-prompt "custom"', '/tmp/p.md'),
    'claude --append-system-prompt "custom"',
  );
  assert.equal(withClaudePersonaFile('claude -p "hi"', '/tmp/p.md'), 'claude -p "hi"');
  assert.equal(withClaudePersonaFile('agy', '/tmp/p.md'), 'agy');
});

test('withAgyResume injects --conversation <id> only for interactive agy without existing resume flags', () => {
  assert.equal(
    withAgyResume('source ~/.zshrc && agy --dangerously-skip-permissions', 'conv-1234'),
    'source ~/.zshrc && agy --conversation conv-1234 --dangerously-skip-permissions',
  );
  assert.equal(withAgyResume('agy -c', 'conv-1234'), 'agy -c');
  assert.equal(withAgyResume('agy --conversation old-id', 'conv-1234'), 'agy --conversation old-id');
  assert.equal(withAgyResume('agy -p "hi"', 'conv-1234'), 'agy -p "hi"');
  assert.equal(withAgyResume('agy', ''), 'agy');
});

test('shared cwd agy selects only its managed agent without a visible prompt', () => {
  const agent = 'koolo-deck-0123456789abcdef0123456789abcdef';
  assert.equal(withAgyAgent('agy',agent), `agy --agent ${agent}`);
  assert.equal(withAgyAgent('agy --conversation conv-123',agent), `agy --agent ${agent} --conversation conv-123`);
  assert.equal(withAgyAgent('agy --agent mine',agent),'agy --agent mine');
  assert.equal(withAgyAgent('agy -p "hi"',agent),'agy -p "hi"');
  assert.equal(withAgyAgent('claude',agent),'claude');
  assert.equal(withAgyAgent('agy','invalid; echo hi'),'agy');
  assert.equal(withAgyResume('agy',undefined),'agy');
  assert.equal(withoutPersonaResume(withAgyResume('agy','conv-123')),'agy');
});


test('session MCP adds the sidecar to Claude and preserves resume and role configuration', () => {
  const bridge = "/Applications/Koolo Deck.app/Contents/MacOS/mcp_proxy";
  const command = withSessionMcp("claude --resume abc --model sonnet", bridge);
  const launch = parsePersonaLaunch(command);
  assert.equal(launch.cli, 'claude');
  assert.equal(isPersonaResume(command), true);
  const config = JSON.parse(launch.args.at(-1).value);
  assert.equal(config.mcpServers.crew.command, bridge);
  assert.equal(withSessionMcp(command, bridge), command);
  const strict = withSessionMcp("claude --mcp-config '/tmp/my config.json' --strict-mcp-config --resume abc", bridge);
  const args = parsePersonaLaunch(strict).args.map(t => t.value);
  assert.ok(args.includes('/tmp/my config.json'));
  assert.ok(args.includes('--strict-mcp-config'));
  assert.equal(JSON.parse(args[2]).mcpServers.crew.command, bridge);
});

test('Codex session injection is before resume and forwards the identity and hub environment', () => {
  const bridge = "/Applications/Koolo Deck.app/Contents/MacOS/mcp_proxy";
  const command = withSessionMcp("codex resume abc --model gpt-5", bridge);
  const args = parsePersonaLaunch(command).args.map(t => t.value);
  assert.equal(args[0], '-c');
  assert.match(args[1], /^mcp_servers\.crew=/);
  assert.ok(args[1].includes(JSON.stringify(bridge)));
  assert.ok(args[1].includes('CREW_DECK_SESSION_ID'));
  assert.ok(args[1].includes('CREW_DECK_WS_URL'));
  assert.deepEqual(args.slice(2), ['resume', 'abc', '--model', 'gpt-5']);
  assert.equal(withSessionMcp(command, bridge), command);
  assert.equal(sessionMcpCli('codex -p myprofile resume abc'), 'codex');
});

test('OpenCode session config preserves other inline MCP entries and does not export into the shell', () => {
  const bridge = "/Applications/Koolo Deck.app/Contents/MacOS/mcp_proxy";
  const original = "env OPENCODE_CONFIG_CONTENT='{\"mcp\":{\"other\":{\"type\":\"local\",\"command\":[\"other\"]}}}' opencode -s abc";
  const command = withSessionMcp(original, bridge);
  const launch = parsePersonaLaunch(command);
  const config = JSON.parse(launch.prefix.find(t => t.value.startsWith('OPENCODE_CONFIG_CONTENT=')).value.split('OPENCODE_CONFIG_CONTENT=')[1]);
  assert.equal(config.mcp.other.command[0], 'other');
  assert.equal(config.mcp.crew.command[0], bridge);
  assert.deepEqual(launch.args.map(t => t.value), ['-s', 'abc']);
  assert.equal(withSessionMcp(command, bridge), command);
  assert.ok(withSessionMcp('source ~/.zshrc && opencode', bridge).startsWith('source ~/.zshrc && OPENCODE_CONFIG_CONTENT='));
});

test('unmanaged shell commands and help are untouched; agy is the explicit launch fallback', () => {
  const bridge = '/tmp/bridge';
  for (const command of ['zsh', 'echo claude', 'claude | tee output', 'codex mcp list', 'opencode -h', 'agy --help']) {
    assert.equal(sessionMcpCli(command), undefined);
    assert.equal(withSessionMcp(command, bridge), command);
  }
  assert.equal(sessionMcpCli('agy --conversation abc'), 'agy');
  assert.equal(withSessionMcp('agy --conversation abc', bridge), 'agy --conversation abc');
});
