/**
 * Request Headers UI — the read-only "current headers" card that sits at the
 * top of the companion panel, and the editor drawer that slides in from the
 * right edge of the page.
 *
 * Why a drawer and not the panel: the panel is 460px wide and the editor
 * used to live inside it at 10-11px with a separate preview/edit mode, an
 * "Edit All" textarea and prompt()/confirm() dialogs. The drawer gives the
 * table room (14px, value column twice the name column, values wrap instead
 * of truncating) and edits in place with autosave.
 *
 * The drawer gets its own shadow host on document.documentElement for the
 * same reason the modal does (see ensureCrewModalHost in content.ts): the
 * panel's backdrop-filter makes it the containing block for fixed children.
 *
 * Storage contract is unchanged: chrome.storage.local `headerProfiles` +
 * `activeHeaderProfile`. The service worker watches those keys to rebuild
 * the DNR rule and mirror the file, so every write here applies live.
 */

import { TOKENS } from './theme.js';

export interface HeaderEntry { name: string; value: string; enabled?: boolean; }
export interface HeaderProfile { id: string; name: string; headers: HeaderEntry[]; targetUrl?: string; }

type OpenModal = (
  title: string,
  bodyHtml: string,
  onSave: (body: HTMLElement) => Promise<void> | void,
  opts?: { saveLabel?: string; hideSave?: boolean },
) => void;

const DRAWER_MAX_WIDTH = 560;
const SAVE_DEBOUNCE_MS = 250;

function esc(s: string): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

async function loadState(): Promise<{ profiles: HeaderProfile[]; active: string }> {
  const { headerProfiles = [], activeHeaderProfile = '' } = await chrome.storage.local.get([
    'headerProfiles',
    'activeHeaderProfile',
  ]);
  return { profiles: headerProfiles as HeaderProfile[], active: activeHeaderProfile as string };
}

async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // Some origins block the async clipboard API via permissions-policy.
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); } catch { /* give up */ }
    document.body.removeChild(ta);
  }
}

const enabledLines = (p: HeaderProfile | undefined) =>
  (p ? p.headers.filter((h) => h.enabled !== false && h.name.trim()) : [])
    .map((h) => `${h.name}: ${h.value}`)
    .join('\n');

function profileOptions(profiles: HeaderProfile[], active: string): string {
  const count = (p: HeaderProfile) => p.headers.filter((h) => h.enabled !== false && h.name.trim()).length;
  return [
    `<option value="" ${active ? '' : 'selected'}>（不帶 header）</option>`,
    ...profiles.map((p) =>
      `<option value="${esc(p.id)}" ${p.id === active ? 'selected' : ''}>${esc(p.name)}（${count(p)} 個啟用）</option>`),
  ].join('');
}

// ============================================================================
// Current-headers card (inside the panel)
// ============================================================================

export const HEADERS_VIEW_CSS = `
    .headers-view {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--r);
      padding: 10px 12px;
      font-size: var(--fs);
    }
    .headers-view.hidden { display: none; }
    .headers-view .hv-head { display: flex; align-items: center; gap: 8px; margin-bottom: 6px; }
    .headers-view .hv-label { color: var(--muted); font-size: 12px; flex: 0 0 auto; }
    .headers-view .hv-select {
      flex: 1 1 auto; min-width: 0;
      background: var(--surface-2); color: var(--text);
      border: 1px solid var(--border-strong); border-radius: 6px;
      padding: 4px 6px; font-size: 13px; font-family: inherit; outline: none; cursor: pointer;
    }
    .headers-view .hv-select:focus { border-color: var(--accent); }
    .headers-view .hv-edit {
      flex: 0 0 auto; background: var(--surface-2); border: 1px solid var(--border-strong); color: var(--text);
      border-radius: var(--r); padding: 5px 10px; font-size: var(--fs); cursor: pointer; font-family: inherit;
    }
    .headers-view .hv-edit:hover { border-color: var(--accent-line); }
    .headers-view .hv-list { cursor: copy; border-radius: 6px; }
    .headers-view .hv-list:hover { background: var(--accent-soft); }
    .headers-view .hv-row {
      display: flex; gap: 10px; padding: 5px 2px; font-size: 13px;
      border-bottom: 1px dashed rgba(255, 255, 255, 0.08);
      user-select: text;
    }
    .headers-view .hv-row:last-child { border-bottom: none; }
    .headers-view .hv-row code {
      color: var(--accent-text); flex: 0 0 auto; min-width: 110px;
      font-family: var(--mono);
    }
    .headers-view .hv-row span { word-break: break-all; color: var(--text); }
    .headers-view .hv-note { color: var(--faint); font-size: 12px; margin-top: 6px; }
`;

/** Paint the card into `container`. Call again whenever storage changes. */
export async function renderHeadersView(container: HTMLElement, onEdit: () => void): Promise<void> {
  const { profiles, active } = await loadState();
  const profile = profiles.find((p) => p.id === active);
  const on = profile ? profile.headers.filter((h) => h.enabled !== false && h.name.trim()) : [];
  const off = profile ? profile.headers.length - on.length : 0;

  const list = !profile
    ? `<div class="hv-note">目前沒有帶任何 header。</div>`
    : on.length === 0
      ? `<div class="hv-note">這個 profile 沒有啟用中的 header。</div>`
      : `<div class="hv-list" title="點一下複製全部">${on.map((h) =>
          `<div class="hv-row"><code>${esc(h.name)}</code><span>${esc(h.value)}</span></div>`).join('')}</div>`;

  container.innerHTML = `
    <div class="hv-head">
      <span class="hv-label">目前 header</span>
      <select class="hv-select">${profileOptions(profiles, active)}</select>
      <button class="hv-edit" type="button">✎ 編輯</button>
    </div>
    ${list}
    ${off > 0 ? `<div class="hv-note">另有 ${off} 個停用中，已隱藏</div>` : ''}
  `;

  const sel = container.querySelector('.hv-select') as HTMLSelectElement;
  sel.addEventListener('change', () => { chrome.storage.local.set({ activeHeaderProfile: sel.value }); });
  (container.querySelector('.hv-edit') as HTMLButtonElement).addEventListener('click', onEdit);
  const listEl = container.querySelector('.hv-list') as HTMLDivElement | null;
  listEl?.addEventListener('click', async () => {
    // A drag-select is the user copying one value by hand; don't overwrite it.
    if (String(window.getSelection() || '')) return;
    await copyText(enabledLines(profile));
    const note = document.createElement('div');
    note.className = 'hv-note';
    note.textContent = `已複製 ${on.length} 個 header`;
    container.appendChild(note);
    setTimeout(() => note.remove(), 1200);
  });
}

// ============================================================================
// Editor drawer
// ============================================================================

const DRAWER_CSS = `
  :host { all: initial; ${TOKENS} }
  .dr {
    position: fixed; top: 0; right: 0; bottom: 0;
    box-sizing: border-box;
    background: var(--bg); color: var(--text);
    box-shadow: -8px 0 32px rgba(0, 0, 0, 0.35);
    padding: 16px 18px 24px;
    overflow-y: auto;
    font-family: var(--sans);
    font-size: 14px;
    transform: translateX(105%);
    transition: transform 0.18s ease-out;
  }
  .dr.open { transform: none; }
  button { font-family: inherit; }
  .ehd { display: flex; align-items: center; gap: 10px; margin-bottom: 14px; }
  .ehd h3 { margin: 0; font-size: 16px; font-weight: 600; }
  .saved { color: var(--ok); font-size: 12px; }
  .done {
    margin-left: auto; background: var(--accent); border: none; color: #fff;
    border-radius: 7px; padding: 6px 14px; font-size: 13px; cursor: pointer;
  }
  .done:hover { background: var(--accent-hover); }
  .btn {
    background: var(--surface-2); border: 1px solid var(--border-strong); color: var(--text);
    border-radius: 7px; padding: 6px 12px; font-size: 13px; cursor: pointer; white-space: nowrap;
  }
  .btn:hover { border-color: var(--accent); }
  .btn.danger { color: var(--danger); }
  .btn.danger.armed { background: var(--danger-soft); color: #fff; border-color: var(--danger); }
  .psel { display: flex; gap: 8px; align-items: center; margin-bottom: 12px; }
  select, .field input {
    background: var(--surface); color: var(--text); border: 1px solid var(--border); border-radius: 6px;
    font-size: 14px; font-family: inherit; outline: none;
  }
  select { flex: 1; min-width: 0; padding: 7px 8px; cursor: pointer; }
  select:focus, .field input:focus { border-color: var(--accent); }
  .field { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; }
  .field > span { color: var(--muted); font-size: 13px; flex: 0 0 64px; }
  .field input { flex: 1; min-width: 0; padding: 6px 9px; }
  .cols, .row {
    display: grid; grid-template-columns: 40px minmax(0, 1fr) minmax(0, 2fr) 24px; gap: 8px;
  }
  .cols {
    color: var(--faint); font-size: 12px; padding: 10px 0 4px;
    border-bottom: 1px solid var(--border); margin-top: 6px;
  }
  .row { align-items: start; padding: 5px 0; }
  .row input, .row textarea {
    width: 100%; min-width: 0; box-sizing: border-box;
    background: var(--surface); border: 1px solid var(--border); color: var(--text); border-radius: 6px;
    padding: 7px 9px; font-size: 14px; font-family: var(--mono); outline: none;
  }
  .row textarea {
    display: block; resize: none; overflow: hidden; line-height: 1.4; height: 34px;
    word-break: break-all;
  }
  .row input:focus, .row textarea:focus { border-color: var(--accent); }
  .row.off input, .row.off textarea { opacity: 0.4; }
  .tg {
    width: 34px; height: 20px; margin-top: 7px; border-radius: 999px; border: none; padding: 0;
    background: var(--border-strong); position: relative; cursor: pointer;
  }
  .tg::after {
    content: ''; position: absolute; top: 2px; left: 2px; width: 16px; height: 16px;
    border-radius: 50%; background: #fff; transition: left 0.15s;
  }
  .tg.on { background: var(--ok); }
  .tg.on::after { left: 16px; }
  .del {
    margin-top: 6px; background: none; border: none; color: var(--faint);
    font-size: 15px; cursor: pointer; padding: 2px;
  }
  .del:hover { color: var(--danger); }
  .add {
    margin-top: 8px; background: none; border: none; padding: 4px 0;
    color: var(--accent-text); font-size: 14px; cursor: pointer;
  }
  .hint { color: var(--faint); font-size: 12px; margin-top: 12px; line-height: 1.6; }
  .empty { color: var(--muted); font-size: 14px; padding: 16px 0; }
  .ft { display: flex; gap: 8px; margin-top: 16px; flex-wrap: wrap; }
  .ft .sp { flex: 1; }
  .io { margin-top: 12px; }
  .io.hidden { display: none; }
  .io textarea {
    width: 100%; box-sizing: border-box; min-height: 120px;
    background: var(--surface); border: 1px solid var(--border); color: var(--text); border-radius: 6px;
    padding: 8px; font-size: 12px; font-family: var(--mono); resize: vertical; outline: none;
  }
  .io-actions { display: flex; gap: 8px; align-items: center; margin-top: 6px; }
  .io-msg { font-size: 12px; }
`;

let drawerHost: HTMLDivElement | null = null;
let drawerEl: HTMLDivElement | null = null;
let panelRef: HTMLElement | null = null;
let panelPrevStyle: { left: string; top: string; right: string; bottom: string } | null = null;
let onResize: (() => void) | null = null;

export function isHeadersDrawerOpen(): boolean {
  return !!drawerEl;
}

const drawerWidth = () => Math.min(DRAWER_MAX_WIDTH, Math.round(window.innerWidth * 0.9));

/** Slide the panel left out of the drawer's way when both fit side by side;
 *  otherwise leave it where it is and let the drawer cover it. */
function placePanel(): void {
  if (!panelRef || !drawerEl) return;
  const rect = panelRef.getBoundingClientRect();
  const dw = drawerWidth();
  const fits = window.innerWidth >= dw + rect.width + 48;
  const overlaps = rect.right > window.innerWidth - dw - 16;
  if (!fits || !overlaps) return;
  if (!panelPrevStyle) {
    panelPrevStyle = {
      left: panelRef.style.left, top: panelRef.style.top,
      right: panelRef.style.right, bottom: panelRef.style.bottom,
    };
  }
  panelRef.style.top = `${rect.top}px`;
  panelRef.style.bottom = 'auto';
  panelRef.style.right = 'auto';
  panelRef.style.left = `${window.innerWidth - dw - 16 - rect.width}px`;
}

function restorePanel(): void {
  if (panelRef && panelPrevStyle) Object.assign(panelRef.style, panelPrevStyle);
  panelPrevStyle = null;
}

export function closeHeadersDrawer(): void {
  if (!drawerHost) return;
  // Close fires flush via the drawer's own handler; this is the hard teardown.
  if (onResize) window.removeEventListener('resize', onResize);
  onResize = null;
  restorePanel();
  try { drawerHost.remove(); } catch { /* ignore */ }
  drawerHost = null;
  drawerEl = null;
  panelRef = null;
}

/** Open the editor drawer. `panel` is the companion panel's fixed root, which
 *  gets nudged left while the drawer is open and put back on close. */
export async function openHeadersDrawer(panel: HTMLElement | null, openModal: OpenModal): Promise<void> {
  if (drawerHost) return;
  let { profiles, active } = await loadState();

  drawerHost = document.createElement('div');
  drawerHost.style.cssText = 'all: initial; position: fixed; z-index: 2147483647;';
  const shadow = drawerHost.attachShadow({ mode: 'open' });
  const style = document.createElement('style');
  style.textContent = DRAWER_CSS;
  shadow.appendChild(style);
  const dr = document.createElement('div');
  dr.className = 'dr';
  dr.style.width = `${drawerWidth()}px`;
  shadow.appendChild(dr);
  document.documentElement.appendChild(drawerHost);
  drawerEl = dr;
  panelRef = panel;

  // Same guard as the panel: page hotkeys (GitHub `s`, `/`, …) see the shadow
  // host as the event target and fire while the user types in the drawer.
  const stopIfTyping = (ev: Event) => {
    const t = (ev as KeyboardEvent).composedPath()[0];
    if (t instanceof Element && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT')) {
      ev.stopPropagation();
    }
  };
  for (const type of ['keydown', 'keyup', 'keypress']) shadow.addEventListener(type, stopIfTyping);

  // ---- Persistence: debounced so typing doesn't rebuild DNR per keystroke ----
  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  let savedTimer: ReturnType<typeof setTimeout> | null = null;
  const flush = async () => {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    await chrome.storage.local.set({ headerProfiles: profiles, activeHeaderProfile: active });
    const s = dr.querySelector('.saved');
    if (s) {
      s.textContent = '已自動儲存 ✓';
      if (savedTimer) clearTimeout(savedTimer);
      savedTimer = setTimeout(() => { s.textContent = ''; }, 1500);
    }
  };
  const persist = () => {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(flush, SAVE_DEBOUNCE_MS);
  };

  const current = () => profiles.find((p) => p.id === active);
  const fit = (t: HTMLTextAreaElement) => { t.style.height = 'auto'; t.style.height = `${t.scrollHeight}px`; };

  const rowsHtml = (p: HeaderProfile) => p.headers.map((h, i) => `
    <div class="row${h.enabled === false ? ' off' : ''}">
      <button type="button" class="tg${h.enabled === false ? '' : ' on'}" data-i="${i}" title="${h.enabled === false ? '停用中' : '啟用中'}"></button>
      <input data-k="${i}" value="${esc(h.name)}" placeholder="名稱" spellcheck="false" />
      <textarea rows="1" data-v="${i}" placeholder="值" spellcheck="false">${esc(h.value)}</textarea>
      <button type="button" class="del" data-d="${i}" title="刪除這一行">✕</button>
    </div>`).join('');

  const paintRows = (focus?: { index: number; field: 'k' | 'v' }) => {
    const p = current();
    const box = dr.querySelector('.rows') as HTMLDivElement | null;
    if (!p || !box) return;
    box.innerHTML = rowsHtml(p);
    box.querySelectorAll<HTMLTextAreaElement>('textarea[data-v]').forEach(fit);
    if (focus) (box.querySelector(`[data-${focus.field}="${focus.index}"]`) as HTMLElement | null)?.focus();
  };

  const paint = () => {
    const p = current();
    dr.innerHTML = `
      <div class="ehd">
        <h3>編輯 Request Headers</h3>
        <span class="saved"></span>
        <button type="button" class="done">完成</button>
      </div>
      <div class="psel">
        <select class="ps">${profileOptions(profiles, active)}</select>
        <button type="button" class="btn np">＋ 新 profile</button>
      </div>
      ${p ? `
        <label class="field"><span>名稱</span><input class="pname" value="${esc(p.name)}" spellcheck="false" /></label>
        <label class="field"><span>開啟網址</span><input class="purl" value="${esc(p.targetUrl || '')}" placeholder="（選填）按 ↗ 用這組 header 開啟" spellcheck="false" /><button type="button" class="btn jump" title="開啟網址">↗</button></label>
        <div class="cols"><span>啟用</span><span>名稱</span><span>值</span><span></span></div>
        <div class="rows"></div>
        <button type="button" class="add">＋ 新增 header</button>
        <div class="hint">值太長會自動換行。在「值」按 Enter 會新增下一行；在「名稱」貼上多行 <code>Name: Value</code> 會自動拆成多行。改了就自動儲存。</div>
      ` : `<div class="empty">目前沒有套用任何 header。從上面選一個 profile，或新增一個。</div>`}
      <div class="io hidden">
        <textarea class="io-text" placeholder="貼上 ModHeader 格式的 JSON 後按「匯入」，或按「匯出全部」"></textarea>
        <div class="io-actions">
          <button type="button" class="btn do-import">匯入</button>
          <button type="button" class="btn do-export">匯出全部</button>
          <span class="io-msg"></span>
        </div>
      </div>
      <div class="ft">
        ${p ? `<button type="button" class="btn copy">複製</button>` : ''}
        <button type="button" class="btn io-toggle">匯入 / 匯出</button>
        <button type="button" class="btn edit-all" title="所有 profile 一次用文字編輯">全部以文字編輯</button>
        <span class="sp"></span>
        ${p ? `<button type="button" class="btn danger del-profile">刪除 profile</button>` : ''}
      </div>
    `;
    paintRows();
  };

  const close = async () => {
    // Drop rows the user added and abandoned (both cells empty).
    for (const p of profiles) p.headers = p.headers.filter((h) => h.name.trim() || h.value.trim());
    await flush();
    closeHeadersDrawer();
  };

  const insertRows = (at: number, rows: HeaderEntry[]) => {
    const p = current();
    if (!p) return;
    p.headers.splice(at, 0, ...rows);
    persist();
  };

  let deleteArmedTimer: ReturnType<typeof setTimeout> | null = null;

  dr.addEventListener('click', async (e) => {
    const t = e.target as HTMLElement;
    const btn = t.closest('button') as HTMLButtonElement | null;
    if (!btn) return;
    const p = current();

    if (btn.classList.contains('done')) { await close(); return; }
    if (btn.classList.contains('tg') && p) {
      const h = p.headers[Number(btn.dataset.i)];
      if (h) { h.enabled = h.enabled === false; persist(); paintRows(); }
      return;
    }
    if (btn.classList.contains('del') && p) {
      p.headers.splice(Number(btn.dataset.d), 1);
      persist();
      paintRows();
      return;
    }
    if (btn.classList.contains('add') && p) {
      insertRows(p.headers.length, [{ name: '', value: '', enabled: true }]);
      paintRows({ index: p.headers.length - 1, field: 'k' });
      return;
    }
    if (btn.classList.contains('np')) {
      const p2: HeaderProfile = { id: crypto.randomUUID(), name: `Profile ${profiles.length + 1}`, headers: [{ name: '', value: '', enabled: true }] };
      profiles.push(p2);
      active = p2.id;
      persist();
      paint();
      const nameInput = dr.querySelector('.pname') as HTMLInputElement | null;
      nameInput?.focus();
      nameInput?.select();
      return;
    }
    if (btn.classList.contains('jump') && p) {
      const url = p.targetUrl?.trim();
      if (url) window.open(url, '_blank', 'noopener,noreferrer');
      return;
    }
    if (btn.classList.contains('copy') && p) {
      await copyText(enabledLines(p));
      const n = p.headers.filter((h) => h.enabled !== false && h.name.trim()).length;
      btn.textContent = `已複製 ${n} 個`;
      setTimeout(() => { btn.textContent = '複製'; }, 1400);
      return;
    }
    if (btn.classList.contains('del-profile') && p) {
      // Two clicks instead of confirm(): the native dialog steals focus from
      // the page and was one of the reasons this editor felt heavy.
      if (!btn.classList.contains('armed')) {
        btn.classList.add('armed');
        btn.textContent = `再按一次刪除「${p.name}」`;
        deleteArmedTimer = setTimeout(() => {
          btn.classList.remove('armed');
          btn.textContent = '刪除 profile';
        }, 3000);
        return;
      }
      if (deleteArmedTimer) clearTimeout(deleteArmedTimer);
      profiles = profiles.filter((x) => x.id !== p.id);
      active = '';
      await flush();
      paint();
      return;
    }
    if (btn.classList.contains('io-toggle')) {
      const io = dr.querySelector('.io') as HTMLDivElement;
      io.classList.toggle('hidden');
      if (!io.classList.contains('hidden')) (io.querySelector('.io-text') as HTMLTextAreaElement).focus();
      return;
    }
    if (btn.classList.contains('do-import')) {
      const ioText = dr.querySelector('.io-text') as HTMLTextAreaElement;
      const ioMsg = dr.querySelector('.io-msg') as HTMLSpanElement;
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
        if (imported.length > 0) active = imported[0].id;
        await flush();
        paint();
        const msg = dr.querySelector('.io-msg') as HTMLSpanElement;
        (dr.querySelector('.io') as HTMLDivElement).classList.remove('hidden');
        msg.textContent = `已匯入 ${imported.length} 個 profile`;
        msg.style.color = 'var(--ok)';
      } catch (err: any) {
        ioMsg.textContent = `JSON 格式錯誤：${err.message}`;
        ioMsg.style.color = 'var(--danger)';
      }
      return;
    }
    if (btn.classList.contains('do-export')) {
      const ioText = dr.querySelector('.io-text') as HTMLTextAreaElement;
      const ioMsg = dr.querySelector('.io-msg') as HTMLSpanElement;
      ioText.value = JSON.stringify(profiles.map((x) => ({
        title: x.name,
        shortTitle: x.name.slice(0, 2),
        version: 2,
        headers: x.headers.map((h) => ({ name: h.name, value: h.value, enabled: h.enabled !== false, appendMode: false })),
        respHeaders: [],
      })), null, 2);
      ioText.select();
      ioMsg.textContent = '已選取，複製上面的 JSON 即可';
      ioMsg.style.color = 'var(--ok)';
      return;
    }
    if (btn.classList.contains('edit-all')) {
      await flush();
      openEditAll(profiles, active, openModal, async (next, nextActive) => {
        profiles = next;
        active = nextActive;
        await flush();
        paint();
      });
    }
  });

  dr.addEventListener('change', (e) => {
    const t = e.target as HTMLElement;
    if (t.classList.contains('ps')) {
      active = (t as HTMLSelectElement).value;
      persist();
      paint();
    }
  });

  dr.addEventListener('input', (e) => {
    const t = e.target as HTMLInputElement | HTMLTextAreaElement;
    const p = current();
    if (!p) return;
    if (t.classList.contains('pname')) { p.name = t.value; persist(); return; }
    if (t.classList.contains('purl')) { p.targetUrl = t.value.trim() || undefined; persist(); return; }
    if (t.dataset.k !== undefined) {
      const h = p.headers[Number(t.dataset.k)];
      if (h) { h.name = t.value.trim(); persist(); }
      return;
    }
    if (t.dataset.v !== undefined) {
      const h = p.headers[Number(t.dataset.v)];
      if (h) { h.value = t.value; persist(); }
      fit(t as HTMLTextAreaElement);
    }
  });

  dr.addEventListener('keydown', (e) => {
    const t = e.target as HTMLElement;
    if (e.key === 'Escape') { e.preventDefault(); void close(); return; }
    // Enter in a value starts the next row; values are single-line headers.
    if (e.key === 'Enter' && !e.isComposing && t.dataset.v !== undefined) {
      e.preventDefault();
      const at = Number(t.dataset.v) + 1;
      insertRows(at, [{ name: '', value: '', enabled: true }]);
      paintRows({ index: at, field: 'k' });
    }
  });

  // Pasting "Name: Value" lines into a name cell splits them into rows, so
  // a block copied from DevTools / Postman lands in one go.
  dr.addEventListener('paste', (e) => {
    const t = e.target as HTMLElement;
    if (t.dataset.k === undefined) return;
    const text = e.clipboardData?.getData('text') || '';
    const lines = text.split(/\r?\n/).filter((l) => l.indexOf(':') > 0);
    if (lines.length === 0) return;
    e.preventDefault();
    const p = current();
    if (!p) return;
    const i = Number(t.dataset.k);
    const rows = lines.map((l) => {
      const j = l.indexOf(':');
      return { name: l.slice(0, j).trim(), value: l.slice(j + 1).trim(), enabled: true };
    });
    const target = p.headers[i];
    if (target && !target.name.trim() && !target.value.trim()) p.headers.splice(i, 1);
    insertRows(i, rows);
    paintRows({ index: i + rows.length - 1, field: 'v' });
  });

  onResize = () => {
    if (!drawerEl) return;
    drawerEl.style.width = `${drawerWidth()}px`;
    drawerEl.querySelectorAll<HTMLTextAreaElement>('textarea[data-v]').forEach(fit);
  };
  window.addEventListener('resize', onResize);

  paint();
  placePanel();
  requestAnimationFrame(() => dr.classList.add('open'));
}

/** Every profile as one text block — the escape hatch for bulk edits across
 *  profiles. Format unchanged from the old panel editor. */
function openEditAll(
  profiles: HeaderProfile[],
  active: string,
  openModal: OpenModal,
  apply: (next: HeaderProfile[], nextActive: string) => Promise<void>,
): void {
  const serialized = profiles.map((p) => {
    const lines: string[] = [`# ${p.name}`];
    if (p.targetUrl) lines.push(`# URL: ${p.targetUrl}`);
    for (const h of p.headers) lines.push(`${h.enabled === false ? '# ' : ''}${h.name}: ${h.value}`);
    return lines.join('\n');
  }).join('\n\n');
  openModal(
    '全部 profile 以文字編輯',
    `
    <div style="font-size:12px;color:var(--muted);line-height:1.5;">
      一個 profile 一段，以 <code># 名稱</code> 開頭；<code># URL: ...</code> 設定開啟網址；停用的 header 前面加 <code>#</code>。
    </div>
    <textarea data-k="bulk" rows="20" style="font-family:ui-monospace,monospace;">${esc(serialized)}</textarea>
    <div class="crew-modal-error" style="font-size:12px;"></div>
    `,
    async (body) => {
      const text = (body.querySelector('[data-k="bulk"]') as HTMLTextAreaElement).value;
      const blocks = text.split(/\n\s*\n+/).map((b) => b.trim()).filter(Boolean);
      const next: HeaderProfile[] = [];
      for (const block of blocks) {
        const lines = block.split('\n').map((l) => l.trimEnd());
        const first = lines[0].trim();
        if (!first.startsWith('#')) {
          throw new Error(`每段要以「# 名稱」開頭，這段是：${first.slice(0, 40)}`);
        }
        const name = first.slice(1).trim();
        const old = profiles.find((p) => p.name === name);
        const profile: HeaderProfile = { id: old?.id || crypto.randomUUID(), name, headers: [], targetUrl: old?.targetUrl };
        for (const raw of lines.slice(1)) {
          const line = raw.trim();
          if (!line) continue;
          if (line.startsWith('# URL:') || line.startsWith('#URL:')) {
            profile.targetUrl = line.replace(/^#\s*URL:\s*/, '').trim();
            continue;
          }
          const disabled = line.startsWith('#');
          const rest = disabled ? line.replace(/^#\s*/, '') : line;
          const idx = rest.indexOf(':');
          if (idx === -1) continue;
          profile.headers.push({ name: rest.slice(0, idx).trim(), value: rest.slice(idx + 1).trim(), enabled: !disabled });
        }
        next.push(profile);
      }
      const nextActive = next.some((p) => p.id === active) ? active : (next[0]?.id || '');
      await apply(next, nextActive);
    },
    { saveLabel: '套用' },
  );
}
