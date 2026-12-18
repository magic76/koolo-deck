// No mock transport. Uses actual Vite, xterm, real PTYs, Rust hub and MCP proxy.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const root = fileURLToPath(new URL('..', import.meta.url));
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.DECK_PLAYWRIGHT_MODULE || 'playwright');
const url = 'http://127.0.0.1:5174/sidepanel.html';
const bindTimeoutMs = 4000;
const seenSessionIds = new Set();
async function portsFree() {
  for (const port of [5174, 18318]) {
    const free = await new Promise(resolve => {
      const server = createServer();
      server.once('error', () => resolve(false));
      server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
    });
    if (!free) return false;
  }
  return true;
}
async function runRound(round, reuseBuild) {
assert.ok(await portsFree(), 'previous service still listening; refusing to use stale endpoints');
const roundId = randomUUID();
console.log('Round identity ' + roundId);
const service = spawn('bash', ['scripts/browser-test.sh', ...(reuseBuild ? ['--reuse-build'] : [])], {
  cwd: root, stdio: 'inherit', detached: true,
  env: {...process.env, CREW_DECK_ROLE_BIND_TIMEOUT_MS: String(bindTimeoutMs), CREW_DECK_BROWSER_TEST_ROUND_ID: roundId},
});
let exited = false;
service.on('exit', () => { exited = true; });
let browser;
let page;
async function until(check, label, ms = 60000) {
  const deadline = Date.now() + ms;
  let lastError;
  while (Date.now() < deadline) {
    if (exited) throw new Error('browser-test.sh exited');
    try { if (await check() && !exited) return; } catch (e) { lastError = e; }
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
    if (!r.ok || !(await r.text()).includes('browser-test/bootstrap.ts')) return false;
    const state = await fetch('http://127.0.0.1:5174/__deck_test/state', {cache:'no-store',signal:AbortSignal.timeout(3000)});
    return state.ok && (await state.json())._deckSmokeRound === roundId;
  }, 'Vite ready', 20 * 60 * 1000);
  browser = await chromium.launch({ headless: true });
  page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.on('pageerror', e => console.error('[pageerror]', e.message));
  page.on('console', msg => { if (msg.type() === 'error') console.error('[browser]', msg.text()); });
  // Hold both bindings independently. Shells exist, but the hub must
  // wait for each actual role. Never retry a failed request in the test.
  const heldBindings = new Map();
  const releasedBindings = new Set();
  await page.routeWebSocket(/^ws:\/\/127\.0\.0\.1:18318(?:\/|$)/, ws => {
    const server = ws.connectToServer();
    ws.onMessage(message => {
      if (typeof message === 'string') {
        try {
          const value = JSON.parse(message);
          if (value.type === 'set_terminal_role' && ['testa','testb'].includes(value.role)
              && !String(value.sessionId).startsWith('smoke-stale-') && !releasedBindings.has(value.role)) {
            heldBindings.set(value.role, { server, message });
            return;
          }
        } catch { /* raw terminal data */ }
      }
      server.send(message);
    });
  });
  await page.goto(url);
  await page.locator('#msglog-panel-inline').waitFor({ state: 'attached', timeout: 30000 });
  // Probe the actual hub, not just Vite. Every round must have a
  // different identity and start without any routable role or reservation.
  const hubIdentity = () => page.evaluate(() => new Promise((resolve, reject) => {
    const ws = new WebSocket('ws://127.0.0.1:18318');
    const timeout = setTimeout(() => { ws.close(); reject(new Error('hub identity timeout')); }, 3000);
    ws.onopen = () => ws.send(JSON.stringify({type:'browser_test_identity'}));
    ws.onmessage = event => {
      let data;
      try { data = JSON.parse(event.data); } catch { return; }
      if (data.type !== 'browser_test_identity') return;
      clearTimeout(timeout); ws.close(); resolve(data);
    };
    ws.onerror = () => { clearTimeout(timeout); reject(new Error('hub identity socket failed')); };
  }));
  const fresh = await hubIdentity();
  assert.equal(fresh.roundId, roundId, 'Vite and hub must belong to the same fresh round');
  assert.deepEqual(fresh.reservations, {}, 'no previous round bindings');
  assert.deepEqual(fresh.bound, {}, 'no previous round live roles');
  // Create real old PTYs, not fake index entries. First disconnect one
  // and check orphan removal, then keep a second connected as a displaced
  // session while the real renderer starts the new recipient.
  async function oldRecipient(suffix, role = 'testb') {
    const sid = 'smoke-stale-' + roundId + '-' + suffix;
    await page.evaluate(async ({sid, role}) => {
      const socket = new WebSocket('ws://127.0.0.1:18318');
      const entry = {socket, output:''};
      (window.__smokeOldRecipients ||= {})[sid] = entry;
      socket.onmessage = event => {
        // The old renderer also sees global agent_message broadcasts.
        // Only raw PTY output is evidence of a misrouted delivery.
        const text = String(event.data);
        try { if (typeof JSON.parse(text)?.type === 'string') return; } catch {}
        entry.output += text;
      };
      await new Promise((resolve,reject) => {
        socket.onopen = resolve;
        socket.onerror = reject;
      });
      socket.send(JSON.stringify({type:'terminal_init',sessionId:sid,intendedRole:role,cols:120,rows:24,cwd:'~'}));
      socket.send(JSON.stringify({type:'set_terminal_role',sessionId:sid,role}));
    }, {sid, role});
    await until(async () => (await hubIdentity()).bound[role] === sid, 'old real recipient bound');
    return sid;
  }
  // Exercise the real wait_for_marker RPC and terminal teardown, before UI
  // geometry assertions. A retired agent_stopped event must not settle a wait.
  const markerRole = 'marker-probe';
  const markerSid = await oldRecipient('marker-probe', markerRole);
  const markerRequest = (marker, timeoutSeconds, action) => page.evaluate(
    ({sid, role, marker, timeoutSeconds, action}) => new Promise((resolve, reject) => {
      const socket = new WebSocket('ws://127.0.0.1:18318');
      const target = window.__smokeOldRecipients[sid].socket;
      const id = 'marker-regression';
      const deadline = setTimeout(() => { socket.close(); reject(new Error('marker RPC deadline')); }, 8000);
      let timer;
      const finish = (error, result) => {
        clearTimeout(deadline);
        clearTimeout(timer);
        socket.close();
        if (error) reject(new Error(error)); else resolve(result);
      };
      socket.onerror = () => finish('marker RPC socket error');
      socket.onopen = () => {
        socket.send(JSON.stringify({type:'mcp_init',sessionId:sid}));
        socket.send(JSON.stringify({__mcp:true,id,type:'wait_for_marker',role,marker,timeoutSeconds}));
        const start = performance.now();
        socket.onmessage = e => {
          let data;
          try { data = JSON.parse(e.data); } catch { return; }
          if (!data.__mcp || data.id !== id) return;
          finish(data.error, {value:data.data, elapsed:performance.now()-start});
        };
        // Separate terminal connection: a blocking RPC cannot block its PTY.
        timer = setTimeout(() => {
          if (action === 'marker') {
            // The marker must come from shell output, not echoed input.
            const split = Math.floor(marker.length/2);
            target.send("printf '%s%s\\n' '" + marker.slice(0,split) + "' '" + marker.slice(split) + "'\r");
          } else if (action === 'retired-stop') {
            target.send(JSON.stringify({type:'agent_stopped',sessionId:sid}));
          } else if (action === 'close') {
            target.send(JSON.stringify({type:'kill_pty'}));
          }
        }, 350);
      };
    }), {sid:markerSid,role:markerRole,marker,timeoutSeconds,action});
  const marker = await markerRequest('DECK_A2_MARKER_' + roundId, 5, 'marker');
  assert.equal(marker.value.found, true, 'real PTY marker resolves wait');
  assert.ok(marker.value.output.includes('DECK_A2_MARKER_' + roundId));
  const timeout = await markerRequest('DECK_A2_ABSENT_' + roundId, 1, 'retired-stop');
  assert.equal(timeout.value.found, false, 'old agent_stopped cannot resolve wait');
  assert.ok(timeout.elapsed >= 900, 'wait reaches its real timeout');
  const closed = await markerRequest('DECK_A2_CLOSED_' + roundId, 5, 'close');
  assert.equal(closed.value.output, 'TERMINAL_CLOSED', 'explicit terminal close settles wait');
  assert.ok(closed.elapsed < 4500, 'close settles before timeout');
  await until(async () => !(await hubIdentity()).liveSessions.includes(markerSid), 'marker probe closed');
  console.log('A2 marker regression: marker / timeout / retired stop / close passed');

  const orphanId = await oldRecipient('orphan');
  await page.evaluate(sid => window.__smokeOldRecipients[sid].socket.close(), orphanId);
  await until(async () => {
    const state = await hubIdentity();
    return !state.reservations.testb && !state.bound.testb && !state.liveSessions.includes(orphanId);
  }, 'disconnected PTY removed from live role routing');
  const displacedId = await oldRecipient('connected');

  // Use the same role settings and spawn functions used by the GUI;
  // this isolates the smoke from cosmetic form changes, not the backend.
  await page.evaluate(async () => {
    const settings = await import('/islands/settings/store.ts');
    const { handleMcpRequest } = await import('/mcp.ts');
    await settings.saveAgentRoles(['testa','testb','testc'].map(role => ({
      role, title:role, cwd:'~', startCommand:'/bin/sh', systemContext:'',
      claudeFlags:'', avatar:'', tag:'worker',
    })));
    for (const roleName of ['testa','testb']) {
      const r = await handleMcpRequest({ type:'spawn_worker', roleName });
      if (!r.ok) throw new Error('Spawn failed: ' + roleName);
    }
  });
  // Reconstruct logical xterm lines: a long message can wrap exactly
  // inside a marker depending on font/viewport. This still checks the
  // actual rendered PTY buffer, not the Messages log or a mocked sink.
  const screen = role => page.evaluate(async role => {
    const { terminals } = await import('/terminal.ts');
    const t = [...terminals.values()].find(t => t.role === role);
    if (!t?.term) return '';
    const buffer = t.term.buffer.active;
    const lines = [];
    for (let i = Math.max(0, buffer.length - 300); i < buffer.length; i++) {
      const line = buffer.getLine(i);
      if (!line) continue;
      const text = line.translateToString(!buffer.getLine(i+1)?.isWrapped);
      if (line.isWrapped && lines.length) lines[lines.length-1] += text;
      else lines.push(text);
    }
    return lines.join('\n');
  }, role);
  const write = (role, command) => page.evaluate(async ({role, command}) => {
    const { terminals } = await import('/terminal.ts');
    const t = [...terminals.values()].find(t => t.role === role);
    if (!t?.ws || t.ws.readyState !== WebSocket.OPEN) throw new Error('No live terminal ' + role);
    t.ws.send(command + '\r');
  }, {role, command});
  async function expectMcp(role, tool, args, expectation) {
    await write(role, mcp(tool, args, expectation));
    await until(async () => {
      const output = await screen(role);
      assert.ok(!output.includes('DECK_EXPECT_FAIL_' + expectation.label), 'MCP assertion failed: ' + expectation.label);
      return output.includes('DECK_EXPECT_PASS_' + expectation.label);
    }, 'MCP assertion ' + expectation.label, 15000);
  }
  function releaseBinding(role) {
    const held = heldBindings.get(role);
    assert.ok(held, 'missing held binding for ' + role);
    releasedBindings.add(role);
    held.server.send(held.message);
  }
  // Wait for actual shell prompt/output, not just WebSocket open.
  await until(async () => (await screen('testa')).length > 0 && (await screen('testb')).length > 0, 'two real shell prompts');
  // Split tokens so the full expected marker cannot be satisfied by command echo.
  await write('testa', "stty -echo; export DECK_SMOKE_ROLE=alpha; printf '%s%s\\n' 'ALPHA_' 'ONLY'");
  await write('testb', "stty -echo; export DECK_SMOKE_ROLE=beta; printf '%s%s\\n' 'BETA_' 'ONLY'");
  await until(async () => (await screen('testa')).includes('ALPHA_ONLY') && (await screen('testb')).includes('BETA_ONLY'), 'per-shell echo');
  await write('testa', "printf '%s%s\\n' 'DECK_SMOKE_' 'OK'; printf '%s\\n' \"$DECK_SMOKE_ROLE\"");
  await write('testb', "printf '%s%s\\n' 'BETA_STATE_' \"$DECK_SMOKE_ROLE\"");
  await until(async () => (await screen('testa')).includes('DECK_SMOKE_OK') && (await screen('testb')).includes('BETA_STATE_beta'), 'isolated terminal state');
  assert.ok(!(await screen('testa')).includes('BETA_ONLY'));
  assert.ok(!(await screen('testb')).includes('ALPHA_ONLY'));
  assert.ok(!(await screen('testb')).includes('DECK_SMOKE_OK'));

  // Validate rendered geometry and actual click targets, not just DOM existence.
  const terminalHeight = () => page.locator('#terminal-container').evaluate(el => el.getBoundingClientRect().height);
  const terminalLayout = () => page.evaluate(() => {
    const selectors = ['#terminal-view','#terminal-body','#agent-sidebar','#workspace-main','#terminal-top-bar',
      '.workbench-title','#btn-crew-restore','#workspace-content','#workbench-terminal-column',
      '#workbench-mount','#terminal-container','.term-instance'];
    return selectors.map(selector => {
      const el = document.querySelector(selector);
      if (!el) return {selector, missing:true};
      const r = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return {selector, x:r.x, y:r.y, width:r.width, height:r.height,
        display:style.display, position:style.position, flex:style.flex, minHeight:style.minHeight, heightCss:style.height};
    });
  });
  async function checkWorkbenchControls(width) {
    for (const id of ['btn-workbench-overview', 'btn-workbench-new', 'grid-config-toggle']) {
      const result = await page.locator('#' + id).evaluate(el => {
        const box = el.getBoundingClientRect();
        const childrenFit = Array.from(el.children).filter(child => getComputedStyle(child).display !== 'none')
          .every(child => {
            const r = child.getBoundingClientRect();
            return r.left >= box.left - 1 && r.right <= box.right + 1;
          });
        const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
        return { left:box.left, right:box.right, childrenFit, hit:!!hit && el.contains(hit) };
      });
      assert.ok(result.left >= 0 && result.right <= width + 1 && result.childrenFit && result.hit,
        'workbench control is visible and clickable: ' + id + ' at ' + width + ' ' + JSON.stringify(result));
    }
  }
  async function checkGridPresets(width) {
    const toggle = page.locator('#grid-config-toggle');
    const popup = page.locator('#grid-config-panel');
    const slots = popup.locator('#grid-slot-config select');
    await toggle.click();
    await popup.waitFor({state:'visible'});
    for (const [spec, count] of [['1:1',2], ['1:2',3], ['2:2',4], ['1',1]]) {
      const bounds = await popup.boundingBox();
      assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= width + 1,
        'grid popup is inside viewport at ' + width + ' for ' + spec);
      await popup.locator('.grid-preset[data-spec="' + spec + '"]').click();
      await until(async () => await slots.count() === count, 'grid slot controls for ' + spec);
      assert.equal(await popup.locator('#grid-spec-input').inputValue(), spec);
      if (count > 1) {
        await slots.nth(0).selectOption('testa');
        await slots.nth(1).selectOption('testb');
        await until(async () =>
          await page.locator('#terminal-container.grid-mode .term-instance:visible').count() === 2 &&
          await page.locator('#terminal-container.grid-mode .grid-empty-slot:visible').count() === count - 2,
          'real grid panes and empty slots for ' + spec + ' at ' + width);
      } else {
        await until(async () => await page.locator('#terminal-container:not(.grid-mode) .term-instance:visible').count() === 1,
          'single terminal restored at ' + width);
      }
    }
    await toggle.click();
    await popup.waitFor({state:'hidden'});
  }
  let focusCheckSequence = 0;
  async function checkTypingAfterDrawer(width, method) {
    // Do not click/focus xterm in the test: the drawer close action must do it.
    await until(async () => await page.evaluate(() => document.activeElement?.classList.contains('xterm-helper-textarea')),
      'terminal focus restored after ' + method + ' at ' + width);
    const suffix = 'DRAWER_' + width + '_' + method + '_' + (++focusCheckSequence);
    await page.keyboard.type("printf '%s%s\\n' 'WORKBENCH_' '" + suffix + "'");
    await page.keyboard.press('Enter');
    await until(async () => (await screen('testa')).includes('WORKBENCH_' + suffix), 'PTY receives direct typing after ' + method);
    assert.ok(!(await screen('testb')).includes('WORKBENCH_' + suffix));
  }
  async function checkDrawer(width) {
    const before = await terminalHeight();
    const layoutBefore = width === 400 ? await terminalLayout() : undefined;
    await drawer.click();
    const panel = page.locator('#crew-panel');
    await panel.waitFor({state:'visible'});
    const afterOpen = await terminalHeight();
    if (width === 400) {
      const layoutAfterOpen = await terminalLayout();
      await page.waitForTimeout(800);
      const layoutAfterSettle = await terminalLayout();
      console.log('[drawer-height-measurement] ' + JSON.stringify({
        width, before, afterOpen, afterSettle: await terminalHeight(),
        delta: afterOpen - before, layoutBefore, layoutAfterOpen, layoutAfterSettle,
      }));
    } else {
      console.log('[drawer-height-measurement] ' + JSON.stringify({
        width, before, afterOpen, delta: afterOpen - before,
      }));
    }
    const list = await page.locator('#msglog-list').evaluate(el => {
      const box = el.getBoundingClientRect();
      return { y:box.top, bottom:box.bottom, height:box.height, overflow:getComputedStyle(el).overflowY };
    });
    const bounds = await panel.boundingBox();
    const view = page.viewportSize();
    assert.ok(bounds && bounds.y >= 0 && bounds.y + bounds.height <= view.height + 1 &&
      list.height > 100 && list.y >= 0 && list.bottom <= view.height + 1 &&
      ['auto','scroll'].includes(list.overflow), 'drawer has visible scroll region at ' + width + ' ' + JSON.stringify(list));
    if (width === 400) {
      assert.ok(bounds.height >= view.height * 0.55 && bounds.height <= view.height * 0.70, 'mobile bottom sheet height');
      assert.ok(Math.abs(afterOpen - before) <= 1,
        'mobile sheet does not shrink PTY when opened: ' + (afterOpen - before) + 'px');
      assert.ok(Math.abs((await terminalHeight()) - before) <= 1,
        'mobile sheet does not shrink PTY after layout settles');
    }
    await page.locator('#btn-crew-collapse').click();
    await panel.waitFor({state:'hidden'});
    await until(async () => Math.abs(await terminalHeight() - before) <= 1, 'terminal height restored at ' + width);
    await checkTypingAfterDrawer(width, 'panel_button');
  }

  async function checkSidebarAndMessages(width) {
    const sidebar = page.locator('#agent-sidebar');
    const show = page.locator('#btn-sidebar-show');
    assert.equal(await page.locator('#btn-sidebar-collapse, #my-pages-sidebar-mount, #user-page-view, #btn-annotate, #btn-annotate-monitor, #btn-feature-guide, #feature-guide-modal, #btn-digest, #digest-modal').count(), 0, 'removed features have no DOM entries');
    assert.equal(await page.locator('#welcome-modal').count(), 1, 'onboarding retained');
    assert.equal(await sidebar.evaluate(el => el.classList.contains('sidebar-wide') || el.classList.contains('sidebar-row')), false);
    const topMore = page.locator('#btn-workbench-more');
    await topMore.waitFor({state:'hidden'});
    await show.click();
    await sidebar.waitFor({state:'hidden'});
    await topMore.waitFor({state:'visible'});
    const left = await page.evaluate(() => {
      const main = document.querySelector('#workspace-main').getBoundingClientRect();
      const column = document.querySelector('#workbench-terminal-column').getBoundingClientRect();
      return { main:main.left, column:column.left };
    });
    assert.ok(Math.abs(left.column-left.main) <= 2, 'no overlay mount flex gaps at ' + width + ' ' + JSON.stringify(left));
    await checkDrawer(width);
    await page.keyboard.press('Control+Backslash');
    await page.locator('#crew-panel').waitFor({state:'visible'});
    await page.keyboard.press('Control+Backslash');
    await page.locator('#crew-panel').waitFor({state:'hidden'});
    await checkTypingAfterDrawer(width, 'ctrl');
    await drawer.click();
    await page.locator('#crew-panel').waitFor({state:'visible'});
    await drawer.click();
    await page.locator('#crew-panel').waitFor({state:'hidden'});
    await checkTypingAfterDrawer(width, 'top_button');
    await drawer.click();
    await page.locator('#crew-panel').waitFor({state:'visible'});
    await page.keyboard.press('Meta+Backslash');
    await page.locator('#crew-panel').waitFor({state:'hidden'});
    await checkTypingAfterDrawer(width, 'meta');
    // Closing from a focused search input must not steal focus to xterm.
    await drawer.click();
    await page.locator('.msglog-search').focus();
    await page.keyboard.press('Control+Backslash');
    await page.locator('#crew-panel').waitFor({state:'hidden'});
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve)))));
    assert.equal(await page.evaluate(() => !!document.activeElement?.classList.contains('xterm-helper-textarea')), false, 'do not steal focus from input');
    const buttonBounds = await topMore.boundingBox();
    const view = page.viewportSize();
    assert.ok(buttonBounds && buttonBounds.x >= 0 && buttonBounds.x + buttonBounds.width <= width + 1 &&
      buttonBounds.y >= 0 && buttonBounds.y + buttonBounds.height <= view.height + 1, 'More button inside viewport');
    await topMore.click();
    const more = page.locator('#workbench-more #more-menu');
    await more.waitFor({state:'visible'});
    const bounds = await more.boundingBox();
    assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= width + 1 &&
      bounds.y >= 0 && bounds.y + bounds.height <= view.height + 1, 'More menu inside viewport');
    for (const id of ['btn-more-settings','btn-manage-roles','btn-sidebar-memory']) {
      await more.locator('#' + id).waitFor({state:'visible'});
    }
    await more.locator('#btn-more-settings').click();
    await page.locator('#settings-view').waitFor({state:'visible'});
    await page.locator('#btn-settings-back').click();
    await page.locator('#terminal-view').waitFor({state:'visible'});
    await show.click();
    await sidebar.waitFor({state:'visible'});
    await topMore.waitFor({state:'hidden'});
    const scopes = await page.locator('#mem-new-scope option').evaluateAll(nodes => nodes.map(el => el.value).sort());
    assert.deepEqual(scopes, ['crew-role','crew-shared','role','shared'], 'only Deck memory scopes can be created');
  }

  // Exercise the production workbench through real keyboard input.
  const drawer = page.locator('#btn-crew-restore');
  assert.equal(await drawer.getAttribute('aria-expanded'), 'false', 'drawer starts closed');
  await page.locator('#agent-list .agent-card[data-role="testa"] .agent-card-name').click();
  await page.locator('.workbench-active-head .workbench-avatar').waitFor({state:'visible'});
  assert.equal(await page.locator('.workbench-active-head .workbench-avatar').evaluate(el => Math.round(el.getBoundingClientRect().width)), 44);
  await page.locator('#terminal-container .term-instance:visible .xterm-helper-textarea').focus();
  await page.keyboard.type("printf '%s%s\\n' 'WORKBENCH_' 'KEYBOARD_A'");
  await page.keyboard.press('Enter');
  await until(async () => (await screen('testa')).includes('WORKBENCH_KEYBOARD_A'), 'real keyboard input in workbench');
  assert.ok(!(await screen('testb')).includes('WORKBENCH_KEYBOARD_A'));
  await checkWorkbenchControls(1440);
  await checkDrawer(1440);
  await checkSidebarAndMessages(1440);
  await page.locator('#btn-workbench-overview').click();
  await page.locator('.workbench-preview[data-role="testa"]').click();
  await checkGridPresets(1440);
  await page.locator('#agent-list .agent-card[data-role="testa"] .agent-card-name').click();
  await page.locator('#terminal-container .term-instance:visible .xterm-helper-textarea').focus();
  await page.keyboard.type("printf '%s%s\\n' 'WORKBENCH_' 'AFTER_DRAWER_A'");
  await page.keyboard.press('Enter');
  await until(async () => (await screen('testa')).includes('WORKBENCH_AFTER_DRAWER_A'), 'desktop keyboard after drawer and grid');
  await page.setViewportSize({width:400,height:800});
  await until(async () => await page.locator('.workbench-active-head .workbench-avatar').evaluate(el => Math.round(el.getBoundingClientRect().width) === 38), 'mobile header avatar size');
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= 400), 'no mobile page overflow');
  await checkWorkbenchControls(400);
  await checkDrawer(400);
  await checkSidebarAndMessages(400);
  await checkGridPresets(400);
  await drawer.click();
  await page.locator('#crew-panel').waitFor({state:'visible'});
  await page.locator('#agent-list .agent-card[data-role="testb"] .agent-card-name').click();
  await until(async () => await drawer.getAttribute('aria-expanded') === 'false', 'mobile role switch closes drawer');
  await page.locator('#btn-workbench-overview').click();
  await page.locator('.workbench-preview[data-role="testb"]').click();
  await page.locator('#terminal-container .term-instance:visible .xterm-helper-textarea').focus();
  await page.keyboard.type("printf '%s%s\\n' 'WORKBENCH_' 'KEYBOARD_B'");
  await page.keyboard.press('Enter');
  await until(async () => (await screen('testb')).includes('WORKBENCH_KEYBOARD_B'), 'mobile overview returns to live keyboard input');
  assert.ok(!(await screen('testa')).includes('WORKBENCH_KEYBOARD_B'));
  await page.setViewportSize({width:1440,height:900});

  if (await page.locator('#btn-crew-restore').getAttribute('aria-expanded') !== 'true') {
    await page.locator('#btn-crew-restore').click();
  }
  await page.locator('.crew-tab[data-tab="convos"]').click();
  const panel = page.locator('#msglog-panel-inline');
  assert.equal(await panel.locator('textarea, .chat-send-btn, #msglog-chat-input').count(), 0);
  assert.equal(await panel.getByLabel('Sender role').count(), 0);
  assert.equal(await panel.getByLabel('Recipient role').count(), 0);

  // Verify the override in the actual isolated hub, not only a unit test.
  await until(() => heldBindings.has('testa') && heldBindings.has('testb'), 'both bindings intercepted');
  await expectMcp('testa', 'handoff', {to:'testb',summary:'SENDER_TIMEOUT_ONLY'}, {
    label:'SENDER_TIMEOUT',error:'sender role binding timed out (4000ms)',minMs:3800,maxMs:6500,
  });
  assert.equal(await page.locator('#msglog-list .msglog-entry').count(), 0);
  assert.ok(!(await screen('testb')).includes('SENDER_TIMEOUT_ONLY'));

  // Both waits must have their own budget: each delay is below 4s,
  // but the total is above 4s. Only release the recipient after the sender.
  const targetSessionId = await page.evaluate(async () => {
    const { terminals } = await import('/terminal.ts');
    return [...terminals.values()].find(t => t.role === 'testb').sessionId;
  });
  const senderSessionId = await page.evaluate(async () => {
    const { terminals } = await import('/terminal.ts');
    return [...terminals.values()].find(t => t.role === 'testa').sessionId;
  });
  for (const sid of [senderSessionId, targetSessionId]) {
    assert.ok(!seenSessionIds.has(sid), 'session ID reused across smoke rounds: ' + sid);
    seenSessionIds.add(sid);
  }
  assert.equal(heldBindings.get('testb') && JSON.parse(heldBindings.get('testb').message).sessionId, targetSessionId);
  await until(async () => {
    const state = await hubIdentity();
    return state.reservations.testb === targetSessionId && !state.bound.testb;
  }, 'new recipient reserved but not yet bound');
  // A late config frame from the displaced connected terminal must not
  // override the new session's reservation.
  await page.evaluate(sid => window.__smokeOldRecipients[sid].socket.send(JSON.stringify({
    type:'set_terminal_role',sessionId:sid,role:'testb',
  })), displacedId);
  const dualWait = {label:'DUAL_WAIT',targetSessionId,minMs:4000};
  await write('testa', mcp('handoff', {to:'testb',summary:'HANDOFF_FROM_A',context:'Linux smoke'}, dualWait));
  await until(async () => (await screen('testa')).includes('DECK_MCP_STARTED_DUAL_WAIT'), 'MCP request started');
  await sleep(2300);
  assert.ok(!(await screen('testa')).includes('DECK_EXPECT_FAIL_DUAL_WAIT'));
  assert.ok(!(await screen('testb')).includes('HANDOFF_FROM_A'), 'unbound sender cannot deliver');
  releaseBinding('testa');
  await sleep(2300);
  const waitingOutput = await screen('testa');
  assert.ok(!waitingOutput.includes('DECK_EXPECT_FAIL_DUAL_WAIT') && !waitingOutput.includes('DECK_EXPECT_PASS_DUAL_WAIT'), 'handoff must still be waiting for recipient binding');
  assert.ok(!(await screen('testb')).includes('HANDOFF_FROM_A'), 'unbound recipient cannot receive');
  const pending = await hubIdentity();
  assert.equal(pending.reservations.testb, targetSessionId);
  assert.equal(pending.bound.testb, undefined);
  assert.ok(!(await page.evaluate(sid => window.__smokeOldRecipients[sid].output, displacedId)).includes('HANDOFF_FROM_A'), 'old session must not receive handoff');
  releaseBinding('testb');
  await until(async () => (await screen('testa')).includes('DECK_EXPECT_PASS_DUAL_WAIT') && (await screen('testb')).includes('HANDOFF_FROM_A'), 'A MCP handoff delivered to B');
  assert.equal((await screen('testb')).split('HANDOFF_FROM_A').length - 1, 1, 'one actual PTY delivery');
  assert.ok(!(await page.evaluate(sid => window.__smokeOldRecipients[sid].output, displacedId)).includes('HANDOFF_FROM_A'), 'displaced PTY never receives handoff');
  await page.evaluate(sid => window.__smokeOldRecipients[sid].socket.close(), displacedId);
  await until(async () => {
    const state = await hubIdentity();
    return !state.liveSessions.includes(displacedId) && state.bound.testb === targetSessionId;
  }, 'stale disconnect cannot remove new recipient binding');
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
  if (await page.locator('#btn-crew-restore').getAttribute('aria-expanded') !== 'true') {
    await page.locator('#btn-crew-restore').click();
  }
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
  await expectMcp('testa', 'handoff', {to:'testc',summary:'RECIPIENT_TIMEOUT_ONLY'}, {
    label:'RECIPIENT_TIMEOUT',error:"recipient role 'testc' binding timed out (4000ms)",minMs:3800,maxMs:6500,
  });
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

  // A live role may not yet be persisted (or may be ad-hoc). Remove
  // just its configuration, keeping the actual bound PTY intact.
  await page.evaluate(async () => {
    const { loadAgentRoles, saveAgentRoles } = await import('/islands/settings/store.ts');
    await saveAgentRoles((await loadAgentRoles()).filter(r => r.role !== 'testb'));
  });
  await until(async () => {
    const response = await page.request.get('http://127.0.0.1:5174/__deck_test/state');
    return response.ok() && !(await response.json()).agentRoles.some(r => r.role === 'testb');
  }, 'testb live but absent from saved settings');

  // Force a real filesystem open failure in the isolated HOME, even as root.
  // A regular file in place of the log directory is guaranteed to fail.
  await write('testa', 'mv "$HOME/.koolo-deck/messages" "$HOME/.koolo-deck/messages.smoke-backup" && : > "$HOME/.koolo-deck/messages" && printf "%s%s\\n" HISTORY_ BLOCKED');
  await until(async () => (await screen('testa')).includes('HISTORY_BLOCKED'), 'history fault installed');
  // A real shell otherwise echoes the printf command and its output.
  // Disable echo before counting actual deliveries (not command echoes).
  await write('testb', "stty -echo; printf '%s%s\\n' 'NO_ECHO_' 'READY'");
  await until(async () => (await screen('testb')).includes('NO_ECHO_READY'), 'recipient echo disabled');
  const faultArgs = {to:'testb',summary:'HISTORY_FAULT_DELIVERY'};
  await expectMcp('testa', 'handoff', faultArgs, {label:'HISTORY_WARNING',warning:true,targetSessionId});
  await until(async () => (await screen('testb')).includes('HISTORY_FAULT_DELIVERY'), 'delivered despite history failure');
  await expectMcp('testa', 'handoff', faultArgs, {label:'HISTORY_DEDUP',deduplicated:true});
  assert.equal((await screen('testb')).split('HISTORY_FAULT_DELIVERY').length - 1, 1, 'history failure must not duplicate PTY delivery');
  await write('testa', 'rm "$HOME/.koolo-deck/messages" && mv "$HOME/.koolo-deck/messages.smoke-backup" "$HOME/.koolo-deck/messages" && printf "%s%s\\n" HISTORY_ RESTORED');
  await until(async () => (await screen('testa')).includes('HISTORY_RESTORED'), 'history restored');

  if (await page.locator('#btn-crew-restore').getAttribute('aria-expanded') !== 'true') {
    await page.locator('#btn-crew-restore').click();
  }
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
  // A3: deterministic modal simulation in the isolated HOME. A title
  // override lets the real test shell act as blocked without running an AI CLI.
  await write('testa', "mkdir -p \"$HOME/.koolo-deck/agent-detection\"; printf '%s\\n' '[[rules]]' 'id = \"smoke-approval\"' 'state = \"blocked\"' 'priority = 100' 'region = \"osc_title\"' 'contains = \"DECK_SMOKE_BLOCK\"' 'description = \"isolated fixture\"' > \"$HOME/.koolo-deck/agent-detection/shell.toml\"; printf '%s%s\\n' RULE_ READY");
  await until(async () => (await screen('testa')).includes('RULE_READY'), 'screen override ready');
  await write('testb', "printf '\\033]2;DECK_SMOKE_BLOCK\\007'; printf '%s%s\\n' SCREEN_ BLOCKED");
  await until(async () => (await screen('testb')).includes('SCREEN_BLOCKED'), 'blocked title emitted');
  await expectMcp('testa', 'explain_agent_state', {role:'testb'}, {label:'SCREEN_EXPLAIN',state:'blocked',ruleId:'smoke-approval'});
  const blockedArgs = {to:'testb',content:'A3_BLOCKED_PAYLOAD'};
  await expectMcp('testa', 'send_message', blockedArgs, {label:'SCREEN_SEND_BLOCKED',error:'agent_blocked'});
  await expectMcp('testa', 'send_message', blockedArgs, {label:'SCREEN_RETRY_BLOCKED',error:'agent_blocked'});
  await expectMcp('testa', 'handoff', {to:'testb',summary:'A3_BLOCKED_HANDOFF'}, {label:'SCREEN_HANDOFF_BLOCKED',error:'agent_blocked'});
  await expectMcp('testa', 'write_to_terminal', {role:'testb',text:'A3_BLOCKED_WRITE'}, {label:'SCREEN_WRITE_BLOCKED',error:'agent_blocked'});
  assert.ok(!(await screen('testb')).includes('A3_BLOCKED_'), 'blocked calls did not write their text');
  // Explicit user input remains possible even while the override says blocked.
  await write('testb', "printf '\\033]2;DECK_SMOKE_CLEAR\\007'; printf '%s%s\\n' SCREEN_ CLEARED");
  await until(async () => (await screen('testb')).includes('SCREEN_CLEARED'), 'explicit user keys clear modal');
  await expectMcp('testa', 'explain_agent_state', {role:'testb'}, {label:'SCREEN_UNKNOWN',state:'unknown'});
  await expectMcp('testa', 'send_message', blockedArgs, {label:'SCREEN_RETRY_OK',delivered:1,notDeduplicated:true});
  await until(async () => (await screen('testb')).includes('A3_BLOCKED_PAYLOAD'), 'retry really delivered');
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
  // Even if the leader already exited, descendants may still exist.
  // Signal only our own detached process group, never a process found by port.
  try { process.kill(-service.pid, 'SIGTERM'); } catch {}
  const deadline = Date.now() + 10000;
  while ((!exited || !(await portsFree())) && Date.now() < deadline) await sleep(100);
  if (!exited || !(await portsFree())) {
    try { process.kill(-service.pid, 'SIGKILL'); } catch {}
    const killDeadline = Date.now() + 5000;
    while ((!exited || !(await portsFree())) && Date.now() < killDeadline) await sleep(100);
  }
  assert.ok(exited && await portsFree(), 'test process group/ports did not shut down; refusing next round');
}
}

// Every round uses a fresh hub, temporary HOME and Chromium context.
const rounds = Number(process.env.DECK_SMOKE_ROUNDS || '10');
if (!Number.isSafeInteger(rounds) || rounds < 1 || rounds > 100) throw new Error('DECK_SMOKE_ROUNDS must be 1–100');
const batches = Number(process.env.DECK_SMOKE_BATCHES || '1');
if (!Number.isSafeInteger(batches) || batches < 1 || batches > 10) throw new Error('DECK_SMOKE_BATCHES must be 1–10');
for (let batch = 1; batch <= batches; batch++) {
  console.log('Browser smoke batch ' + batch + '/' + batches);
  for (let round = 1; round <= rounds; round++) {
    console.log('Browser smoke round ' + round + '/' + rounds);
    await runRound(round, batch !== 1 || round !== 1);
  }
  console.log('DECK_BROWSER_SMOKE_ALL_PASS ' + rounds + '/' + rounds + ' batch ' + batch + '/' + batches);
}
console.log('DECK_BROWSER_SMOKE_BATCHES_PASS ' + batches + '/' + batches);
