import * as elementSelector from '../lib/element-selector.js';
import { getElementInfo } from '../lib/element-selector.js';
import * as annotationDrawer from '../lib/annotation-drawer.js';
import * as errorCollector from '../lib/error-collector.js';
import { attachTooltips } from '../lib/tooltip.js';
import { TOKENS, ICONS } from '../lib/theme.js';
import { HEADERS_VIEW_CSS, renderHeadersView, openHeadersDrawer, closeHeadersDrawer } from '../lib/headers-ui.js';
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
  :host { all: initial; ${TOKENS} }
  .crew-modal-overlay {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.55);
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: 2147483647;
    font-family: var(--sans);
  }
  .crew-modal-overlay.hidden { display: none; }
  .crew-modal {
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: var(--r-l);
    box-shadow: 0 12px 40px rgba(0, 0, 0, 0.5);
    width: min(900px, 95vw);
    max-height: 90vh;
    display: flex;
    flex-direction: column;
    color: var(--text);
    font-size: var(--fs);
  }
  .crew-modal-header {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 12px 16px;
    border-bottom: 1px solid var(--border);
    font-size: var(--fs-l);
    font-weight: 600;
  }
  .crew-modal-header .crew-modal-close {
    margin-left: auto;
    background: transparent;
    border: none;
    color: var(--muted);
    font-size: 16px;
    cursor: pointer;
    padding: 0 4px;
  }
  .crew-modal-header .crew-modal-close:hover { color: var(--text); }
  .crew-modal-body {
    padding: 12px 16px;
    overflow-y: auto;
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: 10px;
    min-height: 0;
  }
  .crew-modal-body label {
    display: block;
    font-size: var(--fs-s);
    color: var(--muted);
    margin-bottom: 4px;
  }
  .crew-modal-body input[type="text"],
  .crew-modal-body input[type="number"],
  .crew-modal-body select,
  .crew-modal-body textarea {
    width: 100%;
    background: var(--surface);
    border: 1px solid var(--border);
    color: var(--text);
    padding: 7px 9px;
    border-radius: var(--r-s);
    font-size: var(--fs);
    font-family: var(--mono);
    outline: none;
    box-sizing: border-box;
  }
  .crew-modal-body input:focus,
  .crew-modal-body select:focus,
  .crew-modal-body textarea:focus { border-color: var(--accent); }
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
    padding: 12px 16px;
    border-top: 1px solid var(--border);
  }
  .crew-modal-footer button {
    padding: 6px 14px;
    border-radius: var(--r);
    border: 1px solid var(--border-strong);
    background: var(--surface-2);
    color: var(--text);
    font-size: var(--fs);
    font-family: inherit;
    cursor: pointer;
  }
  .crew-modal-footer button:hover { border-color: var(--accent-line); }
  .crew-modal-footer .crew-modal-save {
    background: var(--accent);
    border-color: var(--accent);
    color: #fff;
  }
  .crew-modal-footer .crew-modal-save:hover { background: var(--accent-hover); }
`;

const MODAL_MARKUP = `
  <div class="crew-modal-overlay hidden">
    <div class="crew-modal">
      <div class="crew-modal-header">
        <span class="crew-modal-title">Edit</span>
        <button class="crew-modal-close" type="button" title="關閉">✕</button>
      </div>
      <div class="crew-modal-body"></div>
      <div class="crew-modal-footer">
        <button class="crew-modal-cancel" type="button">取消</button>
        <button class="crew-modal-save" type="button">儲存</button>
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
  // Hosts share the max z-index, so DOM order decides; move the modal last
  // so it opens above the headers drawer.
  if (modalHost) document.documentElement.appendChild(modalHost);
  const modalOverlay = root.querySelector('.crew-modal-overlay') as HTMLDivElement;
  const modalTitle = root.querySelector('.crew-modal-title') as HTMLSpanElement;
  const modalBody = root.querySelector('.crew-modal-body') as HTMLDivElement;
  const modalSaveBtn = root.querySelector('.crew-modal-save') as HTMLButtonElement;
  modalTitle.textContent = title;
  modalBody.innerHTML = bodyHtml;
  modalSaveBtn.textContent = opts?.saveLabel ?? '儲存';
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
    closeHeadersDrawer();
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
    :host { all: initial; ${TOKENS} }
    .root {
      position: fixed;
      top: 20px;
      right: 20px;
      width: 420px;
      max-height: calc(100vh - 40px);
      font-family: var(--sans);
      font-size: var(--fs);
      color: var(--text);
      background: rgba(24, 24, 27, 0.97);
      border: 1px solid var(--border);
      border-radius: var(--r-l);
      box-shadow: 0 12px 40px rgba(0, 0, 0, 0.45);
      backdrop-filter: blur(12px);
      -webkit-backdrop-filter: blur(12px);
      user-select: none;
      display: flex;
      flex-direction: column;
      overflow: hidden;
    }
    button, select, textarea { font-family: inherit; }
    .hidden { display: none !important; }
    .spacer { flex: 1; }

    /* ---- Toolbar: line icons, drag handle ---- */
    .toolbar {
      display: flex;
      align-items: center;
      gap: 2px;
      padding: 8px;
      border-bottom: 1px solid var(--border);
      cursor: move;
      position: sticky;
      top: 0;
      z-index: 2;
      background: rgba(24, 24, 27, 0.97);
      flex: 0 0 auto;
    }
    .toolbar .tool {
      flex: 0 0 auto;
      width: 32px;
      height: 32px;
      display: grid;
      place-items: center;
      padding: 0;
      background: transparent;
      border: none;
      border-radius: var(--r);
      color: var(--muted);
      cursor: pointer;
      transition: background 0.12s, color 0.12s;
    }
    .toolbar .tool svg { width: 18px; height: 18px; }
    .toolbar .tool:hover { background: var(--surface-2); color: var(--text); }
    .toolbar .tool.active { background: var(--accent-soft); color: var(--accent-text); }
    .toolbar .toolbar-mock-indicator {
      margin-left: 6px;
      background: var(--warn-soft);
      border: none;
      color: var(--warn-text);
      font-size: var(--fs-s);
      padding: 3px 9px;
      border-radius: 999px;
      cursor: pointer;
      white-space: nowrap;
    }
    .toolbar .toolbar-mock-indicator:hover { filter: brightness(1.2); }
    /* 0 mocks: the badge is the "+ mock" entry point, so keep it quiet. */
    .toolbar .toolbar-mock-indicator.empty { background: transparent; color: var(--faint); }
    .toolbar .toolbar-mock-indicator.empty:hover { background: var(--surface-2); color: var(--text); filter: none; }

    /* ---- Mock list (opened from the toolbar badge) ---- */
    .mock-panel {
      display: none;
      padding: 8px 12px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--r);
      font-size: var(--fs-s);
      color: var(--muted);
    }
    .mock-panel.visible { display: block; }
    .mock-panel .mock-empty { color: var(--faint); text-align: center; padding: 4px; }
    .mock-panel .mock-entry {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 5px 0;
      border-bottom: 1px solid var(--border);
    }
    .mock-panel .mock-entry:last-of-type { border-bottom: none; }
    .mock-panel .mock-pattern { color: var(--warn-text); font-family: var(--mono); word-break: break-all; }
    .mock-panel .mock-entry-actions { display: flex; gap: 4px; flex: 0 0 auto; }
    .mock-panel .mock-bottom-row {
      margin-top: 6px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
    }
    .mock-panel button {
      background: var(--surface-2);
      border: 1px solid var(--border-strong);
      color: var(--text);
      padding: 3px 10px;
      border-radius: var(--r-s);
      cursor: pointer;
      font-size: var(--fs-s);
    }
    .mock-panel button:hover { border-color: var(--accent-line); }
    .mock-panel .mock-clear-btn { color: var(--danger); }

    /* Generic modal overlay — used by mock edit + header bulk edit. */
    /* Modal CSS moved to MODAL_STYLES (see top of file) — modal is hosted
       outside this panel's shadow on document.documentElement so its
       fixed positioning escapes the backdrop-filter containing block. */
    .settings-section {
      padding: 8px 12px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--r);
    }
    .role-input {
      width: 100%;
      background: var(--surface);
      border: 1px solid var(--border);
      color: var(--text);
      padding: 6px 8px;
      border-radius: var(--r-s);
      font-size: var(--fs);
      outline: none;
      box-sizing: border-box;
    }
    .role-input:focus { border-color: var(--accent); }

    /* First-run intro banner — single-line tip surfaced once per
       extension install, dismissed via the ✕ on click or implicitly when
       the user touches any of the toolbar tools. */
    .companion-intro {
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 8px 12px;
      background: var(--accent-soft);
      border: 1px solid var(--accent-line);
      border-radius: var(--r);
      font-size: var(--fs-s);
      line-height: 1.5;
      color: #dbeafe;
    }
    .companion-intro .intro-icon { font-size: var(--fs-l); flex-shrink: 0; }
    .companion-intro .intro-body { flex: 1; }
    .companion-intro .intro-body strong { color: #fff; }
    .companion-intro .intro-dismiss {
      background: transparent;
      border: none;
      color: var(--muted);
      cursor: pointer;
      padding: 0 2px;
      font-size: var(--fs);
      line-height: 1;
      flex-shrink: 0;
    }
    .companion-intro .intro-dismiss:hover { color: #fff; }

    .body {
      padding: 12px;
      display: flex;
      flex-direction: column;
      gap: 10px;
      overflow-y: auto;
      flex: 1;
    }
    ${HEADERS_VIEW_CSS}

    /* ---- Selected element chip ---- */
    .selected-preview {
      display: none;
      align-items: center;
      gap: 8px;
      font-size: var(--fs-s);
      font-family: var(--mono);
      color: #bfdbfe;
      background: var(--accent-soft);
      border: 1px solid var(--accent-line);
      padding: 6px 8px 6px 10px;
      border-radius: var(--r);
    }
    .selected-preview.visible { display: flex; }
    .selected-preview .sp-text { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .selected-preview .sp-clear {
      flex: 0 0 auto;
      background: transparent;
      border: none;
      color: inherit;
      opacity: 0.7;
      cursor: pointer;
      font-size: var(--fs-l);
      line-height: 1;
      padding: 0 2px;
    }
    .selected-preview .sp-clear:hover { opacity: 1; color: #fff; }

    /* ---- Composer: question + who it goes to + send ---- */
    .composer {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--r-l);
      padding: 8px;
    }
    .composer:focus-within { border-color: var(--accent); }
    .composer textarea {
      display: block;
      width: 100%;
      min-height: 64px;
      max-height: 200px;
      resize: vertical;
      padding: 4px;
      border: none;
      background: transparent;
      color: var(--text);
      font-size: var(--fs-l);
      line-height: 1.5;
      user-select: text;
      outline: none;
      box-sizing: border-box;
    }
    .composer textarea::placeholder { color: var(--faint); }
    .composer-foot { display: flex; align-items: center; gap: 8px; margin-top: 4px; }
    .role-select-row {
      display: flex;
      align-items: center;
      gap: 4px;
      min-width: 0;
      background: var(--surface-2);
      border-radius: 999px;
      padding: 2px 4px 2px 10px;
      font-size: var(--fs-s);
      color: var(--muted);
    }
    .role-select-row.hidden { display: none; }
    .role-select {
      min-width: 0;
      max-width: 180px;
      background: transparent;
      border: none;
      color: var(--text);
      font-size: var(--fs-s);
      padding: 3px 2px;
      cursor: pointer;
      outline: none;
    }
    .role-select option { background: var(--bg); color: var(--text); }
    .send-hint { font-size: var(--fs-s); color: var(--faint); white-space: nowrap; }
    .send-btn {
      flex: 0 0 auto;
      width: 32px;
      height: 32px;
      display: grid;
      place-items: center;
      padding: 0;
      border: none;
      border-radius: var(--r);
      background: var(--accent);
      color: #fff;
      cursor: pointer;
    }
    .send-btn svg { width: 16px; height: 16px; }
    .send-btn:hover { background: var(--accent-hover); }
    .send-btn:disabled { background: var(--surface-2); color: var(--faint); cursor: not-allowed; }
    .status { font-size: var(--fs-s); color: var(--muted); padding: 0 4px; min-height: 0; }
    .status:empty { display: none; }

    /* ---- Collapsible rows at the bottom: Page RPCs, API requests ---- */
    .section-head {
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 9px 2px;
      border-top: 1px solid var(--border);
      color: var(--muted);
      cursor: pointer;
      user-select: none;
    }
    .section-head:hover { color: var(--text); }
    .section-head svg { width: 14px; height: 14px; transition: transform 0.15s; transform: rotate(90deg); }
    .collapsed > .section-head svg { transform: none; }
    .section-head .count {
      background: var(--surface-2);
      color: var(--muted);
      border-radius: 999px;
      padding: 1px 8px;
      font-size: var(--fs-s);
    }
    .rpc-section { display: none; }
    .rpc-section.visible { display: block; }
    .rpc-section.collapsed .rpc-list,
    .capture-section.collapsed .capture-list { display: none; }
    .rpc-list { display: flex; flex-direction: column; gap: 4px; padding: 0 2px 8px 22px; }
    .rpc-item .rpc-name { font-family: var(--mono); font-size: var(--fs-s); color: var(--accent-text); }
    .rpc-item .rpc-desc { font-size: var(--fs-s); color: var(--muted); margin-top: 2px; line-height: 1.4; }
    .rpc-item .rpc-sensitive { display: inline-block; margin-left: 6px; color: var(--danger); font-size: var(--fs-s); }
    .capture-list {
      display: flex;
      flex-direction: column;
      gap: 2px;
      padding: 0 2px 8px 22px;
      max-height: 220px;
      overflow-y: auto;
    }
    .capture-item { display: flex; gap: 8px; align-items: center; padding: 3px 0; font-family: var(--mono); font-size: var(--fs-s); }
    .capture-method { font-weight: 600; min-width: 40px; color: var(--accent-text); }
    .capture-method.m-POST { color: #86efac; }
    .capture-method.m-PUT, .capture-method.m-PATCH { color: var(--warn-text); }
    .capture-method.m-DELETE { color: var(--danger); }
    .capture-url { color: var(--muted); flex: 1 1 auto; min-width: 0; text-overflow: ellipsis; overflow: hidden; white-space: nowrap; }
    .capture-status { font-weight: 600; flex: 0 0 auto; }
    .capture-status.s-2xx { color: var(--ok); }
    .capture-status.s-3xx { color: var(--warn-text); }
    .capture-status.s-4xx, .capture-status.s-5xx, .capture-status.s-0 { color: var(--danger); }
    .capture-note { color: var(--faint); font-size: var(--fs-s); padding-top: 4px; font-family: var(--sans); }
  `;
  panelShadow.appendChild(style);

  const root = document.createElement('div');
  root.className = 'root';
  root.innerHTML = `
    <div class="toolbar">
      <button class="tool btn-select" data-action="select"
        data-tt-title="選元素" data-tt-body="點頁面上的元素，連同它的原始碼位置一起送給 agent。">${ICONS.select}</button>
      <button class="tool btn-draw" data-action="draw"
        data-tt-title="畫框標註" data-tt-body="在頁面上拖框圈出要改的地方，可以圈好幾個。">${ICONS.draw}</button>
      <button class="tool btn-headers" data-action="headers"
        data-tt-title="Request Headers" data-tt-body="顯示或隱藏目前帶的 header。">${ICONS.globe}</button>
      <button class="tool btn-react" data-action="react-inspect"
        data-tt-title="React 檢查" data-tt-body="滑過元素看元件名稱、props 和 hooks。">${ICONS.react}</button>
      <button class="toolbar-mock-indicator hidden"></button>
      <div class="spacer"></div>
      <button class="tool close" data-action="close"
        data-tt-title="關閉面板"
        data-tt-body="按瀏覽器上的 Koolo Deck 圖示可以再打開。">${ICONS.close}</button>
    </div>
    <div class="body">
      <!-- First-run intro banner. Auto-shown only when chrome.storage.local
           has no companionTourSeen flag; the wiring code below toggles
           the .hidden class on mount + sets the flag on dismiss. -->
      <div class="companion-intro hidden">
        <span class="intro-icon">👋</span>
        <span class="intro-body">滑鼠移到上方圖示可以看用法。用<strong>畫框</strong>圈出幾個地方、寫描述、按送出，agent 會自己找到原始碼位置來改。</span>
        <button type="button" class="intro-dismiss" data-action="intro-dismiss" title="知道了">✕</button>
      </div>
      <!-- Current request headers: active profile + its enabled headers,
           painted by renderHeadersView. 🌐 hides/shows it; ✎ opens the
           editor drawer. -->
      <div class="headers-view"></div>
      <div class="mock-panel"></div>
      <div class="selected-preview"></div>
      <!-- Composer: question, who it goes to, send. The role dropdown
           populates with live roles from the hub; the empty value falls
           back to whichever terminal Crew Deck has focused. -->
      <div class="composer">
        <textarea placeholder="問這頁或選取的元素…"></textarea>
        <div class="composer-foot">
          <label class="role-select-row" title="要送給哪個角色">送給
            <select class="role-select">
              <option value="">目前聚焦的終端</option>
            </select>
          </label>
          <span class="spacer"></span>
          <span class="send-hint"></span>
          <button class="send-btn" data-action="send" title="送出">${ICONS.send}</button>
        </div>
      </div>
      <div class="status"></div>
      <div class="sections">
        <!-- Page RPCs: self-hides when the host page has no window.__crewRpc,
             otherwise a collapsible list of exposed function names + their
             _schema metadata (description, sensitive flag). -->
        <div class="rpc-section collapsed">
          <div class="rpc-header section-head">${ICONS.chevron}<span>Page RPCs</span><span class="rpc-count count"></span></div>
          <div class="rpc-list"></div>
        </div>
        <!-- Live API capture. Counter + last-10 request log (method, URL, status).
             Seeded from errorCollector.getApiRequests() on open, then updated via
             a subscribe() listener — no polling. Starts collapsed. -->
        <div class="capture-section collapsed">
          <div class="capture-header section-head">${ICONS.chevron}<span>API 請求</span><span class="capture-count count">0</span></div>
          <div class="capture-list"></div>
        </div>
      </div>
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
  let rpcCollapsed = true;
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
    rpcCount.textContent = String(rpcs.length);
    rpcList.innerHTML = rpcs.map((r) => `
      <div class="rpc-item">
        <span class="rpc-name">${escRpc(r.name)}()</span>${r.sensitive ? `<span class="rpc-sensitive">⚠ 敏感</span>` : ''}
        <div class="rpc-desc">${escRpc(r.description || '（沒有說明）')}</div>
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
    captureCount.textContent = String(captureTotal);
    captureHeader.title = `共 ${captureTotal} 筆，展開後列出最近 10 筆`;
  };
  const renderCaptureList = () => {
    captureList.innerHTML = captureRecent.map((r) => `
      <div class="capture-item">
        <span class="capture-method m-${escRpc(String(r.method || '').toUpperCase())}">${escRpc(r.method || '')}</span>
        <span class="capture-url" title="${escRpc(r.url || '')}">${escRpc(truncUrl(r.url || ''))}</span>
        <span class="capture-status ${statusClass(r.status ?? 0)}">${escRpc(String(r.status ?? 0))}</span>
      </div>
    `).join('') + `<div class="capture-note">${captureTotal === 0 ? '還沒有請求' : `列出最近 ${captureRecent.length} 筆（共 ${captureTotal} 筆）`}</div>`;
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
    const opts = ['<option value="">目前聚焦的終端</option>'];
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
    s.style.color = isError ? 'var(--danger)' : 'var(--muted)';
  };

  // ⌘/Ctrl+Enter sends from the composer; plain Enter stays a newline.
  const isMac = /Mac/.test(navigator.platform);
  (root.querySelector('.send-hint') as HTMLSpanElement).textContent = `${isMac ? '⌘' : 'Ctrl'}↵ 送出`;
  (root.querySelector('.composer textarea') as HTMLTextAreaElement).addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !e.isComposing) {
      e.preventDefault();
      (root.querySelector('.send-btn') as HTMLButtonElement).click();
    }
  });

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

      case 'headers': {
        const view = root.querySelector('.headers-view') as HTMLDivElement;
        const hidden = view.classList.toggle('hidden');
        btn.classList.toggle('active', !hidden);
        chrome.storage.local.set({ headersViewHidden: hidden }).catch(() => {});
        return;
      }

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
          setStatus('先輸入問題、選取元素或畫框。', true);
          return;
        }
        btn.disabled = true;
        setStatus('送出中…');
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
            setStatus(`已送給 ${selectedRole || '目前聚焦的終端'} ✓`);
            ta.value = '';
            panelSetElement(null);
            // Drawer auto-clears on send so the next session starts fresh.
            annotationDrawer.clearDrawings();
            annotationDrawer.stop();
            const drawBtn = root.querySelector('button[data-action="draw"]') as HTMLButtonElement | null;
            drawBtn?.classList.remove('active');
          } else {
            setStatus(resp.error || '送出失敗', true);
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

  // ---- Current headers card ----
  // Shown on open so the active profile and its enabled headers are visible
  // without a click; 🌐 hides/shows it (remembered). Editing happens in the
  // drawer (lib/headers-ui.ts). The storage listener repaints the card for
  // changes made in the drawer, another tab, or the SW's file restore.
  const headersView = root.querySelector('.headers-view') as HTMLDivElement;
  const headersBtn = root.querySelector('button[data-action="headers"]') as HTMLButtonElement;
  const repaintHeadersView = () =>
    renderHeadersView(headersView, () => { void openHeadersDrawer(panelRoot, openCrewModal); });
  repaintHeadersView();
  chrome.storage.local.get('headersViewHidden').then(({ headersViewHidden }) => {
    headersView.classList.toggle('hidden', !!headersViewHidden);
    headersBtn.classList.toggle('active', !headersViewHidden);
  }).catch(() => {});
  panelOnStorageChanged = (changes, area) => {
    if (area !== 'local') return;
    if (changes.headerProfiles || changes.activeHeaderProfile) repaintHeadersView();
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
    mockIndicator.textContent = count > 0 ? `${count} 個 mock` : '＋ mock';
    mockIndicator.title = count > 0 ? `${count} 個 API mock 生效中，點一下管理` : '沒有生效中的 mock，點一下新增';
    // Update panel if visible
    if (mockPanel.classList.contains('visible')) renderMockPanel(active);
  };

  const renderMockPanel = (mocks: any[]) => {
    if (mocks.length === 0) {
      mockPanel.innerHTML = `<div class="mock-empty">沒有生效中的 mock</div>
        <div class="mock-bottom-row"><button class="mock-add-btn">＋ 新增 mock</button></div>`;
      bindMockAddBtn();
      return;
    }
    const rows = mocks.map((m: any) => {
      const label = m.pattern || m.regex || '(custom)';
      const ttl = m.expiresAt ? `（${new Date(m.expiresAt).toLocaleTimeString()} 到期）` : '';
      return `<div class="mock-entry">
        <span class="mock-pattern">${escape(label)}${ttl}</span>
        <span class="mock-entry-actions">
          <button class="mock-edit-btn" data-mock-id="${m.id}" title="編輯">✎</button>
          <button class="mock-clear-btn" data-mock-id="${m.id}" title="移除">✕</button>
        </span>
      </div>`;
    }).join('');
    mockPanel.innerHTML = rows + `<div class="mock-bottom-row"><button class="mock-add-btn">＋ 新增 mock</button><button class="mock-clear-btn" data-mock-id="">全部清除</button></div>`;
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
      target ? '編輯 mock' : '新增 mock',
      `
      <div class="field-row">
        <div>
          <label>Pattern（URL 包含的字串）</label>
          <input type="text" data-k="pattern" value="${escape(target?.pattern || '')}" />
        </div>
        <div>
          <label>Regex（擇一填寫）</label>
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
          <label>有效時間（分鐘，空白＝不過期）</label>
          <input type="number" data-k="ttlMinutes" value="${ttlMin}" min="1" />
        </div>
      </div>
      <div>
        <label>說明</label>
        <input type="text" data-k="description" value="${escape(target?.description || '')}" />
      </div>
      <div>
        <label>Response body（字串或 JSON）</label>
        <textarea data-k="response" rows="10">${escape(respJson)}</textarea>
      </div>
      <div class="crew-modal-error" style="font-size:12px;"></div>
      `,
      async (body) => {
        const get = (k: string) => (body.querySelector(`[data-k="${k}"]`) as HTMLInputElement | HTMLTextAreaElement)?.value || '';
        const respRaw = get('response');
        let respValue: any = respRaw;
        const ct = get('contentType').toLowerCase();
        if (ct.includes('json')) {
          try { respValue = JSON.parse(respRaw); }
          catch { throw new Error('Response body 不是合法的 JSON（content-type: ' + ct + '）'); }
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
