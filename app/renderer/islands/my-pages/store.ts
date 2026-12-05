// My Pages island — per-island state.
//
// Two mount points share one store: the sidebar section (list + collapse)
// and the main view (shell output / iframe). Mutations are plain
// functions, callers import them directly.
//
// Cross-island concerns we deliberately don't own here: the switch
// between annotator / terminal / user-page-view is still imperative in
// sidepanel's layout code. We leave those classList toggles alone until
// s10 (terminal.ts migration) introduces a proper `activeView` store in
// `stores/ui.ts`. Once that lands, `openPage` / `closePage` here can
// drop their imperative DOM show/hide and just set the ui store.

import { writable, derived, get } from 'svelte/store';
import { persisted } from '../../stores/persisted';
import { subscribe as subscribeWs } from '../../stores/ws';

export interface UserPage {
  id: string;
  dir: string;
  name: string;
  icon?: string;
  type: 'shell' | 'exec' | 'iframe' | 'html';
  cmd?: string;
  url?: string;
  file?: string;
}

export interface UserPagesApi {
  userPagesList(): Promise<UserPage[]>;
  userPagesRun(args: { id: string; restart?: boolean }): Promise<
    { ok: true; attached: boolean; buffer: string[] } | { ok: false; error: string }
  >;
  userPagesStop(id: string): Promise<{ ok: boolean }>;
  userPagesDelete(args: { id: string }): Promise<{ ok: boolean; error?: string }>;
  onUserPagesUpdated(cb: (pages: UserPage[]) => void): () => void;
  onUserPagesOutput(cb: (payload: { id: string; chunk: string; stream: 'stdout' | 'stderr' }) => void): () => void;
  onUserPagesExit(cb: (payload: { id: string; code: number | null }) => void): () => void;
}

let getApiWarned = false;
export function getApi(): UserPagesApi | null {
  const api = (window as unknown as { crewDeckAPI?: UserPagesApi }).crewDeckAPI;
  if (!api && !getApiWarned) {
    getApiWarned = true;
    console.warn('[my-pages] crewDeckAPI missing — island mounted outside Electron?');
  }
  return api ?? null;
}

// ---- Island state ---------------------------------------------------------

export const pages = writable<UserPage[]>([]);
export const currentPageId = writable<string | null>(null);
export const sidebarCollapsed = persisted<boolean>('userPages.collapsed', false);

// Raw (ANSI-containing) buffer for the shell/exec output view. Rerun
// clears it; chunks accumulate; DOM rendering happens on a derived
// HTML string so the ansi parser sees complete escape sequences across
// chunk boundaries.
const MAX_RAW_CHARS = 200_000;
export const rawBuffer = writable<string>('');
export const exitBanner = writable<string | null>(null);

export function appendOutput(chunk: string): void {
  rawBuffer.update((prev) => {
    const next = prev + chunk;
    return next.length > MAX_RAW_CHARS ? next.slice(-MAX_RAW_CHARS) : next;
  });
}

export function clearOutput(): void {
  rawBuffer.set('');
  exitBanner.set(null);
}

export const currentPage = derived(
  [pages, currentPageId],
  ([$pages, $id]) => $pages.find((p) => p.id === $id) ?? null,
);

// ---- Commands -------------------------------------------------------------

export async function openPage(id: string): Promise<void> {
  const page = get(pages).find((p) => p.id === id);
  if (!page) return;
  currentPageId.set(id);
  clearOutput();

  // Until stores/ui.ts lands, keep the imperative swap between
  // terminal / user-page-view — same pattern as the vanilla
  // implementation. Removing this would hide the island entirely.
  document.getElementById('terminal-view')?.classList.add('hidden');
  document.getElementById('settings-view')?.classList.add('hidden');
  document.getElementById('user-page-view')?.classList.remove('hidden');

  if (page.type === 'shell' || page.type === 'exec') {
    await runShell(page.id, false);
  }
}

export function closePage(): void {
  currentPageId.set(null);
  document.getElementById('user-page-view')?.classList.add('hidden');
  document.getElementById('terminal-view')?.classList.remove('hidden');
}

export async function refreshPages(): Promise<void> {
  const api = getApi();
  if (!api?.userPagesList) return;
  try {
    pages.set(await api.userPagesList());
  } catch {
    // Keep the previous list — an empty sidebar is worse than a stale one.
  }
}

// A backend that writes a page directory itself (/retro) can't reach the
// Tauri `user-pages-updated` event, so it broadcasts this instead. The hub
// sends one frame per connected terminal ws, so coalesce the burst into a
// single rescan.
let refreshTimer: ReturnType<typeof setTimeout> | null = null;
subscribeWs('user_pages_updated', () => {
  if (refreshTimer) return;
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    void refreshPages();
  }, 100);
});

export async function runShell(id: string, restart: boolean): Promise<void> {
  const api = getApi();
  if (!api?.userPagesRun) return;
  clearOutput();
  const r = await api.userPagesRun({ id, restart });
  if (!r.ok) {
    rawBuffer.set(`[error] ${r.error}\n`);
    return;
  }
  // Replay the retained buffer from a previous run; live chunks arrive
  // via the subscription wired up by the sidebar's onMount.
  if (r.buffer.length) {
    rawBuffer.set(r.buffer.join('\n') + (r.attached ? '\n' : ''));
  }
}
