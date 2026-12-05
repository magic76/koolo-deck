// Sidebar card context menus — store-driven open/close state.
//
// Replaces the imperative showAgentCardMenu / openTitleInput helpers
// from the old terminal-sidebar.ts. Inline title editor lives in its
// own store (titleEditor) because it can coexist with the card being
// active but isn't exclusive with card-menu (card-menu closes before
// the editor opens anyway).
//
// Why a store, not callback props: AgentCard drops onShowCardMenu props
// entirely. Right-clicking calls openCardMenu() into this store; the
// single mount of <CardMenu /> in AgentSidebar subscribes and renders.
// This keeps AgentCard's public surface tiny and avoids prop-drilling
// through any future layout wrapper (e.g. collapsed groups, virtual list).

import { writable } from 'svelte/store';
import { parkNativeTerms } from '../../../terminal';
import type { TerminalInstance } from '../../../terminal';

export type MenuKind = 'card' | null;

export interface MenuState {
  kind: MenuKind;
  x: number;
  y: number;
  inst: TerminalInstance | null;
}

const INITIAL: MenuState = { kind: null, x: 0, y: 0, inst: null };

export const menuState = writable<MenuState>(INITIAL);

export function openCardMenu(x: number, y: number, inst: TerminalInstance): void {
  // The menu is a DOM element and every pane's terminal is an NSView sitting
  // above the whole webview, so without this the menu opens *underneath* the
  // terminal it was opened from. Park the views for as long as it is up.
  parkNativeTerms();
  menuState.set({ kind: 'card', x, y, inst });
}

export function closeMenu(): void {
  // No unpark here. terminal.ts already parks on any mousedown outside the
  // panes and unparks on one inside them, so the click that closes this menu
  // has already decided — and unparking on top of that would put the views
  // back over whatever panel the same click just opened.
  menuState.set(INITIAL);
}

// ---- Inline title editor -----------------------------------------------
//
// `openTitleEditor(termId)` → AgentCard for that termId renders the
// <InlineTitleEditor />. Closing happens from the editor itself (Enter
// save / Escape / blur). One-at-a-time: opening a new editor implicitly
// closes the previous one.

export const titleEditorTermId = writable<number | null>(null);

export function openTitleEditor(termId: number): void {
  titleEditorTermId.set(termId);
}

export function closeTitleEditor(): void {
  titleEditorTermId.set(null);
}
