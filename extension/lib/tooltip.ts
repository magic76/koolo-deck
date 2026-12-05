/**
 * Rich custom tooltip for companion toolbar buttons.
 *
 * The native `title="..."` attribute caps at one line and only fires after
 * a long hover delay. The companion icons (🎯 ⚛ 🌐 📐) need a multi-line
 * "what is this + when do I use it" explainer for first-time users — so we
 * intercept hover and render our own popup.
 *
 * Activation contract: any element inside the host root with a
 * `data-tt-title` attribute opts in. Optional `data-tt-body` adds the
 * paragraph below the title. Newlines (`\n`) in either become <br>s.
 *
 * Implementation notes:
 * - Single shared tooltip element appended to the host root, not the page,
 *   so the floating panel's z-index isolation keeps it above page content
 *   without polluting the host site's DOM.
 * - Hover delay: 350ms in, 100ms out. Tweak HOVER_IN_DELAY_MS / OUT_MS
 *   below if it feels off in practice.
 * - Position: tries to anchor below the trigger; flips above if there
 *   isn't ~80px of vertical room. Horizontal: left-aligned to the
 *   trigger, but clamped inside the viewport so wide tooltips don't
 *   overflow.
 * - Single-active model: only one tooltip visible at a time. Hovering a
 *   second trigger swaps content + repositions; no fade pile-up.
 */

const HOVER_IN_DELAY_MS = 350;
const HOVER_OUT_DELAY_MS = 100;
const TT_ID = '__crew-tooltip';

let tooltipEl: HTMLDivElement | null = null;
let currentTrigger: Element | null = null;
let showTimer: ReturnType<typeof setTimeout> | null = null;
let hideTimer: ReturnType<typeof setTimeout> | null = null;

function ensureTooltip(host: Element): HTMLDivElement {
  if (tooltipEl && tooltipEl.isConnected) return tooltipEl;
  const el = document.createElement('div');
  el.id = TT_ID;
  el.setAttribute('role', 'tooltip');
  el.style.cssText = [
    'position:absolute',
    'z-index:10000',
    'max-width:280px',
    'padding:10px 12px',
    'background:#1f2024',
    'color:#e6e6e6',
    'border:1px solid rgba(255,255,255,0.08)',
    'border-radius:8px',
    'box-shadow:0 8px 28px rgba(0,0,0,0.5)',
    'font:13px/1.45 system-ui,-apple-system,Segoe UI,Roboto,sans-serif',
    'pointer-events:none',
    'opacity:0',
    'transform:translateY(2px)',
    'transition:opacity 120ms ease, transform 120ms ease',
  ].join(';');
  host.appendChild(el);
  tooltipEl = el;
  return el;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fillContent(el: HTMLDivElement, title: string, body: string | null): void {
  const titleHtml = `<div style="font-weight:600;margin-bottom:${body ? '4px' : '0'};color:#fff">${escapeHtml(title)}</div>`;
  const bodyHtml = body
    ? `<div style="color:#c8c8c8;font-size:12px">${escapeHtml(body).replace(/\n/g, '<br>')}</div>`
    : '';
  el.innerHTML = titleHtml + bodyHtml;
}

function position(el: HTMLDivElement, trigger: Element, host: Element): void {
  const tRect = trigger.getBoundingClientRect();
  const hRect = host.getBoundingClientRect();
  // Measure tooltip after content is set
  const ttRect = el.getBoundingClientRect();

  const gap = 6;
  // Decide vertical: prefer below, flip above if no room
  const spaceBelow = window.innerHeight - tRect.bottom - gap;
  const flipAbove = ttRect.height > spaceBelow && tRect.top > ttRect.height + gap;
  let top: number;
  if (flipAbove) {
    top = tRect.top - hRect.top - ttRect.height - gap;
  } else {
    top = tRect.bottom - hRect.top + gap;
  }

  // Horizontal: align to trigger left, clamp inside viewport
  let leftAbs = tRect.left;
  if (leftAbs + ttRect.width > window.innerWidth - 8) {
    leftAbs = window.innerWidth - 8 - ttRect.width;
  }
  if (leftAbs < 8) leftAbs = 8;
  const left = leftAbs - hRect.left;

  el.style.left = `${left}px`;
  el.style.top = `${top}px`;
}

function show(trigger: Element, host: Element): void {
  const title = (trigger as HTMLElement).dataset.ttTitle || '';
  if (!title) return;
  const body = (trigger as HTMLElement).dataset.ttBody || null;

  const el = ensureTooltip(host);
  fillContent(el, title, body);
  position(el, trigger, host);
  // Re-position after a frame in case content changed dimensions
  requestAnimationFrame(() => position(el, trigger, host));
  el.style.opacity = '1';
  el.style.transform = 'translateY(0)';
  currentTrigger = trigger;
}

function hide(): void {
  if (!tooltipEl) return;
  tooltipEl.style.opacity = '0';
  tooltipEl.style.transform = 'translateY(2px)';
  currentTrigger = null;
}

/**
 * Attach hover-driven tooltips to all `[data-tt-title]` elements inside
 * `host`. Idempotent — re-calling on the same host is harmless.
 *
 * The tooltip is appended to `host` so it inherits the host's stacking
 * context (relevant when the host is the floating-panel root which uses
 * a high z-index to escape host-page CSS).
 */
export function attachTooltips(host: HTMLElement): void {
  if (host.dataset.ttAttached === '1') return;
  host.dataset.ttAttached = '1';

  host.addEventListener('mouseover', (ev) => {
    const target = (ev.target as HTMLElement)?.closest('[data-tt-title]');
    if (!target || target === currentTrigger) return;
    if (showTimer) clearTimeout(showTimer);
    if (hideTimer) clearTimeout(hideTimer);
    showTimer = setTimeout(() => show(target, host), HOVER_IN_DELAY_MS);
  });

  host.addEventListener('mouseout', (ev) => {
    const target = (ev.target as HTMLElement)?.closest('[data-tt-title]');
    if (!target || target !== currentTrigger) return;
    if (showTimer) clearTimeout(showTimer);
    hideTimer = setTimeout(hide, HOVER_OUT_DELAY_MS);
  });

  // Cancel pending show on focus-out / scroll / click — avoids stuck
  // tooltips when the user moves on faster than HOVER_OUT_DELAY_MS.
  host.addEventListener('click', () => {
    if (showTimer) clearTimeout(showTimer);
    hide();
  });
  window.addEventListener('scroll', () => {
    if (showTimer) clearTimeout(showTimer);
    hide();
  }, { passive: true });
}
