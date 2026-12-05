// Presence heartbeat — informs main.ts when the user is actively using
// the app so notify_user fanout can skip phone channels while the user
// is right here. Debounced to ~10s between pings to keep IPC traffic
// cheap; main's own 15s re-check interval handles finer state decay.

const DEBOUNCE_MS = 10_000;
let lastFire = 0;

function ping(): void {
  const api = (window as unknown as { crewDeckAPI?: { presenceActivity?: () => void } }).crewDeckAPI;
  if (!api?.presenceActivity) return; // companion / non-electron
  const now = Date.now();
  if (now - lastFire < DEBOUNCE_MS) return;
  lastFire = now;
  try { api.presenceActivity(); } catch { /* ignore */ }
}

export function initPresenceHeartbeat(): void {
  // Capture=true so xterm and other inner handlers can't swallow the
  // event before we see it. Passive=true lets the browser keep scrolling
  // smooth even with the listener attached.
  const opts = { capture: true, passive: true } as const;
  window.addEventListener('keydown',   ping, opts);
  window.addEventListener('mousedown', ping, opts);
  window.addEventListener('wheel',     ping, opts);
  window.addEventListener('focus',     ping, { capture: false, passive: true });
  // On initial load treat the user as active — they just opened/reloaded.
  ping();
}
