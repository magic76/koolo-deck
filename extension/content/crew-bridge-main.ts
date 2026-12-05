// Crew Bridge — MAIN world half.
//
// Runs in the page's MAIN world so it can write `window.__crewBridge`
// directly, which is the surface Growth Lens (and anyone else on the
// allowed origins) feature-detects. MAIN-world content scripts cannot
// use chrome.runtime, so this script talks to its ISOLATED-world
// sibling (crew-bridge-isolated.ts) via window.postMessage, which in
// turn relays to the background service worker.
//
// Why split? An earlier single-file design tried to inject the MAIN
// surface via `<script textContent=...>` from ISOLATED. Growth Lens's
// CSP blocks inline scripts (script-src 'self', no 'unsafe-inline'),
// so the inject silently no-opped. Declaring this as its own content
// script with `"world": "MAIN"` in the manifest sidesteps CSP entirely —
// extension-owned content scripts bypass page CSP for their own code.
//
// Protocol (symmetric with crew-bridge-isolated.ts):
//   MAIN → ISOLATED  { type: '__crewBridge_req', id, op, payload }
//   ISOLATED → MAIN  { type: '__crewBridge_res', id, result | error }
//   ISOLATED → MAIN  { type: '__crewBridge_tabs', tabs }  (broadcast)

type Pending = { resolve: (v: any) => void; reject: (e: Error) => void };

(function installCrewBridge() {
  // Guard against double-install (hot reloads, re-runs during dev).
  if ((window as any).__crewBridge) return;

  const pending = new Map<number, Pending>();
  const subscribers = new Set<(tabs: unknown[]) => void>();
  let msgId = 0;

  const call = <T = any>(op: string, payload: unknown = null): Promise<T> =>
    new Promise((resolve, reject) => {
      const id = ++msgId;
      pending.set(id, { resolve, reject });
      window.postMessage({ type: '__crewBridge_req', id, op, payload }, '*');
    });

  window.addEventListener('message', (ev) => {
    // Only accept messages from the same window (ISOLATED-world scripts
    // also post through `window`). This is a cheap filter — security
    // lives in the ISOLATED script's origin check and background's
    // sender.id check, not here.
    if (ev.source !== window) return;
    const d = ev.data;
    if (!d || typeof d !== 'object' || typeof d.type !== 'string') return;
    if (!d.type.startsWith('__crewBridge_')) return;

    if (d.type === '__crewBridge_res' && typeof d.id === 'number') {
      const cb = pending.get(d.id);
      if (!cb) return;
      pending.delete(d.id);
      if (d.error) cb.reject(new Error(String(d.error)));
      else cb.resolve(d.result);
      return;
    }

    if (d.type === '__crewBridge_tabs' && Array.isArray(d.tabs)) {
      for (const fn of Array.from(subscribers)) {
        try { fn(d.tabs); } catch { /* subscriber threw, ignore */ }
      }
    }
  });

  (window as any).__crewBridge = Object.freeze({
    // Version log:
    //   1 — initial: listPages / callRpc / onTabsChanged
    //   2 — adds bridge-reserved op __listRpcs for dynamic RPC discovery
    //   3 — callRpc decoupled from Crew Deck app (no ws:18316 dependency).
    //       Consumers that see version < 3 should warn the user to run
    //       the desktop app; version >= 3 works standalone on the
    //       extension alone.
    version: 3,
    listPages: () => call('listPages'),
    callRpc: (tabId: number | string, name: string, args: unknown) =>
      call('callRpc', {
        tabId,
        name,
        args: args == null ? [] : (Array.isArray(args) ? args : [args]),
      }),
    onTabsChanged: (cb: (tabs: unknown[]) => void) => {
      if (typeof cb !== 'function') throw new Error('onTabsChanged expects a function');
      subscribers.add(cb);
      if (subscribers.size === 1) call('subscribe').catch(() => { /* ack only */ });
      return () => {
        if (!subscribers.delete(cb)) return;
        if (subscribers.size === 0) call('unsubscribe').catch(() => { /* ack only */ });
      };
    },
  });
})();

