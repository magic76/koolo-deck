/**
 * annotation-drawer — drag-rectangle annotation overlay for companion mode.
 *
 * Distinct from element-selector.ts (which selects whole elements by hover).
 * Here the user draws bounding boxes on the live page; each rectangle is
 * captured with its bbox, the element under its center, and an optional
 * note. Multiple rectangles per session.
 *
 * Design choices:
 *   - Overlay is a transparent fixed layer that captures pointer events
 *     while drawing is active. Page is dimmed for visual contrast.
 *   - Source resolution (file:line) is deferred to the agent: it calls
 *     inspect_source(selector) per drawing if it cares. The drawer just
 *     captures geometry + selector.
 *   - Persistent rendering survives scroll: refreshDrawings() repositions
 *     all boxes against their underlying elements when possible.
 *   - Clearing: a small ✕ on each rectangle removes it; pressing Esc exits
 *     drawing mode (active rectangles persist for the Send action).
 */
import { getElementInfo, type ElementInfo } from './element-selector.js';

export interface Drawing {
  id: string;
  bbox: { x: number; y: number; width: number; height: number };
  /** Element under the rectangle's center. May be null if no element matched. */
  element: ElementInfo | null;
  /** User note attached to this rectangle. Empty until they type one. */
  note: string;
}

const OVERLAY_ID = '__crew-annotation-overlay';
const SCRIM_ID = '__crew-annotation-scrim';
const RECT_CLASS = '__crew-annotation-rect';
const Z_BASE = 2147483640;

let active = false;
let scrim: HTMLDivElement | null = null;
let overlay: HTMLDivElement | null = null;
let dragRect: HTMLDivElement | null = null;
let dragStart: { x: number; y: number } | null = null;
let drawings: Drawing[] = [];
let onChangeCb: ((drawings: Drawing[]) => void) | null = null;

export function isDrawing(): boolean {
  return active;
}

export function getDrawings(): Drawing[] {
  return drawings.map((d) => ({ ...d, bbox: { ...d.bbox } }));
}

export function clearDrawings(): void {
  for (const d of drawings) {
    document.querySelector(`[data-drawing-id="${d.id}"]`)?.remove();
  }
  drawings = [];
  onChangeCb?.(getDrawings());
}

export function setNote(id: string, note: string): void {
  const d = drawings.find((x) => x.id === id);
  if (!d) return;
  d.note = note;
  onChangeCb?.(getDrawings());
}

export function start(onChange?: (drawings: Drawing[]) => void): void {
  if (active) return;
  active = true;
  onChangeCb = onChange ?? null;

  scrim = createScrim();
  overlay = createOverlay();
  document.body.appendChild(scrim);
  document.body.appendChild(overlay);

  overlay.addEventListener('pointerdown', handlePointerDown);
  overlay.addEventListener('pointermove', handlePointerMove);
  overlay.addEventListener('pointerup', handlePointerUp);
  overlay.addEventListener('pointercancel', handlePointerUp);
  document.addEventListener('keydown', handleKeyDown, true);
  window.addEventListener('scroll', refreshDrawings, true);
  window.addEventListener('resize', refreshDrawings);

  // Re-render any existing drawings on top of the (newly added) overlay.
  for (const d of drawings) {
    renderDrawing(d);
  }
}

export function stop(): void {
  if (!active) return;
  active = false;

  overlay?.removeEventListener('pointerdown', handlePointerDown);
  overlay?.removeEventListener('pointermove', handlePointerMove);
  overlay?.removeEventListener('pointerup', handlePointerUp);
  overlay?.removeEventListener('pointercancel', handlePointerUp);
  document.removeEventListener('keydown', handleKeyDown, true);
  window.removeEventListener('scroll', refreshDrawings, true);
  window.removeEventListener('resize', refreshDrawings);

  scrim?.remove();
  scrim = null;
  overlay?.remove();
  overlay = null;
  dragRect = null;
  dragStart = null;
}

// ───── Overlay & scrim ─────

function createScrim(): HTMLDivElement {
  const el = document.createElement('div');
  el.id = SCRIM_ID;
  el.style.cssText =
    'position:fixed;inset:0;pointer-events:none;background:rgba(0,0,0,0.18);' +
    `z-index:${Z_BASE};`;
  return el;
}

function createOverlay(): HTMLDivElement {
  const el = document.createElement('div');
  el.id = OVERLAY_ID;
  el.style.cssText =
    'position:fixed;inset:0;cursor:crosshair;' +
    `z-index:${Z_BASE + 1};` +
    'touch-action:none;';
  return el;
}

// ───── Pointer drag handlers ─────

function handlePointerDown(e: PointerEvent): void {
  if (!overlay) return;
  // Ignore drags that start on a previously-drawn rectangle (let the rect's
  // own controls handle them).
  const t = e.target as Element | null;
  if (t && t.classList && t.classList.contains(RECT_CLASS)) return;
  if (t && (t as HTMLElement).closest?.(`.${RECT_CLASS}-controls`)) return;

  e.preventDefault();
  overlay.setPointerCapture(e.pointerId);
  dragStart = { x: e.clientX, y: e.clientY };

  dragRect = document.createElement('div');
  dragRect.style.cssText =
    'position:fixed;border:2px solid #FF9500;background:rgba(255,149,0,0.12);' +
    `pointer-events:none;z-index:${Z_BASE + 2};` +
    `left:${dragStart.x}px;top:${dragStart.y}px;width:0;height:0;`;
  overlay.appendChild(dragRect);
}

function handlePointerMove(e: PointerEvent): void {
  if (!dragRect || !dragStart) return;
  const x = Math.min(e.clientX, dragStart.x);
  const y = Math.min(e.clientY, dragStart.y);
  const width = Math.abs(e.clientX - dragStart.x);
  const height = Math.abs(e.clientY - dragStart.y);
  dragRect.style.left = x + 'px';
  dragRect.style.top = y + 'px';
  dragRect.style.width = width + 'px';
  dragRect.style.height = height + 'px';
}

function handlePointerUp(e: PointerEvent): void {
  if (!dragRect || !dragStart || !overlay) return;
  overlay.releasePointerCapture(e.pointerId);

  const x = Math.min(e.clientX, dragStart.x);
  const y = Math.min(e.clientY, dragStart.y);
  const width = Math.abs(e.clientX - dragStart.x);
  const height = Math.abs(e.clientY - dragStart.y);

  dragRect.remove();
  dragRect = null;
  dragStart = null;

  // Drop trivially small drags (likely a click or twitch).
  // Threshold raised from 6 → 12 after observing accidental clicks while
  // mousing over to the panel. 12px is small enough to still allow precise
  // labeling of icons but rules out almost all stray taps.
  if (width < 12 || height < 12) return;

  const cx = Math.round(x + width / 2);
  const cy = Math.round(y + height / 2);
  const elementInfo = pickElementAt(cx, cy);

  const drawing: Drawing = {
    id: makeId(),
    bbox: { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) },
    element: elementInfo,
    note: '',
  };
  drawings.push(drawing);
  renderDrawing(drawing);
  onChangeCb?.(getDrawings());

  // Defer focus so click on the new note input doesn't immediately exit.
  setTimeout(() => focusNoteInput(drawing.id), 0);
}

function handleKeyDown(e: KeyboardEvent): void {
  if (e.key === 'Escape') {
    e.preventDefault();
    stop();
  }
}

// ───── Element resolution ─────

function pickElementAt(x: number, y: number): ElementInfo | null {
  // Hide overlay momentarily so elementFromPoint sees the page underneath.
  if (!overlay) return null;
  const prevDisplay = overlay.style.display;
  const scrimDisplay = scrim?.style.display;
  overlay.style.display = 'none';
  if (scrim) scrim.style.display = 'none';
  let el: Element | null = null;
  try {
    el = document.elementFromPoint(x, y);
  } finally {
    overlay.style.display = prevDisplay;
    if (scrim) scrim.style.display = scrimDisplay ?? '';
  }
  if (!el) return null;
  // Skip elements that are part of our own UI, in case z-index ordering
  // somehow puts them at the top.
  if ((el as HTMLElement).closest?.(`#${OVERLAY_ID}, #${SCRIM_ID}, .${RECT_CLASS}, .${RECT_CLASS}-controls`)) {
    return null;
  }
  try {
    return getElementInfo(el);
  } catch {
    return null;
  }
}

// ───── Rendering of committed drawings ─────

function renderDrawing(d: Drawing): void {
  if (!overlay) return;
  const box = document.createElement('div');
  box.className = RECT_CLASS;
  box.dataset.drawingId = d.id;
  box.style.cssText =
    `position:fixed;left:${d.bbox.x}px;top:${d.bbox.y}px;` +
    `width:${d.bbox.width}px;height:${d.bbox.height}px;` +
    `border:2px solid #FF9500;background:rgba(255,149,0,0.12);` +
    `z-index:${Z_BASE + 2};box-sizing:border-box;` +
    `pointer-events:auto;`;

  const idx = drawings.indexOf(d) + 1;
  const badge = document.createElement('span');
  badge.textContent = String(idx);
  badge.style.cssText =
    'position:absolute;top:-10px;left:-10px;width:18px;height:18px;' +
    'background:#FF9500;color:#fff;border-radius:50%;font-size:11px;font-weight:700;' +
    'display:flex;align-items:center;justify-content:center;' +
    `pointer-events:none;font-family:-apple-system,sans-serif;`;
  box.appendChild(badge);

  // Adaptive controls position: by default below the rectangle, but if
  // there isn't ~36px of room beneath it, render above instead so the
  // note input stays in-viewport. Recomputed at render time only —
  // refreshDrawings doesn't move the controls (rare to scroll mid-edit).
  const placeAbove =
    d.bbox.y + d.bbox.height + 36 > window.innerHeight && d.bbox.y > 36;
  const controls = document.createElement('div');
  controls.className = `${RECT_CLASS}-controls`;
  controls.style.cssText =
    'position:absolute;left:0;display:flex;gap:4px;align-items:center;' +
    (placeAbove ? 'bottom:calc(100% + 4px);' : 'top:calc(100% + 4px);') +
    `pointer-events:auto;font-family:-apple-system,sans-serif;`;

  const noteInput = document.createElement('input');
  noteInput.type = 'text';
  noteInput.placeholder = 'note (optional)';
  noteInput.value = d.note;
  noteInput.dataset.drawingNote = d.id;
  noteInput.style.cssText =
    'background:#1a1a1a;color:#d4d4d4;border:1px solid #444;border-radius:3px;' +
    'padding:2px 6px;font-size:11px;min-width:140px;outline:none;';
  noteInput.addEventListener('input', () => setNote(d.id, noteInput.value));
  noteInput.addEventListener('pointerdown', (ev) => ev.stopPropagation());
  noteInput.addEventListener('keydown', (ev) => ev.stopPropagation());
  controls.appendChild(noteInput);

  const removeBtn = document.createElement('button');
  removeBtn.textContent = '✕';
  removeBtn.title = 'Remove this annotation';
  removeBtn.style.cssText =
    'background:rgba(220, 80, 80, 0.18);border:1px solid rgba(220, 80, 80, 0.4);' +
    'color:#ff8c8c;border-radius:3px;cursor:pointer;width:18px;height:18px;' +
    'font-size:10px;line-height:1;padding:0;';
  removeBtn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    removeDrawing(d.id);
  });
  controls.appendChild(removeBtn);

  box.appendChild(controls);
  overlay.appendChild(box);
}

function focusNoteInput(id: string): void {
  const input = document.querySelector(
    `input[data-drawing-note="${id}"]`,
  ) as HTMLInputElement | null;
  input?.focus();
}

function removeDrawing(id: string): void {
  drawings = drawings.filter((d) => d.id !== id);
  document.querySelector(`[data-drawing-id="${id}"]`)?.remove();
  rebuildBadges();
  onChangeCb?.(getDrawings());
}

function rebuildBadges(): void {
  drawings.forEach((d, i) => {
    const box = document.querySelector(`[data-drawing-id="${d.id}"]`);
    const badge = box?.querySelector('span');
    if (badge) badge.textContent = String(i + 1);
  });
}

function refreshDrawings(): void {
  // Re-anchor each rect to its underlying element if the selector still
  // matches a node. Falls back to the original viewport-relative bbox if
  // the selector is stale (DOM changed). This makes the rectangles travel
  // with the page on scroll, which matches user expectation ("I drew on
  // THE BUTTON, not on this screen position").
  for (const d of drawings) {
    const sel = d.element?.selectorPath;
    if (!sel) continue;
    let live: Element | null = null;
    try {
      live = document.querySelector(sel);
    } catch {
      live = null;
    }
    if (!live) continue;
    const rect = live.getBoundingClientRect();
    // Skip elements off-screen or zero-sized (likely detached).
    if (rect.width === 0 && rect.height === 0) continue;
    const box = document.querySelector(`[data-drawing-id="${d.id}"]`) as HTMLElement | null;
    if (!box) continue;
    // Pin the rectangle to the element's current bbox. We've stopped
    // honoring the user's exact drawn box across scrolls — accuracy of
    // location matters more than fidelity of drag size.
    box.style.left = rect.left + 'px';
    box.style.top = rect.top + 'px';
    box.style.width = rect.width + 'px';
    box.style.height = rect.height + 'px';
  }
}

function makeId(): string {
  // crypto.randomUUID() is fine in modern Chrome but may be missing in
  // some embedded contexts. Fall back to a simple hex generator.
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'd-' + Math.random().toString(16).slice(2, 10);
}
