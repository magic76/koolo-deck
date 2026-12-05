// Memory viewer — list + edit .claude/memory/*.md files across all
// project cwds known to the app (gathered from role configs' cwd field
// plus any fallback projectRoot setting). Agents write to these via the
// remember() MCP tool; giving users a UI to prune/curate prevents the
// files from turning into write-only noise.

import type { RoleConfig } from './settings.js';
import { nativeConfirm } from './lib/confirm.js';

interface MemoryEntry {
  cwd: string;
  role: string;
  path: string;
  size: number;
  mtime: number;
  // shared       — our remember({scope:'shared'}) → <cwd>/AGENTS.md
  // role         — our remember() → <cwd>/.claude/memory/<role>.md
  // crew-shared  — cross-project team shared → ~/.claude/crew/AGENTS.md
  // crew-role    — cross-project role private → ~/.claude/crew/roles/<role>.md
  // global       — Claude Code user-level (~/.claude/CLAUDE.md, MEMORY.md, memory/)
  // cc-project   — Claude Code per-project auto-memory (~/.claude/projects/<slug>/memory/)
  scope: 'shared' | 'role' | 'crew-shared' | 'crew-role' | 'global' | 'cc-project';
}

const SCOPE_LABEL: Record<MemoryEntry['scope'], { icon: string; label: string }> = {
  shared:         { icon: '🌐', label: 'shared' },
  role:           { icon: '👤', label: 'role' },
  'crew-shared':  { icon: '🌐', label: 'crew-shared' },
  'crew-role':    { icon: '👤', label: 'crew-role' },
  global:         { icon: '🌍', label: 'global' },
  'cc-project':   { icon: '📋', label: 'cc-project' },
};

interface CrewDeckAPI {
  memoryScan?(args: { cwds: string[] }): Promise<{ entries: MemoryEntry[] }>;
  memoryRead?(args: { path: string }): Promise<{ content?: string; error?: string }>;
  memoryWrite?(args: { path: string; content: string }): Promise<{ ok: boolean; error?: string }>;
  memoryDelete?(args: { path: string }): Promise<{ ok: boolean; error?: string; alreadyGone?: boolean }>;
  memoryCreate?(args: {
    scope: 'shared' | 'role' | 'global' | 'cc-project' | 'crew-shared' | 'crew-role';
    cwd?: string;
    name?: string;
    content?: string;
    overwrite?: boolean;
  }): Promise<{ ok: boolean; error?: string; path?: string }>;
  memoryMoveToCrew?(args: {
    sourcePath: string;
    destScope: 'crew-shared' | 'crew-role';
    roleName?: string;
    dryRun?: boolean;
  }): Promise<{ ok: boolean; error?: string; destPath?: string }>;
  memoryAnalyze?(args: { cwds: string[]; staleDays?: number; similarityThreshold?: number }): Promise<AnalyzeResponse>;
  memoryDeleteLine?(args: { path: string; lineIndex: number; expectedRawLine: string }): Promise<{ ok: boolean; error?: string }>;
  memoryGetHits?(): Promise<Record<string, { hits: number; lastHit: string; roles: string[] }>>;
}

interface AnalyzedEntry {
  path: string;
  lineIndex: number;
  rawLine: string;
  date: string | null;
  dateMs: number | null;
  author: string | null;
  category: string | null;
  content: string;
  scope: 'shared' | 'role' | 'crew-shared' | 'crew-role';
  role: string;
}
interface AnalyzeResponse {
  ok: boolean;
  error?: string;
  scanned?: number;
  duplicates?: Array<{ a: AnalyzedEntry; b: AnalyzedEntry; similarity: number }>;
  stale?: Array<{ entry: AnalyzedEntry; ageDays: number }>;
  missingAuthor?: number;
}
async function promptMoveToCrew(e: MemoryEntry): Promise<void> {
  // Destination is fully derivable from the source entry, no text input
  // needed:
  //   scope 'shared' (<cwd>/AGENTS.md) → crew-shared (~/.claude/crew/AGENTS.md)
  //   scope 'role'   (<cwd>/.claude/memory/<role>.md) → crew-role (same role name)
  // That lets us use window.confirm() — Electron renderer doesn't support
  // window.prompt() and throws "prompt() is not supported" on call.
  const a = api();
  if (!a?.memoryMoveToCrew) { alert('Move API unavailable.'); return; }

  let res;
  if (e.scope === 'shared') {
    const ok = await nativeConfirm(
      `Move to Crew global?\n\n` +
      `Source: ${e.path}\n` +
      `Destination: ~/.claude/crew/AGENTS.md (appended)\n\n` +
      `Original file will be deleted after the append.`,
    );
    if (!ok) return;
    res = await a.memoryMoveToCrew({ sourcePath: e.path, destScope: 'crew-shared' });
  } else {
    return; // other scopes don't get the button
  }

  if (!res?.ok) { alert(`Move failed: ${res?.error || 'unknown'}`); return; }
  // Refresh scan so the entry moves visually into the crew group.
  await scan();
}

function api(): CrewDeckAPI | undefined {
  return (window as unknown as { crewDeckAPI?: CrewDeckAPI }).crewDeckAPI;
}

let entries: MemoryEntry[] = [];
let selected: MemoryEntry | null = null;
let currentContent = '';
let dirty = false;
let viewMode: 'all' | 'role' = 'all';
let selectedRoleView: { role: string; cwd: string } | null = null;
let hitsData: Record<string, { hits: number; lastHit: string; roles: string[] }> = {};
let neverHitFilter = false;

function setStatus(msg: string, ok = true) {
  const el = document.getElementById('mem-status');
  if (!el) return;
  el.textContent = msg;
  el.style.color = ok ? '#4caf50' : '#f44336';
  if (msg) setTimeout(() => { el.textContent = ''; }, 4000);
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`;
  return `${(n / 1024 / 1024).toFixed(1)}MB`;
}

function timeAgo(ms: number): string {
  const s = (Date.now() - ms) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

function renderSummaryBar() {
  let bar = document.getElementById('mem-summary-bar');
  if (!bar) {
    const listEl = document.getElementById('mem-list');
    if (!listEl) return;
    bar = document.createElement('div');
    bar.id = 'mem-summary-bar';
    listEl.parentElement?.insertBefore(bar, listEl);
  }
  const total = entries.length;
  const totalKB = Math.round(entries.reduce((s, e) => s + e.size, 0) / 1024);
  const neverHit = entries.filter((e) => {
    const h = hitsData[e.path];
    return !h || h.hits === 0;
  }).length;
  const oldest = entries.length ? Math.max(...entries.map((e) => Math.floor((Date.now() - e.mtime) / 86400000))) : 0;
  const hasHitData = Object.keys(hitsData).length > 0;
  const neverHitLabel = hasHitData
    ? `${neverHit} never-hit`
    : '<span class="mem-dim">hit tracking…</span>';
  bar.innerHTML = `<span class="mem-stats">${total} files · ${totalKB}KB · ${neverHitLabel} · oldest: ${oldest}d</span>`
    + `<span class="mem-tab-bar">`
    + `<button class="mem-tab${!neverHitFilter ? ' active' : ''}" data-tab="all">All</button>`
    + `<button class="mem-tab${neverHitFilter ? ' active' : ''}" data-tab="never-hit">Never-hit (${neverHit})</button>`
    + `</span>`;
  bar.querySelectorAll('.mem-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      neverHitFilter = (btn as HTMLElement).dataset.tab === 'never-hit';
      // Never-hit filter only works in all-files view; switch if needed
      if (neverHitFilter && viewMode === 'role') {
        viewMode = 'all';
        document.querySelectorAll('.mem-view-tab').forEach((b) => b.classList.toggle('active', (b as HTMLElement).dataset.mode === 'all'));
        applyViewMode();
      } else {
        renderList((document.getElementById('mem-filter') as HTMLInputElement | null)?.value || '');
      }
    });
  });
}

function getHitBadge(path: string): string {
  const h = hitsData[path];
  if (!h || Object.keys(hitsData).length === 0) return '';
  if (h.hits === 0) return '<span class="mem-hit-badge mem-hit-zero">×0</span>';
  return `<span class="mem-hit-badge">×${h.hits}</span>`;
}

function renderList(filter: string) {
  const listEl = document.getElementById('mem-list');
  if (!listEl) return;
  const f = filter.trim().toLowerCase();
  const visible = entries.filter((e) => {
    if (f && !e.role.toLowerCase().includes(f) && !e.cwd.toLowerCase().includes(f)) return false;
    if (neverHitFilter) {
      const h = hitsData[e.path];
      if (h && h.hits > 0) return false;
    }
    return true;
  });
  listEl.innerHTML = '';
  renderSummaryBar();
  if (visible.length === 0) {
    listEl.innerHTML = '<div class="mem-empty">No memory files yet. Agents write these via the <code>remember()</code> MCP tool.</div>';
    return;
  }
  // Group: Crew Deck's own scopes first (shared then role), then Claude
  // Code native ones (global + cc-project). Puts team-relevant entries
  // at the top; label prefix "CLAUDE" on the latter two makes it obvious
  // those are Claude Code's native memory, not Crew Deck's.
  // Order: project-scoped Crew first, then cross-project Crew, then Claude native.
  const groupOrder: MemoryEntry['scope'][] = ['role', 'crew-shared', 'global', 'cc-project', 'shared'];
  const sorted = [...visible].sort((a, b) => {
    const g = groupOrder.indexOf(a.scope) - groupOrder.indexOf(b.scope);
    return g !== 0 ? g : b.mtime - a.mtime;
  });

  let lastScope: MemoryEntry['scope'] | null = null;
  for (const e of sorted) {
    if (e.scope !== lastScope) {
      const hdr = document.createElement('div');
      hdr.className = 'mem-group-header';
      const s = SCOPE_LABEL[e.scope];
      hdr.textContent = `${s.icon} ${
        e.scope === 'shared' ? 'Crew project shared (legacy)' :
        e.scope === 'role' ? 'Crew role memory' :
        e.scope === 'crew-shared' ? 'Crew global' :
        e.scope === 'crew-role' ? 'Crew role (legacy)' :
        e.scope === 'global' ? 'Claude global' :
        e.scope === 'cc-project' ? 'Claude auto-memory' :
        String(e.scope)
      }`;
      listEl.appendChild(hdr);
      lastScope = e.scope;
    }
    const row = document.createElement('div');
    row.className = 'mem-row'
      + (selected && selected.path === e.path ? ' selected' : '')
      + (' scope-' + e.scope);
    const badgeLabel = SCOPE_LABEL[e.scope]?.label || String(e.scope);
    const ageDays = Math.floor((Date.now() - e.mtime) / 86400000);
    const staleTag = ageDays > 60 ? '<span class="mem-inline-warn" title="Over 60 days old">stale</span>' : '';
    row.innerHTML = `
      <span class="mem-row-badge badge-${e.scope}" title="scope: ${e.scope}">${badgeLabel}</span>
      <div class="mem-row-role">${e.role}</div>
      <div class="mem-row-cwd" title="${e.cwd}">${e.cwd.replace(/^\/Users\/[^/]+/, '~')}</div>
      <div class="mem-row-meta">${formatBytes(e.size)} · ${timeAgo(e.mtime)} ${staleTag}${getHitBadge(e.path)}</div>
    `;
    row.addEventListener('click', () => selectEntry(e));

    // "Promote to cross-project" button — only meaningful on Crew's own
    // project-scoped entries (shared / role). The button moves them into
    // the cross-project layer (~/.claude/crew/) so the same knowledge
    // applies when the role is used in other projects. Claude Code native
    // entries (🌍 / 📋) and already-crossed entries don't get the button.
    if (e.scope === 'shared' || e.scope === 'role') {
      const moveBtn = document.createElement('button');
      moveBtn.className = 'mem-row-move';
      moveBtn.type = 'button';
      moveBtn.title = 'Move to Crew global (~/.claude/crew/) so all roles can read it.';
      moveBtn.textContent = '↑ move to global';
      moveBtn.addEventListener('click', async (ev) => {
        ev.stopPropagation();
        await promptMoveToCrew(e);
      });
      row.appendChild(moveBtn);
    }

    listEl.appendChild(row);
  }
}

async function selectEntry(e: MemoryEntry) {
  if (dirty && selected && !(await nativeConfirm('Discard unsaved changes?'))) return;
  selected = e;
  dirty = false;
  const a = api();
  const res = await a?.memoryRead?.({ path: e.path });
  currentContent = res?.content || '';
  const editor = document.getElementById('mem-editor') as HTMLTextAreaElement | null;
  if (editor) editor.value = currentContent;
  document.getElementById('mem-empty-state')?.classList.add('hidden');
  document.getElementById('mem-editor-pane')?.classList.remove('hidden');
  const title = document.getElementById('mem-editor-title');
  if (title) {
    const s = SCOPE_LABEL[e.scope];
    title.textContent = `${s.icon} ${e.path.replace(/^\/Users\/[^/]+/, '~')}`;
  }
  // Re-render the active list view so the selected row's highlight updates
  // without flipping back to all-files mode (the role-perspective view
  // would otherwise lose its filter and snap back to listing everything).
  if (viewMode === 'role' && selectedRoleView) {
    renderRoleView();
  } else {
    renderList((document.getElementById('mem-filter') as HTMLInputElement | null)?.value || '');
  }
}

// ---------- Role-perspective view ----------
//
// "By role" mode renders what a specific role would see (crew recall() + the
// Claude Code auto-memory pool) as collapsible sections. Wires into the
// same #mem-list container so the editor pane on the right keeps working —
// clicking a file row selects it exactly like all-files mode.
async function renderRoleView() {
  const listEl = document.getElementById('mem-list');
  if (!listEl || !selectedRoleView) return;
  renderSummaryBar();
  const a = api() as any;
  if (!a?.memoryRoleView) { listEl.innerHTML = '<div class="mem-empty">memoryRoleView API unavailable</div>'; return; }
  listEl.innerHTML = '<div class="mem-empty">Loading…</div>';
  const res = await a.memoryRoleView(selectedRoleView);
  if (!res?.ok) {
    listEl.innerHTML = `<div class="mem-empty">Failed: ${res?.error || 'unknown'}</div>`;
    return;
  }

  const findEntry = (path: string): MemoryEntry | null => entries.find((x) => x.path === path) || null;

  const fileRow = (e: MemoryEntry, label?: string): string => {
    const tip = label || e.role;
    return `
      <div class="mem-row scope-${e.scope}" data-path="${escapeAttr(e.path)}">
        <span class="mem-row-badge badge-${e.scope}">${e.scope}</span>
        <div class="mem-row-role">${escapeHtml(tip)}</div>
        <div class="mem-row-meta">${formatBytes(e.size)} · ${timeAgo(e.mtime)}</div>
      </div>`;
  };

  const autoBody = (() => {
    const files = res.autoMemory?.files || [];
    if (files.length === 0 && !res.autoMemory?.indexContent) return '<div class="mem-empty">(none)</div>';
    // Group by frontmatter type.
    const groups: Record<string, any[]> = {};
    for (const f of files) {
      const t = f.fmType || 'other';
      (groups[t] ||= []).push(f);
    }
    const typeOrder = ['user', 'feedback', 'rule', 'reference', 'gotcha', 'project', 'other'];
    const order = [...Object.keys(groups).filter((t) => typeOrder.includes(t)).sort((a, b) => typeOrder.indexOf(a) - typeOrder.indexOf(b)),
                   ...Object.keys(groups).filter((t) => !typeOrder.includes(t)).sort()];
    const indexRow = res.autoMemory?.indexContent
      ? `<div class="mem-row scope-cc-project" data-path="${escapeAttr(res.autoMemory.indexPath)}">
           <span class="mem-row-badge badge-cc-project">index</span>
           <div class="mem-row-role">MEMORY.md</div>
           <div class="mem-row-meta">${formatBytes(res.autoMemory.indexContent.length)}</div>
         </div>` : '';
    return indexRow + order.map((t) => `
      <div class="mem-role-subgroup">${escapeHtml(t)} (${groups[t].length})</div>
      ${groups[t].map((f) => {
        const entry = findEntry(`${res.autoMemory.dir}/${f.name}`);
        return entry ? fileRow(entry, f.fmName || f.name) : `
          <div class="mem-row scope-cc-project" data-path="${escapeAttr(res.autoMemory.dir + '/' + f.name)}">
            <span class="mem-row-badge badge-cc-project">${escapeHtml(f.fmType || '?')}</span>
            <div class="mem-row-role">${escapeHtml(f.fmName || f.name)}</div>
            <div class="mem-row-meta">${formatBytes(f.bytes)}</div>
          </div>`;
      }).join('')}
    `).join('');
  })();

  const sharedEntry = findEntry(res.projectShared.path);
  const rolePrivEntry = findEntry(res.rolePrivate.path);
  const crewRoleEntry = findEntry(res.crewRole.path);

  // Global + project CLAUDE.md entries
  const globalClaudeEntry = res.global?.claudeMd?.exists ? findEntry(res.global.claudeMd.path) : null;
  const globalMemoryEntry = res.global?.memoryMd?.exists ? findEntry(res.global.memoryMd.path) : null;
  const projectClaudeEntry = res.projectClaude?.exists ? findEntry(res.projectClaude.path) : null;

  const makeGlobalRow = (path: string, label: string, info: any, entry: MemoryEntry | null) => {
    if (!info?.exists) return '';
    if (entry) return fileRow(entry, label);
    return `<div class="mem-row scope-global" data-path="${escapeAttr(path)}">
      <span class="mem-row-badge badge-global">global</span>
      <div class="mem-row-role">${escapeHtml(label)}</div>
      <div class="mem-row-meta">${formatBytes(info.bytes)}</div>
    </div>`;
  };
  const globalRows = [
    makeGlobalRow(res.global?.claudeMd?.path, 'CLAUDE.md (global)', res.global?.claudeMd, globalClaudeEntry),
    makeGlobalRow(res.global?.memoryMd?.path, 'MEMORY.md (global)', res.global?.memoryMd, globalMemoryEntry),
  ].filter(Boolean);
  const globalBody = globalRows.length > 0 ? globalRows.join('') : `<div class="mem-empty">(none)</div>`;

  const sections: Array<[string, string, string, boolean]> = [
    ['claude', 'Claude global',
      globalBody,
      globalRows.length > 0],
    ...(res.projectClaude?.exists ? [['claude', 'Claude project (CLAUDE.md)',
      makeGlobalRow(res.projectClaude?.path, 'CLAUDE.md', res.projectClaude, projectClaudeEntry),
      true] as [string, string, string, boolean]] : []),
    ['crew', 'Crew role memory',
      rolePrivEntry ? fileRow(rolePrivEntry) : `<div class="mem-empty">No role memory yet</div>`,
      !!rolePrivEntry],
    ['crew', 'Crew global',
      (res.crewShared.files.length === 0) ? `<div class="mem-empty">(empty)</div>`
        : res.crewShared.files.map((f: any) => {
            const e = findEntry(`${res.crewShared.dir}/${f.name}`);
            return e ? fileRow(e) : `<div class="mem-row scope-crew-shared"><span class="mem-row-badge badge-crew-shared">crew</span><div class="mem-row-role">${escapeHtml(f.name)}</div></div>`;
          }).join(''),
      res.crewShared.files.length > 0],
    ['claude', 'Claude auto-memory',
      autoBody,
      (res.autoMemory?.files?.length || 0) > 0],
  ];

  listEl.innerHTML = sections.map(([key, title, body, hasContent]) => `
    <details class="mem-role-section" ${hasContent ? 'open' : ''}>
      <summary>
        <span class="mem-row-badge badge-${key}">${key}</span>
        ${escapeHtml(title)}
        <span class="mem-section-count">${hasContent ? 'open' : 'empty'}</span>
      </summary>
      <div class="mem-role-section-body">${body}</div>
    </details>
  `).join('');

  // Delegate row click → select entry (same selectEntry as all-files mode)
  listEl.querySelectorAll<HTMLDivElement>('.mem-row[data-path]').forEach((row) => {
    row.addEventListener('click', () => {
      const path = row.getAttribute('data-path') || '';
      const entry = entries.find((e) => e.path === path);
      if (entry) { selectEntry(entry); return; }
      // Entry not in scan results (e.g. project CLAUDE.md) — synthesize one
      if (path) selectEntry({ path, cwd: '', role: '', size: 0, mtime: Date.now(), scope: 'global' });
    });
  });
}

function escapeHtml(s: string): string {
  return (s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
}
function escapeAttr(s: string): string { return escapeHtml(s); }

async function populateRolePicker() {
  const sel = document.getElementById('mem-view-role') as HTMLSelectElement | null;
  if (!sel) return;
  const storage = await chrome.storage.local.get('agentRoles');
  const roles = (storage.agentRoles as Array<{ role: string; cwd?: string }>) || [];
  const prev = sel.value;
  sel.innerHTML = '';
  for (const r of roles) {
    if (!r.role) continue;
    const opt = document.createElement('option');
    opt.value = JSON.stringify({ role: r.role, cwd: r.cwd || '' });
    opt.textContent = r.role + (r.cwd ? ` (${r.cwd.replace(/^\/Users\/[^/]+/, '~')})` : '');
    sel.appendChild(opt);
  }
  if (prev) sel.value = prev;
}

function applyViewMode() {
  const roleSelect = document.getElementById('mem-view-role') as HTMLSelectElement | null;
  const roleRow = document.getElementById('mem-view-role-row') as HTMLDivElement | null;
  const filterInput = document.getElementById('mem-filter') as HTMLInputElement | null;
  if (!roleSelect || !roleRow) return;
  if (viewMode === 'role') {
    roleRow.style.display = '';
    if (filterInput) filterInput.style.display = 'none';
    if (!roleSelect.value && roleSelect.options.length > 0) roleSelect.value = roleSelect.options[0].value;
    if (roleSelect.value) {
      try { selectedRoleView = JSON.parse(roleSelect.value); } catch { selectedRoleView = null; }
      renderRoleView();
    }
  } else {
    roleRow.style.display = 'none';
    if (filterInput) filterInput.style.display = '';
    selectedRoleView = null;
    renderList(filterInput?.value || '');
  }
}

async function scan() {
  const a = api();
  if (!a?.memoryScan) { setStatus('Memory API not available', false); return; }
  // Collect candidate cwds: from agentRoles + projectRoot setting +
  // user-specified extra folders (Settings → Memory Scan Folders).
  const storage = await chrome.storage.local.get(['agentRoles', 'projectRoot', 'memoryScanFolders']);
  const roles: RoleConfig[] = storage.agentRoles || [];
  const cwds = new Set<string>();
  for (const r of roles) if (r.cwd?.trim()) cwds.add(r.cwd.trim());
  if (storage.projectRoot) cwds.add(storage.projectRoot);
  for (const p of (storage.memoryScanFolders as string[] | undefined) || []) {
    if (p?.trim()) cwds.add(p.trim());
  }
  const [res, hits] = await Promise.all([
    a.memoryScan({ cwds: Array.from(cwds) }),
    a.memoryGetHits?.() ?? {},
  ]);
  entries = res.entries || [];
  hitsData = hits || {};
  entries.sort((a, b) => b.mtime - a.mtime); // most-recently-written first
  if (viewMode === 'role' && selectedRoleView) {
    renderRoleView();
  } else {
    renderList((document.getElementById('mem-filter') as HTMLInputElement | null)?.value || '');
  }
}

async function saveCurrent() {
  if (!selected) return;
  const editor = document.getElementById('mem-editor') as HTMLTextAreaElement | null;
  if (!editor) return;
  const a = api();
  const res = await a?.memoryWrite?.({ path: selected.path, content: editor.value });
  if (res?.ok) {
    currentContent = editor.value;
    dirty = false;
    setStatus('Saved');
    updateDirtyIndicator();
    await scan();
  } else {
    setStatus(`Save failed: ${res?.error || 'unknown'}`, false);
  }
}

function updateDirtyIndicator() {
  const saveBtn = document.getElementById('btn-mem-save') as HTMLButtonElement | null;
  if (!saveBtn) return;
  saveBtn.disabled = !dirty;
  saveBtn.textContent = dirty ? 'Save *' : 'Save';
}

export function openMemoryViewer(): void {
  document.getElementById('mem-modal')?.classList.remove('hidden');
  // Default to all-files view
  if (!selectedRoleView) viewMode = 'all';
  document.querySelectorAll('.mem-view-tab').forEach((b) => {
    b.classList.toggle('active', (b as HTMLElement).dataset.mode === viewMode);
  });
  populateRolePicker().then(() => { applyViewMode(); scan(); });
  // First-time primer: show the scope explainer once, gated on a flag so
  // returning users don't see it every open. ? button reopens on demand.
  chrome.storage.local.get('memoryPrimerSeen', (res) => {
    if (!res.memoryPrimerSeen) {
      document.getElementById('mem-primer-dialog')?.classList.remove('hidden');
    }
  });
}

export function initMemoryViewer(): void {
  document.getElementById('btn-mem-back')?.addEventListener('click', async () => {
    if (dirty && !(await nativeConfirm('Discard unsaved changes?'))) return;
    document.getElementById('mem-modal')?.classList.add('hidden');
    dirty = false; selected = null;
  });
  document.getElementById('mem-backdrop')?.addEventListener('click', async () => {
    if (dirty && !(await nativeConfirm('Discard unsaved changes?'))) return;
    document.getElementById('mem-modal')?.classList.add('hidden');
    dirty = false; selected = null;
  });
  document.getElementById('btn-mem-refresh')?.addEventListener('click', () => scan());
  document.getElementById('btn-mem-save')?.addEventListener('click', () => saveCurrent());
  document.getElementById('btn-mem-revert')?.addEventListener('click', () => {
    const editor = document.getElementById('mem-editor') as HTMLTextAreaElement | null;
    if (editor) editor.value = currentContent;
    dirty = false; updateDirtyIndicator();
  });
  document.getElementById('mem-filter')?.addEventListener('input', (e) => {
    if (viewMode === 'all') renderList((e.target as HTMLInputElement).value);
  });

  document.querySelectorAll('.mem-view-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      viewMode = (btn as HTMLElement).dataset.mode as 'all' | 'role';
      document.querySelectorAll('.mem-view-tab').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      applyViewMode();
    });
  });
  document.getElementById('mem-view-role')?.addEventListener('change', (e) => {
    try { selectedRoleView = JSON.parse((e.target as HTMLSelectElement).value); }
    catch { selectedRoleView = null; }
    if (viewMode === 'role' && selectedRoleView) renderRoleView();
  });
  document.getElementById('mem-editor')?.addEventListener('input', () => {
    const editor = document.getElementById('mem-editor') as HTMLTextAreaElement | null;
    if (!editor) return;
    dirty = editor.value !== currentContent;
    updateDirtyIndicator();
  });
  document.getElementById('btn-open-memory')?.addEventListener('click', () => openMemoryViewer());
  document.getElementById('btn-sidebar-memory')?.addEventListener('click', () => openMemoryViewer());

  // Delete the currently-open memory file.
  document.getElementById('btn-mem-delete')?.addEventListener('click', async () => {
    if (!selected) return;
    if (!(await nativeConfirm(`Delete this memory file?\n\n${selected.path}\n\nThis can't be undone.`))) return;
    const a = api();
    const res = await a?.memoryDelete?.({ path: selected.path });
    if (res?.ok) {
      setStatus('Deleted');
      // Clear editor + reset selection, then rescan.
      selected = null;
      dirty = false;
      document.getElementById('mem-empty-state')?.classList.remove('hidden');
      document.getElementById('mem-editor-pane')?.classList.add('hidden');
      await scan();
    } else {
      setStatus(`Delete failed: ${res?.error || 'unknown'}`, false);
    }
  });

  // "+ New" — open the create dialog with a sensible default for each field.
  const newDialog = document.getElementById('mem-new-dialog');
  const scopeSelect = document.getElementById('mem-new-scope') as HTMLSelectElement | null;
  const cwdSelect = document.getElementById('mem-new-cwd') as HTMLSelectElement | null;
  const cwdLabel = document.getElementById('mem-new-cwd-label');
  const nameInput = document.getElementById('mem-new-name') as HTMLInputElement | null;
  const nameLabel = document.getElementById('mem-new-name-label');
  const contentInput = document.getElementById('mem-new-content') as HTMLTextAreaElement | null;
  const newStatus = newDialog?.querySelector('.mem-new-status') as HTMLElement | null;

  async function populateCwds() {
    if (!cwdSelect) return;
    const storage = await chrome.storage.local.get(['agentRoles', 'projectRoot', 'memoryScanFolders']);
    const roles = (storage.agentRoles as Array<{ cwd?: string }> | undefined) || [];
    const cwds = new Set<string>();
    for (const r of roles) if (r.cwd?.trim()) cwds.add(r.cwd.trim());
    if (storage.projectRoot) cwds.add(storage.projectRoot as string);
    for (const p of (storage.memoryScanFolders as string[] | undefined) || []) {
      if (p?.trim()) cwds.add(p.trim());
    }
    cwdSelect.innerHTML = '';
    if (cwds.size === 0) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = '(no cwds — set one on a role first)';
      cwdSelect.appendChild(opt);
      cwdSelect.disabled = true;
      return;
    }
    cwdSelect.disabled = false;
    for (const cwd of cwds) {
      const opt = document.createElement('option');
      opt.value = cwd;
      opt.textContent = cwd.replace(/^\/Users\/[^/]+/, '~');
      cwdSelect.appendChild(opt);
    }
  }

  function syncNewDialogFields() {
    if (!scopeSelect || !cwdLabel || !nameLabel || !nameInput) return;
    const scope = scopeSelect.value;
    // crew-shared now lives at ~/.claude/crew/shared/<slug>.md — needs name (slug).
    // crew-role lives at ~/.claude/crew/roles/<role>.md — needs name (role).
    const needsCwd = scope === 'shared' || scope === 'role' || scope === 'cc-project';
    const needsName = scope !== 'shared';
    cwdLabel.style.display = needsCwd ? '' : 'none';
    if (cwdSelect) cwdSelect.style.display = needsCwd ? '' : 'none';
    nameLabel.style.display = needsName ? '' : 'none';
    nameInput.style.display = needsName ? '' : 'none';
    if (!needsName) nameInput.value = '';
    if (newStatus) newStatus.textContent = '';
  }

  // Advanced-scope toggle: hide crew-* and Claude-native scopes by default
  // so newcomers only see the 2 common choices (role / shared). 90% of use
  // cases fit those two; the other 4 are opt-in via the checkbox.
  const advancedToggle = document.getElementById('mem-new-show-advanced') as HTMLInputElement | null;
  function applyAdvancedVisibility() {
    if (!scopeSelect) return;
    const show = !!advancedToggle?.checked;
    scopeSelect.classList.toggle('hide-advanced', !show);
    // If the current selection is an advanced scope and we're hiding them,
    // snap back to the default `role` so the user doesn't submit an option
    // they can no longer see.
    if (!show && scopeSelect.value && ['crew-role', 'crew-shared', 'global', 'cc-project'].includes(scopeSelect.value)) {
      scopeSelect.value = 'role';
      syncNewDialogFields();
    }
  }
  advancedToggle?.addEventListener('change', applyAdvancedVisibility);

  document.getElementById('btn-mem-new')?.addEventListener('click', async () => {
    if (!newDialog) return;
    await populateCwds();
    // Default to `role` (the most common scope for our 1:1 role-cwd users).
    // Was `global` historically but that's an advanced scope we now hide.
    if (scopeSelect) scopeSelect.value = 'role';
    if (advancedToggle) advancedToggle.checked = false;
    applyAdvancedVisibility();
    if (nameInput) nameInput.value = '';
    if (contentInput) contentInput.value = '';
    syncNewDialogFields();
    newDialog.classList.remove('hidden');
    setTimeout(() => nameInput?.focus(), 50);
  });
  scopeSelect?.addEventListener('change', syncNewDialogFields);
  document.getElementById('btn-mem-new-close')?.addEventListener('click', () => newDialog?.classList.add('hidden'));
  document.getElementById('btn-mem-new-cancel')?.addEventListener('click', () => newDialog?.classList.add('hidden'));
  newDialog?.querySelector('.mem-new-backdrop')?.addEventListener('click', () => newDialog.classList.add('hidden'));

  document.getElementById('btn-mem-new-create')?.addEventListener('click', async () => {
    if (!newDialog || !scopeSelect) return;
    const scope = scopeSelect.value as 'shared' | 'role' | 'global' | 'cc-project' | 'crew-shared' | 'crew-role';
    const name = nameInput?.value.trim() || '';
    const cwd = cwdSelect?.value || '';
    const content = contentInput?.value || '';
    const needsCwd = scope === 'shared' || scope === 'role' || scope === 'cc-project';
    const needsName = scope !== 'shared';
    if (needsCwd && !cwd) { if (newStatus) { newStatus.textContent = 'Pick a cwd.'; newStatus.style.color = '#f44'; } return; }
    if (needsName && !name) { if (newStatus) { newStatus.textContent = 'Enter a name.'; newStatus.style.color = '#f44'; } return; }
    const a = api();
    const res = await a?.memoryCreate?.({ scope, cwd: needsCwd ? cwd : undefined, name: needsName ? name : undefined, content });
    if (!res?.ok) {
      if (newStatus) { newStatus.textContent = res?.error || 'Unknown error'; newStatus.style.color = '#f44'; }
      return;
    }
    newDialog.classList.add('hidden');
    setStatus(`Created ${res.path}`);
    await scan();
    // Auto-select the newly created entry so the user can edit immediately.
    const created = entries.find((e) => e.path === res.path);
    if (created) selectEntry(created);
  });

  // ---------- Analyze dialog ----------
  const analyzeDialog = document.getElementById('mem-analyze-dialog');
  const analyzeStatus = document.getElementById('mem-analyze-summary');
  const analyzeResults = document.getElementById('mem-analyze-results');

  async function gatherCwds(): Promise<string[]> {
    const storage = await chrome.storage.local.get(['agentRoles', 'projectRoot', 'memoryScanFolders']);
    const cwds = new Set<string>();
    const roles = (storage.agentRoles as Array<{ cwd?: string }>) || [];
    for (const r of roles) if (r.cwd?.trim()) cwds.add(r.cwd.trim());
    if (storage.projectRoot) cwds.add(storage.projectRoot as string);
    for (const p of (storage.memoryScanFolders as string[] | undefined) || []) if (p?.trim()) cwds.add(p.trim());
    return Array.from(cwds);
  }

  function renderAnalyzeEntry(e: AnalyzedEntry): string {
    const shortPath = e.path.replace(/^\/Users\/[^/]+/, '~');
    const meta = [
      `<span class="mem-row-badge badge-${e.scope}">${e.scope}</span>`,
      e.author ? `<span class="mem-an-author">by:${escapeHtml(e.author)}</span>` : '<span class="mem-an-author mem-an-missing">(no author)</span>',
      e.date ? `<span class="mem-an-date">${escapeHtml(e.date)}</span>` : '',
      e.category ? `<span class="mem-an-cat">[${escapeHtml(e.category)}]</span>` : '',
    ].filter(Boolean).join(' ');
    return `
      <div class="mem-an-entry">
        <div class="mem-an-meta">${meta}</div>
        <div class="mem-an-content">${escapeHtml(e.content)}</div>
        <div class="mem-an-path" title="${escapeAttr(e.path)}">${escapeHtml(shortPath)}:${e.lineIndex + 1}</div>
      </div>
    `;
  }

  async function deleteAnalyzedLine(e: AnalyzedEntry): Promise<boolean> {
    const a = api() as any;
    if (!a?.memoryDeleteLine) { alert('deleteLine API unavailable'); return false; }
    const res = await a.memoryDeleteLine({ path: e.path, lineIndex: e.lineIndex, expectedRawLine: e.rawLine });
    if (!res?.ok) { alert(`Delete failed: ${res?.error || 'unknown'}`); return false; }
    return true;
  }

  async function runAnalyze() {
    if (!analyzeStatus || !analyzeResults) return;
    const staleDays = parseInt((document.getElementById('mem-analyze-stale-days') as HTMLInputElement | null)?.value || '90', 10) || 90;
    const sim = parseFloat((document.getElementById('mem-analyze-sim') as HTMLInputElement | null)?.value || '0.7') || 0.7;
    analyzeStatus.textContent = 'Analyzing…';
    analyzeResults.innerHTML = '';
    const a = api() as any;
    if (!a?.memoryAnalyze) { analyzeStatus.textContent = 'memoryAnalyze API unavailable'; return; }
    const cwds = await gatherCwds();
    const res = await a.memoryAnalyze({ cwds, staleDays, similarityThreshold: sim }) as AnalyzeResponse;
    if (!res?.ok) {
      analyzeStatus.textContent = `Failed: ${res?.error || 'unknown'}`;
      return;
    }
    const dups = res.duplicates || [];
    const stales = res.stale || [];
    const missing = res.missingAuthor || 0;
    analyzeStatus.innerHTML = `Scanned <b>${res.scanned}</b> entries across crew flat-log files. `
      + `Found <b>${dups.length}</b> duplicate pair${dups.length === 1 ? '' : 's'}, `
      + `<b>${stales.length}</b> stale (>${staleDays}d), `
      + `<b>${missing}</b> without author metadata.`;

    const dupHtml = dups.length === 0
      ? `<div class="mem-empty">No duplicate pairs at threshold ${sim.toFixed(2)}.</div>`
      : dups.map((p, i) => `
          <div class="mem-an-pair" data-pair="${i}">
            <div class="mem-an-pair-head">
              Similarity: <b>${(p.similarity * 100).toFixed(0)}%</b>
              <span class="mem-an-pair-actions">
                <button data-action="delete-a" data-pair="${i}">Delete A</button>
                <button data-action="delete-b" data-pair="${i}">Delete B</button>
                <button data-action="dismiss" data-pair="${i}">Keep both</button>
              </span>
            </div>
            <div class="mem-an-pair-body">
              <div class="mem-an-side"><div class="mem-an-side-label">A</div>${renderAnalyzeEntry(p.a)}</div>
              <div class="mem-an-side"><div class="mem-an-side-label">B</div>${renderAnalyzeEntry(p.b)}</div>
            </div>
          </div>
        `).join('');

    const staleHtml = stales.length === 0
      ? `<div class="mem-empty">No entries older than ${staleDays} days.</div>`
      : stales.map((s, i) => `
          <div class="mem-an-stale" data-stale="${i}">
            <div class="mem-an-stale-head">
              <span class="mem-an-age">${s.ageDays}d old</span>
              <button data-action="delete-stale" data-stale="${i}">Delete</button>
            </div>
            ${renderAnalyzeEntry(s.entry)}
          </div>
        `).join('');

    analyzeResults.innerHTML = `
      <details class="mem-an-section" open>
        <summary>Duplicates (${dups.length})</summary>
        <div class="mem-an-section-body">${dupHtml}</div>
      </details>
      <details class="mem-an-section" ${stales.length > 0 ? 'open' : ''}>
        <summary>Stale entries (${stales.length})</summary>
        <div class="mem-an-section-body">${staleHtml}</div>
      </details>
    `;

    // Wire action buttons via delegation.
    analyzeResults.querySelectorAll<HTMLButtonElement>('button[data-action]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const action = btn.dataset.action || '';
        if (action === 'delete-a' || action === 'delete-b') {
          const idx = parseInt(btn.dataset.pair || '-1', 10);
          const pair = dups[idx]; if (!pair) return;
          const target = action === 'delete-a' ? pair.a : pair.b;
          if (!(await nativeConfirm(`Delete this entry?\n\n${target.content}\n\n(${target.path}:${target.lineIndex + 1})`))) return;
          if (await deleteAnalyzedLine(target)) await runAnalyze();
        } else if (action === 'dismiss') {
          const idx = parseInt(btn.dataset.pair || '-1', 10);
          const row = analyzeResults.querySelector(`.mem-an-pair[data-pair="${idx}"]`);
          row?.remove();
        } else if (action === 'delete-stale') {
          const idx = parseInt(btn.dataset.stale || '-1', 10);
          const s = stales[idx]; if (!s) return;
          if (!(await nativeConfirm(`Delete this stale entry?\n\n${s.entry.content}\n\n(${s.ageDays} days old)`))) return;
          if (await deleteAnalyzedLine(s.entry)) await runAnalyze();
        }
      });
    });
  }

  document.getElementById('btn-mem-analyze')?.addEventListener('click', () => {
    analyzeDialog?.classList.remove('hidden');
    if (analyzeStatus) analyzeStatus.textContent = '';
    if (analyzeResults) analyzeResults.innerHTML = '';
    // Auto-run first time when opened.
    runAnalyze();
  });
  document.getElementById('btn-mem-analyze-close')?.addEventListener('click', () => analyzeDialog?.classList.add('hidden'));
  analyzeDialog?.querySelector('.mem-new-backdrop')?.addEventListener('click', () => analyzeDialog.classList.add('hidden'));
  document.getElementById('btn-mem-analyze-run')?.addEventListener('click', () => runAnalyze());

  // ---------- Primer (first-open onboarding) ----------
  const primerDialog = document.getElementById('mem-primer-dialog');
  const closePrimer = (markSeen: boolean) => {
    primerDialog?.classList.add('hidden');
    if (markSeen) chrome.storage.local.set({ memoryPrimerSeen: true });
  };
  document.getElementById('btn-mem-primer')?.addEventListener('click', () => {
    primerDialog?.classList.remove('hidden');
  });
  document.getElementById('btn-mem-primer-close')?.addEventListener('click', () => closePrimer(true));
  document.getElementById('btn-mem-primer-dismiss')?.addEventListener('click', () => closePrimer(true));
  primerDialog?.querySelector('.mem-new-backdrop')?.addEventListener('click', () => closePrimer(true));
}
