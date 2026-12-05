// Cmd+K palette — store-driven open/query state.
//
// Replaces the imperative initCmdk() wire-up in cmdk.ts. The palette's
// visibility, search query, filtered matches, and selection index all
// live here so the Svelte component is purely view. Keyboard handling
// (↑/↓/Enter/Esc) stays inside Palette.svelte because it's tied to the
// focused <input>; the global Cmd+K opener lives in sidepanel.ts and
// calls togglePalette() into this store.
//
// Matching: substring (case-folded) against role / label / cfg.cwd /
// cfg.tag. Same rules as the vanilla version — no fuzzy ranking; users
// type enough to disambiguate already.

import { writable, derived, get } from 'svelte/store';
import { terminals, availableRoles, switchTerminal } from '../../terminal';
import type { TerminalInstance } from '../../terminal';
import { terminalsTick } from '../../stores/terminals';
import { recentTermIds } from '../../terminal-recency';

export const paletteOpen = writable<boolean>(false);
export const paletteQuery = writable<string>('');
export const selectedIdx = writable<number>(0);

// "to <role> <message>" mode — detected from query prefix.
export const sendMode = derived<[typeof paletteQuery], boolean>(
  [paletteQuery],
  ([$q]) => $q.trimStart().toLowerCase().startsWith('to '),
);

// In send mode, extract the role filter (word after "to ").
export const sendRoleFilter = derived<[typeof paletteQuery], string>(
  [paletteQuery],
  ([$q]) => {
    if (!$q.trimStart().toLowerCase().startsWith('to ')) return '';
    const rest = $q.trimStart().slice(3).trimStart();
    const spaceIdx = rest.indexOf(' ');
    return spaceIdx === -1 ? rest.toLowerCase() : rest.slice(0, spaceIdx).toLowerCase();
  },
);

// The message body after "to <role> ".
export const sendBody = derived<[typeof paletteQuery], string>(
  [paletteQuery],
  ([$q]) => {
    if (!$q.trimStart().toLowerCase().startsWith('to ')) return '';
    const rest = $q.trimStart().slice(3).trimStart();
    const spaceIdx = rest.indexOf(' ');
    return spaceIdx === -1 ? '' : rest.slice(spaceIdx + 1);
  },
);

export const matches = derived<
  [typeof paletteQuery, typeof terminalsTick, typeof sendMode, typeof sendRoleFilter, typeof recentTermIds],
  TerminalInstance[]
>(
  [paletteQuery, terminalsTick, sendMode, sendRoleFilter, recentTermIds],
  ([$q, , $isSend, $roleFilter, $recent]) => {
    const all = Array.from(terminals.values());
    let pool: TerminalInstance[];
    if ($isSend) {
      if (!$roleFilter) pool = all.filter((t) => !!t.role);
      else pool = all.filter((t) => t.role && t.role.toLowerCase().includes($roleFilter));
    } else {
      const q = $q.trim().toLowerCase();
      if (!q) pool = all;
      else pool = all.filter((t) => {
        const cfg = availableRoles.find((r) => r.role === t.role);
        return (
          t.role.toLowerCase().includes(q) ||
          t.label.toLowerCase().includes(q) ||
          (cfg?.cwd || '').toLowerCase().includes(q) ||
          (cfg?.tag || '').toLowerCase().includes(q)
        );
      });
    }
    const recentIds = new Set($recent);
    const byRecency: TerminalInstance[] = [];
    const rest: TerminalInstance[] = [];
    for (const t of pool) {
      (recentIds.has(t.id) ? byRecency : rest).push(t);
    }
    byRecency.sort((a, b) => $recent.indexOf(a.id) - $recent.indexOf(b.id));
    return [...byRecency, ...rest];
  },
);

export function openPalette(): void {
  paletteQuery.set('');
  selectedIdx.set(0);
  paletteOpen.set(true);
}

export function closePalette(): void {
  paletteOpen.set(false);
}

export function togglePalette(): void {
  if (get(paletteOpen)) closePalette();
  else openPalette();
}

// Called by Enter / item click. In normal mode: switches terminal.
// In send mode ("to <role> <msg>"): writes the message into the
// target terminal's PTY without switching focus.
export function pickMatch(idx: number): void {
  const m = get(matches);
  const t = m[idx];
  if (!t) return;
  if (get(sendMode)) {
    const body = get(sendBody).trim();
    if (!body) {
      // No message yet — just switch to the selected terminal
      switchTerminal(t.id);
    } else {
      // Write message to target terminal's PTY via WS
      const ws = (t as any).ws as WebSocket | undefined;
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'write', data: body + '\r' }));
      }
    }
  } else {
    switchTerminal(t.id);
  }
  closePalette();
}

// Avatar / label / tag resolution — mirrors the vanilla template
// escaping path (the Svelte template binds text content which is
// escaped by default, no manual escape() needed).
export function avatarFor(t: TerminalInstance): string {
  const cfg = availableRoles.find((r) => r.role === t.role);
  return cfg?.avatar || (t.role === 'manager' ? '👔' : t.role ? '🤖' : '🖥️');
}

export function tagFor(t: TerminalInstance): string {
  const cfg = availableRoles.find((r) => r.role === t.role);
  return cfg?.tag || '';
}
