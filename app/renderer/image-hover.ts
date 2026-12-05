// Hover-preview for `[Image #N]` placeholders in the terminal.
//
// When Claude CLI accepts a pasted image (Cmd+V from clipboard), it writes
// the bytes to `~/.claude/image-cache/<claude-session-uuid>/<N>.png` and
// inserts the plain-text placeholder `[Image #N]` into its TUI. The
// claude-session-uuid is Claude CLI's OWN internal session ID — NOT the
// CLAUDE_SESSION_ID env var we inject; Claude ignores that for cache dir
// naming. We get the correct UUID from pty-server's transcript binding,
// pushed via agent_update → terminal.ts → claudeSessionIdGetter.
//
// We register an xterm linkProvider that matches the placeholder pattern
// on each visible buffer line; hovering fires a floating <img> overlay
// positioned near the cursor. Mainly a debugging aid — lets the user see
// which image Claude actually cached vs what was in the clipboard.

import type { Terminal, ILink, ILinkProvider } from '@xterm/xterm';

const IMG_PATTERN = /\[Image #(\d+)\]/g;
const HOVER_DELAY_MS = 120;       // prevent flicker on fast mouse movement
// Delay between `leave()` and actually hiding the overlay. Claude re-renders
// the TUI on every turn / statusline tick / spinner frame, which makes xterm
// throw away and rebuild the ILink objects for the visible line — firing a
// leave() on the old link followed by hover() on the new one, same region,
// same text. Without this grace window we toggle display:none→block on every
// Claude animation frame and the preview strobes. 180ms covers typical
// re-render cadence without feeling sticky when the user really moves away.
const HIDE_DELAY_MS = 180;
const OVERLAY_MAX_W = 480;
const OVERLAY_MAX_H = 360;

let _overlay: HTMLDivElement | null = null;
let _showTimer: ReturnType<typeof setTimeout> | null = null;
let _hideTimer: ReturnType<typeof setTimeout> | null = null;
// Tracks what the overlay is currently (or about to be) showing, so a
// hover() that matches the already-visible preview becomes a no-op
// reposition instead of a full teardown+rebuild.
let _currentKey: string | null = null;

function getOverlay(): HTMLDivElement {
  if (_overlay) return _overlay;
  const el = document.createElement('div');
  el.className = 'image-hover-overlay';
  el.style.display = 'none';
  // pointer-events: none so the overlay can't steal hover from xterm,
  // which would cause a leave→hover→leave flicker as the user reads.
  el.style.pointerEvents = 'none';
  document.body.appendChild(el);
  _overlay = el;
  return el;
}

function positionOverlay(el: HTMLDivElement, x: number, y: number): void {
  const rect = el.getBoundingClientRect();
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const offset = 16;
  let left = x + offset;
  let top = y + offset;
  if (left + rect.width > vw - 8) left = x - rect.width - offset;
  if (top + rect.height > vh - 8) top = y - rect.height - offset;
  if (left < 8) left = 8;
  if (top < 8) top = 8;
  el.style.left = `${left}px`;
  el.style.top = `${top}px`;
}

function showPreview(claudeSessionId: string, n: number, clientX: number, clientY: number): void {
  const el = getOverlay();
  const key = `${claudeSessionId}#${n}`;
  // Fast path: already showing this exact image. xterm may have torn down
  // the old ILink and re-invoked hover() for the same region — don't
  // re-render the <img> (which would blank for a frame while the <img>
  // re-decodes), just reposition near the new cursor coordinates.
  if (_currentKey === key && el.style.display === 'block') {
    positionOverlay(el, clientX, clientY);
    return;
  }
  _currentKey = key;

  const home = (window as unknown as { __raftHome?: string }).__raftHome || '';
  // Claude always saves as PNG — no fallback needed, but keep a JPG guard
  // in case Claude's format changes in a future release.
  const pngUrl = `file://${home}/.claude/image-cache/${claudeSessionId}/${n}.png`;
  const jpgUrl = `file://${home}/.claude/image-cache/${claudeSessionId}/${n}.jpg`;

  el.innerHTML = `
    <img class="image-hover-img" src="${pngUrl}" />
    <div class="image-hover-meta">Image #${n}</div>
  `;
  const img = el.querySelector('.image-hover-img') as HTMLImageElement;
  const meta = el.querySelector('.image-hover-meta') as HTMLDivElement;
  img.onerror = () => {
    if (img.src !== jpgUrl) {
      img.src = jpgUrl;
    } else {
      // Show the resolved path so the user can see whether sessionId
      // is wrong, file missing, or permissions blocked the file://.
      const shortSid = claudeSessionId ? claudeSessionId.slice(0, 8) : '(no-session-id)';
      meta.textContent = `Image #${n} — not found (tried ~/.claude/image-cache/${shortSid}.../${n}.png)`;
      img.style.display = 'none';
      console.warn('[image-hover] failed', { claudeSessionId, n, pngUrl, jpgUrl });
    }
  };
  img.onload = () => {
    meta.textContent = `Image #${n} · ${img.naturalWidth}×${img.naturalHeight}`;
    positionOverlay(el, clientX, clientY);
  };

  el.style.display = 'block';
  positionOverlay(el, clientX, clientY);
}

function cancelPendingHide(): void {
  if (_hideTimer) { clearTimeout(_hideTimer); _hideTimer = null; }
}

function scheduleHide(): void {
  if (_showTimer) { clearTimeout(_showTimer); _showTimer = null; }
  cancelPendingHide();
  _hideTimer = setTimeout(() => {
    _hideTimer = null;
    if (_overlay) _overlay.style.display = 'none';
    _currentKey = null;
  }, HIDE_DELAY_MS);
}

export function registerImageHover(term: Terminal, claudeSessionIdGetter: () => string): { dispose(): void } {
  const provider: ILinkProvider = {
    provideLinks(bufferLineNumber, callback) {
      // xterm lineNumber is 1-based; translate to buffer row index.
      const line = term.buffer.active.getLine(bufferLineNumber - 1);
      if (!line) { callback(undefined); return; }
      const text = line.translateToString(true);

      const links: ILink[] = [];
      IMG_PATTERN.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = IMG_PATTERN.exec(text)) !== null) {
        const n = parseInt(match[1], 10);
        if (!Number.isFinite(n)) continue;
        const startCol = match.index + 1;                  // 1-based inclusive
        const endCol = match.index + match[0].length;      // 1-based inclusive
        links.push({
          range: {
            start: { x: startCol, y: bufferLineNumber },
            end: { x: endCol, y: bufferLineNumber },
          },
          text: match[0],
          activate(_event, _text) { /* no click action — hover only */ },
          hover: (event) => {
            // A pending hide from an xterm re-render's leave() gets
            // cancelled here — if the cursor is still over the same
            // `[Image #N]` after the rebuild, we want to keep showing.
            cancelPendingHide();
            if (_showTimer) clearTimeout(_showTimer);
            const cx = event.clientX;
            const cy = event.clientY;
            const key = `${claudeSessionIdGetter()}#${n}`;
            // Overlay already showing this image → skip the show delay
            // and just reposition. Hitting the timer path would be a
            // no-op (showPreview short-circuits) but the delay itself
            // is wasteful during continuous rewrites.
            if (_currentKey === key && _overlay?.style.display === 'block') {
              showPreview(claudeSessionIdGetter(), n, cx, cy);
              return;
            }
            _showTimer = setTimeout(() => {
              showPreview(claudeSessionIdGetter(), n, cx, cy);
            }, HOVER_DELAY_MS);
          },
          leave: () => scheduleHide(),
        });
      }
      callback(links.length > 0 ? links : undefined);
    },
  };

  const disposable = term.registerLinkProvider(provider);
  return { dispose: () => disposable.dispose() };
}
