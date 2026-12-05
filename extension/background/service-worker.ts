import type {
  SidePanelMessage,
  ContentMessage,
  ServiceWorkerToPanel,
  ElementInfo,
  ConsoleError,
  NetworkFailure,
} from '../../shared/types.js';
import { handleBrowserMcpRequest, isOriginAllowed } from './mcp-handlers.js';

// crypto.randomUUID() and crypto.getRandomValues() are both unavailable
// in MV3 service worker context. Use Math.random-based fallback.
function uuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = Math.random() * 16 | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

// ---- Offscreen document: holds persistent ws to pty-server ----
//
// MV3 service workers sleep after ~30s idle, so a ws held here would drop.
// chrome.offscreen keeps a hidden page alive while the reason holds, which
// parks the ws there. The SW still owns chrome.tabs / chrome.scripting;
// the offscreen doc relays MCP requests to us via runtime.sendMessage.
const OFFSCREEN_URL = chrome.runtime.getURL('offscreen/offscreen.html');

async function ensureOffscreen() {
  try {
    const existing = await (chrome as any).offscreen?.hasDocument?.();
    if (existing) return;
    await (chrome as any).offscreen.createDocument({
      url: OFFSCREEN_URL,
      reasons: ['WORKERS'],
      justification: 'Persistent WebSocket to pty-server for browser MCP tools.',
    });
  } catch (e) {
    console.warn('[BG] offscreen create failed', e);
  }
}

chrome.runtime.onInstalled.addListener(() => { ensureOffscreen(); });
chrome.runtime.onStartup.addListener(() => { ensureOffscreen(); });
// Also call on module load so reloads during dev re-spawn it immediately.
ensureOffscreen();

// Action icon click → toggle the floating companion panel in the active tab.
//
// The side_panel entry was removed from manifest.json so Chrome doesn't
// intercept action clicks to open a panel. With no default_popup and no
// side_panel, chrome.action.onClicked fires as expected.
chrome.action.onClicked.addListener(async (tab) => {
  if (!tab.id) return;
  try {
    await chrome.tabs.sendMessage(tab.id, { type: 'toggle_companion_panel' });
  } catch (e) {
    // Content script not loaded (e.g. chrome:// page, pre-install tab).
    // Nothing useful to do — the user just clicked on an unsupported page.
    console.warn('[companion] toggle failed:', e);
  }
});

// ---- Auto-capture (screenshot + innerText) attached to every annotation ----
//
// Solves two recurring pain points:
//   1. Stale screenshot: take_screenshot called later races against session
//      tab re-binding and can land on an old tab. Capturing at send time
//      freezes the bytes alongside the user's description.
//   2. Dev-tool error overlays (Pika/Shuvi/Next/Vite) render in iframes
//      that get_page_content's main-document query can't see. Rendered
//      pixels from captureVisibleTab include them for free.
//
// Both captures are best-effort — a failure in either doesn't block the
// annotation send. Page innerText is capped at 4 KB (~1k tokens) to keep
// annotation-time cost cheap; agents can call get_page_content for up to
// 8 KB when they need more. Screenshot is skipped when the user already
// attached their own (redundant + ~2k wasted tokens).
async function captureAnnotationAuxiliaries(
  tabId: number,
  skipScreenshot: boolean,
): Promise<{ autoScreenshot?: string; autoPageContent?: string; autoCaptureUrl?: string }> {
  const out: { autoScreenshot?: string; autoPageContent?: string; autoCaptureUrl?: string } = {};
  try {
    const tab = await chrome.tabs.get(tabId);
    out.autoCaptureUrl = tab.url;
    if (!skipScreenshot && tab.windowId) {
      // JPEG q=70 keeps the annotation record small (~120-200 KB/page)
      out.autoScreenshot = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 70 });
    }
  } catch { /* optional */ }
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => ({
        url: location.href,
        title: document.title,
        text: (document.body?.innerText || '').slice(0, 4000),
      }),
    });
    const r = results[0]?.result as { url?: string; title?: string; text?: string } | undefined;
    if (r) out.autoPageContent = `URL: ${r.url || ''}\nTitle: ${r.title || ''}\n\n${r.text || ''}`;
  } catch { /* optional */ }
  return out;
}

// ---- Companion → pty-server annotation relay ----
//
// Content scripts on https:// pages can't open ws:// connections directly
// (browsers block mixed content), so the floating panel delegates send to
// this service worker. We open a one-shot WebSocket per send; the MV3
// service worker is ephemeral, so trying to keep a long-lived connection
// open requires keep-alive hacks that aren't worth it for this use case.
async function forwardAnnotationToPtyServer(payload: any, sourceTabId?: number): Promise<{ ok: boolean; error?: string }> {
  const userScreenshots = payload?.annotation?.screenshots;
  const userScreenshot = payload?.annotation?.screenshot;
  const userAttachedImage = (Array.isArray(userScreenshots) && userScreenshots.length > 0) || !!userScreenshot;
  const aux = typeof sourceTabId === 'number'
    ? await captureAnnotationAuxiliaries(sourceTabId, userAttachedImage)
    : {};
  const stored = await chrome.storage.local.get(['companionTargetRole', 'companionTargetRoles']);
  const single = typeof stored.companionTargetRole === 'string' ? stored.companionTargetRole.trim() : '';
  const arr = Array.isArray(stored.companionTargetRoles)
    ? (stored.companionTargetRoles as string[]).map((r) => r.trim()).filter(Boolean)
    : [];
  const targetRole = single || (arr.length > 0 ? arr[0] : '');
  const annMsg: Record<string, unknown> = { type: 'annotation', ...payload.annotation, ...aux };
  if (targetRole) annMsg.targetRole = targetRole;
  if (sourceTabId) annMsg.tabId = sourceTabId;
  // Route through offscreen doc's persistent WS instead of opening a
  // new one-shot WS (which accumulates TIME_WAIT and exhausts Chrome's
  // per-origin connection pool).
  try {
    const id = uuid();
    const resp = await chrome.runtime.sendMessage({ type: 'relay_to_pty', payload: annMsg, id });
    if (resp?.type === 'annotation_error') return { ok: false, error: resp.error };
    return { ok: true };
  } catch (err: any) {
    return { ok: false, error: String(err?.message || err) };
  }
}

// ========== Header injection via declarativeNetRequest ==========
async function syncHeaderRules() {
  const result = await chrome.storage.local.get(['headerProfiles', 'activeHeaderProfile']);
  const profiles: any[] = result.headerProfiles || [];
  const activeId: string = result.activeHeaderProfile || '';

  // Collect headers from the active profile only
  const requestHeaders: chrome.declarativeNetRequest.ModifyHeaderInfo[] = [];
  const SET_OP = chrome.declarativeNetRequest.HeaderOperation.SET;
  const activeProfile = profiles.find((p: any) => p.id === activeId);
  if (activeProfile) {
    for (const h of activeProfile.headers) {
      if (h.name && h.enabled !== false) requestHeaders.push({ header: h.name, operation: SET_OP, value: h.value });
    }
  }

  // Remove old rules
  const existing = await chrome.declarativeNetRequest.getDynamicRules();
  const removeIds = existing.map(r => r.id);

  if (requestHeaders.length === 0) {
    if (removeIds.length > 0) await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds: removeIds });
    return;
  }

  // Add one rule that sets all headers
  console.log('[BG] Setting header rules:', requestHeaders);
  await chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: removeIds,
    addRules: [{
      id: 1,
      priority: 1,
      action: {
        type: chrome.declarativeNetRequest.RuleActionType.MODIFY_HEADERS,
        requestHeaders,
      },
      condition: {
        urlFilter: '|http',
        resourceTypes: [
          'main_frame', 'sub_frame', 'stylesheet', 'script', 'image',
          'font', 'object', 'xmlhttprequest', 'ping', 'media', 'websocket', 'other',
        ] as chrome.declarativeNetRequest.ResourceType[],
      },
    }],
  });
}

// ========== Header profile persistence via pty-server ==========
//
// chrome.storage.local is tied to the extension install — uninstall +
// reinstall (or a clean Load unpacked after a Crew Deck update) wipes
// every saved header profile. To survive, we mirror the profiles to a
// file in Electron's userData dir via pty-server (ws ://localhost:18316).
//
// Flow:
//   * Boot: one-shot ws → headers_read → if the file exists, overwrite
//     chrome.storage.local. syncHeaderRules() runs after the write via
//     the onChanged listener below.
//   * On change: one-shot ws → headers_write so the file tracks the UI.
//
// The `hydrating` flag suppresses the push that would otherwise fire
// when the hydrate itself writes to storage — we just loaded those
// values from pty-server, no point echoing them back.
let headersHydrating = false;

function headersOneShot<T>(payload: Record<string, unknown>, expectedType: string, timeoutMs = 2000): Promise<T | null> {
  return new Promise((resolve) => {
    try {
      const ws = new WebSocket('ws://localhost:18316');
      let settled = false;
      const finish = (result: T | null) => {
        if (settled) return;
        settled = true;
        try { ws.close(); } catch {}
        resolve(result);
      };
      const timer = setTimeout(() => finish(null), timeoutMs);
      ws.onopen = () => ws.send(JSON.stringify({ ...payload, id: uuid() }));
      ws.onmessage = (e) => {
        try {
          const msg = JSON.parse(String(e.data));
          if (msg.type === expectedType) { clearTimeout(timer); finish(msg as T); }
        } catch {}
      };
      ws.onerror = () => { clearTimeout(timer); finish(null); };
      ws.onclose = () => { clearTimeout(timer); finish(null); };
    } catch {
      resolve(null);
    }
  });
}

async function hydrateHeadersFromPtyServer() {
  const result = await headersOneShot<{ profiles: any[]; activeId: string }>(
    { type: 'headers_read' }, 'headers_read_result'
  );
  if (!result) return;  // pty-server unavailable — keep whatever is in local storage
  if (!result.profiles?.length && !result.activeId) return;  // empty file — nothing to restore
  headersHydrating = true;
  try {
    await chrome.storage.local.set({
      headerProfiles: result.profiles,
      activeHeaderProfile: result.activeId,
    });
  } finally {
    // Release flag on next tick so the synchronously-fired onChanged
    // listener still sees hydrating=true and skips the push.
    setTimeout(() => { headersHydrating = false; }, 50);
  }
}

async function pushHeadersToPtyServer() {
  const { headerProfiles = [], activeHeaderProfile = '' } = await chrome.storage.local.get([
    'headerProfiles', 'activeHeaderProfile',
  ]);
  await headersOneShot(
    { type: 'headers_write', profiles: headerProfiles, activeId: activeHeaderProfile },
    'headers_write_result',
  );
}

// Debounce the push so rapid edits (typing a header value character by
// character triggers many storage writes in content.ts) coalesce into
// one file write.
let pushTimer: ReturnType<typeof setTimeout> | null = null;
function schedulePushHeaders() {
  if (pushTimer) clearTimeout(pushTimer);
  pushTimer = setTimeout(() => {
    pushTimer = null;
    pushHeadersToPtyServer().catch(() => {});
  }, 500);
}

// Sync on startup and when storage changes.
// hydrateHeaders first, then syncHeaderRules reads whatever is now in
// local storage (either the restored-from-pty-server value, or the
// pre-existing local value if pty-server had nothing).
(async () => {
  await hydrateHeadersFromPtyServer();
  syncHeaderRules();
})();
chrome.storage.onChanged.addListener((changes) => {
  if (!(changes.headerProfiles || changes.activeHeaderProfile)) return;
  syncHeaderRules();
  if (!headersHydrating) schedulePushHeaders();
});

// State
let elementSelectorActive = false;
let collectedElements: ElementInfo[] = [];
let collectedErrors: ConsoleError[] = [];
let collectedNetworkFailures: NetworkFailure[] = [];

// Track tabs that are undergoing a same-URL reload (vs navigation)
const reloadPendingTabs = new Map<number, string>(); // tabId → url at time of reload start
const reloadDebounceTimers = new Map<number, ReturnType<typeof setTimeout>>();

// ── Crew bridge (Growth Lens integration) ───────────────────────────────
//
// content/crew-bridge.ts runs on GL + localhost:3100, injects
// `window.__crewBridge`, and posts messages to us. We validate origin
// on every call, reuse the existing browser_call dispatch path, and
// broadcast tab-change events back to subscribed content scripts so
// Growth Lens's picker UI doesn't need to poll.

const CREW_BRIDGE_ORIGINS = new Set([
  'http://localhost:3100',
  'https://growth-lens.qa1fdg.net',
  'https://growth-lens.toolsfdg.net',
]);

function isCrewBridgeSender(url: string | undefined): boolean {
  if (!url) return false;
  try { return CREW_BRIDGE_ORIGINS.has(new URL(url).origin); }
  catch { return false; }
}

// ── Tab probe cache ─────────────────────────────────────────────────────
//
// probeCrewRpcTabs injects a MAIN-world script per open http(s) tab —
// the per-call chrome.scripting.executeScript overhead is ~5–20 ms on
// a warm page, more on a backgrounded / discarded one. For users with
// 50+ tabs a single Growth Lens listPages() can take 0.5–2 s.
//
// Cache strategy:
//   · Short TTL (5 s) — picker "refresh" clicks within a tab session
//     reuse the last scan.
//   · Dirty flag — any tab URL change / load complete / tab close
//     invalidates the cache so stale results don't surface.
//   · `force: true` bypass so the broadcast path (which triggered the
//     invalidation) can do the fresh scan and repopulate the cache.
type RpcTab = { tabId: number; origin: string; title: string; manifestVersion?: string; pageKind?: string };
const PROBE_CACHE_TTL_MS = 5_000;
let probeCache: { pages: RpcTab[]; at: number } | null = null;
let probeCacheDirty = true;

function invalidateCrewRpcCache() { probeCacheDirty = true; }

async function probeCrewRpcTabs(opts?: { force?: boolean }): Promise<RpcTab[]> {
  const now = Date.now();
  if (!opts?.force && !probeCacheDirty && probeCache && (now - probeCache.at) < PROBE_CACHE_TTL_MS) {
    return probeCache.pages;
  }
  // Only probe http(s) tabs the extension can script into. Reject
  // chrome://, devtools://, file:// etc. early to keep the scan quick.
  const tabs = await chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] });
  const out: RpcTab[] = [];
  await Promise.all(tabs.map(async (t) => {
    if (!t.id || !t.url) return;
    let origin: string;
    try { origin = new URL(t.url).origin; } catch { return; }
    try {
      const probe = await chrome.scripting.executeScript({
        target: { tabId: t.id },
        world: 'MAIN' as any,
        func: () => {
          const rpc = (window as any).__crewRpc;
          if (!rpc || typeof rpc !== 'object') return null;
          return {
            manifestVersion: typeof rpc.manifestVersion === 'string' ? rpc.manifestVersion : undefined,
            pageKind: typeof rpc.pageKind === 'string' ? rpc.pageKind : undefined,
          };
        },
      });
      const info = probe[0]?.result as { manifestVersion?: string; pageKind?: string } | null;
      if (!info) return;
      out.push({
        tabId: t.id,
        origin,
        title: t.title || '',
        manifestVersion: info.manifestVersion,
        pageKind: info.pageKind,
      });
    } catch {
      // Script injection failed (page still loading, CSP, etc.) — skip.
    }
  }));
  probeCache = { pages: out, at: Date.now() };
  probeCacheDirty = false;
  return out;
}

async function bumpCrewBridgeActivity() {
  try {
    const { crewBridgeCallCount = 0 } = await chrome.storage.local.get('crewBridgeCallCount');
    await chrome.storage.local.set({
      crewBridgeCallCount: crewBridgeCallCount + 1,
      crewBridgeLastActivity: Date.now(),
    });
  } catch { /* storage unavailable, ignore */ }
}

// Tabs that currently have an active onTabsChanged subscriber. A bridge
// tab can be open without any code actually listening — we only want to
// run probeCrewRpcTabs() when someone will consume the result.
const crewBridgeSubscribedTabs = new Set<number>();

async function handleCrewBridgeMessage(
  op: string,
  payload: any,
  sender: chrome.runtime.MessageSender,
): Promise<{ result?: any; error?: string }> {
  if (!isCrewBridgeSender(sender.url)) {
    return { error: 'origin-denied' };
  }

  if (op === 'subscribe' || op === 'unsubscribe') {
    const tid = sender.tab?.id;
    if (typeof tid === 'number') {
      if (op === 'subscribe') crewBridgeSubscribedTabs.add(tid);
      else crewBridgeSubscribedTabs.delete(tid);
    }
    return { result: true };
  }

  // User may revoke GL access in Settings. Reject everything that would
  // read tabs or call RPC (subscribe/unsubscribe are pure local state
  // and cost nothing, so we let them through above).
  try {
    const { crewBridgeRevoked } = await chrome.storage.local.get('crewBridgeRevoked');
    if (crewBridgeRevoked) return { error: 'revoked' };
  } catch { /* storage unavailable — fail closed */ return { error: 'storage-unavailable' }; }

  bumpCrewBridgeActivity();

  if (op === 'listPages') {
    const pages = await probeCrewRpcTabs();
    return { result: pages };
  }

  if (op === 'callRpc') {
    const { tabId: rawTabId, name, args } = (payload || {}) as { tabId?: number | string; name?: string; args?: any[] };
    if (!name) {
      return { error: 'bad-request' };
    }
    // Allow 'self' / 'current' to mean "the tab that originated this
    // bridge call" — lets a page invoke its own __crewRpc functions
    // through __crewBridge.callRpc without first having to discover its
    // own tabId via listPages().
    let tabId: number | undefined;
    if (rawTabId === 'self' || rawTabId === 'current') {
      tabId = sender.tab?.id;
      if (typeof tabId !== 'number') return { error: 'bad-request', message: 'no-sender-tab' };
    } else if (typeof rawTabId === 'number') {
      tabId = rawTabId;
    } else {
      return { error: 'bad-request' };
    }
    // Re-check target tab origin on every call — a tab might have
    // navigated away between listPages() and callRpc(). isOriginAllowed
    // does its own chrome.tabs.get internally; allowed=false also means
    // "no such tab".
    const { allowed, origin } = await isOriginAllowed(tabId);
    if (!allowed) return { result: { error: 'origin-denied', origin } };

    // Bridge-reserved ops use a '__' prefix so admin pages can't
    // accidentally shadow them. __listRpcs introspects the target page's
    // __crewRpc surface so Growth Lens can register tools dynamically.
    if (name === '__listRpcs') {
      try {
        const results = await chrome.scripting.executeScript({
          target: { tabId },
          world: 'MAIN' as any,
          func: () => {
            const rpc = (window as any).__crewRpc;
            if (!rpc || typeof rpc !== 'object') return { error: 'not-opted-in' };
            const schema = (rpc._schema && typeof rpc._schema === 'object') ? rpc._schema : {};
            const rpcs = Object.keys(rpc)
              .filter((k) => !k.startsWith('_'))
              .filter((k) => typeof rpc[k] === 'function')
              .map((rpcName) => {
                const meta = schema[rpcName];
                if (meta && typeof meta === 'object') {
                  // Strip anything non-plain (functions etc.) via JSON
                  // round-trip so executeScript's return value stays
                  // serialisable.
                  try {
                    return { name: rpcName, ...JSON.parse(JSON.stringify(meta)) };
                  } catch {
                    return { name: rpcName, description: '(schema not serialisable)', sensitive: false };
                  }
                }
                return { name: rpcName, description: '(no schema)', sensitive: false };
              });
            return { ok: rpcs };
          },
        });
        const raw = results[0]?.result as { ok?: unknown[]; error?: string } | undefined;
        if (!raw) return { result: { error: 'throw', message: 'MAIN-world execution returned no result' } };
        return { result: raw };
      } catch (err: any) {
        return { error: err?.message || String(err) };
      }
    }

    // Regular RPC. Invoked directly via chrome.scripting.executeScript in
    // MAIN world — the bridge path intentionally does NOT reuse
    // handleBrowserMcpRequest / the browser_call switch-case owned by the
    // CLI-agent code path. Separation of concerns:
    //   · Crew Bridge  : page → content script → SW → MAIN-world RPC.
    //                    100% in-extension; works with Crew Deck app closed.
    //   · Browser MCP  : CLI agent → pty-server → offscreen ws:18316 → SW
    //                    → chrome-level tool (take_screenshot, click, …).
    //                    Needs Crew Deck app running (ws:18316 is in-app).
    // Keeping these paths structurally independent means refactoring one
    // can't accidentally revive ws:18316 coupling on the other.
    const callArgs = Array.isArray(args) ? args : [];
    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId },
        world: 'MAIN' as any,
        func: (fnName: string, fnArgs: any[]) => {
          const rpc = (window as any).__crewRpc;
          if (!rpc || typeof rpc !== 'object') return { error: 'not-opted-in' };
          const fn = rpc[fnName];
          if (typeof fn !== 'function') return { error: 'not-whitelisted', name: fnName };
          return Promise.resolve().then(() => fn.apply(rpc, fnArgs)).then(
            (v) => {
              try { return { ok: JSON.parse(JSON.stringify(v ?? null)) }; }
              catch { return { error: 'not-serializable', side: 'return' }; }
            },
            (e: any) => ({ error: 'throw', message: String(e?.message ?? e) }),
          );
        },
        args: [name, callArgs],
      });
      const raw = results[0]?.result;
      return { result: raw ?? { error: 'throw', message: 'MAIN-world execution returned no result' } };
    } catch (err: any) {
      return { error: err?.message || String(err) };
    }
  }

  return { error: 'unknown-op' };
}

// ── Tab-change broadcast to crew-bridge subscribers ────────────────────
//
// Only fires when at least one bridge tab has an active onTabsChanged
// subscriber (i.e. the picker is open). Tabs that have the bridge
// content script loaded but are just sitting idle with no picker open
// never trigger a scan.
let crewBridgeDebounceTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleCrewBridgeBroadcast() {
  // Fast-path: nobody is listening — skip expensive probeCrewRpcTabs.
  if (crewBridgeSubscribedTabs.size === 0) return;
  if (crewBridgeDebounceTimer) clearTimeout(crewBridgeDebounceTimer);
  crewBridgeDebounceTimer = setTimeout(async () => {
    crewBridgeDebounceTimer = null;
    if (crewBridgeSubscribedTabs.size === 0) return; // re-check after debounce
    let pages: Array<unknown>;
    try { pages = await probeCrewRpcTabs(); }
    catch { return; }
    // Send only to tabs that actually have an active subscriber — skip
    // the chrome.tabs.query and instead iterate our already-known set.
    for (const tid of crewBridgeSubscribedTabs) {
      chrome.tabs.sendMessage(tid, { type: 'crew_bridge_tabs_changed', tabs: pages }).catch(() => {
        // Tab closed or content script gone — remove from set so we stop
        // trying (and stop scan-triggering for this dead tab).
        crewBridgeSubscribedTabs.delete(tid);
      });
    }
  }, 300);
}

// Ensure content script is injected in the tab
async function ensureContentScript(tabId: number): Promise<boolean> {
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'ping' });
    return true;
  } catch {
    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        files: ['content/content.js'],
      });
      return true;
    } catch (err) {
      console.warn('[BG] Cannot inject content script:', err);
      return false;
    }
  }
}

// Messages from side panel & content scripts
chrome.runtime.onMessage.addListener((msg: SidePanelMessage | ContentMessage, sender, sendResponse) => {
  // Browser MCP relay from offscreen document. Payload: { type:'mcp_request', req:{...} }.
  // Must be first — offscreen doesn't attach a sender.tab.
  if ((msg as any).type === 'mcp_request') {
    const req = (msg as any).req;
    handleBrowserMcpRequest(req)
      .then((data) => sendResponse({ ok: true, data, __resolved_tab: (req as any).__resolved_tab }))
      .catch((err: any) => sendResponse({ ok: false, error: String(err?.message ?? err) }));
    return true;
  }

  // list_roles relay — companion panel needs role list for dropdown.
  // Routes through the offscreen doc's persistent WS instead of opening
  // a new one-shot WS each poll (which caused TIME_WAIT accumulation →
  // Chrome per-origin connection pool exhaustion → 10-15s WS delays).
  if ((msg as any).type === 'list_roles') {
    const id = (msg as any).id || uuid();
    chrome.runtime.sendMessage({ type: 'relay_to_pty', payload: { type: 'list_roles', id }, expectType: 'roles_list_result', id })
      .then((resp: any) => sendResponse({ roles: resp?.roles || [] }))
      .catch(() => sendResponse({ roles: [] }));
    return true;
  }

  // React Inspector — toggle MAIN-world hover inspector on the sender's tab.
  if ((msg as any).type === 'toggle_react_inspector') {
    const tabId = sender.tab?.id;
    if (typeof tabId !== 'number') { sendResponse({ ok: false }); return false; }
    const active = (msg as any).active;
    chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN' as any,
      func: (on: boolean) => {
        if (!on) {
          // Cleanup
          const state = (window as any).__crewReactInspectorState;
          if (state) {
            document.removeEventListener('mousemove', state.onMove, true);
            document.removeEventListener('mouseleave', state.onLeave, true);
            state.tooltip?.remove();
            state.overlay?.remove();
            delete (window as any).__crewReactInspectorState;
          }
          return;
        }
        if ((window as any).__crewReactInspectorState) return; // already active

        // Safe JSON serializer with depth/size limits and circular ref handling
        const safeStringify = (val: any, maxDepth = 4, maxKeys = 30): string => {
          const seen = new WeakSet();
          const truncate = (v: any, depth: number): any => {
            if (depth <= 0) return typeof v === 'object' && v !== null ? '{…}' : v;
            if (v === null || v === undefined) return v;
            if (typeof v === 'function') return 'ƒ ' + (v.name || 'anonymous');
            if (typeof v !== 'object') return v;
            if (v instanceof HTMLElement) return `<${v.tagName.toLowerCase()}>`;
            if (seen.has(v)) return '[circular]';
            seen.add(v);
            if (Array.isArray(v)) {
              const items = v.slice(0, maxKeys).map(i => truncate(i, depth - 1));
              if (v.length > maxKeys) items.push(`…+${v.length - maxKeys}`);
              return items;
            }
            const keys = Object.keys(v);
            const obj: Record<string, any> = {};
            keys.slice(0, maxKeys).forEach(k => { obj[k] = truncate(v[k], depth - 1); });
            if (keys.length > maxKeys) obj['…'] = `+${keys.length - maxKeys} keys`;
            return obj;
          };
          try { return JSON.stringify(truncate(val, maxDepth), null, 1); }
          catch { return String(val); }
        };

        // Fiber walker — full version
        const inspect = (el: Element | null): any => {
          if (!el) return null;
          const fiberKey = Object.keys(el).find(k => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));
          if (!fiberKey) return null;
          let fiber = (el as any)[fiberKey];
          while (fiber) {
            if (fiber.tag === 0 || fiber.tag === 1) {
              const name = fiber.type?.displayName || fiber.type?.name || '(anonymous)';
              const kind = fiber.tag === 0 ? 'function' : 'class';

              // Props — full values
              const rawProps = fiber.memoizedProps || {};
              const props: Record<string, any> = {};
              Object.keys(rawProps).filter(k => k !== 'children').forEach(k => {
                const v = rawProps[k];
                if (typeof v === 'function') props[k] = 'ƒ ' + (v.name || '()');
                else props[k] = v;
              });
              const hasChildren = 'children' in rawProps;

              // Hooks (function components)
              const hooks: Array<{type: string; value: any; index: number}> = [];
              if (fiber.tag === 0) {
                let h = fiber.memoizedState;
                let i = 0;
                while (h && i < 30) {
                  const q = h.queue;
                  const val = h.memoizedState;
                  let type = 'unknown';
                  if (q && typeof q.lastRenderedReducer === 'function') {
                    type = q.lastRenderedReducer.name === 'basicStateReducer' ? 'useState' : 'useReducer';
                  } else if (!q && val && typeof val === 'object' && val !== null && 'current' in val) {
                    type = 'useRef';
                  } else if (!q) {
                    type = val && typeof val === 'object' && val !== null && 'destroy' in val ? 'useEffect' : 'useMemo';
                  }
                  if (type === 'useState' || type === 'useReducer' || type === 'useRef' || type === 'useMemo') {
                    hooks.push({ type, value: val, index: i });
                  } else {
                    hooks.push({ type, value: null, index: i });
                  }
                  h = h.next;
                  i++;
                }
              }

              // Class component state
              let classState: any = null;
              if (fiber.tag === 1 && fiber.stateNode) {
                classState = fiber.stateNode.state;
              }

              // Context value
              let context: any = undefined;
              if (fiber.type?._context) {
                context = fiber.type._context._currentValue;
              }

              return { name, kind, props, hasChildren, hooks, classState, context };
            }
            fiber = fiber.return;
          }
          return null;
        };

        const esc = (s: string) => s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');

        const tooltip = document.createElement('div');
        Object.assign(tooltip.style, {
          position: 'fixed', zIndex: '2147483647', pointerEvents: 'none',
          background: 'rgba(20,20,30,0.95)', color: '#e0e0e0', fontSize: '11px',
          fontFamily: 'SF Mono,Menlo,monospace', padding: '10px 12px',
          borderRadius: '8px', border: '1px solid rgba(90,150,255,0.4)',
          maxWidth: '480px', maxHeight: '400px', overflowY: 'auto',
          lineHeight: '1.5', display: 'none',
          boxShadow: '0 4px 16px rgba(0,0,0,0.5)',
        });
        document.documentElement.appendChild(tooltip);

        const overlay = document.createElement('div');
        Object.assign(overlay.style, {
          position: 'fixed', zIndex: '2147483646', pointerEvents: 'none',
          border: '2px solid rgba(90,150,255,0.6)', borderRadius: '3px',
          background: 'rgba(90,150,255,0.08)', display: 'none',
        });
        document.documentElement.appendChild(overlay);

        let lastEl: Element | null = null;
        const onMove = (e: MouseEvent) => {
          const el = document.elementFromPoint(e.clientX, e.clientY);
          if (!el || el === lastEl || el === tooltip || el === overlay) return;
          lastEl = el;
          const info = inspect(el);
          if (!info) {
            tooltip.style.display = 'none';
            overlay.style.display = 'none';
            return;
          }
          const rect = el.getBoundingClientRect();
          Object.assign(overlay.style, {
            display: 'block', left: rect.left + 'px', top: rect.top + 'px',
            width: rect.width + 'px', height: rect.height + 'px',
          });

          const s = (label: string, color: string) => `<span style="color:${color}">${label}</span>`;
          let html = `<div style="color:#7cacf8;font-weight:600;margin-bottom:4px;font-size:12px;">&lt;${esc(info.name)}&gt; <span style="color:#666;font-size:10px;font-weight:400">${info.kind}</span></div>`;

          // Props — full values
          const propKeys = Object.keys(info.props);
          if (propKeys.length || info.hasChildren) {
            html += `<div style="color:#c9a0dc;margin-top:4px;font-weight:600;font-size:10px;">PROPS</div>`;
            for (const k of propKeys) {
              const v = info.props[k];
              const vs = typeof v === 'string' && v.startsWith('ƒ ') ? `<span style="color:#dda0dd">${esc(v)}</span>` : `<span style="color:#a8d8a8">${esc(safeStringify(v, 3, 20))}</span>`;
              html += `<div style="padding-left:8px;"><span style="color:#e8c87a">${esc(k)}</span>: ${vs}</div>`;
            }
            if (info.hasChildren) html += `<div style="padding-left:8px;color:#666">children: …</div>`;
          }

          // Hooks (function components)
          if (info.hooks.length) {
            html += `<div style="color:#7cacf8;margin-top:6px;font-weight:600;font-size:10px;">HOOKS</div>`;
            for (const h of info.hooks) {
              const typeColor = h.type === 'useState' ? '#8c8' : h.type === 'useRef' ? '#c9a0dc' : h.type === 'useEffect' ? '#888' : '#aaa';
              if (h.value !== null && h.type !== 'useEffect') {
                const vs = esc(safeStringify(h.value, 3, 20));
                html += `<div style="padding-left:8px;">${s(h.type, typeColor)} <span style="color:#ccc">${vs}</span></div>`;
              } else {
                html += `<div style="padding-left:8px;color:#666">${h.type}</div>`;
              }
            }
          }

          // Class state
          if (info.classState) {
            html += `<div style="color:#e8c87a;margin-top:6px;font-weight:600;font-size:10px;">STATE</div>`;
            html += `<div style="padding-left:8px;color:#a8d8a8">${esc(safeStringify(info.classState, 3, 20))}</div>`;
          }

          // Context
          if (info.context !== undefined) {
            html += `<div style="color:#dda0dd;margin-top:6px;font-weight:600;font-size:10px;">CONTEXT</div>`;
            html += `<div style="padding-left:8px;color:#a8d8a8">${esc(safeStringify(info.context, 2, 10))}</div>`;
          }

          tooltip.innerHTML = html;
          tooltip.style.display = 'block';
          const tx = e.clientX + 14, ty = e.clientY + 18;
          const tw = tooltip.offsetWidth, th = tooltip.offsetHeight;
          tooltip.style.left = (tx + tw > window.innerWidth ? e.clientX - tw - 8 : tx) + 'px';
          tooltip.style.top = (ty + th > window.innerHeight ? e.clientY - th - 8 : ty) + 'px';
        };
        const onLeave = () => {
          tooltip.style.display = 'none';
          overlay.style.display = 'none';
          lastEl = null;
        };
        document.addEventListener('mousemove', onMove, true);
        document.addEventListener('mouseleave', onLeave, true);
        (window as any).__crewReactInspectorState = { onMove, onLeave, tooltip, overlay };
      },
      args: [active],
    })
      .then(() => sendResponse({ ok: true }))
      .catch((err: any) => sendResponse({ ok: false, error: String(err?.message ?? err) }));
    return true;
  }

  // Companion floating panel introspects the host page's window.__crewRpc
  // so the "Page RPCs" section can list available methods + their schema
  // without the agent having to guess names. The content script runs in
  // ISOLATED world and can't read __crewRpc directly — we bounce through
  // a MAIN-world executeScript on the sender's own tab.
  if ((msg as any).type === 'list_my_rpcs') {
    const tabId = sender.tab?.id;
    if (typeof tabId !== 'number') { sendResponse({ rpcs: [] }); return false; }
    chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN' as any,
      func: () => {
        const rpc = (window as any).__crewRpc;
        if (!rpc || typeof rpc !== 'object') return [];
        const schema = (rpc._schema && typeof rpc._schema === 'object') ? rpc._schema : {};
        return Object.keys(rpc)
          .filter((k) => !k.startsWith('_'))
          .filter((k) => typeof rpc[k] === 'function')
          .map((name) => {
            const meta = (schema as any)[name];
            if (meta && typeof meta === 'object') {
              try { return { name, ...JSON.parse(JSON.stringify(meta)) }; }
              catch { return { name, description: '(schema not serialisable)', sensitive: false }; }
            }
            return { name, description: '(no schema)', sensitive: false };
          });
      },
    })
      .then((results) => sendResponse({ rpcs: results[0]?.result || [] }))
      .catch(() => sendResponse({ rpcs: [] }));
    return true;
  }

  // Companion floating panel (content script) → pty-server relay.
  // Must be checked before the sender.tab guard below, which handles
  // other content messages but doesn't know about this type.
  if ((msg as any).type === 'companion_send_annotation') {
    // sender.tab.id is the tab that hosted the floating panel — thread
    // it through so pty-server auto-binds session → tab for subsequent
    // browser-MCP calls from the target terminal.
    // Acknowledge immediately — captureAnnotationAuxiliaries (screenshot
    // + executeScript) takes 1-3 s. Don't make the user stare at "Sending…".
    sendResponse({ ok: true, staged: true });
    forwardAnnotationToPtyServer(msg as any, sender.tab?.id).catch(() => {});
    return true;  // keep SW alive until WS delivery completes
  }

  // Growth Lens bridge (window.__crewBridge) — content script on GL
  // origins relays postMessages from the page to us as crew_bridge_*.
  const rbType = (msg as any).type as string | undefined;
  if (rbType && typeof rbType === 'string' && rbType.startsWith('crew_bridge_')) {
    handleCrewBridgeMessage(rbType.slice('crew_bridge_'.length), (msg as any).payload, sender)
      .then((r) => sendResponse(r))
      .catch((err: any) => sendResponse({ error: String(err?.message ?? err) }));
    return true;
  }

  // From content script
  if (sender.tab) {
    const contentMsg = msg as ContentMessage;
    if (contentMsg.type === 'elements_selected') {
      collectedElements = contentMsg.elements;
      broadcastToPanel({ type: 'elements_updated', elements: collectedElements });
    } else if (contentMsg.type === 'errors_collected') {
      collectedErrors = contentMsg.errors;
      collectedNetworkFailures = contentMsg.networkFailures;
      broadcastToPanel({
        type: 'errors_updated',
        errors: collectedErrors,
        networkFailures: collectedNetworkFailures,
      });
    } else if (contentMsg.type === 'trace_element_selected') {
      broadcastToPanel({
        type: 'trace_result',
        element: contentMsg.element,
        apiRequests: contentMsg.apiRequests,
      });
    } else if (contentMsg.type === 'watch_mutation') {
      broadcastToPanel({
        type: 'watch_mutation',
        selectorPath: contentMsg.selectorPath,
        mutation: contentMsg.mutation,
      });
    }
    return;
  }

  // From side panel
  const panelMsg = msg as SidePanelMessage;
  if (panelMsg.type === 'take_screenshot') {
    captureScreenshot().then((data) => sendResponse(data));
    return true;
  } else if (panelMsg.type === 'toggle_element_selector') {
    elementSelectorActive = panelMsg.enabled;
    toggleElementSelector(panelMsg.enabled).then(() => sendResponse(true));
    return true;
  } else if (panelMsg.type === 'remove_element') {
    forwardToContentScript({ type: 'remove_element', selectorPath: panelMsg.selectorPath });
  } else if (panelMsg.type === 'clear_elements') {
    forwardToContentScript({ type: 'clear_elements' });
    collectedElements = [];
  } else if (panelMsg.type === 'get_status') {
    sendResponse({ elementSelectorActive });
    return;
  } else if (panelMsg.type === 'get_collected_data') {
    sendResponse({
      elements: collectedElements,
      errors: collectedErrors,
      networkFailures: collectedNetworkFailures,
    });
    return;
  } else if (panelMsg.type === 'start_trace') {
    startTrace().then(() => sendResponse(true));
    return true;
  } else if (panelMsg.type === 'stop_trace') {
    forwardToContentScript({ type: 'stop_trace_selector' });
  } else if (panelMsg.type === 'start_watch' || panelMsg.type === 'stop_watch') {
    forwardToContentScript({ type: panelMsg.type, selectorPath: panelMsg.selectorPath });
  }
});

async function captureScreenshot(): Promise<string | null> {
  try {
    return await chrome.tabs.captureVisibleTab({
      format: 'jpeg',
      quality: 80,
    });
  } catch (err) {
    console.error('[BG] Screenshot failed:', err);
    return null;
  }
}

async function toggleElementSelector(enabled: boolean) {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) return;
    const injected = await ensureContentScript(tab.id);
    if (!injected) return;
    await chrome.tabs.sendMessage(tab.id, {
      type: enabled ? 'start_element_selector' : 'stop_element_selector',
    });
  } catch (err) {
    console.error('[BG] Toggle element selector failed:', err);
  }
}

async function startTrace() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) return;
    const injected = await ensureContentScript(tab.id);
    if (!injected) return;
    await chrome.tabs.sendMessage(tab.id, { type: 'start_trace_selector' });
  } catch (err) {
    console.error('[BG] Start trace failed:', err);
  }
}

async function forwardToContentScript(msg: any) {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab?.id) chrome.tabs.sendMessage(tab.id, msg).catch(() => {});
  } catch {}
}

function broadcastToPanel(msg: ServiceWorkerToPanel) {
  chrome.runtime.sendMessage(msg).catch(() => {});
}

// ========== Mock hydration on page load ==========
async function hydrateMocksToTab(tabId: number) {
  try {
    const { extensionMocks } = await chrome.storage.local.get('extensionMocks');
    if (!Array.isArray(extensionMocks) || extensionMocks.length === 0) return;
    const now = Date.now();
    const active = extensionMocks.filter((m: any) => !m.expiresAt || m.expiresAt > now);
    if (active.length === 0) return;
    await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN' as any,
      func: (mocks: any[]) => {
        const w = window as any;
        w.__mcpMocks = w.__mcpMocks || [];
        for (const m of mocks) {
          if (!w.__mcpMocks.some((e: any) => e.id === m.id)) {
            w.__mcpMocks.push(m);
          }
        }
      },
      args: [active],
    });
  } catch { /* tab may not be scriptable (chrome://, etc.) */ }
}

// Collect errors when tab updates
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  // Hydrate mocks from extension storage on page load.
  // 'loading' = early attempt (may race with document creation).
  // 'complete' = reliable fallback (document fully ready).
  // mock-hydrator.ts content script is the primary path; SW is belt-and-suspenders.
  if (changeInfo.status === 'loading' || changeInfo.status === 'complete') {
    hydrateMocksToTab(tabId);
  }

  // Existing logic: refresh errors on page load
  if (changeInfo.status === 'complete') {
    collectedElements = [];
    collectedErrors = [];
    collectedNetworkFailures = [];
    chrome.tabs.sendMessage(tabId, { type: 'get_errors' }).catch(() => {});
  }

  // Re-scan and push to crew-bridge subscribers when a tab finishes
  // loading or changes URL (a previously __crewRpc tab may have navigated
  // away; a brand-new tab may have just exposed __crewRpc). Also bust
  // the probe cache so the next listPages() sees fresh data even if no
  // subscriber is active (picker opened 4 s after the page change).
  if (changeInfo.status === 'complete' || changeInfo.url) {
    invalidateCrewRpcCache();
    scheduleCrewBridgeBroadcast();
  }

  // Dev Loop: detect same-URL reload (no changeInfo.url = URL didn't change = reload not navigation)
  if (changeInfo.status === 'loading' && !changeInfo.url && tab.url) {
    reloadPendingTabs.set(tabId, tab.url);
  }

  if (changeInfo.status === 'complete' && reloadPendingTabs.has(tabId)) {
    const url = reloadPendingTabs.get(tabId)!;
    reloadPendingTabs.delete(tabId);

    // Debounce 1500ms to let content script collect errors before we snapshot them
    clearTimeout(reloadDebounceTimers.get(tabId)); // reset if user reloads again before timer fires
    reloadDebounceTimers.set(tabId, setTimeout(() => {
      reloadDebounceTimers.delete(tabId);
      // Note: collectedErrors/collectedNetworkFailures are tab-global singletons.
      // If another tab fires errors_collected during this 1500ms window,
      // those errors overwrite these. Acceptable for single-active-tab dev work.
      broadcastToPanel({
        type: 'tab_reload_detected',
        tabId,
        url,
        errors: collectedErrors,
        networkFailures: collectedNetworkFailures,
      });
    }, 1500));
  }
});

// Clean up Dev Loop state when a tab is closed
chrome.tabs.onRemoved.addListener((tabId) => {
  reloadPendingTabs.delete(tabId);
  clearTimeout(reloadDebounceTimers.get(tabId));
  reloadDebounceTimers.delete(tabId);
  // Drop stale subscriber entry BEFORE scheduling the broadcast so the
  // subscriber-set gate sees the updated state.
  crewBridgeSubscribedTabs.delete(tabId);
  invalidateCrewRpcCache();
  scheduleCrewBridgeBroadcast();
});
