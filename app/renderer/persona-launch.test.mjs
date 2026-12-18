import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parsePersonaLaunch,
  isPersonaResume,
  withoutPersonaResume,
  withClaudePersonaFile,
  withAgyResume,
  withAgyAgent,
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
