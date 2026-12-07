import '@xterm/xterm/css/xterm.css';
import {
  createTerminal, switchTerminal, terminals, setTermCallbacks,
  applyTermLayout, applyTermGridLayout, focusGridTerminal,
  initTerminalUI, termLayoutMode, activeTermId,
  restoreTerminalState,
  toggleGridZoom,
  openFindBar, isTerminalFocused, focusRoleTerminal,
  adjustTerminalFontSize,
} from './terminal.js';
import { subscribe as subscribeWs } from './stores/ws.js';
import { initGridToolbar, restoreGridSpec } from './terminal-grid.js';
import { teamGroups, teamForRole } from './teams.js';
import { handleTermData } from './bridge.js';
import { handleMcpRequest } from './mcp.js';
import { initLiteMode, setMode } from './lite.js';
import { setProjectRoot } from './project-root.js';
import CmdkPalette from './islands/cmdk/Palette.svelte';
import { togglePalette as toggleCmdkPalette } from './islands/cmdk/store';
import { showQuickCommand } from './quick-command';
import { initSettings } from './settings.js';
import { initRoles, openRolesView } from './roles.js';
import { initTeamDocs } from './team-docs.js';
import { ensureClaudeIntegrationsInstalled } from './helper-bootstrap.js';
import { migrateRoleMemoryMirror } from './islands/settings/store.js';
import MsglogPanel from './islands/msglog/MsglogPanel.svelte';
import PlansPanel from './islands/plans/PlansPanel.svelte';
import ConsensusPane from './islands/consensus/ConsensusPane.svelte';
import { pendingCount } from './islands/consensus/store';
import { theme, applyThemeToDom } from './stores/theme.js';
import { initCrewPanel } from './crew.js';
import { initDiagnostics } from './diagnostics.js';
import { initNewPlanModal } from './new-plan.js';
import { initDigest } from './digest.js';
import { initPresenceHeartbeat } from './presence.js';
import { initTasks } from './tasks.js';
import Workbench from './islands/terminal/Workbench.svelte';
import { mount } from 'svelte';
import SettingsPanel from './islands/settings/SettingsPanel.svelte';
import MyPagesSidebar from './islands/my-pages/MyPagesSidebar.svelte';
import MyPageView from './islands/my-pages/MyPageView.svelte';
import LiveVoice from './islands/live-voice/LiveVoice.svelte';
import { interruptAi } from './islands/live-voice/live-voice.js';
import FindBar from './islands/terminal/FindBar.svelte';
import AgentSidebar from './islands/terminal/AgentSidebar.svelte';
import TaskCard from './islands/task-card/TaskCard.svelte';
import CardModal from './islands/card-modal/CardModal.svelte';
import PresetFab from './islands/preset-fab/PresetFab.svelte';
import RunningAgents from './islands/running-agents/RunningAgents.svelte';
import { initMemoryViewer } from './memory-viewer.js';
import { initWelcome } from './welcome.js';
import { initI18nDom } from './i18n-apply.js';

// Wire terminal callbacks (breaks circular deps). The per-terminal
// Launch button (top-right of each pane) has replaced the global start
// overlay — no overlay plumbing needed here.
setTermCallbacks({
  onTermData: (_inst, data) => handleTermData(_inst, data),
  onMcpRequest: handleMcpRequest,
});

// ========== Init ==========
initI18nDom();
// Try to restore saved terminals from previous session. If none, create one default.
let firstTerm: any = null;
restoreGridSpec();
initGridToolbar();
restoreTerminalState().then((restored) => {
  if (!restored) firstTerm = createTerminal();
  else firstTerm = terminals.values().next().value;
  if (firstTerm) switchTerminal(firstTerm.id);
  // If the previous session had any terminals checked into the tile grid,
  // re-enter grid mode so the tile view is restored.
  const anyInGrid = Array.from(terminals.values()).some((t) => t.inGrid);
  if (anyInGrid) applyTermLayout('grid');
});

// btnAddTerminal / btnTermLayout moved to agent sidebar footer (handled in terminal.ts)

chrome.storage.local.get(['termLayoutMode', 'panelMode', 'terminalCmd', 'projectRoot'], (result) => {
  // Tile-mode restoration happens inside the restoreTerminalState promise
  // above (so inGrid flags are already populated). Here we only handle
  // the 'tab' default; the grid case re-applies itself after restore.
  if (result.termLayoutMode && result.termLayoutMode !== 'grid') applyTermLayout(result.termLayoutMode);
  if (result.panelMode === 'lite') setMode('lite');
  // `#settings-terminal-cmd` and `#settings-project-root` are rendered
  // by the Svelte Settings island (post-s8). This callback fires async
  // on chrome.storage.local.get, which may race the SettingsPanel
  // mount — on cold boots the element isn't in the DOM yet. The
  // Settings island reads these same keys from chrome.storage.local at
  // onMount, so skipping the DOM write here is safe: the island
  // self-hydrates whichever way.
  const cmdInput = document.getElementById('settings-terminal-cmd') as HTMLInputElement | null;
  if (result.terminalCmd && cmdInput) cmdInput.value = result.terminalCmd;
  if (result.projectRoot) {
    const rootInput = document.getElementById('settings-project-root') as HTMLInputElement | null;
    if (rootInput) rootInput.value = result.projectRoot;
    setProjectRoot(result.projectRoot);
  }
});

// Settings — Svelte island (feat/renderer-svelte, s8). Mount first so
// the rendered Back button exists when initSettings() wires it.
{
  const target = document.getElementById('settings-mount');
  if (target) {
    try { mount(SettingsPanel, { target }); }
    catch (e) { console.error('[sidepanel] SettingsPanel mount failed:', e); }
  }
  initSettings();  // wires external trigger + back-button after mount renders them
}
initDiagnostics();
// Find-in-scrollback bar — Svelte island leaf (feat/renderer-svelte,
// s10-prep). Mount is re-parented into the active terminal's host
// div by openFindBar() in the terminal island's store. See
// docs/svelte-migration/terminal-addendum.md for the full s10 shape.
{
  const target = document.getElementById('term-find-bar-mount');
  if (target) {
    try { mount(FindBar, { target }); }
    catch (e) { console.error('[sidepanel] FindBar mount failed:', e); }
  }
}
// Agent sidebar — Svelte island (feat/renderer-svelte, s10 phase 2).
// Mounts INTO #agent-list (vs wrapping with a mount div) so the external
// flex chain #agent-sidebar → #agent-list → overflow-y:auto stays
// intact; see crew-dev's a63223e postmortem on why a wrapper div
// collapses scroll in this parent layout.
{
  const target = document.getElementById('agent-list');
  if (target) {
    try { mount(AgentSidebar, { target }); }
    catch (e) { console.error('[sidepanel] AgentSidebar mount failed:', e); }
  }
}
// Plans — Svelte island (feat/renderer-svelte, s9). Mounted BEFORE
// initNewPlanModal so the rendered #btn-plans-new exists when that
// init line wires its click handler via addEventListener.
{
  const target = document.getElementById('plans-mount');
  if (target) {
    try { mount(PlansPanel, { target }); }
    catch (e) { console.error('[sidepanel] PlansPanel mount failed:', e); }
  }
}
{
  const target = document.getElementById('consensus-mount');
  if (target) {
    try { mount(ConsensusPane, { target }); }
    catch (e) { console.error('[sidepanel] ConsensusPane mount failed:', e); }
  }
}
pendingCount.subscribe((count) => {
  const badge = document.getElementById('crew-tab-consensus-count');
  if (!badge) return;
  badge.textContent = String(count);
  badge.hidden = count === 0;
});
initNewPlanModal();
initDigest();
initTasks();

// Refit + repaint every *visible* terminal. Hidden terminals (display:none
// in single-view mode) have a zero box; fitting them would write garbage
// cols/rows, so skip anything that isn't laid out.
function repaintAllTerminals(): void {
  for (const inst of terminals.values()) {
    const el = inst.termEl;
    if (el) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
    }
    try { inst.fitAddon?.fit(); } catch (e) { console.warn('[repaint] fit failed:', e); }
    try { const t = inst.term; if (t) t.refresh(0, t.rows - 1); } catch (e) { console.warn('[repaint] refresh failed:', e); }
  }
}

// Rust emits this on display-scale changes (macOS moving the window between
// HiDPI and non-HiDPI displays), which don't always surface as DOM `resize`.
(window as any).crewDeckAPI?.onWindowRepaint?.(() => {
  repaintAllTerminals();
});

// External focus endpoint (main's HTTP server on :18382) → jump to a role's
// terminal. Powers voice/Hammerspoon routing into a specific agent window.
(window as any).crewDeckAPI?.onFocusRole?.((payload: { role: string; message?: string }) => {
  focusRoleTerminal(payload?.role, payload?.message);
});
const workbenchTarget = document.getElementById('workbench-mount');
if (workbenchTarget) mount(Workbench, { target: workbenchTarget });
document.getElementById('btn-workbench-search')?.addEventListener('click', showQuickCommand);
document.getElementById('btn-workbench-roles')?.addEventListener('click', () => openRolesView('main'));
document.getElementById('btn-workbench-settings')?.addEventListener('click', () => document.getElementById('btn-settings')?.click());
document.getElementById('btn-workbench-new')?.addEventListener('click', () => document.getElementById('btn-new-agent')?.click());

const btnAnnotate = document.getElementById('btn-annotate');
btnAnnotate?.addEventListener('click', async () => {
  try {
    const { getActiveTerminal } = await import('./terminal.js');
    const { getLocale } = await import('./i18n/locale.js');
    const active = getActiveTerminal();
    const focusedRole = active?.role || '';
    const locale = getLocale();
    const r = await (window as any).crewDeckAPI?.annotateToggle?.(focusedRole, locale);
    if (r && r.needsPermission) {
      const s = (await import('./i18n/strings.js')).t();
      alert(`${s.annotate.permissionTitle}\n\n${s.annotate.permissionMsg}`);
      return;
    }
    if (r && r.active) btnAnnotate.classList.add('active');
    else btnAnnotate.classList.remove('active');
  } catch (e) { console.warn('[annotate] toggle threw:', e); }
});
(window as any).crewDeckAPI?.onAnnotateDeactivated?.(() => {
  btnAnnotate?.classList.remove('active');
  document.getElementById('btn-annotate-monitor')?.classList.add('hidden');
});
(window as any).crewDeckAPI?.onAnnotateMonitoring?.(() => {
  document.getElementById('btn-annotate-monitor')?.classList.remove('hidden');
});
document.getElementById('btn-annotate-monitor')?.addEventListener('click', async () => {
  const { getActiveTerminal } = await import('./terminal.js');
  const { t } = await import('./i18n/strings.js');
  const active = getActiveTerminal();
  const role = active?.role || '';
  if (!role) return;
  focusRoleTerminal(role, t().annotate.monitorPrompt);
});
// My Pages — Svelte island (feat/renderer-svelte, s5). Two mounts
// sharing the same store: sidebar section + main-view container.
// Each mount wrapped in try/catch for crash isolation per convention.
{
  const sidebarTarget = document.getElementById('my-pages-sidebar-mount');
  if (sidebarTarget) {
    try { mount(MyPagesSidebar, { target: sidebarTarget }); }
    catch (e) { console.error('[sidepanel] MyPagesSidebar mount failed:', e); }
  }
  const viewTarget = document.getElementById('my-page-view-mount');
  if (viewTarget) {
    try { mount(MyPageView, { target: viewTarget }); }
    catch (e) { console.error('[sidepanel] MyPageView mount failed:', e); }
  }
}
// Live Voice — Svelte island (Gemini Live voice chat with task assign)
{
  const target = document.getElementById('live-voice-mount');
  if (target) {
    try { mount(LiveVoice, { target }); }
    catch (e) { console.error('[sidepanel] LiveVoice mount failed:', e); }
  }
}
// WorkflowsEditor island (s4) is now rendered INSIDE the Settings
// Svelte tree (islands/settings/WorkflowsPane.svelte imports it). The
// old external mount-by-id pattern is no longer needed — removing the
// boot-time mount here also fixes a race where the mount target
// only existed inside the conditionally-rendered Workflows pane.
initMemoryViewer();
initWelcome();
{
  const btn = document.getElementById('btn-feature-guide');
  const modal = document.getElementById('feature-guide-modal');
  const backdrop = document.getElementById('feature-guide-backdrop');
  const closeBtn = document.getElementById('btn-feature-guide-close');
  if (btn && modal) {
    btn.addEventListener('click', () => modal.classList.remove('hidden'));
    backdrop?.addEventListener('click', () => modal.classList.add('hidden'));
    closeBtn?.addEventListener('click', () => modal.classList.add('hidden'));
  }
}
// Cmd+K quick terminal switcher — Svelte island replaces the old
// imperative initCmdk(). Mount the Palette once; it renders only
// when the paletteOpen store is true. Global Cmd+K binding lives
// further down in this file with the other shortcut handlers.
{
  const cmdkTarget = document.getElementById('cmdk-mount');
  if (cmdkTarget) {
    try { mount(CmdkPalette, { target: cmdkTarget }); }
    catch (e) { console.error('[sidepanel] CmdkPalette mount failed:', e); }
  }
}
{
  const tcTarget = document.getElementById('task-card-mount');
  if (tcTarget) {
    try { mount(TaskCard, { target: tcTarget }); }
    catch (e) { console.error('[sidepanel] TaskCard mount failed:', e); }
  }
  const cmTarget = document.getElementById('card-modal-mount');
  if (cmTarget) {
    try { mount(CardModal, { target: cmTarget }); }
    catch (e) { console.error('[sidepanel] CardModal mount failed:', e); }
  }
  const raTarget = document.getElementById('running-agents-mount');
  if (raTarget) {
    try { mount(RunningAgents, { target: raTarget }); }
    catch (e) { console.error('[sidepanel] RunningAgents mount failed:', e); }
  }
  const pfTarget = document.getElementById('preset-fab-mount');
  if (pfTarget) {
    try { mount(PresetFab, { target: pfTarget }); }
    catch (e) { console.error('[sidepanel] PresetFab mount failed:', e); }
  }
}

// Shortcut cheat-sheet modal close handlers.
document.getElementById('btn-shortcuts-close')?.addEventListener('click', () => {
  document.getElementById('shortcuts-modal')?.classList.add('hidden');
});
document.getElementById('shortcuts-backdrop')?.addEventListener('click', () => {
  document.getElementById('shortcuts-modal')?.classList.add('hidden');
});

{
  initLiteMode();
  void ensureClaudeIntegrationsInstalled().catch((e) => console.warn('[claude-integrations] failed:', e));
  subscribeWs('focus_role', (msg) => {
    const role = msg.role as string;
    if (role) focusRoleTerminal(role);
  });
  // Mirror every existing role's systemContext into its private memory
  // file. Idempotent (fence-replace if file/block exists, create
  // otherwise). New role-saves trigger mirror via saveAgentRoles; this
  // boot call covers installs that pre-date the mirror feature.
  void migrateRoleMemoryMirror().catch((e) => console.warn('[role-mirror] boot migration failed:', e));
  initRoles();
  initTeamDocs();
  // Msglog — Svelte island (feat/renderer-svelte, s6). Crash-isolated per
  // CONVENTION.md §Incremental mount pattern. The thin msglog.ts shim
  // still re-exports pushMessage for terminal.ts (un-migrated) to import.
  {
    const target = document.getElementById('msglog-mount');
    if (target) {
      try { mount(MsglogPanel, { target }); }
      catch (e) { console.error('[sidepanel] MsglogPanel mount failed:', e); }
    }
  }
  initCrewPanel();
  initPresenceHeartbeat();
}

// Apply persisted theme before first paint — read from the same
// persisted localStorage key as the theme store, then keep in sync with
// the store so the AppearancePane toggle updates the DOM live.
applyThemeToDom(((): 'dark' | 'light' => {
  try {
    const raw = localStorage.getItem('crewDeck.theme');
    if (raw) {
      const v = JSON.parse(raw);
      if (v === 'light' || v === 'dark') return v;
    }
  } catch { /* fall back to dark */ }
  return 'light';
})());
theme.subscribe((t) => applyThemeToDom(t));

// Resize-handle (annotator/terminal split drag bar) removed — the
// Electron app never exposes the annotator as a resizable panel, so the
// drag bar served no purpose.

// New-terminal (+) and layout-toggle buttons were moved to the agent sidebar (terminal.ts).
// Legacy btnAddTerminal / btnTermLayout event wiring removed here — the sidebar button
// in terminal.ts calls createTerminal() + switchTerminal() directly.

// ========== Global keyboard shortcuts ==========
//
// Captured on window at the capture phase so they win over xterm's own
// key handlers (which would otherwise pass the keystrokes to the shell).
window.addEventListener('keydown', (e) => {
  const mod = e.metaKey || e.ctrlKey;

  // Cmd+K — quick terminal switcher palette. Capture phase + stopPropagation
  // so xterm's own key handlers don't see the K and emit it into the shell.
  if (mod && !e.shiftKey && !e.altKey && (e.key === 'k' || e.key === 'K')) {
    e.preventDefault();
    e.stopPropagation();
    showQuickCommand();
    return;
  }

  // Cmd+Shift+Enter — zoom the active pane in tile mode (show only the
  // focused terminal), press again to restore the full tile grid. iTerm2
  // uses the same shortcut for pane zoom.
  if (mod && e.shiftKey && e.key === 'Enter') {
    e.preventDefault();
    e.stopPropagation();
    toggleGridZoom();
    return;
  }

  // Cmd+Shift+Space — cut the live-voice AI off mid-sentence and take the
  // floor. A key rather than only the panel's ✋ button because interrupting is
  // something you do while it is already talking, and reaching for the mouse
  // is most of the delay. No-ops when no call is running.
  if (mod && e.shiftKey && e.code === 'Space') {
    e.preventDefault();
    e.stopPropagation();
    interruptAi();
    return;
  }

  // Cmd+F — focus sidebar search when focused outside a terminal, else
  // open the xterm find-in-scrollback overlay. Lets users hit the same
  // key to search regardless of which pane their cursor is in.
  if (mod && !e.shiftKey && !e.altKey && (e.key === 'f' || e.key === 'F')) {
    if (isTerminalFocused()) {
      e.preventDefault();
      e.stopPropagation();
      openFindBar();
    }
    return;
  }

  // Cmd + '=' / '+' — zoom terminal text in; Cmd + '-' — zoom out;
  // Cmd + '0' — reset. '+'/'=' share a physical key, so accept both.
  if (mod && !e.altKey) {
    if (e.key === '=' || e.key === '+') {
      e.preventDefault();
      e.stopPropagation();
      adjustTerminalFontSize(1);
      return;
    }
    if (e.key === '-' || e.key === '_') {
      e.preventDefault();
      e.stopPropagation();
      adjustTerminalFontSize(-1);
      return;
    }
    if (e.key === '0') {
      e.preventDefault();
      e.stopPropagation();
      adjustTerminalFontSize(0);
      return;
    }
  }

  // Cmd+1..9 — switch to Nth visible terminal.
  if (mod && !e.shiftKey && !e.altKey && /^[1-9]$/.test(e.key)) {
    const n = Number(e.key);
    const cards = document.querySelectorAll<HTMLElement>('#agent-list .agent-card');
    const card = cards[n - 1];
    if (card) {
      e.preventDefault();
      e.stopPropagation();
      const id = Number(card.dataset.termId);
      if (!Number.isNaN(id)) switchTerminal(id);
    }
    return;
  }

}, { capture: true });

// ========== Sidebar width restore (drag handle removed) ==========
(() => {
  const sidebar = document.getElementById('agent-sidebar');
  if (!sidebar) return;
  const MIN = 90, MAX = 220;
  chrome.storage.local.get(['sidebarWidth'], (r) => {
    if (typeof r.sidebarWidth === 'number' && r.sidebarWidth >= MIN && r.sidebarWidth <= MAX) {
      sidebar.style.width = r.sidebarWidth + 'px';
      sidebar.style.minWidth = r.sidebarWidth + 'px';
    }
  });
})();

(() => {
  const btnMore = document.getElementById('btn-more');
  const moreMenu = document.getElementById('more-menu');
  if (!btnMore || !moreMenu) return;
  btnMore.addEventListener('click', (e) => {
    e.stopPropagation();
    moreMenu.classList.toggle('hidden');
  });
  const close = () => moreMenu.classList.add('hidden');
  document.addEventListener('click', (e) => {
    if (!moreMenu.classList.contains('hidden') && !moreMenu.contains(e.target as Node) && e.target !== btnMore) {
      close();
    }
  });
  moreMenu.addEventListener('click', () => close());
})();

// ========== Links Section removed in Phase 1 simplification ==========

// ========== Init first terminal (after all DOM refs declared) ==========
// firstTerm is populated inside the restoreTerminalState() promise at the
// top of this file; switchTerminal is invoked there. The per-terminal
// Launch button (see refreshLaunchButton in terminal.ts) replaces the
// old global start overlay — no further init needed here.
// firstTerm is null at
// this point and the overlay would open with blank/generic content,
// then be overwritten a tick later.

// Re-fit terminals when the window resizes. rAF-debounced: a drag fires
// resize continuously and refitting every terminal isn't free.
let repaintRaf = 0;
window.addEventListener('resize', () => {
  if (repaintRaf) return;
  repaintRaf = requestAnimationFrame(() => { repaintRaf = 0; repaintAllTerminals(); });
});


// Chat mode removed — terminal is the only view.

// ========== Manage Roles button ==========
const btnManageRoles = document.getElementById('btn-manage-roles');
if (btnManageRoles) btnManageRoles.addEventListener('click', () => openRolesView('main'));

// ========== Spawn Picker Modal ==========
import { handleMcpRequest as _handleMcpReq } from './mcp.js';
const spawnPickerModal = document.getElementById('spawn-picker-modal')!;
const spawnPickerList = document.getElementById('spawn-picker-list')!;
const spawnPickerBackdrop = document.getElementById('spawn-picker-backdrop')!;
const btnCloseSpawnPicker = document.getElementById('btn-close-spawn-picker')!;
const btnSpawnBlank = document.getElementById('btn-spawn-blank')!;

async function openSpawnPicker() {
  const r = await chrome.storage.local.get('agentRoles');
  const roles: any[] = r.agentRoles || [];
  spawnPickerList.innerHTML = '';
  if (roles.length === 0) {
    const hint = document.createElement('div');
    hint.style.cssText = 'color:#888;font-size:12px;padding:8px';
    hint.textContent = 'No roles configured. Go to Settings → Agent Roles to add one.';
    spawnPickerList.appendChild(hint);
    spawnPickerModal.classList.remove('hidden');
    return;
  }

  // Group roles to match the sidebar's grouping model. Priority:
  //   1. User-defined Teams (Settings → Teams), in the order they were
  //      defined. A role that belongs to a team renders under that team.
  //   2. role.tag (e.g. "manager", "worker", "ephemeral") for any role
  //      without a team.
  //   3. '(other)' for roles that have neither.
  // Sidebar uses the same precedence, so the two views stay consistent.
  const teams = teamGroups;

  type Bucket = { key: string; label: string; roles: any[]; order: number };
  const buckets = new Map<string, Bucket>();
  const getBucket = (key: string, label: string, order: number): Bucket => {
    let b = buckets.get(key);
    if (!b) { b = { key, label, roles: [], order }; buckets.set(key, b); }
    return b;
  };

  for (const role of roles) {
    const team = teamForRole(role.role);
    if (team) {
      const teamIdx = teams.findIndex((t) => t.id === team.id);
      getBucket(`team:${team.id}`, team.name, teamIdx).roles.push(role);
      continue;
    }
    const tag = (role.tag || '').trim();
    if (tag) {
      // Stable ordering across tags: `manager` first, `ephemeral` last,
      // custom tags in the middle (alphabetical, starting at 500).
      const tagOrder = tag === 'manager' ? 100 : tag === 'ephemeral' ? 900 : 500;
      getBucket(`tag:${tag}`, tag, tagOrder).roles.push(role);
      continue;
    }
    getBucket('other', '(other)', 800).roles.push(role);
  }

  const sortedBuckets = [...buckets.values()].sort((a, b) => {
    if (a.order !== b.order) return a.order - b.order;
    return a.label.localeCompare(b.label);
  });

  for (const bucket of sortedBuckets) {
    const header = document.createElement('div');
    header.className = 'spawn-group-header';
    header.textContent = bucket.label;
    spawnPickerList.appendChild(header);

    for (const role of bucket.roles) {
      const existing = Array.from(terminals.values()).find(t => t.role === role.role);
      const item = document.createElement('div');
      item.className = 'spawn-role-item' + (existing ? ' disabled' : '');
      item.innerHTML = `
        <span class="spawn-role-avatar">${role.avatar || '🤖'}</span>
        <span class="spawn-role-name">${role.role}</span>
        <span class="spawn-role-info">${existing ? 'already spawned' : (role.cwd || '')}</span>`;
      if (!existing) {
        item.addEventListener('click', async () => {
          closeSpawnPicker();
          try {
            await _handleMcpReq({ type: 'spawn_worker', roleName: role.role });
          } catch (err: any) { console.error('[spawn]', err); }
        });
      }
      spawnPickerList.appendChild(item);
    }
  }
  spawnPickerModal.classList.remove('hidden');
}
function closeSpawnPicker() { spawnPickerModal.classList.add('hidden'); }

btnCloseSpawnPicker.addEventListener('click', closeSpawnPicker);
spawnPickerBackdrop.addEventListener('click', closeSpawnPicker);
btnSpawnBlank.addEventListener('click', () => {
  closeSpawnPicker();
  const inst = createTerminal();
  switchTerminal(inst.id);
});

// "+ New role" from spawn picker: opens the full roles form as a popup
// (spawn-new mode) so the user fills everything in one place. All fields
// from the personnel manager are available; duplicate/delete are hidden.
// The Back arrow saves and spawns the worker (if cwd is filled).
const btnSpawnNewRole = document.getElementById('btn-spawn-new-role');
btnSpawnNewRole?.addEventListener('click', () => {
  closeSpawnPicker();
  openRolesView('spawn-new');
});

window.addEventListener('open-add-role', () => {
  openRolesView('spawn-new');
});

// When closeRolesView fires the spawn-role event (role had cwd filled),
// spawn the worker terminal automatically.
window.addEventListener('spawn-role', async (e: Event) => {
  const { roleName } = (e as CustomEvent<{ roleName: string }>).detail;
  try { await _handleMcpReq({ type: 'spawn_worker', roleName }); }
  catch (err) { console.error('[spawn-role]', err); }
});

window.addEventListener('open-spawn-picker', openSpawnPicker);

// After the very first welcome dismiss, drop the user straight into the
// Add-Role form — gives them a concrete next action instead of a blank
// sidebar. Fired from welcome.ts only on first-time dismiss (re-opens
// from Settings don't trigger).
window.addEventListener('welcome-completed-first-time', () => {
  openRolesView('spawn-new');
});

// ========== Keyboard shortcuts ==========
document.addEventListener('keydown', (e) => {
  const meta = e.metaKey || e.ctrlKey;
  if (!meta) return;
  // Cmd+1..9 → switch to that agent (by sidebar order)
  const n = parseInt(e.key);
  if (n >= 1 && n <= 9) {
    const sorted = Array.from(terminals.values()).sort((a, b) => {
      const aM = a.role === 'manager' ? 0 : 1;
      const bM = b.role === 'manager' ? 0 : 1;
      return aM !== bM ? aM - bM : a.id - b.id;
    });
    const target = sorted[n - 1];
    if (target) { e.preventDefault(); switchTerminal(target.id); }
    return;
  }
  // Cmd+N → new terminal
  if (e.key === 'n') {
    e.preventDefault();
    const inst = createTerminal();
    switchTerminal(inst.id);
  }
});

// ========== Svelte pipeline smoke mount (dev-only) ==========
// Opt-in by URL hash: append `#svelte-smoke` to the panel URL to surface
// a tiny badge proving the vite+svelte build is wired end-to-end (runes,
// props, scoped styles). Lands here as part of s3 foundation — delete
// once a real island replaces it in s4+.
if (window.location.hash === '#svelte-smoke') {
  import('./App.svelte').then(async () => {
    const { mount } = await import('svelte');
    const { default: SmokeBadge } = await import('./components/SmokeBadge.svelte');
    const host = document.createElement('div');
    host.id = 'svelte-smoke-mount';
    document.body.appendChild(host);
    try {
      mount(SmokeBadge, { target: host, props: { version: 'svelte-5' } });
    } catch (err) {
      console.error('[svelte-smoke] mount failed', err);
    }
  });
}
