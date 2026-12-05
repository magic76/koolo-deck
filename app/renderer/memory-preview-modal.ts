// "Preview recall() for this role" — opens a read-only modal showing what a
// given role would see across crew recall() + Claude Code auto-memory. The
// idea is to give the user a single pane that mirrors the role's actual
// perspective so they can decide what to curate without piecing
// together multiple filesystem hops themselves.

interface RoleViewFile { name: string; bytes: number; content: string; }
interface AutoMemEntry { name: string; bytes: number; mtime: number; fmName?: string; fmDescription?: string; fmType?: string; }
interface RoleViewResponse {
  ok: boolean;
  role?: string;
  cwd?: string;
  projectShared?: { path: string; exists: boolean; content: string; bytes: number };
  rolePrivate?:   { path: string; exists: boolean; content: string; bytes: number };
  crewShared?:    { dir: string; files: RoleViewFile[] };
  crewRole?:      { path: string; exists: boolean; content: string; bytes: number };
  autoMemory?:    { dir: string; indexPath: string; indexContent: string; files: AutoMemEntry[] };
  error?: string;
}

function api(): any { return (window as any).crewDeckAPI; }

function root(): HTMLDivElement {
  let el = document.getElementById('memory-preview-modal') as HTMLDivElement | null;
  if (!el) {
    el = document.createElement('div');
    el.id = 'memory-preview-modal';
    el.className = 'cd-modal hidden';
    document.body.appendChild(el);
  }
  return el;
}

function close() {
  const el = root();
  el.classList.add('hidden');
  el.innerHTML = '';
}

function escapeHtml(s: string): string {
  return (s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`;
  return `${(n / 1024 / 1024).toFixed(1)}MB`;
}

export async function openMemoryPreview(args: { role: string; cwd: string }): Promise<void> {
  const el = root();
  el.classList.remove('hidden');
  el.innerHTML = `
    <div class="rm-backdrop"></div>
    <div class="rm-panel rm-wide">
      <div class="rm-head">Memory preview: ${escapeHtml(args.role)}</div>
      <div class="rm-card"><div class="rm-loading">Loading…</div></div>
    </div>
  `;

  const res: RoleViewResponse = await api().memoryRoleView(args);
  if (!res.ok) {
    el.innerHTML = `
      <div class="rm-backdrop"></div>
      <div class="rm-panel">
        <div class="rm-head">Memory preview: ${escapeHtml(args.role)}</div>
        <div class="rm-card"><div class="rm-err">${escapeHtml(res.error || 'unknown error')}</div></div>
        <div class="rm-foot"><button class="rm-btn" id="mp-close">Close</button></div>
      </div>
    `;
    el.querySelector('#mp-close')!.addEventListener('click', close);
    return;
  }

  render(el, args, res);
}

function render(el: HTMLDivElement, args: { role: string; cwd: string }, v: RoleViewResponse) {
  const countAutoByType: Record<string, number> = {};
  for (const f of v.autoMemory?.files || []) {
    const t = f.fmType || 'other';
    countAutoByType[t] = (countAutoByType[t] ?? 0) + 1;
  }
  const autoTypesSummary = Object.entries(countAutoByType)
    .map(([t, n]) => `${t} ${n}`).join(' · ') || '(no files)';

  const sections = [
    section('Project shared (AGENTS.md)', 'badge-shared',
      v.projectShared?.exists
        ? `<pre class="mp-pre">${escapeHtml(v.projectShared.content)}</pre>`
        : `<div class="rm-dim">No AGENTS.md at ${escapeHtml(v.projectShared?.path || '')}</div>`,
      v.projectShared?.bytes ? formatBytes(v.projectShared.bytes) : '—',
    ),
    section('Role private (.claude/memory/<role>.md)', 'badge-role',
      v.rolePrivate?.exists
        ? `<pre class="mp-pre">${escapeHtml(v.rolePrivate.content)}</pre>`
        : `<div class="rm-dim">No role-private memory yet. Role writes to this via remember().</div>`,
      v.rolePrivate?.bytes ? formatBytes(v.rolePrivate.bytes) : '—',
    ),
    section('Crew cross-project shared', 'badge-crew-shared',
      (v.crewShared?.files?.length || 0) > 0
        ? (v.crewShared?.files || []).map((f) => `<details class="mp-det"><summary>${escapeHtml(f.name)} · ${formatBytes(f.bytes)}</summary><pre class="mp-pre">${escapeHtml(f.content)}</pre></details>`).join('')
        : `<div class="rm-dim">(empty)</div>`,
      `${(v.crewShared?.files || []).length} files`,
    ),
    section('Crew cross-project role', 'badge-crew-role',
      v.crewRole?.exists
        ? `<pre class="mp-pre">${escapeHtml(v.crewRole.content)}</pre>`
        : `<div class="rm-dim">No cross-project memory for this role yet.</div>`,
      v.crewRole?.bytes ? formatBytes(v.crewRole.bytes) : '—',
    ),
    section('Claude Code auto-memory (MEMORY.md + files)', 'badge-cc-project',
      `<details class="mp-det" open><summary>MEMORY.md (${formatBytes(v.autoMemory?.indexContent?.length || 0)})</summary><pre class="mp-pre">${escapeHtml(v.autoMemory?.indexContent || '(none)')}</pre></details>
       ${(v.autoMemory?.files || []).map((f) => `<div class="mp-file-row"><span class="mem-row-badge badge-cc-project">${escapeHtml(f.fmType || '?')}</span><code>${escapeHtml(f.name)}</code> <span class="rm-dim">${formatBytes(f.bytes)}${f.fmDescription ? ' — ' + escapeHtml(f.fmDescription).slice(0, 120) : ''}</span></div>`).join('')}`,
      `${(v.autoMemory?.files || []).length} files · ${autoTypesSummary}`,
    ),
  ].join('');

  el.innerHTML = `
    <div class="rm-backdrop"></div>
    <div class="rm-panel rm-wide">
      <div class="rm-head">
        Memory preview: ${escapeHtml(args.role)}
        <span class="rm-dim" style="font-weight:normal;font-size:12px;margin-left:8px">${escapeHtml(args.cwd)}</span>
      </div>
      ${sections}
      <div class="rm-foot">
        <button class="rm-btn" id="mp-close">Close</button>
      </div>
    </div>
  `;
  el.querySelector('#mp-close')!.addEventListener('click', close);
}

function section(title: string, badgeClass: string, inner: string, meta: string): string {
  return `
    <div class="rm-card">
      <div class="rm-title">
        <span class="mem-row-badge ${badgeClass}">${title.split(' ')[0]}</span>
        ${title}
        <span class="rm-dim" style="float:right;font-weight:normal">${meta}</span>
      </div>
      <div class="mp-body">${inner}</div>
    </div>
  `;
}
