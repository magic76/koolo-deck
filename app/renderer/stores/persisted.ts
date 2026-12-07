// Writable store whose value is mirrored to localStorage. Matches the
// helper specified in docs/svelte-migration/CONVENTION.md §Store pattern
// and replaces the ~19 ad-hoc `localStorage.getItem`/`setItem` call sites
// spread across the renderer.
//
// API is intentionally drop-in for `writable<T>(initial)` — callers
// `set`, `update`, `subscribe` as normal. If the stored shape changes
// incompatibly, bump the key (e.g. `'sidebar.groups.collapsed:v2'`); the helper
// itself stays dumb — no migration logic baked in.
//
// Failure mode: corrupt JSON or `localStorage` throwing (Safari private
// mode, storage quota exceeded) silently fall back to `initial` on read
// and silently skip on write. Persistence is best-effort; the in-memory
// store still works.
import { writable, type Writable } from 'svelte/store';

export function persisted<T>(key: string, initial: T): Writable<T> {
  let value = initial;
  try {
    const raw = localStorage.getItem(key);
    if (raw != null) value = JSON.parse(raw) as T;
  } catch { /* fall back to initial */ }

  const store = writable<T>(value);
  store.subscribe((v) => {
    try { localStorage.setItem(key, JSON.stringify(v)); } catch { /* quota */ }
  });
  return store;
}
