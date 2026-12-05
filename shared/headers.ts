interface HeaderEntry {
  name: string;
  value: string;
  enabled: boolean;
}

interface HeaderProfile {
  id: string;
  name: string;
  headers: HeaderEntry[];
  lastUsed?: number;
}

const STORAGE_KEY = 'headerProfiles';
const ACTIVE_KEY = 'activeHeaderProfile';

let profiles: HeaderProfile[] = [];
let activeId: string = '';
let editOpen = false;

// DOM refs (set in initHeaders)
let dropdownEl: HTMLElement;
let dropdownTriggerEl: HTMLElement;
let dropdownLabelEl: HTMLElement;
let dropdownMenuEl: HTMLElement;
let btnEdit: HTMLElement;
let btnAdd: HTMLElement;
let activeListEl: HTMLElement;
let editArea: HTMLElement;
let editNameEl: HTMLInputElement;
let btnDelete: HTMLElement;
let editListEl: HTMLElement;
let newNameEl: HTMLInputElement;
let newValueEl: HTMLInputElement;
let btnAddRow: HTMLElement;

// ========== Storage ==========
async function load() {
  const result = await chrome.storage.local.get([STORAGE_KEY, ACTIVE_KEY]);
  profiles = result[STORAGE_KEY] || [];
  activeId = result[ACTIVE_KEY] || '';
}

async function save() {
  await chrome.storage.local.set({ [STORAGE_KEY]: profiles, [ACTIVE_KEY]: activeId });
  renderActiveHeaders();
}

// ========== Render Dropdown ==========
function renderDropdown() {
  const active = profiles.find(p => p.id === activeId);
  dropdownLabelEl.textContent = active ? active.name : 'None';

  dropdownMenuEl.innerHTML = '';

  const noneItem = document.createElement('div');
  noneItem.className = 'hdr-dropdown-item' + (!activeId ? ' active' : '');
  noneItem.textContent = 'None';
  noneItem.addEventListener('mousedown', () => { activeId = ''; save(); renderDropdown(); renderActiveHeaders(); if (editOpen) renderEdit(); });
  dropdownMenuEl.appendChild(noneItem);

  const sorted = [...profiles].sort((a, b) => (b.lastUsed ?? 0) - (a.lastUsed ?? 0));
  for (const p of sorted) {
    const item = document.createElement('div');
    item.className = 'hdr-dropdown-item' + (p.id === activeId ? ' active' : '');
    item.textContent = p.name;
    item.addEventListener('mousedown', () => {
      const prof = profiles.find(x => x.id === p.id);
      if (prof) prof.lastUsed = Date.now();
      activeId = p.id;
      save();
      renderDropdown();
      renderActiveHeaders();
      if (editOpen) renderEdit();
    });
    dropdownMenuEl.appendChild(item);
  }
}

// ========== Render Active Summary ==========
function renderActiveHeaders() {
  if (!activeListEl) return;
  activeListEl.innerHTML = '';
  const p = profiles.find(x => x.id === activeId);
  if (!p) return;
  const enabled = p.headers.filter(h => h.enabled !== false && h.name);
  for (const h of enabled) {
    const el = document.createElement('div');
    el.className = 'header-active-item';
    el.innerHTML = `<span class="ha-name">${esc(h.name)}</span><span class="ha-value">${esc(h.value)}</span>`;
    activeListEl.appendChild(el);
  }
}

// ========== Render Edit ==========
function renderEdit() {
  const p = profiles.find(x => x.id === activeId);
  if (!p) { editArea.classList.add('hidden'); editOpen = false; return; }

  editNameEl.value = p.name;
  editListEl.innerHTML = '';

  for (let i = 0; i < p.headers.length; i++) {
    const h = p.headers[i];
    const row = document.createElement('div');
    row.className = 'header-row';

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = h.enabled !== false;
    cb.addEventListener('change', () => { h.enabled = cb.checked; save(); });

    const nameInput = document.createElement('input');
    nameInput.type = 'text';
    nameInput.value = h.name;
    nameInput.placeholder = 'Header name';
    nameInput.addEventListener('change', () => { h.name = nameInput.value.trim(); save(); });

    const valueInput = document.createElement('input');
    valueInput.type = 'text';
    valueInput.value = h.value;
    valueInput.placeholder = 'Value';
    valueInput.addEventListener('change', () => { h.value = valueInput.value; save(); });

    const delBtn = document.createElement('button');
    delBtn.className = 'header-row-delete';
    delBtn.textContent = '\u2715';
    delBtn.addEventListener('click', () => { p.headers.splice(i, 1); save(); renderEdit(); });

    row.append(cb, nameInput, valueInput, delBtn);
    editListEl.appendChild(row);
  }
}

function ensureExpanded() {
  const content = document.getElementById('headers-content');
  if (content?.classList.contains('hidden')) {
    content.classList.remove('hidden');
    document.getElementById('headers-chevron-down')?.classList.remove('hidden');
    document.getElementById('headers-chevron-right')?.classList.add('hidden');
  }
}

// ========== Dropdown hover (fixed positioning to escape overflow:hidden) ==========
let dropdownCloseTimer = 0;

function openDropdown() {
  clearTimeout(dropdownCloseTimer);
  const rect = dropdownTriggerEl.getBoundingClientRect();
  dropdownMenuEl.style.top = (rect.bottom + 2) + 'px';
  dropdownMenuEl.style.right = (window.innerWidth - rect.right) + 'px';
  dropdownEl.classList.add('open');
}

function closeDropdown() {
  dropdownEl.classList.remove('open');
}

function scheduleClose() {
  dropdownCloseTimer = window.setTimeout(closeDropdown, 120);
}

function toggleEdit() {
  if (!activeId) return;
  editOpen = !editOpen;
  editArea.classList.toggle('hidden', !editOpen);
  if (editOpen) { ensureExpanded(); renderEdit(); }
}

function esc(s: string): string {
  const d = document.createElement('div');
  d.textContent = s;
  return d.innerHTML;
}

// ========== Init ==========
export async function initHeaders() {
  // Grab DOM refs after DOM is ready
  dropdownEl = document.getElementById('headers-dropdown')!;
  dropdownTriggerEl = dropdownEl.querySelector('.hdr-dropdown-trigger')!;
  dropdownLabelEl = document.getElementById('headers-dropdown-label')!;
  dropdownMenuEl = document.getElementById('headers-dropdown-menu')!;
  btnEdit = document.getElementById('btn-headers-edit')!;

  // Hover open/close with fixed positioning (escapes overflow:hidden ancestors)
  dropdownTriggerEl.addEventListener('mouseenter', openDropdown);
  dropdownTriggerEl.addEventListener('mouseleave', scheduleClose);
  dropdownMenuEl.addEventListener('mouseenter', () => clearTimeout(dropdownCloseTimer));
  dropdownMenuEl.addEventListener('mouseleave', scheduleClose);
  btnAdd = document.getElementById('btn-headers-add')!;
  activeListEl = document.getElementById('headers-active-list')!;
  editArea = document.getElementById('headers-edit-area')!;
  editNameEl = document.getElementById('headers-edit-name') as HTMLInputElement;
  btnDelete = document.getElementById('btn-headers-delete')!;
  editListEl = document.getElementById('headers-edit-list')!;
  newNameEl = document.getElementById('header-new-name') as HTMLInputElement;
  newValueEl = document.getElementById('header-new-value') as HTMLInputElement;
  btnAddRow = document.getElementById('btn-header-add-row')!;

  await load();
  renderDropdown();
  renderActiveHeaders();

  btnEdit.addEventListener('click', () => toggleEdit());

  btnAdd.addEventListener('click', () => {
    const p: HeaderProfile = { id: crypto.randomUUID(), name: 'New Profile', headers: [] };
    profiles.push(p);
    activeId = p.id;
    save();
    renderDropdown();
    editOpen = true;
    editArea.classList.remove('hidden');
    ensureExpanded();
    renderEdit();
    editNameEl.focus();
    editNameEl.select();
  });

  btnDelete.addEventListener('click', () => {
    profiles = profiles.filter(x => x.id !== activeId);
    activeId = '';
    save();
    renderDropdown();
    editArea.classList.add('hidden');
    editOpen = false;
  });

  editNameEl.addEventListener('change', () => {
    const p = profiles.find(x => x.id === activeId);
    if (p) {
      p.name = editNameEl.value.trim() || 'Untitled';
      save();
      renderDropdown();
    }
  });

  btnAddRow.addEventListener('click', () => {
    const n = newNameEl.value.trim();
    if (!n) return;
    const p = profiles.find(x => x.id === activeId);
    if (!p) return;
    p.headers.push({ name: n, value: newValueEl.value, enabled: true });
    newNameEl.value = '';
    newValueEl.value = '';
    save();
    renderEdit();
  });

  newValueEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') btnAddRow.click();
  });

  // Import/Export toggle
  const ioArea = document.getElementById('headers-io-area')!;
  const ioText = document.getElementById('headers-io-text') as HTMLTextAreaElement;
  document.getElementById('btn-headers-io')!.addEventListener('click', () => {
    ioArea.classList.toggle('hidden');
  });

  // Import
  document.getElementById('btn-headers-do-import')!.addEventListener('click', () => {
    try {
      const data = JSON.parse(ioText.value);
      const imported = parseModHeaderFormat(Array.isArray(data) ? data : [data]);
      profiles.push(...imported);
      if (imported.length > 0) activeId = imported[0].id;
      save();
      renderDropdown();
      renderActiveHeaders();
      ioText.value = '';
      ioArea.classList.add('hidden');
    } catch (err) {
      ioText.style.borderColor = '#FF3B30';
      setTimeout(() => { ioText.style.borderColor = ''; }, 1500);
    }
  });

  // Export
  document.getElementById('btn-headers-do-export')!.addEventListener('click', () => {
    const data = profiles.map(p => ({
      title: p.name,
      version: 2,
      headers: p.headers.map(h => ({
        name: h.name,
        value: h.value,
        enabled: h.enabled !== false,
        appendMode: false,
      })),
      respHeaders: [],
    }));
    ioText.value = JSON.stringify(data, null, 2);
    ioText.select();
  });

  // Sync when storage changes (e.g. from settings page)
  chrome.storage.onChanged.addListener((changes) => {
    if (changes[STORAGE_KEY] || changes[ACTIVE_KEY]) {
      load().then(() => { renderDropdown(); renderActiveHeaders(); if (editOpen) renderEdit(); });
    }
  });
}

// Parse ModHeader JSON format into our profiles
function parseModHeaderFormat(data: any[]): HeaderProfile[] {
  return data.map((item: any) => ({
    id: crypto.randomUUID(),
    name: item.title || 'Imported',
    headers: (item.headers || []).map((h: any) => ({
      name: h.name || '',
      value: h.value || '',
      enabled: h.enabled !== false,
    })),
  }));
}
