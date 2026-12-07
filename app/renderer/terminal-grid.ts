// Configurable grid layout: spec-driven ("1:2") with per-slot role
// assignment. Replaces the old auto-computed grid. Keeps divider drag
// + zoom from the previous version.

import type { TerminalInstance } from './terminal.js';
import {
  terminals,
  activeTermId,
  availableRoles,
  terminalContainer,
  setActiveTermId,
  fireConnectionChange,
  initTerminalUI,
  renderTerminalTabs,
  persistGridState,
  termOrder,
  parkNativeTerms,
} from './terminal.js';
import { clearUnreadBadge, clearErrorFlag } from './terminal-badges.js';
import { bumpTerminals } from './stores/terminals';
import { teamForRole, teamColor } from './teams.js';

// ---------- Grid state ----------

export let termLayoutMode: 'tab' | 'grid' = 'tab';
let gridColFrs: number[] = [];
let gridRowFrs: number[] = [];
let gridZoomed = false;

// Layout spec: "1:2" means 2 columns — col1 has 1 slot, col2 has 2 stacked.
let gridLayoutSpec = '1';
// Role assignments per slot: gridSlotRoles[slotIndex] = roleName or ''
let gridSlotRoles: string[] = [];

// Repaint team accents when membership/order changes while the grid is up.
window.addEventListener('team-groups-changed', () => {
  if (termLayoutMode === 'grid') applyTermGridLayout();
});

export function setGridColFrs(v: number[]) { gridColFrs = v; }
export function setGridRowFrs(v: number[]) { gridRowFrs = v; }
export function getGridColFrs(): number[] { return gridColFrs; }
export function getGridRowFrs(): number[] { return gridRowFrs; }
export function getGridLayoutSpec(): string { return gridLayoutSpec; }
export function getGridSlotRoles(): string[] { return gridSlotRoles; }
export function setGridLayoutSpec(spec: string) { gridLayoutSpec = spec; }
export function setGridSlotRoles(roles: string[]) { gridSlotRoles = roles; }

// ---------- Spec parser ----------

function gcd(a: number, b: number): number { return b === 0 ? a : gcd(b, a % b); }
function lcm(a: number, b: number): number { return (a * b) / gcd(a, b); }

export function parseLayoutSpec(spec: string): number[] | null {
  const parts = spec.trim().split(':').map(Number);
  if (parts.length === 0 || parts.some((n) => !Number.isInteger(n) || n < 1 || n > 5)) return null;
  return parts;
}

interface GridSlot {
  col: number;      // 1-based grid column (accounting for dividers: col*2 - 1)
  rowStart: number; // 1-based grid row start
  rowEnd: number;   // 1-based grid row end (exclusive for span)
  rowSpan: number;
}

function computeGridSlots(columns: number[]): { slots: GridSlot[]; totalRows: number } {
  const totalRows = columns.reduce((acc, v) => lcm(acc, v), 1);
  const slots: GridSlot[] = [];
  for (let c = 0; c < columns.length; c++) {
    const slotsInCol = columns[c];
    const rowsPerSlot = totalRows / slotsInCol;
    for (let s = 0; s < slotsInCol; s++) {
      slots.push({
        col: c + 1,
        rowStart: s * rowsPerSlot + 1,
        rowEnd: (s + 1) * rowsPerSlot + 1,
        rowSpan: rowsPerSlot,
      });
    }
  }
  return { slots, totalRows };
}

// ---------- Grid mode toggle ----------

export function setTermInGrid(inst: TerminalInstance, checked: boolean): void {
  inst.inGrid = checked;
  const gridTerms = Array.from(terminals.values()).filter((t) => t.inGrid && t.role);
  const count = gridTerms.length;
  if (count > 0 && termLayoutMode !== 'grid') {
    // Auto-assign layout spec + slot roles based on checked count.
    const autoSpec = count <= 1 ? '1' : count === 2 ? '1:1' : count === 3 ? '1:2' : '2:2';
    gridLayoutSpec = autoSpec;
    gridSlotRoles = gridTerms.map((t) => t.role || '');
    const cols = parseLayoutSpec(autoSpec)!;
    gridColFrs = Array(cols.length).fill(100);
    const { totalRows } = computeGridSlots(cols);
    gridRowFrs = Array(totalRows).fill(100);
    applyTermLayout('grid');
  } else if (count === 0 && termLayoutMode === 'grid') {
    applyTermLayout('tab');
  } else if (termLayoutMode === 'grid') {
    // Update slot roles from currently checked terminals.
    gridSlotRoles = gridTerms.map((t) => t.role || '');
    applyTermGridLayout();
  }
  bumpTerminals();
  persistGridState();
  chrome.storage.local.set({ gridLayoutSpec, gridSlotRoles });
}

export function applyTermLayout(mode: 'tab' | 'grid') {
  termLayoutMode = mode;
  if (mode === 'grid') {
    terminalContainer.classList.add('grid-mode');
    for (const inst of terminals.values()) {
      if (inst.inGrid) initTerminalUI(inst);
    }
    applyTermGridLayout();
    const activeInst = terminals.get(activeTermId);
    if (!activeInst?.inGrid) {
      const firstGridInst = Array.from(terminals.values()).find((t) => t.inGrid);
      if (firstGridInst) focusGridTerminal(firstGridInst.id);
    } else {
      focusGridTerminal(activeTermId);
    }
  } else {
    terminalContainer.classList.remove('grid-mode');
    // Empty-slot placeholders belong to the grid and are appended straight to
    // the container, so leaving grid mode has to take them with it. Only the
    // dividers were being cleaned, which left "拖角色到此" floating over a
    // single-pane view with no grid for it to refer to.
    terminalContainer
      .querySelectorAll('.grid-divider, .grid-empty-slot')
      .forEach((el) => el.remove());
    terminalContainer.style.gridTemplateColumns = '';
    terminalContainer.style.gridTemplateRows = '';
    terminalContainer.querySelectorAll<HTMLElement>('.term-instance').forEach((el) => {
      el.style.display = 'none';
      el.style.height = '';
      el.style.gridColumn = '';
      el.style.gridRow = '';
      el.classList.remove('grid-focused');
      el.classList.remove('grid-zoomed');
    });
    gridZoomed = false;
    const active = terminals.get(activeTermId);
    if (active?.termEl) {
      active.termEl.style.display = '';
      active.fitAddon?.fit();
      active.term?.focus();
    }
  }
  chrome.storage.local.set({ termLayoutMode: mode });
}

// ---------- Spec-driven grid tile placement ----------

export function applyGridSpec(spec: string): void {
  window.dispatchEvent(new Event('workbench-grid-selected'));
  const parsed = parseLayoutSpec(spec);
  if (!parsed) return;
  gridLayoutSpec = spec;
  const totalSlots = parsed.reduce((a, b) => a + b, 0);

  // Spec "1" = single terminal = exit grid, back to normal tab mode.
  if (totalSlots <= 1) {
    for (const inst of terminals.values()) inst.inGrid = false;
    gridSlotRoles = [];
    if (termLayoutMode === 'grid') applyTermLayout('tab');
    persistGridState();
    chrome.storage.local.set({ gridLayoutSpec: spec, gridSlotRoles });
    return;
  }

  while (gridSlotRoles.length < totalSlots) gridSlotRoles.push('');
  if (gridSlotRoles.length > totalSlots) gridSlotRoles.length = totalSlots;
  gridColFrs = Array(parsed.length).fill(100);
  const { totalRows } = computeGridSlots(parsed);
  gridRowFrs = Array(totalRows).fill(100);
  for (const inst of terminals.values()) {
    inst.inGrid = gridSlotRoles.includes(inst.role || '');
  }
  if (termLayoutMode !== 'grid') {
    applyTermLayout('grid');
  } else {
    applyTermGridLayout();
  }
  persistGridState();
  chrome.storage.local.set({ gridLayoutSpec: spec, gridSlotRoles });
  // Update toolbar input
  const input = document.getElementById('grid-spec-input') as HTMLInputElement | null;
  if (input) input.value = spec;
}

// Paint (or clear) a team accent on a grid tile: a colored ring plus a
// top-left pill naming the team, so panes belonging to the same team read
// as a group at a glance. Roles with no team get the accent stripped.
function applyTeamAccent(termEl: HTMLElement, role: string): void {
  const team = teamForRole(role);
  let pill = termEl.querySelector<HTMLElement>('.term-team-label');
  if (!team) {
    termEl.classList.remove('has-team');
    termEl.style.removeProperty('--team-accent');
    pill?.remove();
    return;
  }
  const color = teamColor(team);
  termEl.classList.add('has-team');
  termEl.style.setProperty('--team-accent', color);
  if (!pill) {
    pill = document.createElement('div');
    pill.className = 'term-team-label';
    termEl.appendChild(pill);
  }
  pill.textContent = team.name;
}

export function applyTermGridLayout() {
  const columns = parseLayoutSpec(gridLayoutSpec) || [1];
  const { slots, totalRows } = computeGridSlots(columns);
  const numCols = columns.length;

  // Clean up old labels/dividers
  terminalContainer.querySelectorAll('.grid-divider').forEach((el) => el.remove());

  // Hide all terminals first
  for (const inst of terminals.values()) {
    if (!inst.termEl) continue;
    inst.termEl.style.display = 'none';
    inst.termEl.style.gridColumn = '';
    inst.termEl.style.gridRow = '';
  }

  if (slots.length === 0) return;

  // Ensure frs arrays match
  if (gridColFrs.length !== numCols) gridColFrs = Array(numCols).fill(100);
  if (gridRowFrs.length !== totalRows) gridRowFrs = Array(totalRows).fill(100);

  const colTemplate = interleaveDividers(gridColFrs.map((f) => `${f}fr`));
  const rowTemplate = interleaveDividers(gridRowFrs.map((f) => `${f}fr`));
  terminalContainer.style.gridTemplateColumns = colTemplate;
  terminalContainer.style.gridTemplateRows = rowTemplate;

  // Clean up any prior empty-slot placeholders before re-rendering.
  terminalContainer.querySelectorAll('.grid-empty-slot').forEach((el) => el.remove());

  // Place terminals in slots
  slots.forEach((slot, idx) => {
    const roleName = gridSlotRoles[idx] || '';
    const inst = roleName ? Array.from(terminals.values()).find((t) => t.role === roleName) : null;

    if (inst) {
      inst.inGrid = true;
      initTerminalUI(inst);
    }
    if (inst && inst.termEl) {
      inst.termEl.style.gridColumn = `${(slot.col - 1) * 2 + 1}`;
      inst.termEl.style.gridRow = `${(slot.rowStart - 1) * 2 + 1} / span ${slot.rowSpan * 2 - 1}`;
      inst.termEl.style.display = gridZoomed && inst.id !== activeTermId ? 'none' : '';
      inst.termEl.style.height = '';
      applyTeamAccent(inst.termEl, inst.role || '');
      attachSlotDropHandlers(inst.termEl, idx);
    } else if (!gridZoomed) {
      // Empty slot — render a placeholder so the user can see where
      // panes go and drop a sidebar role onto it. Skipped in zoomed
      // mode since only the focused pane is visible there.
      const placeholder = document.createElement('div');
      placeholder.className = 'grid-empty-slot';
      placeholder.dataset.slotIdx = String(idx);
      placeholder.style.gridColumn = `${(slot.col - 1) * 2 + 1}`;
      placeholder.style.gridRow = `${(slot.rowStart - 1) * 2 + 1} / span ${slot.rowSpan * 2 - 1}`;
      placeholder.innerHTML = `<div class="grid-empty-slot-hint">拖角色到此</div>`;
      attachSlotDropHandlers(placeholder, idx);
      terminalContainer.appendChild(placeholder);
    }

    // Focus handler
    if (inst?.termEl && !(inst.termEl as any)._gridClickBound) {
      const maybeFocus = () => {
        if (termLayoutMode !== 'grid') return;
        if (activeTermId === inst.id) return;
        focusGridTerminal(inst.id);
      };
      inst.termEl.addEventListener('mousedown', maybeFocus, true);
      inst.termEl.addEventListener('focusin', maybeFocus);
      (inst.termEl as any)._gridClickBound = true;
    }
  });

  // Dividers
  if (!gridZoomed) {
    for (let c = 0; c < numCols - 1; c++) {
      const d = document.createElement('div');
      d.className = 'grid-divider grid-divider-col';
      d.style.gridColumn = `${c * 2 + 2}`;
      d.style.gridRow = `1 / span ${totalRows * 2 - 1}`;
      d.addEventListener('mousedown', (e) => startDividerDrag(e, 'col', c));
      terminalContainer.appendChild(d);
    }
    // Row dividers — one per (column, real-boundary) pair. Earlier
    // implementation drew a single divider per LCM row index spanning
    // every column from the first split column onward, which painted
    // spurious horizontal lines through panes that had NO boundary at
    // that row. Example: spec "2:3" → LCM 6, left col has a single
    // boundary at r=2, right col has boundaries at r=1 and r=3, but
    // every column saw all 5 lines drawn across it.
    //
    // Fix: a divider is rendered only in column c iff (r+1) is exactly
    // a slot boundary inside that column's own slotsInCol partition.
    // Adjacent columns whose boundaries align (e.g. r=2 in "2:2", or
    // any r where columns share a divisor) end up with separate
    // divider elements — the column-divider track between them is a
    // sibling 4px wide element that already passes through the
    // row-divider row, so the line appears continuous to the user.
    for (let r = 0; r < totalRows - 1; r++) {
      for (let c = 0; c < numCols; c++) {
        const slotsInCol = columns[c];
        if (slotsInCol <= 1) continue;
        const slotRows = totalRows / slotsInCol;
        if ((r + 1) % slotRows !== 0) continue;          // not a boundary
        if ((r + 1) / slotRows >= slotsInCol) continue;  // off the end
        const d = document.createElement('div');
        d.className = 'grid-divider grid-divider-row';
        d.style.gridRow = `${r * 2 + 2}`;
        d.style.gridColumn = `${c * 2 + 1}`;
        d.addEventListener('mousedown', (e) => startDividerDrag(e, 'row', r));
        terminalContainer.appendChild(d);
      }
    }
  }

  setTimeout(() => {
    for (const inst of terminals.values()) {
      if (inst.inGrid && inst.termEl?.style.display !== 'none') inst.fitAddon?.fit();
    }
  }, 50);
}

// ---------- Drop-to-slot wiring ----------
//
// Sidebar AgentCards already carry `dataTransfer = inst.id` (text/plain)
// for sidebar reordering. We piggy-back on the same drag source: the
// grid slot drop handler reads the id, looks up the inst, and assigns
// its role to the slot. The sidebar's reorder drop handler doesn't
// fire on grid slots because they're outside #agent-list — no
// disambiguation needed.

function attachSlotDropHandlers(el: HTMLElement, slotIdx: number): void {
  // Always stamped, not just on re-bind: it is how a slot is identified from
  // outside this module (the native drop path reads it off the pane element),
  // and a pane bound once and never re-rendered would otherwise carry nothing.
  el.dataset.slotIdx = String(slotIdx);
  if ((el as any)._slotDropBound) return;
  (el as any)._slotDropBound = true;
  el.addEventListener('dragover', (e) => {
    if (!e.dataTransfer) return;
    // Only react if the payload is a sidebar drag (has text/plain id).
    // `types` is a DOMStringList in some browsers, not Array — use
    // Array.from to normalise before checking.
    const types = Array.from(e.dataTransfer.types);
    if (!types.includes('text/plain')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    el.classList.add('grid-drop-active');
  });
  el.addEventListener('dragleave', (e) => {
    const relatedTarget = e.relatedTarget;
    if (!(relatedTarget instanceof Node) || !el.contains(relatedTarget)) {
      el.classList.remove('grid-drop-active');
    }
  });
  el.addEventListener('drop', (e) => {
    el.classList.remove('grid-drop-active');
    const raw = e.dataTransfer?.getData('text/plain') ?? '';
    if (!raw) return;
    // AgentCard drag payload is `crew:<id>:<role>` (see AgentCard.svelte
    // onDragStart). Parse it the same way the sidebar reorder handler does;
    // fall back to a bare numeric id for older payloads.
    const m = raw.match(/^crew:(\d+):(.*)$/);
    const id = m ? Number(m[1]) : Number(raw);
    if (!Number.isFinite(id)) { console.warn('[grid-drop] id not finite:', raw); return; }
    const inst = terminals.get(id);
    // Prefer the live inst's role; fall back to the role encoded in the
    // payload (covers a terminal that was closed mid-drag).
    const role = ((inst?.role ?? m?.[2]) || '').trim();
    if (!role) { console.warn('[grid-drop] no role for id=', id); return; }
    const targetIdx = Number(el.dataset.slotIdx ?? slotIdx);
    e.preventDefault();
    e.stopPropagation();
    assignRoleToSlot(targetIdx, role);
  });
}

// Assign role → slotIdx, swapping with any prior occupant. If the role
// already lives in another slot we swap (the prior slot inherits
// whatever the target slot used to hold), so existing placements
// don't disappear from the grid when the user just wants to move them.
export function assignRoleToSlot(slotIdx: number, role: string): void {
  if (slotIdx < 0 || slotIdx >= gridSlotRoles.length) return;
  const prior = gridSlotRoles[slotIdx] || '';
  if (prior === role) return;  // dropping onto own slot — no-op
  const existingIdx = gridSlotRoles.indexOf(role);
  if (existingIdx >= 0 && existingIdx !== slotIdx) {
    // Swap: target's prior role moves into the source slot. If target
    // was empty, source slot becomes empty too.
    gridSlotRoles[existingIdx] = prior;
  }
  gridSlotRoles[slotIdx] = role;
  // Mark the new occupant as in-grid; the displaced one stays in-grid
  // if it landed in a still-occupied slot, else gets evicted.
  for (const inst of terminals.values()) {
    inst.inGrid = gridSlotRoles.includes(inst.role || '');
  }
  persistGridState();
  chrome.storage.local.set({ gridLayoutSpec, gridSlotRoles });
  applyTermGridLayout();
}

function interleaveDividers(tracks: string[]): string {
  if (tracks.length <= 1) return tracks.join(' ');
  const out: string[] = [];
  for (let i = 0; i < tracks.length; i++) {
    out.push(tracks[i]);
    if (i < tracks.length - 1) out.push('4px');
  }
  return out.join(' ');
}

function startDividerDrag(e: MouseEvent, kind: 'col' | 'row', idx: number): void {
  e.preventDefault();
  e.stopPropagation();
  const rect = terminalContainer.getBoundingClientRect();
  const isCol = kind === 'col';
  const startMouse = isCol ? e.clientX : e.clientY;
  const totalPx = isCol ? rect.width : rect.height;
  const tracks = isCol ? gridColFrs : gridRowFrs;
  const totalFr = tracks.reduce((a, b) => a + b, 0);
  const pxPerFr = totalPx / totalFr;
  const startFrA = tracks[idx];
  const startFrB = tracks[idx + 1];
  const combined = startFrA + startFrB;
  const minFr = 20;

  document.body.style.cursor = isCol ? 'col-resize' : 'row-resize';
  document.body.style.userSelect = 'none';

  function onMove(ev: MouseEvent) {
    const nowMouse = isCol ? ev.clientX : ev.clientY;
    const dPx = nowMouse - startMouse;
    const dFr = dPx / pxPerFr;
    let newA = startFrA + dFr;
    let newB = combined - newA;
    if (newA < minFr) { newA = minFr; newB = combined - minFr; }
    if (newB < minFr) { newB = minFr; newA = combined - minFr; }
    tracks[idx] = newA;
    tracks[idx + 1] = newB;
    const tmpl = interleaveDividers(tracks.map((f) => `${f}fr`));
    if (isCol) terminalContainer.style.gridTemplateColumns = tmpl;
    else terminalContainer.style.gridTemplateRows = tmpl;
  }

  function onUp() {
    document.removeEventListener('mousemove', onMove);
    document.removeEventListener('mouseup', onUp);
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
    for (const inst of terminals.values()) {
      if (inst.inGrid) inst.fitAddon?.fit();
    }
    persistGridState();
  }

  document.addEventListener('mousemove', onMove);
  document.addEventListener('mouseup', onUp);
}

// ---------- Focus + zoom ----------

/**
 * Put `inst` on screen by taking over a grid slot, so focusing a role that
 * isn't currently tiled actually shows it.
 *
 * `applyTermGridLayout` starts by hiding every terminal and only puts back the
 * ones holding a slot. Focusing a terminal outside the grid therefore moved
 * `activeTermId` and nothing else: the pane stayed invisible, keystrokes went
 * somewhere the user could not see, and under zoom the `inGrid && active` test
 * matched no terminal at all and blanked the window.
 *
 * Swapping — rather than appending a slot — keeps the pane count the user
 * arranged, and naming the displaced role puts it straight back. Growing the
 * grid is what `arrange_grid(mode:"add")` is for.
 *
 * `prevActiveId` is the terminal that was focused *before* the caller retargeted,
 * since that is whose slot the user was looking at. An empty slot is taken in
 * preference to evicting anyone.
 *
 * Returns false when nothing was swapped — not in grid mode, already tiled, or
 * a raw shell with no role to put in a slot.
 */
export function swapIntoFocusedSlot(inst: TerminalInstance, prevActiveId: number): boolean {
  if (termLayoutMode !== 'grid' || inst.inGrid || !inst.role) return false;

  const prev = terminals.get(prevActiveId);
  // The pane the user is looking at is the one they mean by "replace". Looking
  // for a free slot first meant a role picked from the sidebar always landed in
  // the first empty tile, however far from it the user's focus was. A free slot
  // is still used when there is no active pane to take over.
  let idx = prev?.role ? gridSlotRoles.indexOf(prev.role) : -1;
  if (idx === -1) idx = gridSlotRoles.findIndex((r) => !r);
  if (idx === -1) idx = 0;
  if (idx >= gridSlotRoles.length) return false;
  if (gridSlotRoles[idx] === inst.role) return false;

  gridSlotRoles[idx] = inst.role;
  for (const t of terminals.values()) t.inGrid = gridSlotRoles.includes(t.role || '');
  applyTermGridLayout();
  persistGridState();
  chrome.storage.local.set({ gridLayoutSpec, gridSlotRoles });
  bumpTerminals();
  return true;
}

export function focusGridTerminal(id: number) {
  setActiveTermId(id);
  terminalContainer.querySelectorAll('.term-instance').forEach((el) => {
    el.classList.remove('grid-focused');
  });
  const inst = terminals.get(id);
  if (inst?.termEl) {
    inst.termEl.classList.add('grid-focused');
    inst.term?.focus();
  }
  clearUnreadBadge(inst);
  clearErrorFlag(inst);
  if (gridZoomed) {
    // A terminal outside the grid has no slot to fill the zoomed view with:
    // the test below then matches nothing and hides every pane, leaving a
    // blank window. Leave zoom instead of showing the user nothing.
    if (!inst?.inGrid) {
      gridZoomed = false;
      for (const t of terminals.values()) t.termEl?.classList.remove('grid-zoomed');
      applyTermGridLayout();
      renderTerminalTabs();
      fireConnectionChange();
      return;
    }
    for (const t of terminals.values()) {
      if (!t.termEl) continue;
      t.termEl.style.display = (t.inGrid && t.id === activeTermId) ? '' : 'none';
    }
  }
  renderTerminalTabs();
  fireConnectionChange();
}

export function toggleGridZoom(): void {
  if (termLayoutMode !== 'grid') return;
  const active = terminals.get(activeTermId);
  if (!active?.inGrid) return;
  gridZoomed = !gridZoomed;
  if (gridZoomed) {
    terminalContainer.style.gridTemplateColumns = '1fr';
    terminalContainer.style.gridTemplateRows = '1fr';
    terminalContainer.querySelectorAll('.grid-divider, .grid-slot-header').forEach((el) => (el as HTMLElement).style.display = 'none');
    for (const t of terminals.values()) {
      if (!t.termEl) continue;
      if (t.id === activeTermId && t.inGrid) {
        t.termEl.style.gridColumn = '1';
        t.termEl.style.gridRow = '1';
        t.termEl.style.display = '';
        t.termEl.classList.add('grid-zoomed');
      } else {
        t.termEl.style.display = 'none';
        t.termEl.classList.remove('grid-zoomed');
      }
    }
    active.term?.focus();
    // Re-fit xterm to the now-full pane. Without this, xterm keeps the
    // pre-zom cols/rows and the terminal renders smaller than the pane,
    // leaving a gap on the right. Mirrors the un-zom path (which already
    // calls fit after a 50ms delay).
    setTimeout(() => active.fitAddon?.fit(), 50);
  } else {
    for (const t of terminals.values()) {
      t.termEl?.classList.remove('grid-zoomed');
    }
    applyTermGridLayout();
    setTimeout(() => active.fitAddon?.fit(), 50);
  }
}

// ---------- Config panel wiring ----------

export function initGridToolbar(): void {
  const toggle = document.getElementById('grid-config-toggle');
  const panel = document.getElementById('grid-config-panel');
  const input = document.getElementById('grid-spec-input') as HTMLInputElement | null;
  if (!toggle || !panel || !input) return;

  // Toggle panel visibility
  toggle.addEventListener('click', () => {
    const opening = panel.classList.contains('hidden');
    panel.classList.toggle('hidden');
    if (!opening) return;
    // The panel is a DOM dropdown, and every pane is an NSView sitting above the
    // whole webview — so it would render *underneath* the panes it opens beside.
    // Park the views for as long as it is up. No unpark on close, for the reason
    // the card context menu gives: the click that closes this has already parked
    // or unparked, and doing it again would drop the views over whatever panel
    // that same click just opened.
    parkNativeTerms();
    renderSlotConfig();
  });
  // Close on click outside
  document.addEventListener('mousedown', (e) => {
    if (!panel.classList.contains('hidden') && !(e.target as HTMLElement).closest('#grid-config')) {
      panel.classList.add('hidden');
    }
  });

  input.value = gridLayoutSpec;
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      const spec = input.value.trim();
      if (parseLayoutSpec(spec)) { applyGridSpec(spec); renderSlotConfig(); }
    }
  });
  document.querySelectorAll('.grid-preset').forEach((btn) => {
    btn.addEventListener('click', () => {
      const spec = (btn as HTMLElement).dataset.spec || '1';
      applyGridSpec(spec);
      renderSlotConfig();
    });
  });
}

function renderSlotConfig(): void {
  const container = document.getElementById('grid-slot-config');
  if (!container) return;
  const columns = parseLayoutSpec(gridLayoutSpec) || [1];
  const totalSlots = columns.reduce((a, b) => a + b, 0);
  // Ensure slot roles array matches
  while (gridSlotRoles.length < totalSlots) gridSlotRoles.push('');
  if (gridSlotRoles.length > totalSlots) gridSlotRoles.length = totalSlots;

  const runningRoles: string[] = [];
  for (const t of terminals.values()) {
    if (t.role && !runningRoles.includes(t.role)) runningRoles.push(t.role);
  }

  container.innerHTML = '';
  for (let i = 0; i < totalSlots; i++) {
    const label = document.createElement('label');
    label.textContent = `Slot ${i + 1}: `;
    const select = document.createElement('select');
    const emptyOpt = document.createElement('option');
    emptyOpt.value = '';
    emptyOpt.textContent = '— none —';
    select.appendChild(emptyOpt);
    for (const role of runningRoles) {
      const opt = document.createElement('option');
      opt.value = role;
      opt.textContent = role;
      if (role === gridSlotRoles[i]) opt.selected = true;
      select.appendChild(opt);
    }
    select.addEventListener('change', () => {
      gridSlotRoles[i] = select.value;
      chrome.storage.local.set({ gridSlotRoles });
      applyGridSpec(gridLayoutSpec);
    });
    label.appendChild(select);
    container.appendChild(label);
  }
}

// Restore from persistence
export function restoreGridSpec(): void {
  chrome.storage.local.get(['gridLayoutSpec', 'gridSlotRoles'], (data) => {
    if (typeof data.gridLayoutSpec === 'string' && parseLayoutSpec(data.gridLayoutSpec)) {
      gridLayoutSpec = data.gridLayoutSpec;
    }
    if (Array.isArray(data.gridSlotRoles)) {
      gridSlotRoles = data.gridSlotRoles;
    }
    const input = document.getElementById('grid-spec-input') as HTMLInputElement | null;
    if (input) input.value = gridLayoutSpec;
  });
}
