// Crew right-side panel controller — tab switching, width resize,
// collapse toggle, persistence, keyboard shortcut, responsive auto-collapse.
//
// This file owns ONLY the shell. Each tab's content is rendered by its
// feature module (tasks.ts / msglog.ts) into a fixed pane id
// under #crew-content.

import { markWorkbenchMessagesRead } from './terminal-badges';
import { refreshWorkbenchGeometry, unparkNativeTerms, hasOtherInputFocus } from './terminal';

export type CrewTab = 'consensus' | 'tasks' | 'convos' | 'live';

const STATE_KEY = 'crewPanelState';
const DEFAULT_WIDTH = 340;
const MIN_WIDTH = 220;
const MAX_WIDTH = 640;

export type CrewLayout = 'horizontal' | 'vertical';

interface CrewState {
  width: number;
  collapsed: boolean;
  activeTab: CrewTab;
  layout: CrewLayout;
}

let state: CrewState = {
  width: DEFAULT_WIDTH,
  collapsed: true,
  activeTab: 'convos',
  layout: 'horizontal',
};

let panelEl: HTMLElement | null = null;

function loadState(): CrewState {
  try {
    const raw = localStorage.getItem(STATE_KEY);
    if (!raw) return { ...state };
    const parsed = JSON.parse(raw) as Partial<CrewState>;
    return {
      width: clampWidth(parsed.width ?? DEFAULT_WIDTH),
      collapsed: true,
      activeTab: 'convos',
      layout: (parsed.layout as CrewLayout) || 'horizontal',
    };
  } catch {
    return { ...state };
  }
}

function saveState(): void {
  try { localStorage.setItem(STATE_KEY, JSON.stringify(state)); } catch { /* quota */ }
}

function clampWidth(w: number): number {
  return Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, w));
}

function applyWidth(): void {
  if (!panelEl) return;
  panelEl.style.setProperty('--crew-panel-width', `${state.width}px`);
}

function applyCollapsed(restoreFocus = false): void {
  document.body.classList.toggle('crew-collapsed', state.collapsed);
  document.body.classList.toggle('crew-forced-open', !state.collapsed);
  const btn = document.getElementById('btn-crew-collapse');
  if (btn) btn.textContent = '×';
  document.getElementById('btn-crew-restore')?.setAttribute('aria-expanded', String(!state.collapsed));
  if (!state.collapsed && state.activeTab === 'convos') markWorkbenchMessagesRead();
  if (state.collapsed && !document.getElementById('terminal-view')?.classList.contains('hidden')) unparkNativeTerms(false);
  refreshWorkbenchGeometry(state.collapsed && restoreFocus);
}

function applyLayout(): void {
  document.body.classList.toggle('crew-layout-vertical', state.layout === 'vertical');
  const btn = document.getElementById('btn-crew-layout');
  if (btn) btn.title = state.layout === 'horizontal' ? 'Switch to bottom layout' : 'Switch to side layout';
  if (btn) btn.innerHTML = '&#x21CC;';
}

export function toggleCrewLayout(): void {
  state.layout = state.layout === 'horizontal' ? 'vertical' : 'horizontal';
  applyLayout();
  saveState();
}

function applyActiveTab(): void {
  document.querySelectorAll<HTMLElement>('.crew-tab').forEach((el) => {
    el.classList.toggle('active', el.dataset.tab === state.activeTab);
  });
  for (const tab of ['consensus', 'tasks', 'convos', 'live'] as CrewTab[]) {
    const pane = document.getElementById(`crew-${tab}-pane`);
    if (pane) pane.classList.toggle('hidden', tab !== state.activeTab);
  }
  if (!state.collapsed && state.activeTab === 'convos') markWorkbenchMessagesRead();
  // Broadcast so feature modules can lazy-load or refresh on activation.
  window.dispatchEvent(new CustomEvent('crew-tab-change', { detail: { tab: state.activeTab } }));
}

export function setCrewTab(tab: CrewTab): void {
  state.activeTab = tab;
  applyActiveTab();
  saveState();
}

export function toggleCrewCollapsed(restoreFocus = false): void {
  state.collapsed = !state.collapsed;
  applyCollapsed(restoreFocus);
  saveState();
}

// Drag-to-resize: register mousedown on #crew-resizer, then capture
// mousemove / mouseup on window. The window mouse coords let the resizer
// work even when the cursor slips off the 4px strip during drag.
function initResizer(): void {
  const resizer = document.getElementById('crew-resizer');
  if (!resizer || !panelEl) return;
  resizer.addEventListener('mousedown', (e: MouseEvent) => {
    if (state.collapsed) return;
    e.preventDefault();
    document.body.classList.add('crew-resizing');
    const vertical = state.layout === 'vertical';
    const startPos = vertical ? e.clientY : e.clientX;
    const startWidth = state.width;
    const onMove = (ev: MouseEvent) => {
      const currentPos = vertical ? ev.clientY : ev.clientX;
      const delta = vertical ? (startPos - currentPos) : (startPos - currentPos);
      state.width = clampWidth(startWidth + delta);
      applyWidth();
    };
    const onUp = () => {
      document.body.classList.remove('crew-resizing');
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      saveState();
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  });
}

export function initCrewPanel(): void {
  panelEl = document.getElementById('crew-panel');
  if (!panelEl) {
    console.warn('[crew] #crew-panel not found');
    return;
  }
  state = loadState();
  applyWidth();
  applyCollapsed();

  // Incoming topics update their badge without opening the drawer over the terminal.

  applyActiveTab();

  document.querySelectorAll<HTMLElement>('.crew-tab').forEach((el) => {
    el.addEventListener('click', () => {
      const tab = el.dataset.tab as CrewTab | undefined;
      if (!tab) return;
      // Clicking an already-active tab while collapsed should expand,
      // not just re-assert the tab.
      if (state.collapsed) {
        state.collapsed = false;
        applyCollapsed();
      }
      setCrewTab(tab);
    });
  });

  // A pointer click moves focus to the button before its click handler runs.
  // Snapshot the previous input focus before that happens.
  function bindDrawerButton(button: HTMLElement | null, toggle: (restoreFocus: boolean) => void) {
    if (!button) return;
    let otherInputBeforePointer = false;
    button.addEventListener('pointerdown', () => { otherInputBeforePointer = hasOtherInputFocus(); });
    button.addEventListener('click', (event) => {
      const otherInput = event.detail > 0 ? otherInputBeforePointer : hasOtherInputFocus();
      otherInputBeforePointer = false;
      toggle(!otherInput);
    });
  }
  bindDrawerButton(document.getElementById('btn-crew-collapse'), toggleCrewCollapsed);

  // Restore button lives in the top bar; only visible while collapsed.
  const restoreBtn = document.getElementById('btn-crew-restore');
  const toggleMessages = (restoreFocus: boolean) => {
    if (!state.collapsed) { toggleCrewCollapsed(restoreFocus); return; }
    state.activeTab = 'convos';
    toggleCrewCollapsed();
    applyActiveTab();
  };
  bindDrawerButton(restoreBtn, toggleMessages);
  window.addEventListener('keydown', (event) => {
    if (document.getElementById('terminal-view')?.classList.contains('hidden')) return;
    if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.code === 'Backslash') {
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) toggleMessages(!hasOtherInputFocus());
    }
  }, true);
  const closeOnMobile = () => {
    if (window.matchMedia('(max-width: 700px)').matches && !state.collapsed) {
      state.collapsed = true;
      applyCollapsed();
      saveState();
    }
  };
  window.addEventListener('workbench-terminal-selected', closeOnMobile);
  window.addEventListener('workbench-grid-selected', closeOnMobile);
  document.getElementById('btn-workbench-overview')?.addEventListener('click', closeOnMobile);
  const terminalView = document.getElementById('terminal-view');
  if (terminalView) new MutationObserver(() => {
    if (terminalView.classList.contains('hidden')) closeOnMobile();
  }).observe(terminalView, { attributes: true, attributeFilter: ['class'] });

  const layoutBtn = document.getElementById('btn-crew-layout');
  layoutBtn?.addEventListener('click', toggleCrewLayout);
  applyLayout();

  initResizer();

}

// Feature modules can read this to decide whether to render lazily.
export function getActiveTab(): CrewTab {
  return state.activeTab;
}
