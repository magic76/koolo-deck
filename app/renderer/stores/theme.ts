// Theme store — 'dark' (default) or 'light'. Persisted to localStorage so
// the choice survives reloads. sidepanel.ts applies the value to
// document.documentElement.dataset.theme on boot so the CSS variable
// block in base.css ( :root[data-theme="light"] ) picks up before first
// paint — no flash of the wrong theme.
//
// Other modules (AppearancePane toggle, any future quick-switcher)
// import `theme` and call `setTheme`. The store subscriber in sidepanel.ts
// re-applies the attribute on every change so callers don't each have to
// touch the DOM.

import { writable, type Writable } from 'svelte/store';
import { persisted } from './persisted';

export type Theme = 'dark' | 'light';

export const theme: Writable<Theme> = persisted<Theme>('crewDeck.theme', 'light');

export function setTheme(t: Theme): void {
  theme.set(t);
}

export function applyThemeToDom(t: Theme): void {
  if (t === 'light') {
    document.documentElement.dataset.theme = 'light';
  } else {
    delete document.documentElement.dataset.theme;
  }
}

export function toggleTheme(): void {
  theme.update((t) => (t === 'light' ? 'dark' : 'light'));
}
