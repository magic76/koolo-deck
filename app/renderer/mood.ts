// Per-role title.
//
// The title is a user-authored nickname / epithet shown above the sprite's
// head in the office and over the avatar on the sidebar card. Local-only,
// never sent over the wire.

import { availableRoles } from './terminal.js';
import { saveAgentRoles } from './settings.js';

export const TITLE_MAX_LEN = 40;

export function titleOf(role: string | undefined | null): string {
  if (!role) return '';
  const cfg = availableRoles.find((r) => r.role === role);
  return (cfg?.title || '').trim();
}

// Empty string clears the title. Non-empty values are trimmed and clamped
// to TITLE_MAX_LEN. Always writes back via saveAgentRoles so the sidebar
// repaints via the existing agent-roles-changed channel.
export async function setRoleTitle(role: string, raw: string): Promise<string> {
  const trimmed = (raw || '').trim().slice(0, TITLE_MAX_LEN);
  const roles = availableRoles.map((r) => {
    if (r.role !== role) return r;
    if (!trimmed) {
      const { title: _dropped, ...rest } = r as typeof r & { title?: string };
      return rest as typeof r;
    }
    return { ...r, title: trimmed };
  });
  await saveAgentRoles(roles);
  return trimmed;
}
