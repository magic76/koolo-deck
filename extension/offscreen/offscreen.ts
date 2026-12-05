// Offscreen document: holds a persistent WebSocket to pty-server so the
// extension can serve browser-scoped MCP requests (get_current_page,
// take_screenshot, click_element, …) while the MV3 service worker
// sleeps.
//
// Architecture (why offscreen and not SW):
//   * MV3 kills the service worker after ~30s of idle. A ws held by the SW
//     would drop and reconnect constantly.
//   * Offscreen documents run in a hidden page context that Chrome keeps
//     alive as long as the reason (WORKERS) remains. WebSocket stays open.
//   * Offscreen docs don't have chrome.tabs / chrome.scripting directly —
//     for those, we relay to the SW via chrome.runtime.sendMessage and
//     pipe the response back over the ws.
//
// Protocol with pty-server:
//   On open  → { type: 'companion_mcp_ready' }
//   On recv  → { __mcp: true, id, type, ...req }
//   Reply    → { __mcp: true, id, data } or { __mcp: true, id, error }

const WS_URL = 'ws://localhost:18316';
const RECONNECT_DELAY_MS = 1500;

let ws: WebSocket | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

function connect() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;

  ws = new WebSocket(WS_URL);

  ws.addEventListener('open', () => {
    console.log('[offscreen] ws open, announcing companion_mcp_ready');
    ws!.send(JSON.stringify({ type: 'companion_mcp_ready' }));
  });

  ws.addEventListener('close', () => {
    console.log('[offscreen] ws closed, will retry');
    ws = null;
    if (!reconnectTimer) {
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connect();
      }, RECONNECT_DELAY_MS);
    }
  });

  ws.addEventListener('error', (e) => {
    console.warn('[offscreen] ws error', e);
  });

  ws.addEventListener('message', async (e) => {
    let msg: any;
    try { msg = JSON.parse(String(e.data)); } catch { return; }

    // Relay responses (list_roles etc.) — check before __mcp guard.
    if (msg.id && relayPending.has(msg.id)) {
      const cb = relayPending.get(msg.id)!;
      relayPending.delete(msg.id);
      cb(msg);
      return;
    }

    if (!msg.__mcp || !msg.id) return;

    const requestId = msg.id;
    const { __mcp: _m, id: _id, ...req } = msg;

    // Handle mock storage locally (offscreen has chrome.storage access;
    // SW may be cached and lack the new case statements).
    if (req.type === 'mock_api') {
      try {
        const mock: Record<string, any> = {
          id: 'mock-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
          pattern: req.pattern, regex: req.regex, response: req.response,
          status: req.status, method: req.method, contentType: req.contentType,
          description: req.description, hitCount: 0,
        };
        if (typeof req.ttlMinutes === 'number' && req.ttlMinutes > 0) {
          mock.expiresAt = Date.now() + req.ttlMinutes * 60000;
        }
        const { extensionMocks = [] } = await chrome.storage.local.get('extensionMocks');
        const now = Date.now();
        const active = (extensionMocks as any[]).filter((m: any) => !m.expiresAt || m.expiresAt > now);
        active.push(mock);
        await chrome.storage.local.set({ extensionMocks: active });
        ws?.send(JSON.stringify({ __mcp: true, id: requestId, data: { ok: true, id: mock.id, total: active.length, persistent: true } }));
      } catch (err: any) {
        ws?.send(JSON.stringify({ __mcp: true, id: requestId, error: String(err?.message ?? err) }));
      }
      return;
    }

    if (req.type === 'mock_api_clear') {
      try {
        const targetId = typeof req.id === 'string' ? req.id : null;
        const { extensionMocks = [] } = await chrome.storage.local.get('extensionMocks');
        let cleared = 0;
        let remaining: any[];
        if (targetId) {
          remaining = (extensionMocks as any[]).filter((m: any) => m.id !== targetId);
          cleared = (extensionMocks as any[]).length - remaining.length;
        } else {
          cleared = (extensionMocks as any[]).length;
          remaining = [];
        }
        await chrome.storage.local.set({ extensionMocks: remaining });
        ws?.send(JSON.stringify({ __mcp: true, id: requestId, data: { cleared, remaining: remaining.length } }));
      } catch (err: any) {
        ws?.send(JSON.stringify({ __mcp: true, id: requestId, error: String(err?.message ?? err) }));
      }
      return;
    }

    if (req.type === 'mock_api_list') {
      try {
        const { extensionMocks = [] } = await chrome.storage.local.get('extensionMocks');
        const now = Date.now();
        const active = (extensionMocks as any[]).filter((m: any) => !m.expiresAt || m.expiresAt > now);
        const list = active.map((m: any) => ({
          id: m.id, pattern: m.pattern, regex: m.regex,
          method: m.method || '*', status: m.status || 200,
          hitCount: m.hitCount || 0, description: m.description || null,
          persistent: true, expiresAt: m.expiresAt || null,
        }));
        ws?.send(JSON.stringify({ __mcp: true, id: requestId, data: list }));
      } catch (err: any) {
        ws?.send(JSON.stringify({ __mcp: true, id: requestId, error: String(err?.message ?? err) }));
      }
      return;
    }

    console.log('[offscreen] recv MCP req', requestId, req.type, '— relaying to SW');

    // Relay to service worker — SW has chrome.tabs / chrome.scripting.
    try {
      const response = await chrome.runtime.sendMessage({
        type: 'mcp_request',
        req,
      });
      console.log('[offscreen] SW responded to', requestId, response);
      if (response && response.ok) {
        ws?.send(JSON.stringify({ __mcp: true, id: requestId, data: response.data, __resolved_tab: response.__resolved_tab }));
      } else {
        ws?.send(JSON.stringify({
          __mcp: true,
          id: requestId,
          error: (response && response.error) || 'no response from service worker',
        }));
      }
    } catch (err: any) {
      console.error('[offscreen] SW relay threw for', requestId, err);
      ws?.send(JSON.stringify({
        __mcp: true,
        id: requestId,
        error: String(err?.message ?? err),
      }));
    }
  });
}

// ---- Relay: content script → SW → offscreen → pty-server (persistent WS) --
//
// Companion panel role-polling used to open a new one-shot WS every 2-10s,
// accumulating TIME_WAIT sockets that exhausted Chrome's per-origin pool.
// Fix: relay through this offscreen doc's already-open WS.
const relayPending = new Map<string, (data: any) => void>();

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type !== 'relay_to_pty') return false;
  const { payload, id } = msg;
  // Defensive: WebSocket may be disconnected, in CONNECTING state, or
  // throw on send if the connection was just closed by the peer. Wrap
  // the whole path so sendResponse always fires — otherwise the SW
  // sees `runtime.lastError: message port closed` and the role list /
  // annotation pipeline silently shows empty results.
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    console.warn('[offscreen] relay_to_pty: ws not open, readyState=', ws?.readyState);
    sendResponse({});
    return false;
  }
  const rid = id || crypto.randomUUID();
  try {
    relayPending.set(rid, sendResponse);
    ws.send(JSON.stringify({ ...payload, id: rid }));
  } catch (err) {
    console.warn('[offscreen] relay_to_pty: ws.send threw', err);
    relayPending.delete(rid);
    sendResponse({});
    return false;
  }
  setTimeout(() => {
    const cb = relayPending.get(rid);
    if (cb) {
      console.warn('[offscreen] relay_to_pty: 3s timeout for', rid);
      relayPending.delete(rid);
      cb({});
    }
  }, 3000);
  return true;
});

connect();
