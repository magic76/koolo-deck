// No mock transport. Uses actual Vite, xterm, real PTYs, Rust hub and MCP proxy.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const root = fileURLToPath(new URL('..', import.meta.url));
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.DECK_PLAYWRIGHT_MODULE || 'playwright');
const url = 'http://127.0.0.1:5174/sidepanel.html';
async function runRound(round) {
const service = spawn('bash', ['scripts/browser-test.sh', ...(round === 1 ? [] : ['--reuse-build'])], { cwd: root, stdio: 'inherit', detached: true });
let exited = false;
service.on('exit', () => { exited = true; });
let browser;
let page;
async function until(check, label, ms = 60000) {
  const deadline = Date.now() + ms;
  let lastError;
  while (Date.now() < deadline) {
    try { if (await check()) return; } catch (e) { lastError = e; }
    if (exited) throw new Error('browser-test.sh exited');
    await sleep(250);
  }
  throw new Error('Timed out: ' + label + (lastError ? ': ' + lastError : ''));
}
const shellQuote = s => "'" + s.replaceAll("'", "'\\''") + "'";
const script = resolve(root, 'scripts/browser-smoke-mcp.mjs');
const mcp = (tool, args, expectation) => 'node ' + shellQuote(script) + ' ' + shellQuote(tool) + ' ' + shellQuote(JSON.stringify(args)) + (expectation ? ' ' + shellQuote(JSON.stringify(expectation)) : '');
try {
  await until(async () => {
    const r = await fetch(url, { signal: AbortSignal.timeout(3000) });
    return r.ok && (await r.text()).includes('browser-test/bootstrap.ts');
  }, 'Vite ready', 20 * 60 * 1000);
  browser = await chromium.launch({ headless: true });
  page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.on('pageerror', e => console.error('[pageerror]', e.message));
  page.on('console', msg => { if (msg.type() === 'error') console.error('[browser]', msg.text()); });
  // Deliberately hold the first testa role-binding WS frame. The real
  // shell + proxy run before the hub learns its role. No request retry
  // is performed by the test, so an immediate sender error fails the run.
  let heldBinding;
  let releasedBinding = false;
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:18318(?:\/|$)/, ws => {
    const server = ws.connectToServer();
    ws.onMessage(message => {
      if (typeof message === 'string' && !releasedBinding) {
        try {
          const value = JSON.parse(message);
          if (value.type === 'set_terminal_role' && value.role === 'testa') {
            heldBinding = { server, message };
            return;
          }
        } catch { /* raw terminal data */ }
      }
      server.send(message);
    });
  });
  await page.goto(url);
  await page.locator('#msglog-panel-inline').waitFor({ state: 'attached', timeout: 30000 });
  // Use the same role settings and spawn functions used by the GUI;
  // this isolates the smoke from cosmetic form changes, not the backend.
  await page.evaluate(async () => {
    const settings = await import('/islands/settings/store.ts');
    const { handleMcpRequest } = await import('/mcp.ts');
    await settings.saveAgentRoles(['testa','testb'].map(role => ({
      role, title:role, cwd:'~', startCommand:'/bin/sh', systemContext:'',
      claudeFlags:'', avatar:'', tag:'worker',
    })));
    for (const roleName of ['testa','testb']) {
      const r = await handleMcpRequest({ type:'spawn_worker', roleName });
      if (!r.ok) throw new Error('Spawn failed: ' + roleName);
    }
  });
  const screen = role => page.evaluate(r => window.__getScreenText(r, 300) || '', role);
  const write = (role, command) => page.evaluate(async ({role, command}) => {
    const { terminals } = await import('/terminal.ts');
    const t = [...terminals.values()].find(t => t.role === role);
    if (!t?.ws || t.ws.readyState !== WebSocket.OPEN) throw new Error('No live terminal ' + role);
    t.ws.send(command + '\r');
  }, {role, command});
  // Wait for actual shell prompt/output, not just WebSocket open.
  await until(async () => (await screen('testa')).length > 0 && (await screen('testb')).length > 0, 'two real shell prompts');
  // Split tokens so the full expected marker cannot be satisfied by command echo.
  await write('testa', "export DECK_SMOKE_ROLE=alpha; printf '%s%s\\n' 'ALPHA_' 'ONLY'");
  await write('testb', "export DECK_SMOKE_ROLE=beta; printf '%s%s\\n' 'BETA_' 'ONLY'");
  await until(async () => (await screen('testa')).includes('ALPHA_ONLY') && (await screen('testb')).includes('BETA_ONLY'), 'per-shell echo');
  await write('testa', "printf '%s%s\\n' 'DECK_SMOKE_' 'OK'; printf '%s\\n' \"$DECK_SMOKE_ROLE\"");
  await write('testb', "printf '%s\\n' \"$DECK_SMOKE_ROLE\"");
  await until(async () => (await screen('testa')).includes('DECK_SMOKE_OK') && (await screen('testb')).includes('beta'), 'isolated terminal state');
  assert.ok(!(await screen('testa')).includes('BETA_ONLY'));
  assert.ok(!(await screen('testb')).includes('ALPHA_ONLY'));
  assert.ok(!(await screen('testb')).includes('DECK_SMOKE_OK'));
  await page.locator('.crew-tab[data-tab="convos"]').click();
  const panel = page.locator('#msglog-panel-inline');
  assert.equal(await panel.locator('textarea, .chat-send-btn, #msglog-chat-input').count(), 0);
  assert.equal(await panel.getByLabel('Sender role').count(), 0);
  assert.equal(await panel.getByLabel('Recipient role').count(), 0);

  // Real MCP handoff from A, report_done from B. The markers originate
  // in the destination PTY; the UI must show exactly one row per event.
  await until(() => !!heldBinding, 'testa binding intercepted');
  await write('testa', mcp('handoff', {to:'testb',summary:'HANDOFF_FROM_A',context:'Linux smoke'}));
  await until(async () => (await screen('testa')).includes('WS connected'), 'MCP proxy connected before sender binding', 10000);
  await sleep(400);
  assert.ok(!(await screen('testa')).includes('DECK_MCP_ERROR'), 'handoff must wait rather than reject an unbound sender');
  assert.ok(!(await screen('testb')).includes('HANDOFF_FROM_A'), 'handoff must not guess an unbound sender identity');
  releasedBinding = true;
  heldBinding.server.send(heldBinding.message);
  await until(async () => (await screen('testa')).includes('DECK_MCP_OK_HANDOFF') && (await screen('testb')).includes('HANDOFF_FROM_A'), 'A MCP handoff delivered to B');
  const firstHandoff = page.locator('#msglog-list .msglog-entry[data-msg-kind="handoff"]');
  await firstHandoff.waitFor({state:'visible'});
  const taskId = await firstHandoff.getAttribute('data-task-id');
  assert.ok(taskId, 'handoff history contains task ID');
  await write('testb', mcp('report_done', {role:'testb',taskId,summary:'REPORT_BACK_TO_A'}));
  await until(async () => (await screen('testb')).includes('DECK_MCP_OK_REPORT_DONE') && (await screen('testa')).includes('[report from testb] REPORT_BACK_TO_A'), 'B report returned to A');
  const rows = page.locator('#msglog-list .msglog-entry');
  await until(async () => await rows.count() === 2, 'two unique handoff/report rows');
  assert.match(await rows.nth(0).innerText(), /testa[\s\S]*testb[\s\S]*HANDOFF_FROM_A/);
  assert.match(await rows.nth(1).innerText(), /testb[\s\S]*testa[\s\S]*REPORT_BACK_TO_A/);
  async function assertHandoffFilter(expected) {
    await page.locator('.msglog-type-chip.chip-handoff').click();
    await until(async () => await rows.count() === expected, 'handoff filter contains dispatch + report only');
    const handoffs = rows.filter({hasText:'HANDOFF_FROM_A'});
    const reports = rows.filter({hasText:'REPORT_BACK_TO_A'});
    assert.equal(await handoffs.count(), 1);
    assert.equal(await reports.count(), 1);
    assert.equal(await handoffs.first().getAttribute('data-msg-kind'), 'handoff');
    assert.equal(await reports.first().getAttribute('data-msg-kind'), 'report');
    assert.equal(await reports.first().getAttribute('data-task-id'), taskId);
    await page.locator('.msglog-type-chip.chip-all').click();
  }
  await assertHandoffFilter(2);

  // Both directions use the real MCP proxy; Messages is a read-only log.
  await write('testa', mcp('send_message', {to:'testb',content:'MCP_DIRECT_MESSAGE'}));
  await until(async () => (await screen('testa')).includes('DECK_MCP_OK_SEND_MESSAGE') && (await screen('testb')).includes('MCP_DIRECT_MESSAGE') && await rows.count() === 3, 'MCP send_message');
  await write('testb', mcp('send_message', {to:'testa',content:'MCP_REPLY_FROM_B'}));
  await until(async () => (await screen('testb')).includes('DECK_MCP_OK_SEND_MESSAGE') && (await screen('testa')).includes('MCP_REPLY_FROM_B') && await rows.count() === 4, 'MCP reply and history');
  assert.match(await rows.nth(3).innerText(), /testb[\s\S]*testa[\s\S]*MCP_REPLY_FROM_B/);
  assert.equal(await rows.locator('.msg-meta .msg-time').count(), 4);
  assert.equal(await rows.locator('.msg-footer, .msg-actions, .act-btn').count(), 0);
  const lastRow = rows.nth(3);
  const copy = lastRow.locator('button.msg-copy[aria-label]');
  assert.equal(await copy.count(), 1);
  await page.locator('#msglog-header').hover();
  await until(async () => await copy.evaluate(el => getComputedStyle(el).opacity === '0'), 'copy hidden at rest');
  await lastRow.hover();
  await until(async () => await copy.evaluate(el => getComputedStyle(el).opacity === '1'), 'copy shown on hover');
  await page.locator('#msglog-header').hover();
  await copy.focus();
  await until(async () => await copy.evaluate(el => getComputedStyle(el).opacity === '1' && document.activeElement === el), 'copy available on keyboard focus');
  await copy.evaluate(el => el.blur());
  // Reload reads the real JSONL from the isolated home, not synthetic rows.
  await page.reload();
  await page.locator('#msglog-panel-inline').waitFor({state:'attached'});
  await page.locator('.crew-tab[data-tab="convos"]').click();
  await until(async () => await rows.count() === 4, 'persisted history after reload');
  assert.equal(await rows.locator('.msg-meta .msg-time').count(), 4);
  assert.equal(await rows.filter({hasText:'MCP_REPLY_FROM_B'}).count(), 1);
  assert.equal(await panel.locator('#msglog-chat-input').count(), 0);
  await assertHandoffFilter(2);
  // Reconnected (adopted) terminals must still receive real broadcasts.
  await write('testa', mcp('handoff', {to:'testb',summary:'HANDOFF_AFTER_RELOAD'}));
  const secondHandoff = rows.filter({hasText:'HANDOFF_AFTER_RELOAD'});
  await secondHandoff.waitFor({state:'visible'});
  const secondId = await secondHandoff.getAttribute('data-task-id');
  assert.ok(secondId && secondId !== taskId);
  await write('testb', mcp('report_done', {role:'testb',taskId:secondId,summary:'REPORT_AFTER_RELOAD'}));
  await until(async () => await rows.count() === 6 && (await screen('testa')).includes('REPORT_AFTER_RELOAD'), 'post-reconnect report broadcast');
  await assertHandoffFilter(4);

  // Error responses must be fast, explicit and side-effect free.
  async function expectMcp(role, tool, args, expectation) {
    await write(role, mcp(tool, args, expectation));
    await until(async () => {
      const output = await screen(role);
      assert.ok(!output.includes('DECK_EXPECT_FAIL_' + expectation.label), 'MCP assertion failed: ' + expectation.label);
      return output.includes('DECK_EXPECT_PASS_' + expectation.label);
    }, 'MCP assertion ' + expectation.label, 15000);
  }
  await expectMcp('testa', 'handoff', {to:'nobody',summary:'NO_SUCH_ROLE'}, {
    label:'UNKNOWN_ROLE',error:"recipient role 'nobody' is not configured",maxMs:1000,
  });
  await expectMcp('testb', 'report_done', {role:'testb',taskId:'unknown-smoke-task',summary:'UNKNOWN_REPORT'}, {
    label:'UNKNOWN_TASK',error:'unknown taskId',
  });
  await expectMcp('testa', 'check_inbox', {cursor:0}, {
    label:'INBOX_CLEAN',absentSummary:'UNKNOWN_REPORT',
  });
  assert.equal(await rows.count(), 6, 'rejected calls do not create history rows');

  // Force a real filesystem open failure in the isolated HOME, even as root.
  // A regular file in place of the log directory is guaranteed to fail.
  await write('testa', 'mv "$HOME/.crew-deck/messages" "$HOME/.crew-deck/messages.smoke-backup" && : > "$HOME/.crew-deck/messages" && printf "%s%s\\n" HISTORY_ BLOCKED');
  await until(async () => (await screen('testa')).includes('HISTORY_BLOCKED'), 'history fault installed');
  // A real shell otherwise echoes the printf command and its output.
  // Disable echo before counting actual deliveries (not command echoes).
  await write('testb', "stty -echo; printf '%s%s\\n' 'NO_ECHO_' 'READY'");
  await until(async () => (await screen('testb')).includes('NO_ECHO_READY'), 'recipient echo disabled');
  const faultArgs = {to:'testb',summary:'HISTORY_FAULT_DELIVERY'};
  await expectMcp('testa', 'handoff', faultArgs, {label:'HISTORY_WARNING',warning:true});
  await until(async () => (await screen('testb')).includes('HISTORY_FAULT_DELIVERY'), 'delivered despite history failure');
  await expectMcp('testa', 'handoff', faultArgs, {label:'HISTORY_DEDUP',deduplicated:true});
  assert.equal((await screen('testb')).split('HISTORY_FAULT_DELIVERY').length - 1, 1, 'history failure must not duplicate PTY delivery');
  await write('testa', 'rm "$HOME/.crew-deck/messages" && mv "$HOME/.crew-deck/messages.smoke-backup" "$HOME/.crew-deck/messages" && printf "%s%s\\n" HISTORY_ RESTORED');
  await until(async () => (await screen('testa')).includes('HISTORY_RESTORED'), 'history restored');

  await page.locator('.crew-tab[data-tab="tasks"]').click();
  await until(async () => (await page.locator('#tasks-body').innerText()).includes('not supported in browser verification mode'), 'honest Activity fallback');
  assert.equal(await page.locator('#tasks-body .tasks-error').count(), 0);
  assert.equal(await page.locator('#tasks-body [role="status"]').count(), 1);

  // Exercise the real role editor twice; blur-triggered saves must not
  // replace the form while the next field is being edited.
  await page.evaluate(async () => (await import('/roles.ts')).openRolesView('settings'));
  for (const name of ['smoke-form-a','smoke-form-b']) {
    await page.locator('#btn-roles-new').click();
    const roleInput = page.locator('#roles-form .roles-name-input');
    await until(async () => (await roleInput.inputValue()).startsWith('role'), 'new role form rendered');
    await roleInput.fill(name);
    const cwdInput = page.locator('#roles-form .roles-cwd-row input');
    await cwdInput.fill('/tmp');
    await roleInput.focus();
    await until(async () => await page.evaluate(async ({name}) => {
      const { loadAgentRoles } = await import('/islands/settings/store.ts');
      return (await loadAgentRoles()).some(r => r.role === name && r.cwd === '/tmp');
    }, {name}), 'role name and cwd persisted');
    assert.equal(await cwdInput.inputValue(), '/tmp');
  }
  console.log('DECK_BROWSER_SMOKE_PASS round ' + round);
} catch (error) {
  if (page) {
    console.error('A screen:', await page.evaluate(() => window.__getScreenText?.('testa', 200)).catch(() => 'unavailable'));
    console.error('B screen:', await page.evaluate(() => window.__getScreenText?.('testb', 200)).catch(() => 'unavailable'));
    await page.screenshot({ path: resolve(root, 'browser-smoke-failure.png'), fullPage: true }).catch(() => {});
  }
  throw error;
} finally {
  await browser?.close();
  // Kill the entire local test process group so no PTYs or dev servers leak.
  if (!exited) {
    try { process.kill(-service.pid, 'SIGTERM'); } catch {}
    await until(() => exited, 'test service exit', 10000).catch(() => { try { process.kill(-service.pid, 'SIGKILL'); } catch {} });
  }
}
}

// Every round uses a fresh hub, temporary HOME and Chromium context.
const rounds = Number(process.env.DECK_SMOKE_ROUNDS || '10');
if (!Number.isSafeInteger(rounds) || rounds < 1 || rounds > 100) throw new Error('DECK_SMOKE_ROUNDS must be 1–100');
for (let round = 1; round <= rounds; round++) {
  console.log('Browser smoke round ' + round + '/' + rounds);
  await runRound(round);
}
console.log('DECK_BROWSER_SMOKE_ALL_PASS ' + rounds + '/' + rounds);
