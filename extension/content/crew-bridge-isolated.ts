// Crew Bridge — ISOLATED world half.
//
// Sibling of crew-bridge-main.ts. Runs in the extension's ISOLATED world
// so it has `chrome.runtime` / `chrome.tabs.sendMessage` access. Its job
// is purely to relay the postMessage protocol the MAIN-world script
// speaks with background:
//
//   MAIN → window.postMessage  →  (we see it here)  →  chrome.runtime.sendMessage → background
//   background → chrome.tabs.sendMessage → (we see it here) → window.postMessage → MAIN
//
// Security:
//   · Incoming postMessage: reject unless event.source === window and
//     event.origin matches location.origin. MAIN-world script posts with
//     target '*', but the browser stamps the real origin on ev.origin.
//   · Only one incoming message type is accepted: '__crewBridge_req'.
//     Anything else is either our own response echoing back, or a
//     spurious page-level message we should ignore.
//   · Outgoing chrome.runtime.onMessage from background: we don't check
//     sender.id here (background is already our code, and content
//     scripts can only receive messages routed by chrome itself); we
//     just guard by msg.type.

// Subscriber tracking lives in MAIN (set per-listener) but we still keep
// a local flag so we know whether to pipe tabs-changed broadcasts on to
// the page at all — pages with no onTabsChanged listener should stay
// quiet.
let forwardTabs = false;

window.addEventListener('message', async (ev: MessageEvent) => {
  if (ev.source !== window) return;
  if (ev.origin !== location.origin) return;
  const data = ev.data as any;
  if (!data || typeof data !== 'object') return;
  if (data.type !== '__crewBridge_req') return;
  if (typeof data.id !== 'number' || typeof data.op !== 'string') return;

  const { id, op, payload } = data as { id: number; op: string; payload: any };

  const reply = (result: unknown, error?: string) => {
    window.postMessage({ type: '__crewBridge_res', id, result, error }, location.origin);
  };

  try {
    // Pure-local subscription state — no need to round-trip BG, but we
    // still send an ack so MAIN's promise resolves cleanly.
    if (op === 'subscribe') { forwardTabs = true; reply(true); return; }
    if (op === 'unsubscribe') { forwardTabs = false; reply(true); return; }

    const resp = await chrome.runtime.sendMessage({
      type: 'crew_bridge_' + op,
      payload,
    });
    if (resp && typeof resp === 'object' && 'error' in resp && resp.error) {
      reply(null, String(resp.error));
    } else {
      reply(resp?.result ?? resp ?? null);
    }
  } catch (err: any) {
    reply(null, err?.message || String(err));
  }
});

chrome.runtime.onMessage.addListener((msg) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type !== 'crew_bridge_tabs_changed') return;
  if (!forwardTabs) return;
  window.postMessage(
    { type: '__crewBridge_tabs', tabs: Array.isArray(msg.tabs) ? msg.tabs : [] },
    location.origin,
  );
});
