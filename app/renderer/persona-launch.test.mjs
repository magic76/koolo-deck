import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withPersonaPrompt, isPersonaResume, withoutPersonaResume, showPersonaWarning } from './persona-launch.ts';

test('fresh CLI commands preserve argv, path and shell prefixes', () => {
  const cases = [
    ['claude', 'claude "load_my_persona()"'],
    ['codex', 'codex "load_my_persona()"'],
    ['opencode', 'opencode --prompt "load_my_persona()"'],
    ['agy', 'agy -i "load_my_persona()"'],
    ['/usr/local/bin/claude --model sonnet --permission-mode plan', '/usr/local/bin/claude --model sonnet --permission-mode plan "load_my_persona()"'],
    ['hash -r 2>/dev/null; cd /tmp || cd; env DECK_TEST=1 codex -c model=abc', 'hash -r 2>/dev/null; cd /tmp || cd; env DECK_TEST=1 codex -c model=abc "load_my_persona()"'],
    ['agy --model x', 'agy --model x -i "load_my_persona()"'],
  ];
  for (const [input, expected] of cases) assert.equal(withPersonaPrompt(input), expected, input);
});
test('custom prompts, noninteractive and unknown commands unchanged', () => {
  for (const command of ['claude "hello world"', 'codex --model x "hello"', 'opencode --prompt="hi"', 'agy -i "hello"', 'agy --prompt-interactive "hello"', 'agy -p "hello"', 'claude --print', 'codex exec "hello"', 'unknown --model claude', 'echo claude', 'claude "load_my_persona()"']) {
    assert.equal(withPersonaPrompt(command), command, command);
  }
  assert.equal(withPersonaPrompt('codex', 'legacy'), 'codex');
});
test('resume is scoped to executable and flag boundaries', () => {
  for (const command of ['claude --resume x', 'claude -r x', 'claude --continue', 'claude -c', 'codex resume x', 'codex --resume x', 'opencode -s x', 'opencode --session x', 'agy -c', 'agy --continue', 'agy --conversation x', 'hash -r 2>/dev/null; cd /tmp || cd; agy -c']) {
    assert.equal(isPersonaResume(command), true, command);
    assert.equal(withPersonaPrompt(command), command, command);
  }
  for (const command of ['codex -c model=x', 'codex --model resume', 'claude "hello --resume x"', 'agy -i "hello --continue"', 'hash -r 2>/dev/null; cd /tmp || cd; claude']) {
    assert.equal(isPersonaResume(command), false, command);
  }
  assert.equal(withoutPersonaResume('codex -c model=x'), 'codex -c model=x');
  assert.equal(withoutPersonaResume('agy --conversation x --model y'), 'agy --model y');
});

test('rollback restores only Claude and Codex legacy launch; complex shell syntax is untouched', () => {
  assert.equal(withPersonaPrompt('claude --model x', 'legacy'), 'claude --model x');
  assert.equal(withPersonaPrompt('codex -c model=x', 'legacy'), 'codex -c model=x');
  assert.equal(withPersonaPrompt('opencode', 'legacy'), 'opencode --prompt "load_my_persona()"');
  assert.equal(withPersonaPrompt('agy', 'legacy'), 'agy -i "load_my_persona()"');
  for (const cmd of ['codex | tee log', 'opencode # comment', 'claude "unterminated', 'agy --']) {
    assert.equal(withPersonaPrompt(cmd), cmd);
  }
});
test('warning is scoped to launched, non-resumed, unconfirmed sessions', () => {
  assert.equal(showPersonaWarning({}), false);
  assert.equal(showPersonaWarning({personaLaunched:true, personaResumed:true}), false);
  assert.equal(showPersonaWarning({personaLaunched:true}), true);
  assert.equal(showPersonaWarning({personaLaunched:true, personaConfirmed:true}), false);
});
