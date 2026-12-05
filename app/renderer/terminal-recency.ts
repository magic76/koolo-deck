// Terminal recency tracking — feeds Cmd+K sort order.
//
// Plain writable array of terminal IDs, most-recently-used first. On
// every focus change (switchTerminal), bumpRecency(id) dedupes +
// unshifts + caps at 20 and persists to chrome.storage. The cmdk
// store reads this to sort palette matches.

import { writable } from 'svelte/store';

const STORAGE_KEY = 'recentTermIds';
const MAX_ENTRIES = 20;

export const recentTermIds = writable<number[]>([]);

// Hydrate from chrome.storage on module load.
try {
  chrome.storage.local.get(STORAGE_KEY, (r) => {
    const stored = (r as Record<string, unknown> | undefined)?.[STORAGE_KEY];
    if (Array.isArray(stored)) {
      recentTermIds.set(stored.filter((x) => typeof x === 'number'));
    }
  });
} catch {}

export function bumpRecency(id: number): void {
  recentTermIds.update((arr) => {
    const next = [id, ...arr.filter((x) => x !== id)].slice(0, MAX_ENTRIES);
    try { chrome.storage.local.set({ [STORAGE_KEY]: next }); } catch {}
    return next;
  });
}
