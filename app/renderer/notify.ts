// Window border flash — visible cue for app notification events.
//
// Standalone module. Listens for 'notify-user:flash' IPC from Electron
// main (forwarded when the app emits a notification event) and
// runs a short CSS animation on a dedicated fixed-position overlay
// div (#notify-flash-overlay). The overlay approach works around a
// subtle layout problem: applying the animation to <body> draws the
// inset box-shadow inside body's content box, but opaque children
// (terminal-view) paint over the shadow and hide it. A fixed,
// top-layer overlay with pointer-events:none sits above every other
// element and flashes cleanly.
//
// OS-level notification + dock bounce are handled in main.ts; the
// renderer only owns the in-window visual. Keeping them separated lets
// a future "silent flash" path (no OS popup, just the border pulse)
// ride on the same IPC without touching the main-process side.

interface NotifyFlashPayload {
  summary: string;
  fromRole?: string;
}

interface NotifyApi {
  onNotifyUser?: (cb: (p: NotifyFlashPayload) => void) => () => void;
}

const OVERLAY_ID = 'notify-flash-overlay';
let resetTimer: ReturnType<typeof setTimeout> | null = null;

function ensureOverlay(): HTMLDivElement | null {
  if (!document.body) return null;
  let el = document.getElementById(OVERLAY_ID) as HTMLDivElement | null;
  if (el) return el;
  el = document.createElement('div');
  el.id = OVERLAY_ID;
  // Inline critical styles so the overlay works even if sidepanel.css
  // hasn't loaded yet. CSS file still carries the @keyframes and the
  // .window-flash animation binding.
  el.style.position = 'fixed';
  el.style.top = '0';
  el.style.left = '0';
  el.style.right = '0';
  el.style.bottom = '0';
  el.style.pointerEvents = 'none';
  el.style.zIndex = '2147483647';  // top of stacking order
  document.body.appendChild(el);
  return el;
}

function flashNow() {
  const el = ensureOverlay();
  if (!el) return;
  // Restart cleanly even if a previous flash is still running — remove
  // class, force reflow (reading offsetWidth), re-add. Without the reflow
  // the browser coalesces the remove+add and the animation doesn't replay.
  el.classList.remove('window-flash');
  void el.offsetWidth;
  el.classList.add('window-flash');
  if (resetTimer) clearTimeout(resetTimer);
  // Keyframe is 1200ms; clean up slightly after so the class doesn't
  // linger and interfere with parallel box-shadow consumers.
  resetTimer = setTimeout(() => {
    el.classList.remove('window-flash');
    resetTimer = null;
  }, 1300);
}

export function initNotify() {
  const api = (window as unknown as { crewDeckAPI?: NotifyApi }).crewDeckAPI;
  if (!api?.onNotifyUser) {
    // Running outside Electron (e.g. companion build) — no-op.
    return;
  }
  api.onNotifyUser(() => {
    flashNow();
  });
}

// Exported for future callers that might want to trigger a flash
// without going through IPC (e.g. a local-only event).
export function triggerLocalFlash() { flashNow(); }
