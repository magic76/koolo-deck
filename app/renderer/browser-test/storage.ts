// Minimal storage adapter used only by the explicitly launched browser test.
type Items = Record<string, unknown>;
type Keys = string | string[] | Items | null;
type Changes = Record<string, { oldValue?: unknown; newValue?: unknown }>;
type Listener = (changes: Changes, area: string) => void;

export function createTestStorage(initial: Items, persist: (items: Items) => Promise<void>) {
  let state = structuredClone(initial);
  let pending = Promise.resolve();
  const listeners = new Set<Listener>();
  const events = {
    addListener: (fn: Listener) => { listeners.add(fn); },
    removeListener: (fn: Listener) => { listeners.delete(fn); },
    hasListener: (fn: Listener) => listeners.has(fn),
  };
  function commit(next: Items, changes: Changes, cb?: () => void) {
    state = next;
    const snapshot = structuredClone(next);
    // Serialize writes; a failed write rejects the caller but does not jam later saves.
    const write = pending.catch(() => {}).then(() => persist(snapshot));
    pending = write;
    return write.then(() => {
      if (Object.keys(changes).length) for (const listener of listeners) listener(changes, 'local');
      cb?.();
    });
  }
  const local = {
    get(keys: Keys = null, cb?: (items: Items) => void) {
      const list = keys === null ? Object.keys(state) : typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys);
      const result: Items = {};
      for (const key of list) {
        if (Object.hasOwn(state, key)) result[key] = structuredClone(state[key]);
        else if (keys && typeof keys === 'object' && !Array.isArray(keys)) result[key] = structuredClone(keys[key]);
      }
      const value = Promise.resolve(result);
      if (cb) void value.then(cb);
      return value;
    },
    set(items: Items, cb?: () => void) {
      const changes: Changes = {};
      const next = { ...state };
      for (const [key, value] of Object.entries(items)) {
        const oldValue = next[key];
        if (JSON.stringify(oldValue) === JSON.stringify(value)) continue;
        changes[key] = { oldValue, newValue: structuredClone(value) };
        next[key] = structuredClone(value);
      }
      return commit(next, changes, cb);
    },
    remove(keys: string | string[], cb?: () => void) {
      const next = { ...state };
      const changes: Changes = {};
      for (const key of typeof keys === 'string' ? [keys] : keys) {
        if (!Object.hasOwn(next, key)) continue;
        changes[key] = { oldValue: next[key] };
        delete next[key];
      }
      return commit(next, changes, cb);
    },
    clear(cb?: () => void) { return local.remove(Object.keys(state), cb); },
    onChanged: events,
  };
  return { local, onChanged: events };
}
