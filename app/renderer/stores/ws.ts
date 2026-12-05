// Cross-island WebSocket inbound dispatcher. Primary delivery channel
// for broadcast-type WS frames — terminal.ts's per-terminal
// `ws.onmessage` forwards listed types here, and this module fans out
// to type-indexed subscribers registered at module-load time by each
// island's store.
//
// Current subscribers (see each island's store.ts for the handler):
//   * plan_update    → islands/plans/store.ts
//   * plan_delete    → islands/plans/store.ts
//   * agent_message  → islands/msglog/store.ts (dedup + push + badges)
//
// Types still on the legacy per-terminal path in terminal.ts (not
// broadcasts, or tightly coupled to per-terminal mutations):
// agent_update, shell_*, role_conflict, plan_from_user_result.

type WsMessage = { type: string } & Record<string, unknown>;

type Subscriber = (msg: WsMessage) => void;

// One list per known event type. Keeping a per-type index (rather than
// one big subscriber list that filters) avoids N subscribers scanning
// every payload for the handful they care about.
const subscribersByType = new Map<string, Set<Subscriber>>();

/**
 * Register a subscriber for a specific inbound event type. Returns an
 * unsubscribe function. The payload is the parsed JSON object from the
 * WS message — `{ type: 'plan_update', plan: {...} }`, etc. Called at
 * module-load time by each island's store; terminal.ts forwards the
 * matching frame types via `dispatchWsInbound` below.
 */
export function subscribe(type: string, fn: Subscriber): () => void {
  let set = subscribersByType.get(type);
  if (!set) { set = new Set(); subscribersByType.set(type, set); }
  set.add(fn);
  return () => { set!.delete(fn); };
}

/**
 * Called by terminal.ts's per-terminal ws.onmessage. Parses the JSON,
 * routes to type-indexed subscribers. Silently drops malformed frames
 * so a single bad message doesn't poison the stream. Unknown types
 * no-op — the legacy per-terminal branches in terminal.ts still catch
 * types that haven't migrated.
 */
export function dispatchWsInbound(raw: string): void {
  if (typeof raw !== 'string' || raw.length === 0 || raw[0] !== '{') return;
  let msg: WsMessage;
  try {
    msg = JSON.parse(raw) as WsMessage;
  } catch {
    return;
  }
  if (typeof msg.type !== 'string') return;
  const subs = subscribersByType.get(msg.type);
  if (!subs) return;
  for (const fn of subs) {
    try {
      fn(msg);
    } catch (e) {
      console.warn(`[stores/ws] subscriber for '${msg.type}' threw:`, e);
    }
  }
}

/**
 * Debug-only: how many subscribers per type? Useful when verifying
 * that an island's wiring registered before we rely on it.
 */
export function _debugSubscriberCounts(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [type, set] of subscribersByType) out[type] = set.size;
  return out;
}
