// Report cards on the sidebar: which roles have cards, and how many the user
// has not opened yet. The cards themselves live in Rust (src-tauri/src/cards.rs)
// and are rendered in their own window (card.html); this only keeps the counts
// the sidebar badge needs and opens that window.

import { writable, derived, get } from 'svelte/store';
import { subscribe as subscribeWs } from '../../stores/ws';

export interface CardMeta {
  id: string;
  role: string;
  title: string;
  source: string;
  at: number;
}

const LAST_SEEN_KEY = 'cardsLastSeen';

// Straight to Tauri, not through window.ipcRenderer: that shim wraps every
// payload as `{ args: … }` for the commands that take one `args` value, so a
// command with named parameters (role, id) never receives them.
function invoke<T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
  const w = window as any;
  const fn = w.__TAURI__?.core?.invoke ?? w.__TAURI_INTERNALS__?.invoke;
  if (!fn) return Promise.reject(new Error('no Tauri invoke'));
  return fn(cmd, args) as Promise<T>;
}

let lastError = '';

/** For introspect_deck: whether the list loaded and what the badges should show. */
export function cardsDebugState() {
  return {
    loaded: get(cards).length,
    roles: Array.from(get(cardCounts).entries()).map(([role, c]) => ({ role, total: c.total, unseen: c.unseen })),
    lastError,
  };
}

function readLastSeen(): Record<string, number> {
  try {
    return JSON.parse(localStorage.getItem(LAST_SEEN_KEY) || '{}') || {};
  } catch {
    return {};
  }
}

/** Newest first, every role. */
export const cards = writable<CardMeta[]>([]);
/** Per role: when the user last opened that role's cards. */
const lastSeen = writable<Record<string, number>>(readLastSeen());

export const cardCounts = derived([cards, lastSeen], ([$cards, $seen]) => {
  const out = new Map<string, { total: number; unseen: number; latest: CardMeta }>();
  for (const c of $cards) {
    const entry = out.get(c.role);
    const isNew = c.at > ($seen[c.role] ?? 0);
    if (!entry) out.set(c.role, { total: 1, unseen: isNew ? 1 : 0, latest: c });
    else {
      entry.total += 1;
      if (isNew) entry.unseen += 1;
    }
  }
  return out;
});

export async function loadCards(): Promise<void> {
  try {
    cards.set(await invoke<CardMeta[]>('cards_list', {}));
    lastError = '';
  } catch (e) {
    lastError = `list: ${String(e)}`;
    console.warn('[cards] list failed:', e);
  }
}

/** Open the role's card window, on `id` or its newest card. */
export async function openCards(role: string, id?: string): Promise<void> {
  lastSeen.update((s) => {
    const next = { ...s, [role]: Date.now() };
    localStorage.setItem(LAST_SEEN_KEY, JSON.stringify(next));
    return next;
  });
  try {
    await invoke('card_open_window', { role, id: id ?? null });
  } catch (e) {
    lastError = `open: ${String(e)}`;
    console.warn('[cards] open failed:', e);
  }
}

// The hub broadcasts to every terminal socket, so the same card arrives once
// per open terminal; keep the first.
subscribeWs('card_new', (msg) => {
  const card = msg.card as CardMeta | undefined;
  if (!card?.id || !card.role) return;
  cards.update((all) => (all.some((c) => c.id === card.id && c.role === card.role) ? all : [card, ...all]));
});

// show_card with markdown: the user asked for this card, so open it now. Same
// fan-out as card_new; open each card once.
const opened = new Set<string>();
subscribeWs('card_open', (msg) => {
  const role = typeof msg.role === 'string' ? msg.role : '';
  const id = typeof msg.id === 'string' ? msg.id : '';
  if (!role || !id || opened.has(`${role}/${id}`)) return;
  opened.add(`${role}/${id}`);
  void openCards(role, id);
});

// A card window deleted some: reload rather than patch, the list is small.
(window as any).__TAURI__?.event?.listen?.('cards-changed', () => void loadCards());

void loadCards();
