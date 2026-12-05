import * as elementSelector from '../lib/element-selector.js';
import { getElementInfo } from '../lib/element-selector.js';
import * as annotationDrawer from '../lib/annotation-drawer.js';
import * as errorCollector from '../lib/error-collector.js';
import { attachTooltips } from '../lib/tooltip.js';
import type { PageInfo, WatchMutation } from '../../shared/types.js';

// Element Watch: MutationObserver per selector
const watchers = new Map<string, MutationObserver>();

// Track right-clicked element for context menu
let lastContextTarget: Element | null = null;
document.addEventListener('contextmenu', (e) => { lastContextTarget = e.target as Element; });

// Safe wrapper — context may be invalidated after extension reload
function safeSendMessage(msg: any) {
  try {
    if (!chrome.runtime?.id) return; // context invalidated
    chrome.runtime.sendMessage(msg).catch(() => {});
  } catch {
    // Extension context invalidated, clean up
    elementSelector.stop();
  }
}

// Initialize error collection (console/error listeners)
errorCollector.init();

// Receive API requests relayed from MAIN world via api-interceptor.ts
window.addEventListener('message', (event) => {
  if (event.source !== window || event.data?.type !== '__claude_api_request__') return;
  errorCollector.pushExternalRequest(event.data.data);
});

// Listen for messages from service worker
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  switch (msg.type) {
    case 'ping':
      sendResponse('pong');
      return true;

    case 'start_element_selector':
      elementSelector.start((elements) => {
        safeSendMessage({ type: 'elements_selected', elements });
      });
      break;

    case 'stop_element_selector':
      elementSelector.stop();
      break;

    case 'remove_element':
      elementSelector.removeBySelector(msg.selectorPath);
      break;

    case 'clear_elements':
      elementSelector.clearSelected();
      break;

    case 'start_trace_selector':
      elementSelector.startTrace((element) => {
        safeSendMessage({ type: 'trace_element_selected', element, apiRequests: errorCollector.getApiRequests() });
      });
      break;

    case 'stop_trace_selector':
      elementSelector.stopTrace();
      break;

    case 'get_errors':
      safeSendMessage({
        type: 'errors_collected',
        errors: errorCollector.getErrors(),
        networkFailures: errorCollector.getNetworkFailures(),
      });
      break;

    case 'get_api_requests':
      sendResponse(errorCollector.getApiRequests());
      return true;

    case 'start_watch': {
      const sel = msg.selectorPath as string;
      if (watchers.has(sel)) break;
      const target = document.querySelector(sel);
      if (!target) break;
      // Debounce: batch mutations within 500ms, send only the latest per changeType
      let pendingMutations: Map<string, WatchMutation> = new Map();
      let debounceTimer: ReturnType<typeof setTimeout> | null = null;
      const observer = new MutationObserver((mutations) => {
        for (const m of mutations) {
          let newValue = '';
          if (m.type === 'attributes') {
            newValue = (m.target as Element).getAttribute(m.attributeName!) || '';
          } else if (m.type === 'characterData') {
            newValue = m.target.textContent?.slice(0, 200) || '';
          } else if (m.type === 'childList') {
            newValue = (m.target as Element).textContent?.slice(0, 200) || '';
          }
          const key = `${m.type}:${m.attributeName || ''}`;
          pendingMutations.set(key, {
            changeType: m.type as WatchMutation['changeType'],
            selectorPath: sel,
            attributeName: m.attributeName || undefined,
            oldValue: m.oldValue?.slice(0, 200) || undefined,
            newValue,
            timestamp: Date.now(),
          });
        }
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          for (const mutation of pendingMutations.values()) {
            safeSendMessage({ type: 'watch_mutation', selectorPath: sel, mutation });
          }
          pendingMutations.clear();
        }, 500);
      });
      observer.observe(target, {
        childList: true, attributes: true, characterData: true,
        subtree: true, attributeOldValue: true, characterDataOldValue: true,
      });
      watchers.set(sel, observer);
      break;
    }

    case 'stop_watch': {
      const sel = msg.selectorPath as string;
      const obs = watchers.get(sel);
      if (obs) { obs.disconnect(); watchers.delete(sel); }
      break;
    }

    case 'get_context_element': {
      if (!lastContextTarget) { sendResponse(null); return true; }
      const elInfo = getElementInfo(lastContextTarget);
      sendResponse({
        element: elInfo,
        apiRequests: errorCollector.getApiRequests(),
        errors: errorCollector.getErrors(),
        networkFailures: errorCollector.getNetworkFailures(),
      });
      return true;
    }

    case 'get_page_info': {
      const info: PageInfo = {
        url: window.location.href,
        title: document.title,
        viewport: {
          width: window.innerWidth,
          height: window.innerHeight,
        },
        documentSize: {
          width: document.documentElement.scrollWidth,
          height: document.documentElement.scrollHeight,
        },
      };
      sendResponse(info);
      return true;
    }

    case 'toggle_companion_panel':
      toggleCompanionPanel();
      break;

    case 'companion_element_selected':
      // Element selector hit in companion flow — route to panel if open.
      if (panelShadow) panelSetElement(msg.element);
      break;
  }
});


// ============================================================================
// Companion floating panel
// ============================================================================
//
// Injected into every page as a Shadow-DOM-scoped widget so the extension can
// be used even when the Chrome side panel is closed. Activated by clicking the
// extension icon (service worker's chrome.action.onClicked → we receive
// 'toggle_companion_panel' above).
//
// Design choices:
//   * Shadow DOM: isolates our CSS from the host page and vice-versa.
//   * Fixed bottom-right with z-index 2^31-1 so it sits above most overlays.
//   * All WebSocket delivery is delegated to the background service worker —
//     HTTPS pages can't open ws:// connections to localhost (mixed content),
//     so content scripts must round-trip via chrome.runtime.sendMessage.

let panelHost: HTMLDivElement | null = null;
let panelShadow: ShadowRoot | null = null;
let panelRoot: HTMLDivElement | null = null;
let panelSelectedElement: any = null;

// Modal lives in its own shadow host (NOT inside panelHost) because the
// panel uses backdrop-filter, which per CSS spec creates a containing
// block for fixed-position descendants. A modal nested inside the panel
// has its `position: fixed; inset: 0` clamped to the 340px panel
// dimensions instead of the viewport — combined with `.root { overflow:
// hidden }` it gets clipped, the user can't scroll to the Save/Cancel
// buttons. Hosting the modal on document.documentElement directly
// avoids any backdrop-filter / transform / filter ancestor and lets
// fixed positioning anchor to viewport as expected.
let modalHost: HTMLDivElement | null = null;
let modalShadow: ShadowRoot | null = null;
let modalRoot: HTMLDivElement | null = null;
// Hold refs to the document-level drag listeners so we can remove them when
// the panel closes; otherwise every toggle cycle adds a new closure pair
// that persists for the tab's lifetime.
let panelOnMouseMove: ((e: MouseEvent) => void) | null = null;
let panelOnMouseUp: (() => void) | null = null;
let panelOnStorageChanged: ((changes: { [key: string]: chrome.storage.StorageChange }, area: string) => void) | null = null;

// Modal state — holds the active save handler so the Save button knows what
// to call. Bound to the modal root once on mount via initCrewModal().
let modalSaveHandler: ((body: HTMLElement) => Promise<void> | void) | null = null;

const MODAL_STYLES = `
  :host { all: initial; }
  .crew-modal-overlay {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.55);
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: 2147483647;
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
  }
  .crew-modal-overlay.hidden { display: none; }
  .crew-modal {
    background: #1c1c1e;
    border: 1px solid rgba(255, 255, 255, 0.1);
    border-radius: 8px;
    box-shadow: 0 12px 40px rgba(0, 0, 0, 0.5);
    width: min(900px, 95vw);
    max-height: 90vh;
    display: flex;
    flex-direction: column;
    color: #eee;
    font-size: 13px;
  }
  .crew-modal-header {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 10px 14px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.08);
    font-weight: 600;
  }
  .crew-modal-header .crew-modal-close {
    margin-left: auto;
    background: transparent;
    border: none;
    color: #999;
    font-size: 16px;
    cursor: pointer;
    padding: 0 4px;
  }
  .crew-modal-header .crew-modal-close:hover { color: #fff; }
  .crew-modal-body {
    padding: 12px 14px;
    overflow-y: auto;
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: 10px;
    min-height: 0;
  }
  .crew-modal-body label {
    display: block;
    font-size: 11px;
    color: #aaa;
    margin-bottom: 3px;
  }
  .crew-modal-body input[type="text"],
  .crew-modal-body input[type="number"],
  .crew-modal-body select,
  .crew-modal-body textarea {
    width: 100%;
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid rgba(255, 255, 255, 0.12);
    color: #eee;
    padding: 6px 8px;
    border-radius: 4px;
    font-size: 12px;
    font-family: ui-monospace, monospace;
    outline: none;
    box-sizing: border-box;
  }
  .crew-modal-body input:focus,
  .crew-modal-body select:focus,
  .crew-modal-body textarea:focus { border-color: rgba(90, 150, 255, 0.6); }
  .crew-modal-body textarea { resize: vertical; min-height: 240px; }
  .crew-modal-body .field-row {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 10px;
  }
  .crew-modal-footer {
    display: flex;
    gap: 8px;
    justify-content: flex-end;
    padding: 10px 14px;
    border-top: 1px solid rgba(255, 255, 255, 0.08);
  }
  .crew-modal-footer button {
    padding: 6px 14px;
    border-radius: 4px;
    border: 1px solid rgba(255, 255, 255, 0.12);
    background: rgba(255, 255, 255, 0.04);
    color: #ddd;
    font-size: 12px;
    cursor: pointer;
  }
  .crew-modal-footer .crew-modal-save {
    background: rgba(90, 150, 255, 0.25);
    border-color: rgba(90, 150, 255, 0.5);
    color: #fff;
  }
  .crew-modal-footer button:hover { background: rgba(255, 255, 255, 0.08); }
  .crew-modal-footer .crew-modal-save:hover { background: rgba(90, 150, 255, 0.4); }
`;

const MODAL_MARKUP = `
  <div class="crew-modal-overlay hidden">
    <div class="crew-modal">
      <div class="crew-modal-header">
        <span class="crew-modal-title">Edit</span>
        <button class="crew-modal-close" type="button" title="Close">✕</button>
      </div>
      <div class="crew-modal-body"></div>
      <div class="crew-modal-footer">
        <button class="crew-modal-cancel" type="button">Cancel</button>
        <button class="crew-modal-save" type="button">Save</button>
      </div>
    </div>
  </div>
`;

function ensureCrewModalHost(): HTMLDivElement | null {
  if (modalRoot) return modalRoot;
  modalHost = document.createElement('div');
  modalHost.style.cssText = 'all: initial; position: fixed; z-index: 2147483647;';
  modalShadow = modalHost.attachShadow({ mode: 'open' });
  const style = document.createElement('style');
  style.textContent = MODAL_STYLES;
  modalShadow.appendChild(style);
  const root = document.createElement('div');
  root.innerHTML = MODAL_MARKUP;
  modalShadow.appendChild(root);
  modalRoot = root;
  document.documentElement.appendChild(modalHost);
  initCrewModal(modalRoot);
  return modalRoot;
}

function teardownCrewModalHost(): void {
  if (modalHost) {
    try { modalHost.remove(); } catch { /* ignore */ }
  }
  modalHost = null;
  modalShadow = null;
  modalRoot = null;
  modalSaveHandler = null;
}

function initCrewModal(root: HTMLDivElement): void {
  const modalOverlay = root.querySelector('.crew-modal-overlay') as HTMLDivElement;
  const modalBody = root.querySelector('.crew-modal-body') as HTMLDivElement;
  const modalSaveBtn = root.querySelector('.crew-modal-save') as HTMLButtonElement;
  const modalCancelBtn = root.querySelector('.crew-modal-cancel') as HTMLButtonElement;
  const modalCloseBtn = root.querySelector('.crew-modal-close') as HTMLButtonElement;

  const close = () => {
    modalOverlay.classList.add('hidden');
    modalBody.innerHTML = '';
    modalSaveHandler = null;
  };
  modalCancelBtn.addEventListener('click', close);
  modalCloseBtn.addEventListener('click', close);
  modalOverlay.addEventListener('click', (e) => { if (e.target === modalOverlay) close(); });
  modalSaveBtn.addEventListener('click', async () => {
    if (!modalSaveHandler) return;
    modalSaveBtn.disabled = true;
    try {
      await modalSaveHandler(modalBody);
      close();
    } catch (err: any) {
      console.warn('[companion] modal save failed', err);
      const errEl = modalBody.querySelector('.crew-modal-error') as HTMLDivElement | null;
      if (errEl) {
        errEl.textContent = err?.message || String(err);
        errEl.style.color = '#f66';
      }
    } finally {
      modalSaveBtn.disabled = false;
    }
  });
}

function openCrewModal(
  title: string,
  bodyHtml: string,
  onSave: (body: HTMLElement) => Promise<void> | void,
  opts?: { saveLabel?: string; hideSave?: boolean },
): void {
  const root = ensureCrewModalHost();
  if (!root) return;
  const modalOverlay = root.querySelector('.crew-modal-overlay') as HTMLDivElement;
  const modalTitle = root.querySelector('.crew-modal-title') as HTMLSpanElement;
  const modalBody = root.querySelector('.crew-modal-body') as HTMLDivElement;
  const modalSaveBtn = root.querySelector('.crew-modal-save') as HTMLButtonElement;
  modalTitle.textContent = title;
  modalBody.innerHTML = bodyHtml;
  modalSaveBtn.textContent = opts?.saveLabel ?? 'Save';
  modalSaveBtn.style.display = opts?.hideSave ? 'none' : '';
  modalSaveHandler = onSave;
  modalOverlay.classList.remove('hidden');
}

function toggleCompanionPanel() {
  if (panelHost) {
    if (panelOnMouseMove) document.removeEventListener('mousemove', panelOnMouseMove);
    if (panelOnMouseUp) document.removeEventListener('mouseup', panelOnMouseUp);
    if (panelOnStorageChanged) chrome.storage.onChanged.removeListener(panelOnStorageChanged);
    panelOnMouseMove = null;
    panelOnMouseUp = null;
    panelOnStorageChanged = null;
    panelHost.remove();
    panelHost = null;
    panelShadow = null;
    panelRoot = null;
    panelSelectedElement = null;
    teardownCrewModalHost();
    return;
  }
  createCompanionPanel();
}

function panelSetElement(el: any) {
  panelSelectedElement = el;
  if (!panelRoot) return;
  const preview = panelRoot.querySelector('.selected-preview') as HTMLDivElement;
  if (!preview) return;
  if (el) {
    const label = el.selectorPath || el.tag || 'element';
    preview.innerHTML = `<span class="sp-text">🎯 ${escape(label)}</span><button class="sp-clear" data-action="clear-selected" title="Clear selection">✕</button>`;
    preview.classList.add('visible');
  } else {
    preview.innerHTML = '';
    preview.classList.remove('visible');
  }
}

function createCompanionPanel() {
  panelHost = document.createElement('div');
  panelHost.style.cssText = 'all: initial; position: fixed; z-index: 2147483647;';
  panelShadow = panelHost.attachShadow({ mode: 'open' });

  const style = document.createElement('style');
  style.textContent = `
    :host { all: initial; }
    .root {
      position: fixed;
      top: 20px;
      right: 20px;
      width: 460px;
      max-height: calc(100vh - 40px);
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
      font-size: 13px;
      color: #e0e0e0;
      background: rgba(30, 30, 30, 0.96);
      border: 1px solid rgba(255, 255, 255, 0.08);
      border-radius: 10px;
      box-shadow: 0 8px 32px rgba(0, 0, 0, 0.5);
      backdrop-filter: blur(12px);
      -webkit-backdrop-filter: blur(12px);
      user-select: none;
      display: flex;
      flex-direction: column;
      overflow: hidden;
    }
    .toolbar {
      display: flex;
      align-items: center;
      gap: 4px;
      padding: 8px;
      border-bottom: 1px solid rgba(255, 255, 255, 0.06);
      cursor: move;
      position: sticky;
      top: 0;
      z-index: 2;
      /* Matches .root background so scrolling body content doesn't bleed
       * through when it passes under the sticky toolbar. */
      background: rgba(30, 30, 30, 0.96);
      backdrop-filter: blur(12px);
      -webkit-backdrop-filter: blur(12px);
      flex: 0 0 auto;
    }
    .toolbar button { cursor: pointer; }
    .toolbar button {
      flex: 0 0 auto;
      background: transparent;
      border: 1px solid transparent;
      color: #d4d4d4;
      cursor: pointer;
      font-size: 14px;
      padding: 6px 8px;
      border-radius: 6px;
      transition: background 0.12s, border-color 0.12s;
    }
    .toolbar button:hover { background: rgba(255, 255, 255, 0.06); }
    .toolbar button.active { background: rgba(90, 150, 255, 0.18); border-color: rgba(90, 150, 255, 0.4); }
    .toolbar .spacer { flex: 1; }
    .toolbar .close { font-size: 12px; opacity: 0.6; }
    .toolbar .close:hover { opacity: 1; }
    /* Active-profile picker in the toolbar. Lets the user swap header
     * profiles without expanding the 🌐 headers section first. Syncs both
     * ways with the inline panel via chrome.storage.onChanged. */
    .toolbar .toolbar-profile-select {
      flex: 1 1 auto;
      min-width: 0;
      background: rgba(255, 255, 255, 0.05);
      border: 1px solid rgba(255, 255, 255, 0.12);
      color: #ddd;
      font-size: 11px;
      padding: 4px 6px;
      border-radius: 6px;
      font-family: inherit;
      cursor: pointer;
      outline: none;
    }
    .toolbar .toolbar-profile-select:hover { border-color: rgba(90, 150, 255, 0.4); }
    .toolbar .toolbar-profile-select:focus { border-color: rgba(90, 150, 255, 0.6); }
    .toolbar .toolbar-profile-select.has-active {
      background: rgba(90, 150, 255, 0.12);
      border-color: rgba(90, 150, 255, 0.35);
      color: #fff;
    }
    .toolbar .toolbar-mock-indicator {
      background: rgba(255, 90, 60, 0.2);
      border: 1px solid rgba(255, 90, 60, 0.5);
      color: #ff6b4a;
      font-size: 10px;
      padding: 2px 6px;
      border-radius: 6px;
      cursor: pointer;
      white-space: nowrap;
      font-family: ui-monospace, monospace;
    }
    .toolbar .toolbar-mock-indicator:hover { background: rgba(255, 90, 60, 0.35); }
    .toolbar .toolbar-mock-indicator.hidden { display: none; }
    /* 0 mocks → indicator becomes the "+ Add mock" entry (blue, like the
     * panel's add button) instead of the red active-mock badge. */
    .toolbar .toolbar-mock-indicator.empty {
      background: rgba(90, 150, 255, 0.18);
      border-color: rgba(90, 150, 255, 0.4);
      color: #cae3ff;
    }
    .toolbar .toolbar-mock-indicator.empty:hover { background: rgba(90, 150, 255, 0.35); color: #fff; }
    .mock-panel {
      display: none;
      padding: 6px 10px;
      background: rgba(255, 90, 60, 0.08);
      border-top: 1px solid rgba(255, 90, 60, 0.2);
      font-size: 11px;
      color: #ccc;
    }
    .mock-panel.visible { display: block; }
    .mock-panel .mock-entry {
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 3px 0;
      border-bottom: 1px solid rgba(255,255,255,0.05);
    }
    .mock-panel .mock-entry:last-child { border-bottom: none; }
    .mock-panel .mock-pattern { color: #ff6b4a; font-family: ui-monospace, monospace; }
    .mock-panel .mock-clear-btn {
      background: rgba(255, 90, 60, 0.2);
      border: 1px solid rgba(255, 90, 60, 0.4);
      color: #ff6b4a;
      padding: 2px 8px;
      border-radius: 4px;
      cursor: pointer;
      font-size: 10px;
    }
    .mock-panel .mock-clear-btn:hover { background: rgba(255, 90, 60, 0.4); }
    /* Bottom row: + Add mock (left) + Clear all (right). */
    .mock-panel .mock-bottom-row {
      margin-top: 4px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
    }
    .mock-panel .mock-add-btn {
      background: rgba(90, 150, 255, 0.18);
      border: 1px solid rgba(90, 150, 255, 0.4);
      color: #cae3ff;
      padding: 2px 10px;
      border-radius: 4px;
      cursor: pointer;
      font-size: 11px;
    }
    .mock-panel .mock-add-btn:hover { background: rgba(90, 150, 255, 0.35); color: #fff; }
    .mock-panel .mock-entry-actions { display: flex; gap: 4px; }
    .mock-panel .mock-edit-btn {
      background: rgba(90, 150, 255, 0.18);
      border: 1px solid rgba(90, 150, 255, 0.4);
      color: #9ec0ff;
      padding: 2px 8px;
      border-radius: 4px;
      cursor: pointer;
      font-size: 10px;
    }
    .mock-panel .mock-edit-btn:hover { background: rgba(90, 150, 255, 0.35); color: #fff; }

    /* Generic modal overlay — used by mock edit + header bulk edit. */
    /* Modal CSS moved to MODAL_STYLES (see top of file) — modal is hosted
       outside this panel's shadow on document.documentElement so its
       fixed positioning escapes the backdrop-filter containing block. */
    .settings-section {
      padding: 8px 10px;
      background: rgba(255, 255, 255, 0.02);
      border: 1px solid rgba(255, 255, 255, 0.08);
      border-radius: 6px;
    }
    .role-input {
      width: 100%;
      background: rgba(255, 255, 255, 0.05);
      border: 1px solid rgba(255, 255, 255, 0.15);
      color: #eee;
      padding: 5px 8px;
      border-radius: 4px;
      font-size: 12px;
      outline: none;
      box-sizing: border-box;
    }
    .role-input:focus { border-color: rgba(90, 150, 255, 0.6); }
    /* First-run intro banner — single-line tip surfaced once per
       extension install, dismissed via the ✕ on click or implicitly when
       the user touches any of the toolbar tools. Visual: muted blue
       background to read as informational, NOT alert-level. */
    .companion-intro {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 8px 10px;
      background: rgba(90, 150, 255, 0.10);
      border: 1px solid rgba(90, 150, 255, 0.25);
      border-radius: 6px;
      font-size: 12px;
      line-height: 1.5;
      color: #d6e4ff;
    }
    .companion-intro.hidden { display: none; }
    .companion-intro .intro-icon { font-size: 14px; flex-shrink: 0; }
    .companion-intro .intro-body { flex: 1; }
    .companion-intro .intro-body strong { color: #fff; }
    .companion-intro .intro-dismiss {
      background: transparent;
      border: none;
      color: rgba(255, 255, 255, 0.45);
      cursor: pointer;
      padding: 0 2px;
      font-size: 13px;
      line-height: 1;
      flex-shrink: 0;
    }
    .companion-intro .intro-dismiss:hover { color: #fff; }
    .body {
      padding: 10px;
      display: flex;
      flex-direction: column;
      gap: 8px;
      overflow-y: auto;
      flex: 1;
    }
    /* Inline headers section — slides in/out of panel body rather than overlay */
    .headers-section {
      background: rgba(255, 255, 255, 0.03);
      border: 1px solid rgba(255, 255, 255, 0.06);
      border-radius: 6px;
      padding: 8px;
      font-size: 12px;
      display: none;
    }
    .headers-section.visible { display: block; }
    .headers-section select {
      background: #2a2a2a;
      color: #e0e0e0;
      border: 1px solid #444;
      border-radius: 4px;
      padding: 4px 6px;
      font-size: 12px;
    }
    /* ↗ jump lives in the title-row hp-actions (preview mode, profile has
     * a targetUrl). Styled as a blue accent button to stand out from the
     * ghost buttons around it. */
    .headers-section .hp-jump {
      background: rgba(90, 150, 255, 0.18);
      border: 1px solid rgba(90, 150, 255, 0.4);
      color: #fff;
      padding: 2px 8px;
      border-radius: 3px;
      cursor: pointer;
      white-space: nowrap;
    }
    .headers-section .hp-jump:hover { background: rgba(90, 150, 255, 0.32); }
    .headers-section .hp-preview-list {
      cursor: pointer;
      border-radius: 6px;
      padding: 4px;
      transition: background 0.12s;
    }
    .headers-section .hp-preview-list:hover { background: rgba(90, 150, 255, 0.1); }
    .headers-section .hp-preview-list:active { background: rgba(90, 150, 255, 0.2); }
    .headers-section .hp-preview-copied {
      font-size: 11px;
      color: #8c8;
      margin-top: 4px;
      opacity: 0;
      transition: opacity 0.2s;
    }
    .headers-section .hp-preview-copied.show { opacity: 1; }
    .headers-section .hp-list label {
      display: flex;
      align-items: center;
      gap: 6px;
      font-size: 11px;
      background: rgba(255,255,255,0.03);
      padding: 4px 6px;
      border-radius: 4px;
      cursor: pointer;
      margin-bottom: 2px;
    }
    .headers-section .hp-list code {
      color: #9cdcfe;
      font-family: 'SF Mono', Menlo, monospace;
    }
    .headers-section .hp-list .hv {
      color: #ce9178;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      flex: 1;
    }
    .headers-section .hint {
      font-size: 10px;
      color: #666;
      margin-top: 6px;
    }
    .headers-section .hp-title-row {
      display: flex; align-items: center; justify-content: space-between;
      margin-bottom: 6px; gap: 6px;
    }
    .headers-section .hp-actions { display: flex; gap: 4px; }
    .headers-section .hp-actions button {
      background: transparent; border: 1px solid rgba(255,255,255,0.15);
      color: #bbb; padding: 2px 8px; font-size: 11px; border-radius: 3px; cursor: pointer;
    }
    .headers-section .hp-actions button:hover { border-color: rgba(90,150,255,0.6); color: #fff; }
    .headers-section .hp-actions button.active { background: rgba(90,150,255,0.2); color: #fff; }
    .headers-section .hp-edit-row {
      display: flex; gap: 4px; align-items: center; margin: 4px 0;
    }
    .headers-section .hp-edit-row input[type="text"] {
      background: rgba(255,255,255,0.05); border: 1px solid rgba(255,255,255,0.15);
      color: #eee; font-size: 11px; padding: 3px 6px; border-radius: 3px; flex: 1;
      min-width: 0; outline: none;
    }
    .headers-section .hp-edit-row input[type="text"]:focus { border-color: rgba(90,150,255,0.6); }
    .headers-section .hp-remove-row {
      background: transparent; border: none; color: #f66; font-size: 14px;
      cursor: pointer; padding: 0 4px;
    }
    /* Add row collapsed to a single full-width button — the separate
     * name/value staging inputs were removed in favour of inline-add
     * (press + Header, fill the new row in place). */
    .headers-section .hp-add-row {
      margin-top: 8px; padding-top: 8px;
      border-top: 1px solid rgba(255,255,255,0.08);
    }
    .headers-section .hp-edit-all-btn {
      background: transparent;
      border: 1px solid rgba(255, 255, 255, 0.12);
      color: #aaa;
      font-size: 11px;
      padding: 3px 8px;
      border-radius: 4px;
      cursor: pointer;
    }
    .headers-section .hp-edit-all-btn:hover { background: rgba(90,150,255,0.18); color: #fff; border-color: rgba(90,150,255,0.4); }
    .headers-section .hp-edit-all-area { margin-top: 6px; }
    .headers-section .hp-edit-all-area.hidden { display: none; }
    .headers-section .hp-edit-all-text {
      width: 100%;
      background: rgba(0, 0, 0, 0.3);
      border: 1px solid rgba(255, 255, 255, 0.15);
      color: #ddd;
      font-size: 11px;
      font-family: monospace;
      padding: 6px;
      border-radius: 4px;
      resize: vertical;
    }
    .headers-section .hp-edit-all-text:focus { border-color: rgba(90,150,255,0.6); outline: none; }
    .headers-section .hp-edit-all-apply,
    .headers-section .hp-edit-all-cancel {
      background: transparent;
      border: 1px solid rgba(255, 255, 255, 0.12);
      color: #aaa;
      font-size: 11px;
      padding: 3px 10px;
      border-radius: 4px;
      cursor: pointer;
    }
    .headers-section .hp-edit-all-apply:hover { background: rgba(90,150,255,0.18); color: #fff; }
    .headers-section .hp-edit-all-cancel:hover { background: rgba(255,255,255,0.06); color: #fff; }
    .headers-section .hp-add-btn {
      width: 100%;
      background: rgba(90,150,255,0.15); border: 1px dashed rgba(90,150,255,0.4);
      color: #ddd; font-size: 11px; padding: 4px 10px; border-radius: 3px; cursor: pointer;
    }
    .headers-section .hp-add-btn:hover { background: rgba(90,150,255,0.28); color: #fff; }
    /* Target URL input sits below the profile-name input in edit mode. */
    .headers-section .hp-target-url-input {
      width: 100%; box-sizing: border-box;
      background: rgba(255,255,255,0.05); border: 1px solid rgba(255,255,255,0.15);
      color: #eee; font-size: 11px; padding: 3px 6px; border-radius: 3px; margin-top: 4px;
      outline: none;
    }
    .headers-section .hp-target-url-input:focus { border-color: rgba(90,150,255,0.6); }
    .headers-section .hp-io-area {
      margin-top: 8px; padding-top: 8px;
      border-top: 1px solid rgba(255,255,255,0.08);
    }
    .headers-section .hp-io-text {
      width: 100%; box-sizing: border-box;
      background: rgba(255,255,255,0.04); border: 1px solid rgba(255,255,255,0.15);
      color: #eee; font-size: 10px; padding: 5px; border-radius: 3px;
      font-family: monospace; resize: vertical; outline: none;
    }
    .headers-section .hp-io-actions {
      display: flex; gap: 6px; align-items: center; margin-top: 5px;
    }
    .headers-section .hp-io-actions button {
      background: rgba(255,255,255,0.07); border: 1px solid rgba(255,255,255,0.2);
      color: #ccc; font-size: 11px; padding: 3px 10px;
      border-radius: 3px; cursor: pointer;
    }
    .headers-section .hp-io-actions button:hover { background: rgba(255,255,255,0.13); color: #fff; }
    .headers-section .hp-io-msg { font-size: 11px; }

    /* Send-to role selector — single-select dropdown below the toolbar.
     * Self-hides when pty-server reports zero roles. Empty value = fall
     * back to whichever terminal Koolo Deck currently has focused. */
    .role-select-row {
      display: flex; align-items: center; gap: 6px;
      padding: 6px 10px 0;
    }
    .role-select-row.hidden { display: none; }
    .role-select-row label {
      font-size: 10px; color: #888;
      text-transform: uppercase; letter-spacing: 0.4px;
    }
    .role-select {
      flex: 1;
      background: rgba(255,255,255,0.04);
      border: 1px solid rgba(255,255,255,0.12);
      color: #ddd;
      font-size: 11px;
      padding: 3px 6px;
      border-radius: 4px;
      font-family: inherit;
      cursor: pointer;
    }
    .role-select:focus { outline: none; border-color: rgba(90,150,255,0.6); }

    /* Page RPCs — list window.__crewRpc methods on the current page so
     * the agent (and user) can see what's exposed without trial-and-error.
     * Entire section is display:none unless ≥ 1 function was found. */
    .rpc-section { display: none; margin-top: 8px; padding-top: 8px; border-top: 1px solid rgba(255,255,255,0.08); }
    .rpc-section.visible { display: block; }
    .rpc-header { display: flex; align-items: center; gap: 6px; cursor: pointer; user-select: none; }
    .rpc-header .rpc-caret { font-size: 9px; color: #888; transition: transform 0.15s; }
    .rpc-section.collapsed .rpc-caret { transform: rotate(-90deg); }
    .rpc-section.collapsed .rpc-list { display: none; }
    .rpc-header strong { font-size: 11px; font-weight: 600; color: #ddd; }
    .rpc-header .rpc-count { font-size: 11px; color: #888; }
    .rpc-list { display: flex; flex-direction: column; gap: 4px; margin-top: 6px; }
    .rpc-item { padding: 5px 7px; border-radius: 4px; background: rgba(255,255,255,0.03); border: 1px solid rgba(255,255,255,0.06); }
    .rpc-item .rpc-name { font-family: monospace; font-size: 11px; color: #9cdcfe; }
    .rpc-item .rpc-desc { font-size: 10.5px; color: #aaa; margin-top: 2px; line-height: 1.35; }
    .rpc-item .rpc-sensitive { display: inline-block; margin-left: 6px; color: #ff7070; font-size: 10px; }

    /* Live API capture section — always visible while panel is open. Counter
     * updates on every intercepted fetch/XHR via errorCollector.subscribe.
     * Clone of .rpc-section pattern but always-visible (no .visible class). */
    .capture-section { margin-top: 8px; padding-top: 8px; border-top: 1px solid rgba(255,255,255,0.08); }
    .capture-header { display: flex; align-items: center; gap: 6px; cursor: pointer; user-select: none; }
    .capture-header .capture-caret { font-size: 9px; color: #888; transition: transform 0.15s; }
    .capture-section.collapsed .capture-caret { transform: rotate(-90deg); }
    .capture-section.collapsed .capture-list { display: none; }
    .capture-header strong { font-size: 11px; font-weight: 600; color: #ddd; }
    .capture-header .capture-count { font-size: 11px; color: #888; }
    .capture-dot {
      display: inline-block; width: 8px; height: 8px; border-radius: 50%;
      background: #ff4444; box-shadow: 0 0 6px rgba(255,68,68,0.6);
      animation: capture-pulse 1.5s ease-in-out infinite;
    }
    @keyframes capture-pulse { 0%, 100% { transform: scale(1); opacity: 1; } 50% { transform: scale(1.25); opacity: 0.75; } }
    .capture-list { display: flex; flex-direction: column; gap: 3px; margin-top: 6px; max-height: 220px; overflow-y: auto; }
    .capture-item { display: flex; gap: 6px; align-items: center; padding: 3px 6px; border-radius: 4px; background: rgba(255,255,255,0.03); border: 1px solid rgba(255,255,255,0.06); }
    .capture-method { font-family: monospace; font-size: 10px; font-weight: 600; min-width: 36px; }
    .capture-method.m-GET { color: #8cf; }
    .capture-method.m-POST { color: #8c8; }
    .capture-method.m-PUT, .capture-method.m-PATCH { color: #ec9; }
    .capture-method.m-DELETE { color: #f88; }
    .capture-url { font-family: monospace; font-size: 11px; color: #cbd; flex: 1 1 auto; min-width: 0; text-overflow: ellipsis; overflow: hidden; white-space: nowrap; }
    .capture-status { font-family: monospace; font-size: 10px; font-weight: 600; flex: 0 0 auto; }
    .capture-status.s-2xx { color: #8c8; }
    .capture-status.s-3xx { color: #ec9; }
    .capture-status.s-4xx, .capture-status.s-5xx, .capture-status.s-0 { color: #f66; }

    .hidden { display: none !important; }
    .selected-preview {
      font-size: 11px;
      color: #9cdcfe;
      background: rgba(90, 150, 255, 0.08);
      padding: 6px 8px;
      border-radius: 6px;
      word-break: break-all;
      display: none;
      align-items: flex-start;
      gap: 6px;
    }
    .selected-preview.visible { display: flex; }
    .selected-preview .sp-text { flex: 1; min-width: 0; }
    .selected-preview .sp-clear {
      flex: 0 0 auto;
      background: transparent;
      border: none;
      color: #9cdcfe;
      opacity: 0.6;
      cursor: pointer;
      font-size: 14px;
      line-height: 1;
      padding: 0 2px;
      margin: -1px 0;
    }
    .selected-preview .sp-clear:hover { opacity: 1; color: #fff; }
    textarea {
      width: 100%;
      min-height: 60px;
      max-height: 200px;
      resize: vertical;
      padding: 8px;
      border: 1px solid rgba(255, 255, 255, 0.1);
      border-radius: 6px;
      background: rgba(0, 0, 0, 0.3);
      color: #e0e0e0;
      font-family: inherit;
      font-size: 13px;
      user-select: text;
      outline: none;
      box-sizing: border-box;
    }
    textarea:focus { border-color: rgba(90, 150, 255, 0.5); }
    .send-row { display: flex; justify-content: flex-end; gap: 8px; }
    .send-row button {
      background: rgba(90, 150, 255, 0.9);
      color: #fff;
      border: none;
      padding: 6px 14px;
      border-radius: 6px;
      cursor: pointer;
      font-size: 13px;
      font-weight: 500;
    }
    .send-row button:hover { background: rgba(90, 150, 255, 1); }
    .send-row button:disabled {
      background: rgba(255, 255, 255, 0.1);
      color: rgba(255, 255, 255, 0.3);
      cursor: not-allowed;
    }
    .status {
      font-size: 10px;
      color: #888;
      padding: 4px 8px 0;
    }
  `;
  panelShadow.appendChild(style);

  const root = document.createElement('div');
  root.className = 'root';
  root.innerHTML = `
    <div class="toolbar">
      <button class="btn-select" data-action="select"
        data-tt-title="🎯 Select element"
        data-tt-body="Click an element on the page to attach it to your message. Agent receives the CSS selector + computed styles + bounding box.\n\nUse when you want to ask: \"what does this button do\" or \"why is this red\".">🎯</button>
      <button class="btn-draw" data-action="draw"
        data-tt-title="📐 Draw annotation"
        data-tt-body="Drag rectangles on the page to circle multiple regions, each with its own note. Agent uses inspect_source on each region to find the source file:line directly.\n\nUse when you want to say: \"these three spots need adjustment\" with one message.">📐</button>
      <button class="btn-react" data-action="react-inspect"
        data-tt-title="⚛ React Inspector"
        data-tt-body="Walks the React fiber tree at a clicked element to capture props, hooks, and context. Agent gets actual component state, not screenshots.\n\nUse for: \"why is this stuck loading\" or \"is the prop reaching this child\".">⚛</button>
      <button class="btn-headers" data-action="headers"
        data-tt-title="🌐 Request Headers"
        data-tt-body="Inject custom HTTP headers (auth tokens, feature flags, A/B groups) into outgoing requests. Save as profiles for quick switching.\n\nUse to test gated UI without real session, or repro a bug behind a feature flag.">🌐</button>
      <select class="toolbar-profile-select" title="Active header profile"></select>
      <button class="toolbar-mock-indicator hidden" title="Active API mocks"></button>
      <div class="spacer"></div>
      <button class="close" data-action="close"
        data-tt-title="Close panel"
        data-tt-body="Hide the companion panel. Press the Koolo Deck icon in your browser to bring it back.">✕</button>
    </div>
    <div class="body">
      <!-- First-run intro banner. Auto-shown only when chrome.storage.local
           has no companionTourSeen flag; the wiring code below toggles
           the .hidden class on mount + sets the flag on dismiss. Sized to
           feel like a one-liner so it does not crowd the workflow. -->
      <div class="companion-intro hidden">
        <span class="intro-icon">👋</span>
        <span class="intro-body">先 hover 上方 icon 看用法。<strong>📐</strong> 拖框圈幾個地方 → 寫描述 → Send，agent 會自動找原始碼位置幫你改。</span>
        <button type="button" class="intro-dismiss" data-action="intro-dismiss" title="Got it">✕</button>
      </div>
      <!-- Request Headers section. Sits above Send-to so header profile
           config is grouped with the toolbar's 🌐 action, not buried under
           the role picker. Empty until 🌐 is toggled (renderHeadersSection). -->
      <div class="headers-section"></div>
      <div class="mock-panel"></div>
      <!-- Send-to role dropdown. Always visible — populates with live
           roles from pty-server WS poll; "(focused terminal)" stays as
           the default option when no roles are connected. -->
      <div class="role-select-row">
        <label>Send to</label>
        <select class="role-select">
          <option value="">(focused terminal)</option>
        </select>
      </div>
      <div class="selected-preview"></div>
      <!-- Page RPCs: self-hides when the host page has no window.__crewRpc,
           otherwise shows a collapsible list of exposed function names +
           their _schema metadata (description, sensitive flag). -->
      <div class="rpc-section">
        <div class="rpc-header">
          <span class="rpc-caret">▾</span>
          <strong>🔌 Page RPCs</strong>
          <span class="rpc-count"></span>
        </div>
        <div class="rpc-list"></div>
      </div>
      <!-- Live API capture. Counter + last-10 request log (method, URL, status).
           Seeded from errorCollector.getApiRequests() on open, then updated via
           a subscribe() listener — no polling. Starts collapsed. -->
      <div class="capture-section collapsed">
        <div class="capture-header">
          <span class="capture-caret">▾</span>
          <span class="capture-dot"></span>
          <strong>Buffered</strong>
          <span class="capture-count">· 0 (last 10 shown)</span>
        </div>
        <div class="capture-list"></div>
      </div>
      <textarea placeholder="Ask Claude about this page or selected element..."></textarea>
      <div class="send-row">
        <button class="send-btn" data-action="send">Send →</button>
      </div>
      <div class="status"></div>
    </div>
    <!-- Generic modal lives in its own shadow host appended directly to
         document.documentElement (see ensureCrewModalHost). It used to
         be embedded here, but the panel backdrop-filter created a
         containing block that trapped the modals fixed positioning
         inside the 340px panel; combined with .root overflow:hidden,
         users could not scroll to the Save/Cancel row. -->
  `;
  panelShadow.appendChild(root);
  panelRoot = root;

  // Wire the rich tooltip overlay for any element inside the panel that
  // declares `data-tt-title` (toolbar buttons in particular). Idempotent
  // so re-mounting the panel after a close does not double-bind.
  attachTooltips(root);

  // First-run intro banner: surface once per install, then disappear.
  // The flag lives in chrome.storage.local — survives reloads but resets
  // if the user wipes extension storage. Auto-marks seen when the user
  // engages any toolbar tool (no need to require an explicit dismiss).
  const introBanner = root.querySelector('.companion-intro') as HTMLElement | null;
  if (introBanner) {
    chrome.storage.local.get('companionTourSeen').then((store) => {
      if (!store.companionTourSeen) introBanner.classList.remove('hidden');
    }).catch(() => {});
    const markSeen = () => {
      if (introBanner.classList.contains('hidden')) return;
      introBanner.classList.add('hidden');
      chrome.storage.local.set({ companionTourSeen: true }).catch(() => {});
    };
    // Any non-dismiss toolbar action counts as engagement — silently
    // mark seen so the banner doesn't re-flash on next panel open.
    root.querySelector('.toolbar')?.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement)?.closest('button[data-action]') as HTMLButtonElement | null;
      if (btn && btn.dataset.action !== 'close') markSeen();
    }, { capture: true });
  }

  // Modal is lazy-mounted on first openCrewModal() into its own
  // shadow host on document.documentElement (see ensureCrewModalHost).
  // Nothing to wire here at panel mount time.

  // ---- Page RPCs: poll host page for window.__crewRpc surface ----
  //
  // Ask the SW to run a MAIN-world introspection on our own tab (the SW
  // derives tabId from sender.tab.id). Repoll every 2 s while the panel
  // is open — lets SPA route changes / useAiBridge re-mounts show up
  // without a MutationObserver or intrusive hook. The section hides
  // entirely when the page exposes zero RPCs, so non-opted-in pages
  // see no UI surface here.
  const rpcSection = root.querySelector('.rpc-section') as HTMLDivElement;
  const rpcHeader  = root.querySelector('.rpc-header') as HTMLDivElement;
  const rpcCount   = root.querySelector('.rpc-count') as HTMLSpanElement;
  const rpcList    = root.querySelector('.rpc-list') as HTMLDivElement;
  let rpcCollapsed = false;
  rpcHeader.addEventListener('click', () => {
    rpcCollapsed = !rpcCollapsed;
    rpcSection.classList.toggle('collapsed', rpcCollapsed);
  });

  const escRpc = (s: string) => {
    const d = document.createElement('div');
    d.textContent = s;
    return d.innerHTML;
  };
  const renderRpcs = (rpcs: Array<{ name: string; description?: string; sensitive?: boolean }>) => {
    if (!rpcs || rpcs.length === 0) {
      rpcSection.classList.remove('visible');
      return;
    }
    rpcSection.classList.add('visible');
    rpcCount.textContent = `(${rpcs.length})`;
    rpcList.innerHTML = rpcs.map((r) => `
      <div class="rpc-item">
        <span class="rpc-name">${escRpc(r.name)}()</span>${r.sensitive ? `<span class="rpc-sensitive">⚠ sensitive</span>` : ''}
        <div class="rpc-desc">${escRpc(r.description || '(no schema)')}</div>
      </div>
    `).join('');
  };
  const refreshRpcs = () => {
    // Fire-and-forget; SW replies with { rpcs }. Empty on any error.
    try {
      chrome.runtime.sendMessage({ type: 'list_my_rpcs' }, (resp: any) => {
        if (chrome.runtime.lastError) { renderRpcs([]); return; }
        renderRpcs(Array.isArray(resp?.rpcs) ? resp.rpcs : []);
      });
    } catch { renderRpcs([]); }
  };
  refreshRpcs();
  const rpcPollId = window.setInterval(refreshRpcs, 2000);

  // ---- Live API capture: counter + last-10 list --------------------------
  //
  // Seeded from the buffer errorCollector already has (so requests fired
  // before panel open show up), then kept live via subscribe() — no polling.
  // Header click toggles the list; list render is skipped while collapsed
  // so the common "just watch the counter" case stays cheap.
  const captureSection = root.querySelector('.capture-section') as HTMLDivElement;
  const captureHeader  = root.querySelector('.capture-header') as HTMLDivElement;
  const captureCount   = root.querySelector('.capture-count') as HTMLSpanElement;
  const captureList    = root.querySelector('.capture-list') as HTMLDivElement;
  let captureCollapsed = true;
  let captureTotal = 0;
  let captureRecent: import('../../shared/types.js').ApiRequest[] = [];
  captureHeader.addEventListener('click', () => {
    captureCollapsed = !captureCollapsed;
    captureSection.classList.toggle('collapsed', captureCollapsed);
    if (!captureCollapsed) renderCaptureList();
  });
  const truncUrl = (u: string) => (u && u.length > 60 ? u.slice(0, 57) + '…' : u || '');
  const statusClass = (s: number) => {
    if (s === 0) return 's-0';
    if (s >= 200 && s < 300) return 's-2xx';
    if (s >= 300 && s < 400) return 's-3xx';
    if (s >= 400 && s < 500) return 's-4xx';
    return 's-5xx';
  };
  const renderCaptureCount = () => {
    // Label is honest about the two-tier semantics: total is the whole
    // ring buffer (cap ~100), visible list is just the last 10. Also
    // reminds the user this is passive — nothing is sent to the AI
    // unless an agent explicitly calls get_api_requests.
    captureCount.textContent = `· ${captureTotal} (last 10 shown)`;
  };
  const renderCaptureList = () => {
    captureList.innerHTML = captureRecent.map((r) => `
      <div class="capture-item">
        <span class="capture-method m-${escRpc(String(r.method || '').toUpperCase())}">${escRpc(r.method || '')}</span>
        <span class="capture-url" title="${escRpc(r.url || '')}">${escRpc(truncUrl(r.url || ''))}</span>
        <span class="capture-status ${statusClass(r.status ?? 0)}">${escRpc(String(r.status ?? 0))}</span>
      </div>
    `).join('');
  };
  const seed = errorCollector.getApiRequests();
  captureTotal = seed.length;
  captureRecent = seed.slice(-10).reverse();
  renderCaptureCount();
  // Don't render the list at startup — it's collapsed; saves a DOM mutation.
  const captureUnsub = errorCollector.subscribe((req) => {
    captureTotal += 1;
    captureRecent.unshift(req);
    if (captureRecent.length > 10) captureRecent.pop();
    renderCaptureCount();
    if (!captureCollapsed) renderCaptureList();
  });

  // Stop polling when the panel closes. toggleCompanionPanel clears
  // panelHost; we piggyback on the same teardown by observing the host
  // removal — cheaper than threading a separate cleanup callback.
  const rpcTeardownObserver = new MutationObserver(() => {
    if (!panelHost || !document.contains(panelHost)) {
      window.clearInterval(rpcPollId);
      window.clearInterval(rolePollId);
      captureUnsub();
      rpcTeardownObserver.disconnect();
    }
  });
  rpcTeardownObserver.observe(document.documentElement, { childList: true, subtree: false });

  // ---- Send-to role dropdown: fetch roles from pty-server, render options --
  //
  // Content scripts CAN open ws:// directly to localhost (extension security
  // context, not the page's), so we skip the SW relay for list_roles.
  // Storage key is the singular `companionTargetRole: string` — annotator
  // and service-worker already read it as their primary path, the old
  // `companionTargetRoles: string[]` multi-select is migrated once on load
  // (first element wins).
  interface RoleEntry { role: string; avatar?: string; }
  const selectRow = root.querySelector('.role-select-row') as HTMLDivElement;
  const selectEl = root.querySelector('.role-select') as HTMLSelectElement;
  let lastRoles: RoleEntry[] = [];
  let selectedRole = '';

  const fetchRoles = (): Promise<RoleEntry[]> => new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage({ type: 'list_roles', id: crypto.randomUUID() }, (resp: any) => {
        if (chrome.runtime.lastError) { resolve([]); return; }
        resolve(Array.isArray(resp?.roles) ? resp.roles : []);
      });
    } catch { resolve([]); }
  });

  const renderSelect = () => {
    // Always show the row — even before pty-server responds — so the user
    // can see the "(focused terminal)" default and not wonder where the
    // dropdown went. Previously hid entirely when lastRoles was empty,
    // which made the selector vanish whenever the WS poll was in-flight
    // or the app was offline.
    selectRow.classList.remove('hidden');
    const opts = ['<option value="">(focused terminal)</option>'];
    for (const r of lastRoles) {
      const label = r.avatar ? `${escRpc(r.avatar)} ${escRpc(r.role)}` : escRpc(r.role);
      const sel = r.role === selectedRole ? ' selected' : '';
      opts.push(`<option value="${escRpc(r.role)}"${sel}>${label}</option>`);
    }
    selectEl.innerHTML = opts.join('');
  };

  selectEl.addEventListener('change', async () => {
    selectedRole = selectEl.value;
    await new Promise<void>((res) => chrome.storage.local.set({ companionTargetRole: selectedRole }, () => res()));
  });

  const refreshRoles = async () => {
    lastRoles = await fetchRoles();
    // Drop selection if the target role was killed between polls.
    const live = new Set(lastRoles.map((r) => r.role));
    if (selectedRole && !live.has(selectedRole)) {
      selectedRole = '';
      await new Promise<void>((res) => chrome.storage.local.set({ companionTargetRole: '' }, () => res()));
    }
    renderSelect();
  };

  // Initial load of persisted selection. Prefer the singular key; migrate
  // from the legacy array (first element wins) if that's all that's set.
  chrome.storage.local.get(['companionTargetRole', 'companionTargetRoles'], (got: Record<string, unknown>) => {
    const single = typeof got.companionTargetRole === 'string' ? got.companionTargetRole.trim() : '';
    const arr = Array.isArray(got.companionTargetRoles) ? (got.companionTargetRoles as string[]) : [];
    selectedRole = single || (arr.length > 0 ? arr[0] : '');
    // Persist the migrated value + clear the legacy plural key so it can't
    // drift back in during some future read path.
    if (selectedRole !== single || arr.length > 0) {
      chrome.storage.local.set({ companionTargetRole: selectedRole });
      chrome.storage.local.remove('companionTargetRoles');
    }
    void refreshRoles();
  });
  const rolePollId = window.setInterval(refreshRoles, 10000);

  // Shadow-DOM keyboard containment (L2).
  //
  // Pages like GitHub / Linear / Notion install global hotkey listeners
  // on document.body that fire on single keys (`s`, `/`, `t`, `?`, …).
  // Their "is user typing in an input?" guard checks `event.target`, but
  // events bubbling out of Shadow DOM are retargeted — at the document
  // level the target becomes our shadow host `<div>`, not the textarea
  // inside. The guard thinks "not an input" and fires the shortcut while
  // the user is typing into the companion panel.
  //
  // Fix: at the shadow root, during BUBBLE phase, stop propagation for
  // keyboard events whose original target (composedPath()[0]) is a text-
  // input surface inside the shadow. Native typing has already applied
  // by the time we see the bubble, so the textarea still fills in. Other
  // keys (click-on-background + Cmd+R / Cmd+K / etc.) are left alone so
  // browser and page shortcuts keep working when the user isn't typing.
  const stopIfShadowInputTarget = (ev: Event) => {
    const e = ev as KeyboardEvent;
    const actual = e.composedPath()[0];
    if (!(actual instanceof Element)) return;
    const tag = actual.tagName;
    const isText =
      tag === 'TEXTAREA' ||
      tag === 'INPUT' ||
      (actual as HTMLElement).isContentEditable;
    if (isText) e.stopPropagation();
  };
  panelShadow.addEventListener('keydown', stopIfShadowInputTarget);
  panelShadow.addEventListener('keyup', stopIfShadowInputTarget);
  panelShadow.addEventListener('keypress', stopIfShadowInputTarget);

  // ---- Wire button actions ----
  const setStatus = (msg: string, isError = false) => {
    const s = root.querySelector('.status') as HTMLDivElement;
    s.textContent = msg;
    s.style.color = isError ? '#ff7070' : '#888';
  };

  root.addEventListener('click', async (e) => {
    const btn = (e.target as HTMLElement).closest('button[data-action]') as HTMLButtonElement | null;
    if (!btn) return;
    const action = btn.dataset.action;

    switch (action) {
      case 'close':
        toggleCompanionPanel();
        return;

      case 'select': {
        const isActive = btn.classList.toggle('active');
        if (isActive) {
          // Start selector — result comes back via 'companion_element_selected'.
          // Mutually exclusive with draw mode: leaving both active confused
          // the pointer events (overlay layers stacking).
          if (annotationDrawer.isDrawing()) {
            annotationDrawer.stop();
            (root.querySelector('button[data-action="draw"]') as HTMLButtonElement | null)?.classList.remove('active');
          }
          elementSelector.stop();
          elementSelector.startTrace((element) => {
            safeSendMessage({ type: 'companion_element_selected_local', element });
            panelSetElement(element);
            btn.classList.remove('active');
          });
        } else {
          elementSelector.stopTrace();
        }
        return;
      }

      case 'draw': {
        const isActive = btn.classList.toggle('active');
        if (isActive) {
          // Mutually exclusive with element selector — see 'select' case.
          if (elementSelector.isActive()) {
            elementSelector.stop();
            (root.querySelector('button[data-action="select"]') as HTMLButtonElement | null)?.classList.remove('active');
          }
          annotationDrawer.start();
        } else {
          annotationDrawer.stop();
        }
        return;
      }

      case 'react-inspect':
        toggleReactInspector(btn);
        return;

      case 'headers':
        await toggleHeadersSection(root, btn);
        return;

      case 'clear-selected':
        panelSetElement(null);
        return;

      case 'intro-dismiss':
        // Hide the first-run banner and persist the dismissal so it
        // never re-appears for this profile. Failure of chrome.storage
        // (rare) just means the banner shows again next mount, which
        // is harmless.
        try {
          const banner = root.querySelector('.companion-intro');
          if (banner) banner.classList.add('hidden');
          chrome.storage.local.set({ companionTourSeen: true }).catch(() => {});
        } catch { /* ignore */ }
        return;


      case 'send': {
        const ta = root.querySelector('textarea') as HTMLTextAreaElement;
        const question = ta.value.trim();
        const drawings = annotationDrawer.getDrawings();
        if (!question && !panelSelectedElement && drawings.length === 0) {
          setStatus('Type a question, select an element, or draw a region first.', true);
          return;
        }
        btn.disabled = true;
        setStatus('Sending…');
        try {
          const payload = {
            type: 'companion_send_annotation',
            annotation: {
              id: crypto.randomUUID(),
              timestamp: Date.now(),
              pageUrl: window.location.href,
              pageTitle: document.title,
              selectedElements: panelSelectedElement ? [panelSelectedElement] : [],
              description: question,
              drawings: drawings.length > 0 ? drawings : undefined,
            },
          };
          const resp = await new Promise<{ ok?: boolean; error?: string }>((resolve) => {
            chrome.runtime.sendMessage(payload, (r) => resolve(r || { error: 'no response' }));
          });
          if (resp.ok) {
            setStatus('Sent ✓');
            ta.value = '';
            panelSetElement(null);
            // Drawer auto-clears on send so the next session starts fresh.
            annotationDrawer.clearDrawings();
            annotationDrawer.stop();
            const drawBtn = root.querySelector('button[data-action="draw"]') as HTMLButtonElement | null;
            drawBtn?.classList.remove('active');
          } else {
            setStatus(resp.error || 'Send failed', true);
          }
        } catch (err) {
          setStatus(String(err), true);
        } finally {
          btn.disabled = false;
        }
        return;
      }
    }
  });

  // ---- Toolbar profile select (quick-switch active header profile) ----
  // Mirrors the .hp-profile-select inside the 🌐 headers section so the
  // user can flip profile without expanding that whole block. Writes go
  // through chrome.storage.local (same keys the SW watches to rebuild
  // DNR rules), and a storage.onChanged listener keeps this dropdown and
  // the inline one in sync whichever side the change originated from.
  //
  // The ✎ (edit) and ↗ (jump-to-target) buttons used to sit in the toolbar
  // right of this select; they were cramped and only relevant once 🌐 is
  // expanded, so they moved into the headers-section (see renderHeadersSection
  // — Edit/Done toggle + ↗ jump button next to the inline profile select).
  const toolbarProfileSel = root.querySelector('.toolbar-profile-select') as HTMLSelectElement;
  const repaintToolbarProfileSelect = async () => {
    const { headerProfiles = [], activeHeaderProfile = '' } = await new Promise<any>((resolve) => {
      chrome.storage.local.get(['headerProfiles', 'activeHeaderProfile'], resolve);
    });
    const profiles: HeaderProfile[] = headerProfiles;
    const active = activeHeaderProfile as string;
    toolbarProfileSel.innerHTML = `
      <option value="">(none — no headers)</option>
      ${profiles.map((p) => `<option value="${p.id}" ${p.id === active ? 'selected' : ''}>${escape(p.name)}</option>`).join('')}
    `;
    toolbarProfileSel.classList.toggle('has-active', !!active && profiles.some((p) => p.id === active));
  };
  repaintToolbarProfileSelect();
  toolbarProfileSel.addEventListener('change', async () => {
    await chrome.storage.local.set({ activeHeaderProfile: toolbarProfileSel.value });
    toolbarProfileSel.classList.toggle('has-active', !!toolbarProfileSel.value);
    // If the 🌐 section happens to be open, keep its inner view fresh.
    const section = root.querySelector('.headers-section') as HTMLDivElement | null;
    if (section?.classList.contains('visible')) {
      renderHeadersSection(section);
    }
  });
  panelOnStorageChanged = (changes, area) => {
    if (area !== 'local') return;
    if (changes.headerProfiles || changes.activeHeaderProfile) repaintToolbarProfileSelect();
  };
  chrome.storage.onChanged.addListener(panelOnStorageChanged);

  // ---- Mock indicator ----
  const mockIndicator = root.querySelector('.toolbar-mock-indicator') as HTMLButtonElement;
  const mockPanel = root.querySelector('.mock-panel') as HTMLDivElement;

  const repaintMockIndicator = async () => {
    const { extensionMocks = [] } = await new Promise<any>((resolve) => {
      chrome.storage.local.get(['extensionMocks'], resolve);
    });
    const now = Date.now();
    const active = (extensionMocks as any[]).filter((m: any) => !m.expiresAt || m.expiresAt > now);
    const count = active.length;
    // Always show — when 0 mocks, the indicator becomes the "+ Add mock"
    // entry point (otherwise there's no way to reach the panel to add the
    // first mock). Toggled via the .empty class for styling.
    mockIndicator.classList.toggle('empty', count === 0);
    mockIndicator.classList.toggle('hidden', false);
    mockIndicator.textContent = count > 0 ? `${count} mock${count === 1 ? '' : 's'}` : '+ mock';
    mockIndicator.title = count > 0 ? `${count} active API mock(s) — click to manage` : 'No active mocks — click to add one';
    // Update panel if visible
    if (mockPanel.classList.contains('visible')) renderMockPanel(active);
  };

  const renderMockPanel = (mocks: any[]) => {
    if (mocks.length === 0) {
      mockPanel.innerHTML = `<div style="color:#888;text-align:center;padding:4px;">No active mocks</div>
        <div class="mock-bottom-row"><button class="mock-add-btn">+ Add mock</button></div>`;
      bindMockAddBtn();
      return;
    }
    const rows = mocks.map((m: any) => {
      const label = m.pattern || m.regex || '(custom)';
      const ttl = m.expiresAt ? ` (expires ${new Date(m.expiresAt).toLocaleTimeString()})` : '';
      return `<div class="mock-entry">
        <span class="mock-pattern">${escape(label)}${ttl}</span>
        <span class="mock-entry-actions">
          <button class="mock-edit-btn" data-mock-id="${m.id}" title="Edit mock">✎</button>
          <button class="mock-clear-btn" data-mock-id="${m.id}" title="Remove">✕</button>
        </span>
      </div>`;
    }).join('');
    mockPanel.innerHTML = rows + `<div class="mock-bottom-row"><button class="mock-add-btn">+ Add mock</button><button class="mock-clear-btn" data-mock-id="">Clear all</button></div>`;
    mockPanel.querySelectorAll('.mock-clear-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = (btn as HTMLElement).dataset.mockId || '';
        const { extensionMocks = [] } = await new Promise<any>((r) => chrome.storage.local.get(['extensionMocks'], r));
        const remaining = id ? (extensionMocks as any[]).filter((m: any) => m.id !== id) : [];
        await chrome.storage.local.set({ extensionMocks: remaining });
      });
    });
    mockPanel.querySelectorAll('.mock-edit-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = (btn as HTMLElement).dataset.mockId || '';
        const { extensionMocks = [] } = await new Promise<any>((r) => chrome.storage.local.get(['extensionMocks'], r));
        const target = (extensionMocks as any[]).find((m: any) => m.id === id);
        if (!target) return;
        openMockModal(target, id);
      });
    });
    bindMockAddBtn();
  };

  function bindMockAddBtn() {
    mockPanel.querySelectorAll('.mock-add-btn').forEach((btn) => {
      btn.addEventListener('click', () => openMockModal(null, ''));
    });
  }

  // Shared modal for add (target=null) and edit (target=existing mock).
  // `id` is '' for add; the save handler appends a new mock with a fresh id.
  function openMockModal(target: any, id: string) {
    const respJson = target ? (typeof target.response === 'string' ? target.response : JSON.stringify(target.response, null, 2)) : '';
    const ttlMin = target?.expiresAt ? Math.max(1, Math.round((target.expiresAt - Date.now()) / 60000)) : '';
    openCrewModal(
      target ? 'Edit mock' : 'Add mock',
      `
      <div class="field-row">
        <div>
          <label>Pattern (URL substring)</label>
          <input type="text" data-k="pattern" value="${escape(target?.pattern || '')}" />
        </div>
        <div>
          <label>Regex (alternative)</label>
          <input type="text" data-k="regex" value="${escape(target?.regex || '')}" />
        </div>
      </div>
      <div class="field-row">
        <div>
          <label>Method</label>
          <input type="text" data-k="method" value="${escape(target?.method || '*')}" />
        </div>
        <div>
          <label>Status</label>
          <input type="number" data-k="status" value="${target?.status ?? 200}" />
        </div>
      </div>
      <div class="field-row">
        <div>
          <label>Content-Type</label>
          <input type="text" data-k="contentType" value="${escape(target?.contentType || 'application/json')}" />
        </div>
        <div>
          <label>TTL (minutes, blank = no expiry)</label>
          <input type="number" data-k="ttlMinutes" value="${ttlMin}" min="1" />
        </div>
      </div>
      <div>
        <label>Description</label>
        <input type="text" data-k="description" value="${escape(target?.description || '')}" />
      </div>
      <div>
        <label>Response body (string or JSON)</label>
        <textarea data-k="response" rows="10">${escape(respJson)}</textarea>
      </div>
      <div class="crew-modal-error" style="font-size:11px;"></div>
      `,
      async (body) => {
        const get = (k: string) => (body.querySelector(`[data-k="${k}"]`) as HTMLInputElement | HTMLTextAreaElement)?.value || '';
        const respRaw = get('response');
        let respValue: any = respRaw;
        const ct = get('contentType').toLowerCase();
        if (ct.includes('json')) {
          try { respValue = JSON.parse(respRaw); }
          catch { throw new Error('Response body is not valid JSON for content-type ' + ct); }
        }
        const ttl = parseInt(get('ttlMinutes'), 10);
        const base = target || {};
        const updated = {
          ...base,
          pattern: get('pattern') || undefined,
          regex: get('regex') || undefined,
          method: get('method') || undefined,
          status: parseInt(get('status'), 10) || 200,
          contentType: get('contentType') || undefined,
          description: get('description') || undefined,
          response: respValue,
          expiresAt: Number.isFinite(ttl) && ttl > 0 ? Date.now() + ttl * 60_000 : undefined,
        };
        const { extensionMocks: cur = [] } = await new Promise<any>((r) => chrome.storage.local.get(['extensionMocks'], r));
        if (id) {
          const next = (cur as any[]).map((m: any) => (m.id === id ? updated : m));
          await chrome.storage.local.set({ extensionMocks: next });
        } else {
          await chrome.storage.local.set({ extensionMocks: [...(cur as any[]), { id: crypto.randomUUID(), ...updated }] });
        }
      },
    );
  }

  mockIndicator.addEventListener('click', () => {
    const isVisible = mockPanel.classList.toggle('visible');
    if (isVisible) repaintMockIndicator();
  });

  // Listen for mock storage changes
  const origOnStorageChanged = panelOnStorageChanged;
  panelOnStorageChanged = (changes, area) => {
    origOnStorageChanged(changes, area);
    if (area === 'local' && changes.extensionMocks) repaintMockIndicator();
  };
  chrome.storage.onChanged.removeListener(origOnStorageChanged);
  chrome.storage.onChanged.addListener(panelOnStorageChanged);
  repaintMockIndicator();

  // ---- Drag (toolbar as drag handle, ignore button clicks) ----
  const toolbar = root.querySelector('.toolbar') as HTMLDivElement;
  let dragging = false;
  let dragStartX = 0;
  let dragStartY = 0;
  let panelStartLeft = 0;
  let panelStartTop = 0;

  toolbar.addEventListener('mousedown', (e) => {
    // Buttons inside toolbar (Select / Screenshot / Close etc.) must still
    // be clickable — don't treat mousedown on a button as a drag start.
    // Same for the inline profile <select> — otherwise dragging the native
    // picker or clicking it to open would also move the whole panel.
    if ((e.target as HTMLElement).closest('button, select')) return;
    dragging = true;
    const rect = root.getBoundingClientRect();
    dragStartX = e.clientX;
    dragStartY = e.clientY;
    panelStartLeft = rect.left;
    panelStartTop = rect.top;
    // Switch from bottom/right anchoring to top/left so we can move freely.
    root.style.left = panelStartLeft + 'px';
    root.style.top = panelStartTop + 'px';
    root.style.right = 'auto';
    root.style.bottom = 'auto'; // panel now top/left anchored during drag
    e.preventDefault();
  });

  panelOnMouseMove = (e) => {
    if (!dragging) return;
    const dx = e.clientX - dragStartX;
    const dy = e.clientY - dragStartY;
    const newLeft = Math.max(0, Math.min(window.innerWidth - 100, panelStartLeft + dx));
    const newTop = Math.max(0, Math.min(window.innerHeight - 40, panelStartTop + dy));
    root.style.left = newLeft + 'px';
    root.style.top = newTop + 'px';
  };
  panelOnMouseUp = () => { dragging = false; };
  document.addEventListener('mousemove', panelOnMouseMove);
  document.addEventListener('mouseup', panelOnMouseUp);

  document.documentElement.appendChild(panelHost);
}


// ============================================================================
// Headers section (inline toggle inside panel body)
// ============================================================================
//
// Inline headers section embedded in the panel body (not a floating popup).
// Toggled on/off by the 🌐 toolbar button. Picks active profile + toggles
// individual headers on/off. All writes go through chrome.storage.local,
// which the service worker watches to re-sync declarativeNetRequest rules.
// Deep profile editing (add/rename/delete, import/export) intentionally
// stays out of this UI — it's a switcher, not an editor.

interface HeaderEntry { name: string; value: string; enabled?: boolean; }
interface HeaderProfile { id: string; name: string; headers: HeaderEntry[]; targetUrl?: string; }

async function toggleHeadersSection(root: HTMLDivElement, btn: HTMLButtonElement) {
  const section = root.querySelector('.headers-section') as HTMLDivElement;
  if (section.classList.contains('visible')) {
    section.classList.remove('visible');
    btn.classList.remove('active');
    return;
  }
  await renderHeadersSection(section, { previewMode: true });
  section.classList.add('visible');
  btn.classList.add('active');
}

async function renderHeadersSection(section: HTMLDivElement, opts?: { forceEditMode?: boolean; previewMode?: boolean }) {
  const { headerProfiles = [], activeHeaderProfile = '' } = await new Promise<any>((resolve) => {
    chrome.storage.local.get(['headerProfiles', 'activeHeaderProfile'], resolve);
  });
  let profiles: HeaderProfile[] = headerProfiles;
  const activeRef = { value: activeHeaderProfile as string };
  let editMode = opts?.forceEditMode ?? false;
  const previewMode = opts?.previewMode ?? false;

  const persist = () => chrome.storage.local.set({ headerProfiles: profiles, activeHeaderProfile: activeRef.value });

  const paint = () => {
    const active = profiles.find((p) => p.id === activeRef.value);
    const enabledHeaders = active ? active.headers.filter((h) => h.enabled !== false) : [];

    if (previewMode) {
      // Preview mode shares the same title-row + profile-row as edit mode
      // (so Edit + ↗ jump are reachable without a separate toolbar ✎),
      // just renders the header list read-only and click-to-copy. Falls
      // through to the main markup below with editMode=false.
      if (!active) {
        section.innerHTML = `<div style="font-size:11px;color:#888;padding:8px 4px;">No active profile.</div>`;
        return;
      }
    }

    section.innerHTML = `
      <div class="hp-title-row">
        <span style="font-weight:600;">Request Headers</span>
        <div class="hp-actions">
          <button class="hp-new-profile" title="New profile">+ Profile</button>
          ${active && editMode ? `<button class="hp-delete" title="Delete profile">🗑</button>` : ''}
          ${active && !editMode && active.targetUrl?.trim()
            ? `<button class="hp-jump" title="Open ${escape(active.targetUrl.trim())} with this profile's headers">↗</button>`
            : ''}
          ${active ? `<button class="hp-toggle-edit ${editMode ? 'active' : ''}" title="Edit headers">${editMode ? 'Done' : 'Edit'}</button>` : ''}
          ${enabledHeaders.length > 0 ? `<button class="hp-copy" title="Copy active headers to clipboard">Copy</button>` : ''}
          <button class="hp-io" title="Import / Export JSON">⇅</button>
        </div>
      </div>
      <div class="hp-io-area hidden">
        <textarea class="hp-io-text" rows="4" placeholder="Paste ModHeader-format JSON to import, or press Export"></textarea>
        <div class="hp-io-actions">
          <button class="hp-do-import">Import</button>
          <button class="hp-do-export">Export all</button>
          <span class="hp-io-msg"></span>
        </div>
      </div>
      ${active && editMode
        ? `<input type="text" class="hp-profile-name-input" value="${escape(active.name)}" placeholder="Profile name" />
           <input type="text" class="hp-target-url-input" value="${escape(active.targetUrl || '')}" placeholder="Target URL (optional — adds ↗ jump icon)" />`
        : ''}
      ${active ? (() => {
        const visible = editMode
          ? active.headers.map((h, i) => ({ h, i }))
          : active.headers.map((h, i) => ({ h, i })).filter((x) => x.h.enabled !== false);
        const readOnly = previewMode && !editMode;
        return `
        <div class="hp-list${readOnly ? ' hp-preview-list' : ''}"${readOnly ? ' title="Click to copy all headers"' : ''}>
          ${visible.length === 0
            ? `<div style="font-size:11px;color:#666;">${editMode ? 'No headers yet — add some below.' : 'No enabled headers in this profile.'}</div>`
            : visible.map(({ h, i }) => editMode ? `
              <div class="hp-edit-row">
                <input type="checkbox" class="hp-toggle" data-index="${i}" ${h.enabled !== false ? 'checked' : ''} />
                <input type="text" class="hp-name-input" data-index="${i}" value="${escape(h.name)}" placeholder="Header name" />
                <input type="text" class="hp-value-input" data-index="${i}" value="${escape(h.value)}" placeholder="Value" />
                <button class="hp-remove-row" data-index="${i}" title="Remove">×</button>
              </div>
            ` : `
              <label>
                <code>${escape(h.name)}</code>
                <span style="color:#666;">:</span>
                <span class="hv" title="${escape(h.value)}">${escape(h.value)}</span>
              </label>
            `).join('')}
        </div>
        ${editMode ? `
          <div class="hp-add-row">
            <button class="hp-add-btn">+ Header</button>
            <button class="hp-edit-all-btn">Edit All</button>
          </div>
        ` : ''}
      `; })() : ''}
    `;

    const sel = section.querySelector('.hp-profile-select') as HTMLSelectElement | null;
    sel?.addEventListener('change', async () => {
      activeRef.value = sel.value;
      editMode = false;
      await persist();
      paint();
    });

    // ↗ jump: open the active profile's targetUrl in a new tab. The profile's
    // headers are already applied via DNR (the SW rebuilds rules on storage
    // change), so the new tab loads with them injected. Moved here from the
    // toolbar — it's only relevant once 🌐 is expanded.
    (section.querySelector('.hp-jump') as HTMLButtonElement | null)?.addEventListener('click', () => {
      const target = profiles.find((p) => p.id === activeRef.value);
      const url = target?.targetUrl?.trim();
      if (url) window.open(url, '_blank', 'noopener,noreferrer');
    });

    // Preview mode: click the read-only header list to copy all enabled
    // headers as `Name: Value` lines. (Edit mode has Copy / Edit All instead.)
    if (previewMode && !editMode) {
      const previewList = section.querySelector('.hp-preview-list') as HTMLDivElement | null;
      previewList?.addEventListener('click', async () => {
        const active = profiles.find((p) => p.id === activeRef.value);
        const lines = (active ? active.headers.filter((h) => h.enabled !== false) : [])
          .map((h) => `${h.name}: ${h.value}`).join('\n');
        try { await navigator.clipboard.writeText(lines); } catch {
          const ta = document.createElement('textarea');
          ta.value = lines;
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
          document.body.appendChild(ta);
          ta.select();
          try { document.execCommand('copy'); } catch {}
          document.body.removeChild(ta);
        }
        const msg = document.createElement('div');
        msg.className = 'hp-preview-copied show';
        msg.textContent = 'Copied!';
        section.appendChild(msg);
        setTimeout(() => msg.remove(), 1200);
      });
    }

    (section.querySelector('.hp-new-profile') as HTMLButtonElement)?.addEventListener('click', async () => {
      const name = prompt('Profile name?')?.trim();
      if (!name) return;
      const p: HeaderProfile = { id: crypto.randomUUID(), name, headers: [] };
      profiles.push(p);
      activeRef.value = p.id;
      editMode = true;
      await persist();
      paint();
    });

    (section.querySelector('.hp-profile-name-input') as HTMLInputElement | null)?.addEventListener('input', async (e) => {
      const active = profiles.find((p) => p.id === activeRef.value);
      if (!active) return;
      active.name = (e.target as HTMLInputElement).value;
      await persist();
    });

    // Target URL — optional per-profile deep-link. When set, a ↗ button
    // appears next to the profile dropdown; clicking it activates this
    // profile + opens the URL in a new tab so "switch headers then test
    // that page" becomes a single click. Auto-saves on input like the
    // rest of the editor.
    (section.querySelector('.hp-target-url-input') as HTMLInputElement | null)?.addEventListener('input', async (e) => {
      const active = profiles.find((p) => p.id === activeRef.value);
      if (!active) return;
      const v = (e.target as HTMLInputElement).value.trim();
      active.targetUrl = v || undefined;
      await persist();
    });


    (section.querySelector('.hp-delete') as HTMLButtonElement)?.addEventListener('click', async () => {
      if (!confirm('Delete this profile?')) return;
      profiles = profiles.filter((p) => p.id !== activeRef.value);
      activeRef.value = '';
      editMode = false;
      await persist();
      paint();
    });

    (section.querySelector('.hp-toggle-edit') as HTMLButtonElement)?.addEventListener('click', () => {
      if (editMode) {
        // Done → back to preview (read-only list), keep section open.
        editMode = false;
        paint();
        return;
      }
      editMode = true;
      paint();
    });

    // Copy active (enabled) headers as readable `Name: Value` lines. This is
    // what you'd paste into a chat / ticket / another person's Postman — not
    // the full profile JSON (that's what Import / Export handles).
    (section.querySelector('.hp-copy') as HTMLButtonElement)?.addEventListener('click', async (ev) => {
      const btn = ev.currentTarget as HTMLButtonElement;
      const lines = enabledHeaders.map((h) => `${h.name}: ${h.value}`).join('\n');
      try {
        await navigator.clipboard.writeText(lines);
        const original = btn.textContent;
        btn.textContent = `Copied ${enabledHeaders.length}`;
        btn.disabled = true;
        setTimeout(() => { btn.textContent = original; btn.disabled = false; }, 1400);
      } catch (e) {
        // clipboard-API on chrome extension content scripts is usually fine
        // from a user gesture, but fall back to legacy execCommand just in
        // case (e.g. permissions-policy blocked on some origins).
        const ta = document.createElement('textarea');
        ta.value = lines;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        try { document.execCommand('copy'); } catch { /* give up */ }
        document.body.removeChild(ta);
        btn.textContent = 'Copied';
        setTimeout(() => paint(), 1400);
      }
    });

    section.querySelectorAll<HTMLInputElement>('.hp-toggle').forEach((cb) => {
      cb.addEventListener('change', async () => {
        const idx = Number(cb.dataset.index);
        const active = profiles.find((p) => p.id === activeRef.value);
        if (!active) return;
        active.headers[idx].enabled = cb.checked;
        await persist();
      });
    });

    // Auto-save on 'input' (live) rather than 'change' (blur) so the user
    // doesn't lose a row to a forgotten tab-out. No debounce needed since
    // chrome.storage.local.set is fire-and-forget; throughput is fine.
    // Blur handler removes rows that end up with both name and value
    // empty — keeps the list from accumulating abandoned blanks when the
    // user clicks + Header and changes their mind.
    const blurCleanup = (idx: number) => async () => {
      const active = profiles.find((p) => p.id === activeRef.value);
      if (!active) return;
      const h = active.headers[idx];
      if (!h) return;
      if (!h.name.trim() && !h.value.trim()) {
        active.headers.splice(idx, 1);
        await persist();
        paint();
      }
    };
    section.querySelectorAll<HTMLInputElement>('.hp-name-input').forEach((inp) => {
      const idx = Number(inp.dataset.index);
      inp.addEventListener('input', async () => {
        const active = profiles.find((p) => p.id === activeRef.value);
        if (!active) return;
        active.headers[idx].name = inp.value.trim();
        await persist();
      });
      inp.addEventListener('blur', blurCleanup(idx));
    });

    section.querySelectorAll<HTMLInputElement>('.hp-value-input').forEach((inp) => {
      const idx = Number(inp.dataset.index);
      inp.addEventListener('input', async () => {
        const active = profiles.find((p) => p.id === activeRef.value);
        if (!active) return;
        active.headers[idx].value = inp.value;
        await persist();
      });
      inp.addEventListener('blur', blurCleanup(idx));
    });

    section.querySelectorAll<HTMLButtonElement>('.hp-remove-row').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const idx = Number(btn.dataset.index);
        const active = profiles.find((p) => p.id === activeRef.value);
        if (!active) return;
        active.headers.splice(idx, 1);
        await persist();
        paint();
      });
    });

    // + Header button — inserts an empty enabled row at the end of the
    // list, persists immediately, re-paints, and focuses the new name
    // input. Matches the inline-add pattern the user asked for (no
    // separate staging inputs + Save).
    (section.querySelector('.hp-add-btn') as HTMLButtonElement)?.addEventListener('click', async () => {
      const active = profiles.find((p) => p.id === activeRef.value);
      if (!active) return;
      active.headers.push({ name: '', value: '', enabled: true });
      await persist();
      paint();
      // Focus the last name input after re-paint so the user can type
      // straight away. `section` lives in shadow DOM — plain `focus()`
      // works the same as in light DOM.
      const inputs = section.querySelectorAll<HTMLInputElement>('.hp-name-input');
      inputs[inputs.length - 1]?.focus();
    });

    // Edit All — modal bulk edit covering ALL profiles, not just active.
    // Format: `# Profile Name` line begins a profile, subsequent
    // `Name: Value` lines are its headers. Blank lines separate profiles.
    // Lines starting with `#` followed by URL: <url> set targetUrl.
    (section.querySelector('.hp-edit-all-btn') as HTMLButtonElement)?.addEventListener('click', () => {
      const serialized = profiles.map((p) => {
        const lines: string[] = [`# ${p.name}`];
        if (p.targetUrl) lines.push(`# URL: ${p.targetUrl}`);
        for (const h of p.headers) {
          const prefix = h.enabled === false ? '# ' : '';
          lines.push(`${prefix}${h.name}: ${h.value}`);
        }
        return lines.join('\n');
      }).join('\n\n');
      openCrewModal(
        'Edit all header profiles',
        `
        <div style="font-size:11px;color:#aaa;line-height:1.4;">
          One profile per block. <code># Name</code> line starts a profile.
          <code># URL: ...</code> sets targetUrl. Disabled headers prefix with <code>#</code>.
        </div>
        <textarea data-k="bulk" rows="20" style="font-family:ui-monospace,monospace;">${escape(serialized)}</textarea>
        <div class="crew-modal-error" style="font-size:11px;"></div>
        `,
        async (body) => {
          const text = (body.querySelector('[data-k="bulk"]') as HTMLTextAreaElement).value;
          const blocks = text.split(/\n\s*\n+/).map((b) => b.trim()).filter(Boolean);
          const next: HeaderProfile[] = [];
          for (const block of blocks) {
            const lines = block.split('\n').map((l) => l.trimEnd());
            if (lines.length === 0) continue;
            const first = lines[0].trim();
            if (!first.startsWith('#')) {
              throw new Error(`Profile block must start with "# Name", got: ${first.slice(0, 40)}`);
            }
            const name = first.slice(1).trim();
            const oldProfile = profiles.find((p) => p.name === name);
            const profile: HeaderProfile = {
              id: oldProfile?.id || crypto.randomUUID(),
              name,
              headers: [],
              targetUrl: oldProfile?.targetUrl,
            };
            for (const raw of lines.slice(1)) {
              const line = raw.trim();
              if (!line) continue;
              if (line.startsWith('# URL:') || line.startsWith('#URL:')) {
                profile.targetUrl = line.replace(/^#\s*URL:\s*/, '').trim();
                continue;
              }
              const disabled = line.startsWith('#');
              const body = disabled ? line.replace(/^#\s*/, '') : line;
              const idx = body.indexOf(':');
              if (idx === -1) continue;
              profile.headers.push({
                name: body.slice(0, idx).trim(),
                value: body.slice(idx + 1).trim(),
                enabled: !disabled,
              });
            }
            next.push(profile);
          }
          profiles.length = 0;
          profiles.push(...next);
          if (!profiles.find((p) => p.id === activeRef.value) && profiles[0]) {
            activeRef.value = profiles[0].id;
          }
          await persist();
          paint();
        },
        { saveLabel: 'Apply' },
      );
    });

    // Import / Export (ModHeader JSON format)
    const ioArea = section.querySelector('.hp-io-area') as HTMLDivElement | null;
    const ioText = section.querySelector('.hp-io-text') as HTMLTextAreaElement | null;
    const ioMsg = section.querySelector('.hp-io-msg') as HTMLSpanElement | null;
    (section.querySelector('.hp-io') as HTMLButtonElement)?.addEventListener('click', () => {
      if (!ioArea) return;
      ioArea.classList.toggle('hidden');
      if (!ioArea.classList.contains('hidden')) ioText?.focus();
    });
    (section.querySelector('.hp-do-import') as HTMLButtonElement)?.addEventListener('click', async () => {
      if (!ioText) return;
      try {
        const data = JSON.parse(ioText.value);
        const arr = Array.isArray(data) ? data : [data];
        const imported: HeaderProfile[] = arr.map((item: any) => ({
          id: crypto.randomUUID(),
          name: item.title || item.shortTitle || 'Imported',
          headers: (item.headers || []).map((h: any) => ({
            name: h.name || '',
            value: h.value ?? '',
            enabled: h.enabled !== false,
          })),
        }));
        profiles.push(...imported);
        if (imported.length > 0) activeRef.value = imported[0].id;
        await persist();
        if (ioMsg) { ioMsg.textContent = `Imported ${imported.length} profile(s)`; ioMsg.style.color = '#8c8'; }
        ioText.value = '';
        setTimeout(() => paint(), 800);
      } catch (err: any) {
        if (ioMsg) { ioMsg.textContent = `Parse error: ${err.message}`; ioMsg.style.color = '#f66'; }
      }
    });
    (section.querySelector('.hp-do-export') as HTMLButtonElement)?.addEventListener('click', () => {
      if (!ioText) return;
      const data = profiles.map((p) => ({
        title: p.name,
        shortTitle: p.name.slice(0, 2),
        version: 2,
        headers: p.headers.map((h) => ({
          name: h.name,
          value: h.value,
          enabled: h.enabled !== false,
          appendMode: false,
        })),
        respHeaders: [],
      }));
      ioText.value = JSON.stringify(data, null, 2);
      ioText.select();
      if (ioMsg) { ioMsg.textContent = 'Copy the JSON above'; ioMsg.style.color = '#8c8'; }
    });
  };

  paint();
}

// ============================================================================
// React Inspector — hover to see component name, props keys, hooks summary
// ============================================================================

let reactInspectorActive = false;

function toggleReactInspector(btn: HTMLButtonElement) {
  reactInspectorActive = !reactInspectorActive;
  btn.classList.toggle('active', reactInspectorActive);
  chrome.runtime.sendMessage({ type: 'toggle_react_inspector', active: reactInspectorActive });
}

function escape(s: string): string {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
