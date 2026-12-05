// Locale store — writable, persisted to chrome.storage. 'auto' resolves
// from navigator.language at first use; user can override via Settings.

import { writable, get } from 'svelte/store';

export type Locale = 'en' | 'zh-TW' | 'zh-CN' | 'vn';
export type LocalePref = Locale | 'auto';

const STORAGE_KEY = 'appLang';

function resolveAuto(): Locale {
  if (typeof navigator === 'undefined') return 'en';
  const langs = navigator.languages || [navigator.language || ''];
  for (const l of langs) {
    const low = (l || '').toLowerCase();
    if (low.startsWith('zh-tw') || low === 'zh-hant') return 'zh-TW';
    if (low.startsWith('zh') || low === 'zh-cn' || low === 'zh-hans') return 'zh-CN';
    if (low.startsWith('vi')) return 'vn';
    if (low.startsWith('en')) return 'en';
  }
  return 'en';
}

export const localePref = writable<LocalePref>('auto');

export const effectiveLocale = writable<Locale>('en');

function applyPref(p: LocalePref): Locale {
  return p === 'auto' ? resolveAuto() : p;
}

// Hydrate from chrome.storage on module load.
try {
  chrome.storage.local.get(STORAGE_KEY, (r) => {
    const stored = (r as Record<string, unknown> | undefined)?.[STORAGE_KEY];
    if (stored === 'en' || stored === 'zh-TW' || stored === 'zh-CN' || stored === 'vn' || stored === 'auto') {
      localePref.set(stored as LocalePref);
      effectiveLocale.set(applyPref(stored as LocalePref));
    } else {
      effectiveLocale.set(applyPref('auto'));
    }
  });
} catch {
  effectiveLocale.set(resolveAuto());
}

export function setLocalePref(p: LocalePref): void {
  localePref.set(p);
  effectiveLocale.set(applyPref(p));
  try { chrome.storage.local.set({ [STORAGE_KEY]: p }); } catch {}
}

export function getLocale(): Locale {
  return get(effectiveLocale);
}
