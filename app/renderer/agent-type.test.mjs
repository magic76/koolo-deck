import test from 'node:test';
import assert from 'node:assert/strict';
import { inferAgentType, withAgentType } from './agent-type.ts';
import { readFileSync } from 'node:fs';

test('agent type recognizes executables, not arbitrary arguments', () => {
  for (const [cmd, expected] of [
    ['', 'shell'], ['/bin/sh', 'shell'], ["bash -c 'claude'", 'shell'],
    ['echo codex', 'shell'], ['unknown --agent opencode', 'shell'],
    ['claude --model sonnet', 'claude'], ['/usr/bin/codex resume 123', 'codex'],
    ['opencode -s 123', 'opencode'], ['hash -r 2>/dev/null; cd /tmp || cd; claude', 'claude'],
    ['cd /tmp && /bin/sh', 'shell'],
  ]) assert.equal(inferAgentType(cmd), expected, cmd);
  assert.equal(withAgentType({ startCommand: '/bin/sh', agentType: 'claude' }).agentType, 'shell');
});

test('boot never uninstalls Codex hooks', () => {
  const source = readFileSync(new URL('./helper-bootstrap.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /codexHooksUninstall/);
  assert.match(source, /statuslineInstall/);
  assert.match(source, /claudeHooksInstall/);
});
