// Pending permission requests — Svelte store mirror of pty-server's
// pendingPermissions Map. Pty-server broadcasts `permission_update`
// (full snapshot replacement) to all extensionClients on every new
// pending request / resolve / timeout, and pushes the current
// snapshot on terminal_init. The terminal island's WS subscriber
// (islands/terminal/store.ts) calls `pendingPermissions.set(...)`
// on every frame.
//
// Derived stores:
//   * pendingCountByRole — Map<role, count>; AgentCard badge reads
//     this in Wave 3.
//   * pendingForRole(role) — filtered list for the approval modal
//     (Wave 3). Returns a derived store per call.
//
// Outbound: sendPermissionDecide(id, 'allow' | 'deny') lives in
// islands/terminal/store.ts because it needs the active WS connection
// (sendToPtyServer from terminal.ts).

import { writable, derived } from 'svelte/store';

export interface PendingPermission {
  id: string;
  tool: string;
  input: string;
  session: string;
  role: string;
  timestamp: number;
}

export const pendingPermissions = writable<PendingPermission[]>([]);

// Derived: pending count per role — used by AgentCard badge in Wave 3.
export const pendingCountByRole = derived(pendingPermissions, ($list) => {
  const map = new Map<string, number>();
  for (const p of $list) {
    map.set(p.role, (map.get(p.role) || 0) + 1);
  }
  return map;
});

// Derived: pending list filtered by role — used by the approval modal
// in Wave 3.
export function pendingForRole(role: string) {
  return derived(pendingPermissions, ($list) => $list.filter(p => p.role === role));
}
