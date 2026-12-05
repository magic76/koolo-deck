// Team Docs view — master/detail. Left pane lists ALL shared projects;
// right pane shows the selected project's content (notes/links/files) plus a
// team-assignment selector. Mounted into #team-docs-view.

import { teamGroups, saveTeams, saveProjects, sharedProjects, type TeamGroup, type TeamProject, type TeamLink } from './teams.js';

let currentProjectId: string | null = null;
let editMode = false;

function tauriInvoke(cmd: string, args: unknown): Promise<unknown> {
  const w = window as unknown as {
    __TAURI__?: { core?: { invoke: (c: string, a?: unknown) => Promise<unknown> } };
  };
  const invoke = w.__TAURI__?.core?.invoke;
  if (!invoke) return Promise.reject(new Error('Tauri not available'));
  return invoke(cmd, args);
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderMarkdown(md: string): string {
  const lines = escapeHtml(md).split('\n');
  const out: string[] = [];
  let inCode = false;
  let inList = false;
  const closeList = () => { if (inList) { out.push('</ul>'); inList = false; } };
  for (const line of lines) {
    if (line.trim().startsWith('```')) {
      closeList();
      out.push(inCode ? '</pre>' : '<pre class="td-code">');
      inCode = !inCode;
      continue;
    }
    if (inCode) { out.push(line); continue; }
    const h = line.match(/^(#{1,4})\s+(.*)$/);
    if (h) { closeList(); const l = h[1].length; out.push(`<h${l + 2}>${inline(h[2])}</h${l + 2}>`); continue; }
    const li = line.match(/^\s*[-*]\s+(.*)$/);
    if (li) { if (!inList) { out.push('<ul>'); inList = true; } out.push(`<li>${inline(li[1])}</li>`); continue; }
    closeList();
    if (line.trim() === '') { out.push(''); continue; }
    out.push(`<p>${inline(line)}</p>`);
  }
  closeList();
  if (inCode) out.push('</pre>');
  return out.join('\n');
}

function inline(s: string): string {
  return s
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\*([^*]+)\*/g, '<em>$1</em>')
    .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
}

function currentProject(): TeamProject | null {
  return sharedProjects.find((p) => p.id === currentProjectId) || null;
}

export function openTeamDocs(teamId: string, projectId?: string): void {
  const t = teamGroups.find((g) => g.id === teamId);
  currentProjectId = projectId || t?.activeProjectId || sharedProjects[0]?.id || null;
  editMode = false;
  document.getElementById('terminal-view')?.classList.add('hidden');
  document.getElementById('roles-view')?.classList.add('hidden');
  document.getElementById('settings-view')?.classList.add('hidden');
  document.getElementById('team-docs-view')?.classList.remove('hidden');
  render();
}

export function closeTeamDocs(): void {
  currentProjectId = null;
  document.getElementById('team-docs-view')?.classList.add('hidden');
  document.getElementById('terminal-view')?.classList.remove('hidden');
}

function setMode(edit: boolean): void {
  editMode = edit;
  render();
}

function selectProject(id: string): void {
  currentProjectId = id;
  editMode = false;
  render();
}

async function newProject(): Promise<void> {
  const n = sharedProjects.length + 1;
  const p: TeamProject = { id: crypto.randomUUID(), name: `Project ${n}`, createdAt: Date.now() };
  await saveProjects([...sharedProjects, p]);
  currentProjectId = p.id;
  editMode = false;
  render();
  openManageBar();
}

function openManageBar(): void {
  const p = currentProject();
  if (!p) return;
  const bar = document.getElementById('team-docs-manage-bar')!;
  const rename = document.getElementById('team-docs-rename') as HTMLInputElement;
  rename.value = p.name;
  disarmDelete();
  bar.classList.remove('hidden');
}
function closeManageBar(): void {
  disarmDelete();
  document.getElementById('team-docs-manage-bar')?.classList.add('hidden');
}
function disarmDelete(): void {
  deleteArmed = false;
  document.querySelectorAll('.td-delete').forEach((b) => { b.textContent = 'Delete'; });
}

async function renameProject(): Promise<void> {
  const p = currentProject();
  if (!p) return;
  const rename = document.getElementById('team-docs-rename') as HTMLInputElement;
  const name = rename.value.trim();
  if (!name) return;
  p.name = name;
  await saveProjects(sharedProjects.map((x) => (x.id === p.id ? p : x)));
  closeManageBar();
  render();
}

let deleteArmed = false;

async function deleteProject(): Promise<void> {
  const p = currentProject();
  if (!p) return;
  if (!deleteArmed) {
    deleteArmed = true;
    document.querySelectorAll('.td-delete').forEach((b) => { b.textContent = 'Confirm?'; });
    return;
  }
  const remaining = sharedProjects.filter((x) => x.id !== p.id);
  await saveProjects(remaining);
  for (const t of teamGroups) if (t.activeProjectId === p.id) t.activeProjectId = remaining[0]?.id;
  await saveTeams([...teamGroups]);
  currentProjectId = remaining[0]?.id || null;
  editMode = false;
  closeManageBar();
  render();
}

async function assignToTeam(teamId: string): Promise<void> {
  const p = currentProject();
  if (!p || !teamId) return;
  const t = teamGroups.find((g) => g.id === teamId);
  if (!t) return;
  t.activeProjectId = p.id;
  await saveTeams([...teamGroups]);
  render();
}

function render(): void {
  const proj = currentProject();
  const title = document.getElementById('team-docs-title')!;
  const body = document.getElementById('team-docs-body')!;
  title.textContent = proj?.name || 'Team Docs';
  body.innerHTML = '';

  const list = document.createElement('div');
  list.className = 'td-list';
  for (const p of sharedProjects) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'td-proj' + (p.id === currentProjectId ? ' active' : '');
    b.textContent = p.name;
    b.title = p.name;
    b.addEventListener('click', () => selectProject(p.id));
    list.appendChild(b);
  }
  if (!sharedProjects.length) {
    const e = document.createElement('div');
    e.className = 'td-empty';
    e.textContent = 'No projects yet. Use + New.';
    list.appendChild(e);
  }
  body.appendChild(list);

  const main = document.createElement('div');
  main.className = 'td-main';
  if (!proj) {
    main.appendChild(empty('Select or create a project.'));
    body.appendChild(main);
    return;
  }

  main.appendChild(renderActions());
  main.appendChild(renderAssign(proj));
  if (editMode) renderEdit(proj, main);
  else renderRead(proj, main);
  body.appendChild(main);
}

function renderActions(): HTMLElement {
  const row = document.createElement('div');
  row.className = 'td-actions';
  const rename = document.createElement('button');
  rename.type = 'button';
  rename.className = 'td-action-btn';
  rename.textContent = 'Rename';
  rename.addEventListener('click', openManageBar);
  const del = document.createElement('button');
  del.type = 'button';
  del.className = 'td-action-btn td-delete';
  del.textContent = 'Delete';
  del.addEventListener('click', () => { void deleteProject(); });
  const edit = document.createElement('button');
  edit.type = 'button';
  edit.className = 'td-action-btn td-edit';
  edit.textContent = editMode ? 'Read' : 'Edit';
  edit.addEventListener('click', () => setMode(!editMode));
  row.append(rename, del, edit);
  return row;
}

function renderAssign(proj: TeamProject): HTMLElement {
  const wrap = document.createElement('div');
  wrap.className = 'td-assign';

  const using = teamGroups.filter((t) => t.activeProjectId === proj.id);
  const label = document.createElement('span');
  label.className = 'td-assign-label';
  label.textContent = 'Teams:';
  wrap.appendChild(label);

  if (using.length) {
    for (const t of using) {
      const chip = document.createElement('span');
      chip.className = 'td-team-chip';
      chip.textContent = t.name;
      wrap.appendChild(chip);
    }
  } else {
    const none = document.createElement('span');
    none.className = 'td-empty';
    none.textContent = 'not assigned';
    wrap.appendChild(none);
  }

  const sel = document.createElement('select');
  sel.className = 'td-assign-select';
  const ph = document.createElement('option');
  ph.value = '';
  ph.textContent = '+ assign to team…';
  sel.appendChild(ph);
  for (const t of teamGroups) {
    const opt = document.createElement('option');
    opt.value = t.id;
    opt.textContent = t.name;
    sel.appendChild(opt);
  }
  sel.addEventListener('change', () => { void assignToTeam(sel.value); });
  wrap.appendChild(sel);
  return wrap;
}

function renderRead(proj: TeamProject, main: HTMLElement): void {
  const notesSec = document.createElement('section');
  notesSec.className = 'td-section';
  notesSec.innerHTML = '<h3>Notes</h3>';
  if (proj.notes?.trim()) {
    const n = document.createElement('div');
    n.className = 'td-markdown';
    n.innerHTML = renderMarkdown(proj.notes);
    notesSec.appendChild(n);
  } else {
    notesSec.appendChild(empty('No notes yet. Switch to Edit to add.'));
  }
  main.appendChild(notesSec);

  const linksSec = document.createElement('section');
  linksSec.className = 'td-section';
  linksSec.innerHTML = '<h3>Links</h3>';
  if (proj.links?.length) {
    const ul = document.createElement('ul');
    ul.className = 'td-links';
    for (const l of proj.links) {
      const li = document.createElement('li');
      const a = document.createElement('a');
      a.href = l.url;
      a.target = '_blank';
      a.rel = 'noopener';
      a.textContent = l.label || l.url;
      li.appendChild(a);
      ul.appendChild(li);
    }
    linksSec.appendChild(ul);
  } else {
    linksSec.appendChild(empty('No links yet.'));
  }
  main.appendChild(linksSec);

  const filesSec = document.createElement('section');
  filesSec.className = 'td-section';
  filesSec.innerHTML = '<h3>Files</h3>';
  if (proj.files?.length) {
    for (const path of proj.files) filesSec.appendChild(fileCard(path));
  } else {
    filesSec.appendChild(empty('No files yet.'));
  }
  main.appendChild(filesSec);
}

function empty(msg: string): HTMLElement {
  const d = document.createElement('div');
  d.className = 'td-empty';
  d.textContent = msg;
  return d;
}

function fileCard(path: string): HTMLElement {
  const card = document.createElement('div');
  card.className = 'td-file';
  const head = document.createElement('div');
  head.className = 'td-file-head';
  const name = document.createElement('span');
  name.className = 'td-file-name';
  name.textContent = path.replace(/^\/Users\/[^/]+/, '~');
  name.title = path;
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.textContent = 'Preview';
  head.append(name, toggle);
  const pre = document.createElement('pre');
  pre.className = 'td-file-content hidden';
  card.append(head, pre);
  let loaded = false;
  toggle.addEventListener('click', async () => {
    if (pre.classList.contains('hidden')) {
      pre.classList.remove('hidden');
      toggle.textContent = 'Hide';
      if (!loaded) {
        pre.textContent = 'Loading…';
        try {
          const content = (await tauriInvoke('read_file_content', { args: { path } })) as string;
          pre.textContent = content.length > 20000
            ? content.slice(0, 20000) + '\n\n… (truncated at 20000 chars)'
            : content;
        } catch (e) {
          pre.textContent = `Failed to read: ${e}`;
        }
        loaded = true;
      }
    } else {
      pre.classList.add('hidden');
      toggle.textContent = 'Preview';
    }
  });
  return card;
}

function renderEdit(proj: TeamProject, main: HTMLElement): void {
  const notesTa = document.createElement('textarea');
  notesTa.className = 'td-edit-notes';
  notesTa.rows = 12;
  notesTa.value = proj.notes || '';
  main.append(label('Notes (markdown)'), notesTa);

  main.appendChild(label('Links'));
  const linksWrap = document.createElement('div');
  linksWrap.className = 'td-edit-links';
  const links: TeamLink[] = (proj.links || []).map((l) => ({ ...l }));
  const renderLinks = () => {
    linksWrap.innerHTML = '';
    links.forEach((l, i) => {
      const row = document.createElement('div');
      row.className = 'td-edit-link-row';
      const lab = document.createElement('input');
      lab.type = 'text'; lab.placeholder = 'label'; lab.value = l.label;
      lab.addEventListener('input', () => { links[i].label = lab.value; });
      const url = document.createElement('input');
      url.type = 'text'; url.placeholder = 'https://…'; url.value = l.url;
      url.addEventListener('input', () => { links[i].url = url.value; });
      const del = document.createElement('button');
      del.type = 'button'; del.textContent = '×';
      del.addEventListener('click', () => { links.splice(i, 1); renderLinks(); });
      row.append(lab, url, del);
      linksWrap.appendChild(row);
    });
    const add = document.createElement('button');
    add.type = 'button'; add.textContent = '+ add link'; add.className = 'td-add';
    add.addEventListener('click', () => { links.push({ label: '', url: '' }); renderLinks(); });
    linksWrap.appendChild(add);
  };
  renderLinks();
  main.appendChild(linksWrap);

  main.appendChild(label('Files (paths)'));
  const filesWrap = document.createElement('div');
  filesWrap.className = 'td-edit-files';
  const files: string[] = [...(proj.files || [])];
  const renderFiles = () => {
    filesWrap.innerHTML = '';
    files.forEach((f, i) => {
      const row = document.createElement('div');
      row.className = 'td-edit-file-row';
      const inp = document.createElement('input');
      inp.type = 'text'; inp.placeholder = '/path/to/file.md'; inp.value = f;
      inp.addEventListener('input', () => { files[i] = inp.value; });
      const del = document.createElement('button');
      del.type = 'button'; del.textContent = '×';
      del.addEventListener('click', () => { files.splice(i, 1); renderFiles(); });
      row.append(inp, del);
      filesWrap.appendChild(row);
    });
    const add = document.createElement('button');
    add.type = 'button'; add.textContent = '+ add file'; add.className = 'td-add';
    add.addEventListener('click', () => { files.push(''); renderFiles(); });
    filesWrap.appendChild(add);
  };
  renderFiles();
  main.appendChild(filesWrap);

  const save = document.createElement('button');
  save.type = 'button';
  save.className = 'td-save';
  save.textContent = 'Save';
  save.addEventListener('click', async () => {
    proj.notes = notesTa.value;
    proj.links = links.filter((l) => l.url.trim());
    proj.files = files.map((f) => f.trim()).filter(Boolean);
    await saveProjects(sharedProjects.map((x) => (x.id === proj.id ? proj : x)));
    setMode(false);
  });
  main.appendChild(save);
}

function label(text: string): HTMLElement {
  const l = document.createElement('div');
  l.className = 'td-label';
  l.textContent = text;
  return l;
}

export function initTeamDocs(): void {
  document.getElementById('btn-team-docs-back')?.addEventListener('click', closeTeamDocs);
  document.getElementById('btn-team-docs-new')?.addEventListener('click', () => { void newProject(); });
  document.getElementById('btn-team-docs-manage-close')?.addEventListener('click', closeManageBar);
  document.getElementById('btn-team-docs-rename-apply')?.addEventListener('click', () => { void renameProject(); });
}
