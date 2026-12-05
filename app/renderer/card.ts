// The card window: one role's report cards, newest first, rendered with the
// vendored answer-me-with-html renderer. Opened by `card_open_window` with
// ?role=<role>[&id=<card id>].
//
// The page goes into an iframe sandboxed with allow-scripts only. A card's
// draft comes from an agent and the renderer embeds ```html / ```svg fences
// as-is, so its scripts must run (the page's layout needs them) without
// reaching this window, which can call into the app over Tauri IPC.

import { renderCard } from './islands/cards/lenient.js';

interface Card {
  id: string;
  role: string;
  title: string;
  source: string;
  at: number;
  markdown?: string;
}

const params = new URLSearchParams(location.search);
const role = params.get('role') || '';
const pick = document.getElementById('pick') as HTMLSelectElement;
const prev = document.getElementById('prev') as HTMLButtonElement;
const next = document.getElementById('next') as HTMLButtonElement;
const main = document.getElementById('main') as HTMLElement;
const del = document.getElementById('del') as HTMLButtonElement;
const clear = document.getElementById('clear') as HTMLButtonElement;

let list: Card[] = [];

function invoke<T>(cmd: string, args: Record<string, unknown>): Promise<T> {
  return (window as any).__TAURI__.core.invoke(cmd, args) as Promise<T>;
}

function stamp(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function message(cls: string, html: string) {
  main.innerHTML = `<div class="${cls}">${html}</div>`;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

async function show(id: string) {
  const i = list.findIndex((c) => c.id === id);
  if (i < 0) return;
  pick.value = id;
  prev.disabled = i === 0;
  next.disabled = i === list.length - 1;
  let card: Card;
  try {
    card = await invoke<Card>('card_get', { role, id });
  } catch (e) {
    message('error', `<h3>讀不到這張卡片</h3><pre>${escapeHtml(String(e))}</pre>`);
    return;
  }
  try {
    // Single-column unless the draft asks otherwise: a card is read top to bottom.
    const { html } = renderCard(card.markdown || '', card.title);
    const frame = document.createElement('iframe');
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.srcdoc = html;
    main.replaceChildren(frame);
  } catch (e) {
    // A draft the renderer rejects still has content worth reading.
    message(
      'error',
      `<h3>這張卡片的格式有誤，以下是原文</h3><p>${escapeHtml(String((e as Error)?.message ?? e))}</p><pre>${escapeHtml(card.markdown || '')}</pre>`,
    );
  }
}

async function load(selectId?: string | null) {
  try {
    list = await invoke<Card[]>('cards_list', { role });
  } catch (e) {
    message('error', `<h3>讀不到卡片清單</h3><pre>${escapeHtml(String(e))}</pre>`);
    return;
  }
  document.title = `📄 ${role}`;
  pick.replaceChildren(
    ...list.map((c) => {
      const o = document.createElement('option');
      o.value = c.id;
      o.textContent = `${stamp(c.at)} · ${c.title || '(untitled)'}`;
      return o;
    }),
  );
  del.disabled = clear.disabled = !list.length;
  if (!list.length) {
    prev.disabled = next.disabled = true;
    message('empty', `${escapeHtml(role)} 還沒有卡片。`);
    return;
  }
  const target = list.find((c) => c.id === selectId) ?? list[0];
  await show(target.id);
}

pick.addEventListener('change', () => void show(pick.value));
prev.addEventListener('click', () => {
  const i = list.findIndex((c) => c.id === pick.value);
  if (i > 0) void show(list[i - 1].id);
});
next.addEventListener('click', () => {
  const i = list.findIndex((c) => c.id === pick.value);
  if (i >= 0 && i < list.length - 1) void show(list[i + 1].id);
});

// After a delete the next older card takes its place (or the newer one, when
// the oldest went).
del.addEventListener('click', async () => {
  const i = list.findIndex((c) => c.id === pick.value);
  if (i < 0) return;
  const after = list[i + 1] ?? list[i - 1];
  try {
    await invoke('card_delete', { role, id: list[i].id });
  } catch (e) {
    message('error', `<h3>刪不掉這張卡片</h3><pre>${escapeHtml(String(e))}</pre>`);
    return;
  }
  await load(after?.id);
});

// Two clicks rather than confirm(): this webview gives no dialog for it.
let clearArmed: ReturnType<typeof setTimeout> | undefined;
clear.addEventListener('click', async () => {
  if (!clearArmed) {
    clear.textContent = `確定清空 ${list.length} 張？`;
    clear.classList.add('danger');
    clearArmed = setTimeout(() => {
      clearArmed = undefined;
      clear.textContent = '清空';
      clear.classList.remove('danger');
    }, 3000);
    return;
  }
  clearTimeout(clearArmed);
  clearArmed = undefined;
  clear.textContent = '清空';
  clear.classList.remove('danger');
  try {
    await invoke('card_delete', { role, id: null });
  } catch (e) {
    message('error', `<h3>清不掉</h3><pre>${escapeHtml(String(e))}</pre>`);
    return;
  }
  await load();
});

// card_open_window on an already-open window calls this instead of opening a
// second one; reload so a card that arrived since is in the list.
(window as any).__crewSelectCard = (id: string) => void load(id);

void load(params.get('id'));
