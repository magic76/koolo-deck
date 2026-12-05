import assert from 'node:assert/strict';
import test from 'node:test';
import { createTestStorage } from './storage.ts';

test('browser test storage supports callback and Promise reads, defaults, and changes', async () => {
  const writes = [];
  const storage = createTestStorage({ agentRoles: [{role:'manager'}] }, async (state) => writes.push(state));
  assert.deepEqual(await storage.local.get({ missing: 42 }), { missing:42 });
  let observed;
  storage.onChanged.addListener((changes, area) => observed = {changes, area});
  await storage.local.set({ agentRoles: [{role:'worker'}] });
  assert.equal(observed.area,'local');
  assert.deepEqual(observed.changes.agentRoles.newValue,[{role:'worker'}]);
  assert.deepEqual(await new Promise(resolve => storage.local.get('agentRoles', resolve)), {agentRoles:[{role:'worker'}]});
  await storage.local.remove('agentRoles');
  assert.deepEqual(writes.at(-1), {});
});

test('writes remain ordered and can recover after a failed persistence request', async () => {
  const writes = [];
  const storage = createTestStorage({}, async (state) => {
    if (state.a === 1) throw new Error('simulated failure');
    writes.push(state);
  });
  await assert.rejects(storage.local.set({a:1}));
  await Promise.all([storage.local.set({a:2}), storage.local.set({b:3})]);
  assert.deepEqual(writes, [{a:2},{a:2,b:3}]);
});
