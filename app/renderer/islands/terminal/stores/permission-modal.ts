// Permission approval modal — singleton open/close state.
//
// Same store-driven pattern as stores/context-menu.ts: AgentCard calls
// openPermissionModal(role) on badge click; the single mount of
// <PermissionApprovalModal /> in AgentSidebar subscribes and renders.
// Keeps AgentCard's public surface tiny — no callback props.

import { writable } from 'svelte/store';

export const permissionModalRole = writable<string | null>(null);

export function openPermissionModal(role: string): void {
  permissionModalRole.set(role);
}

export function closePermissionModal(): void {
  permissionModalRole.set(null);
}
