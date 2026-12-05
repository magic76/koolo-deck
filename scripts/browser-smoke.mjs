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
const service = spawn('bash', ['scripts/browser-test.sh'], { cwd: root, stdio: 'inherit', detached: true });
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
const mcp = (tool, args) => 'node ' + shellQuote(script) + ' ' + shellQuote(tool) + ' ' + shellQuote(JSON.stringify(args));
try {
  await until(async () => {
    const r = await fetch(url, { signal: AbortSignal.timeout(3000) });
    return r.ok && (await r.text()).includes('browser-test/bootstrap.ts');
  }, 'Vite ready', 20 * 60 * 1000);
  browser = await chromium.launch({ headless: true });
  page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.on('pageerror', e => console.error('[pageerror]', e.message));
  page.on('console', msg => { if (msg.type() === 'error') console.error('[browser]', msg.text()); });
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
  const recipient = page.getByLabel('Recipient role');
  await until(async () => (await recipient.locator('option').allTextContents()).includes('testb'), 'live role dropdown');
  assert.equal(await recipient.inputValue(), 'testa');

  // Real MCP handoff from A, report_done from B. The markers originate
  // in the destination PTY; the UI must show exactly one row per event.
  await write('testa', mcp('handoff', {to:'testb',summary:'HANDOFF_FROM_A',context:'Linux smoke'}));
  await until(async () => (await screen('testa')).includes('DECK_MCP_OK_HANDOFF') && (await screen('testb')).includes('HANDOFF_FROM_A'), 'A MCP handoff delivered to B');
  await write('testb', mcp('report_done', {role:'testb',summary:'REPORT_BACK_TO_A'}));
  await until(async () => (await screen('testb')).includes('DECK_MCP_OK_REPORT_DONE') && (await screen('testa')).includes('[report from testb] REPORT_BACK_TO_A'), 'B report returned to A');
  const rows = page.locator('#msglog-list .msglog-entry');
  await until(async () => await rows.count() === 2, 'two unique handoff/report rows');
  assert.match(await rows.nth(0).innerText(), /testa[\s\S]*testb[\s\S]*HANDOFF_FROM_A/);
  assert.match(await rows.nth(1).innerText(), /testb[\s\S]*testa[\s\S]*REPORT_BACK_TO_A/);

  // Exercise the second MCP routing path, then real panel input.
  await write('testa', mcp('send_message', {to:'testb',content:'MCP_DIRECT_MESSAGE'}));
  await until(async () => (await screen('testa')).includes('DECK_MCP_OK_SEND_MESSAGE') && (await screen('testb')).includes('MCP_DIRECT_MESSAGE'), 'MCP send_message');
  await page.getByLabel('Sender role').selectOption('testb');
  await recipient.selectOption('testa');
  await page.locator('.chat-input-textarea').fill('PANEL_REPLY_FROM_B');
  await page.locator('.chat-send-btn').click();
  await until(async () => (await screen('testa')).includes('PANEL_REPLY_FROM_B') && await rows.count() === 4, 'panel message and history');
  assert.equal(await page.locator('.thinking-row').count(), 0);
  assert.equal(await page.locator('.chat-error').count(), 0);
  // Reload reads the real JSONL from the isolated home, not synthetic rows.
  await page.reload();
  await page.locator('#msglog-panel-inline').waitFor({state:'attached'});
  await page.locator('.crew-tab[data-tab="convos"]').click();
  await until(async () => await rows.count() === 4, 'persisted history after reload');
  await page.locator('.crew-tab[data-tab="tasks"]').click();
  await until(async () => (await page.locator('#tasks-body').innerText()).includes('not supported in browser verification mode'), 'honest Activity fallback');
  console.log('DECK_BROWSER_SMOKE_PASS');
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
