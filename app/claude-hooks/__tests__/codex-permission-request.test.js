// Regression: legacy Deck permission hook must never supply a decision.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const root = path.resolve(__dirname, '../../..');
const payload = JSON.stringify({hook_event_name:'PermissionRequest', tool_name:'Bash', tool_input:{command:'echo test'}});
test('retired Codex hook leaves authorization to the native CLI', () => {
  const result = spawnSync(process.execPath, [path.join(root, 'app/claude-hooks/codex-permission-request.js')], {input:payload, encoding:'utf8', timeout:2000});
  assert.ifError(result.error);
  assert.equal(result.status, 0);
  assert.equal(result.stdout, '');
});
for (const name of ['crew-notch-hook.py','crew-notch-codex-hook.py']) {
  test(name + ' does not intercept native authorization', () => {
    const result = spawnSync('python3', [path.join(root, 'notch-helper', name), 'PermissionRequest'], {input:payload, encoding:'utf8', timeout:2000});
    assert.ifError(result.error);
    assert.equal(result.status, 0);
    assert.equal(result.stdout, '');
  });
}
