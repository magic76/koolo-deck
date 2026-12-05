import type { ElementInfo } from '../../shared/types.js';

let active = false;
let traceMode = false;
let overlay: HTMLDivElement | null = null;
let selectedElements: ElementInfo[] = [];
let onUpdate: ((elements: ElementInfo[]) => void) | null = null;
let onTraceSelect: ((element: ElementInfo) => void) | null = null;
let highlightedElement: Element | null = null;
const persistentOverlays: Map<string, HTMLDivElement> = new Map();

function createOverlay(): HTMLDivElement {
  const el = document.createElement('div');
  el.id = '__claude-annotator-overlay';
  el.style.cssText =
    'position:fixed;pointer-events:none;z-index:2147483646;border:2px solid #007AFF;' +
    'background:rgba(0,122,255,0.08);transition:all 0.1s ease;display:none;';
  document.body.appendChild(el);
  return el;
}

export function getElementInfo(el: Element): ElementInfo {
  const rect = el.getBoundingClientRect();
  const computed = getComputedStyle(el);
  const dataAttrs: Record<string, string> = {};
  for (const attr of el.attributes) {
    if (attr.name.startsWith('data-')) {
      dataAttrs[attr.name] = attr.value;
    }
  }

  return {
    tag: el.tagName.toLowerCase(),
    id: el.id,
    classes: Array.from(el.classList),
    dataAttributes: dataAttrs,
    computedStyles: {
      display: computed.display,
      position: computed.position,
      width: computed.width,
      height: computed.height,
      margin: computed.margin,
      padding: computed.padding,
      color: computed.color,
      backgroundColor: computed.backgroundColor,
      fontSize: computed.fontSize,
      fontFamily: computed.fontFamily,
      overflow: computed.overflow,
      zIndex: computed.zIndex,
    },
    textContent: (el.textContent || '').trim().slice(0, 200),
    boundingBox: {
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      width: Math.round(rect.width),
      height: Math.round(rect.height),
    },
    selectorPath: getCssSelector(el),
  };
}

function getCssSelector(el: Element): string {
  if (el.id) return `#${el.id}`;
  const parts: string[] = [];
  let current: Element | null = el;
  while (current && current !== document.body) {
    let selector = current.tagName.toLowerCase();
    if (current.id) {
      parts.unshift(`#${current.id}`);
      break;
    }
    // Always add nth-of-type to disambiguate siblings with same tag/class
    const parent = current.parentElement;
    if (parent) {
      const siblings = Array.from(parent.children).filter(
        (c) => c.tagName === current!.tagName,
      );
      if (siblings.length > 1) {
        const index = siblings.indexOf(current) + 1;
        selector += `:nth-of-type(${index})`;
      }
    }
    if (current.classList.length > 0) {
      selector += '.' + Array.from(current.classList).join('.');
    }
    parts.unshift(selector);
    current = current.parentElement;
  }
  return parts.join(' > ');
}

function addPersistentOverlay(selectorPath: string, el: Element) {
  removePersistentOverlay(selectorPath);
  const rect = el.getBoundingClientRect();
  const box = document.createElement('div');
  box.className = '__claude-persistent-overlay';
  box.style.cssText =
    `position:fixed;pointer-events:none;z-index:2147483645;border:2px solid #007AFF;` +
    `background:rgba(0,122,255,0.08);left:${rect.left}px;top:${rect.top}px;` +
    `width:${rect.width}px;height:${rect.height}px;`;
  // Badge with index number
  const badge = document.createElement('span');
  const idx = selectedElements.length;
  badge.textContent = String(idx);
  badge.style.cssText =
    'position:absolute;top:-8px;left:-8px;width:16px;height:16px;' +
    'background:#007AFF;color:#fff;border-radius:50%;font-size:10px;' +
    'display:flex;align-items:center;justify-content:center;font-weight:700;' +
    'font-family:-apple-system,sans-serif;pointer-events:none;';
  box.appendChild(badge);
  document.body.appendChild(box);
  persistentOverlays.set(selectorPath, box);
}

function removePersistentOverlay(selectorPath: string) {
  const box = persistentOverlays.get(selectorPath);
  if (box) { box.remove(); persistentOverlays.delete(selectorPath); }
}

function clearPersistentOverlays() {
  for (const box of persistentOverlays.values()) box.remove();
  persistentOverlays.clear();
}

function refreshPersistentOverlays() {
  // Re-position all persistent overlays (e.g. after scroll)
  for (const [selectorPath, box] of persistentOverlays) {
    const el = document.querySelector(selectorPath);
    if (el) {
      const rect = el.getBoundingClientRect();
      box.style.left = rect.left + 'px';
      box.style.top = rect.top + 'px';
      box.style.width = rect.width + 'px';
      box.style.height = rect.height + 'px';
    }
  }
}

function handleMouseMove(e: MouseEvent) {
  if (!active || !overlay) return;
  const target = e.target as Element;
  if (target.id === '__claude-annotator-overlay') return;
  showOverlayOn(target);
}

function selectElement(target: Element) {
  const info = getElementInfo(target);
  // Toggle: remove if already selected
  const existingIdx = selectedElements.findIndex(
    (el) => el.selectorPath === info.selectorPath,
  );
  if (existingIdx >= 0) {
    selectedElements.splice(existingIdx, 1);
    removePersistentOverlay(info.selectorPath);
    // Re-number badges
    rebuildPersistentBadges();
  } else {
    selectedElements.push(info);
    addPersistentOverlay(info.selectorPath, target);
  }
  onUpdate?.(selectedElements);
}

function rebuildPersistentBadges() {
  selectedElements.forEach((el, i) => {
    const box = persistentOverlays.get(el.selectorPath);
    if (box) {
      const badge = box.querySelector('span');
      if (badge) badge.textContent = String(i + 1);
    }
  });
}

// Ephemeral "you tapped here" highlight. Spawns its own element rather
// than reusing the hover overlay because stopTrace() yanks that overlay
// away the moment a selection lands — the user would see nothing. This
// one fades itself out and cleans up independently of selector state.
function flashOn(el: Element) {
  const rect = el.getBoundingClientRect();
  const flash = document.createElement('div');
  flash.id = '__claude-annotator-flash';
  flash.style.cssText =
    'position:fixed;pointer-events:none;z-index:2147483646;' +
    `left:${rect.left}px;top:${rect.top}px;` +
    `width:${rect.width}px;height:${rect.height}px;` +
    'border:2px solid #FF9500;background:rgba(255,149,0,0.18);' +
    'border-radius:2px;box-sizing:border-box;opacity:1;' +
    'transition:opacity 420ms ease-out, transform 420ms ease-out;';
  document.documentElement.appendChild(flash);
  requestAnimationFrame(() => {
    flash.style.opacity = '0';
    flash.style.transform = 'scale(1.04)';
  });
  setTimeout(() => flash.remove(), 500);
}

function showOverlayOn(el: Element) {
  if (!overlay) return;
  const rect = el.getBoundingClientRect();
  overlay.style.display = 'block';
  overlay.style.left = rect.left + 'px';
  overlay.style.top = rect.top + 'px';
  overlay.style.width = rect.width + 'px';
  overlay.style.height = rect.height + 'px';
}

function handleClick(e: MouseEvent) {
  if (!active) return;
  e.preventDefault();
  e.stopPropagation();

  const target = e.target as Element;
  if (target.id === '__claude-annotator-overlay') return;

  flashOn(target);
  if (traceMode) {
    const info = getElementInfo(target);
    onTraceSelect?.(info);
    stopTrace();
  } else {
    selectElement(target);
  }
}

// Touch: first tap highlights, second tap on same element confirms selection.
function handleTouchEnd(e: TouchEvent) {
  if (!active) return;
  const touch = e.changedTouches[0];
  if (!touch) return;

  const target = document.elementFromPoint(touch.clientX, touch.clientY) as Element | null;
  if (!target || target.id === '__claude-annotator-overlay') return;

  e.preventDefault();

  if (highlightedElement === target) {
    // Second tap on same element — confirm selection.
    flashOn(target);
    if (traceMode) {
      const info = getElementInfo(target);
      onTraceSelect?.(info);
      stopTrace();
    } else {
      selectElement(target);
    }
    highlightedElement = null;
    if (overlay) overlay.style.display = 'none';
  } else {
    // First tap — highlight only.
    highlightedElement = target;
    showOverlayOn(target);
  }
}

function handleScroll() { refreshPersistentOverlays(); }

export function start(updateCallback: (elements: ElementInfo[]) => void) {
  if (active) return;
  active = true;
  highlightedElement = null;
  onUpdate = updateCallback;
  if (!overlay) overlay = createOverlay();
  document.addEventListener('mousemove', handleMouseMove, true);
  document.addEventListener('click', handleClick, true);
  document.addEventListener('touchend', handleTouchEnd, true);
  window.addEventListener('scroll', handleScroll, true);
}

export function stop() {
  active = false;
  highlightedElement = null;
  if (overlay) {
    overlay.style.display = 'none';
  }
  clearPersistentOverlays();
  document.removeEventListener('mousemove', handleMouseMove, true);
  document.removeEventListener('click', handleClick, true);
  document.removeEventListener('touchend', handleTouchEnd, true);
  window.removeEventListener('scroll', handleScroll, true);
}

export function getSelected(): ElementInfo[] {
  return [...selectedElements];
}

export function removeBySelector(selectorPath: string) {
  selectedElements = selectedElements.filter((el) => el.selectorPath !== selectorPath);
  removePersistentOverlay(selectorPath);
  rebuildPersistentBadges();
}

export function clearSelected() {
  selectedElements = [];
  clearPersistentOverlays();
}

export function startTrace(callback: (element: ElementInfo) => void) {
  if (active) return;
  active = true;
  traceMode = true;
  highlightedElement = null;
  onTraceSelect = callback;
  if (!overlay) overlay = createOverlay();
  overlay.style.borderColor = '#FF9500';
  overlay.style.background = 'rgba(255, 149, 0, 0.08)';
  document.addEventListener('mousemove', handleMouseMove, true);
  document.addEventListener('click', handleClick, true);
  document.addEventListener('touchend', handleTouchEnd, true);
}

export function stopTrace() {
  traceMode = false;
  onTraceSelect = null;
  stop();
  if (overlay) {
    overlay.style.borderColor = '#007AFF';
    overlay.style.background = 'rgba(0, 122, 255, 0.08)';
  }
}

export function isActive(): boolean {
  return active;
}

export function isTraceMode(): boolean {
  return traceMode;
}
