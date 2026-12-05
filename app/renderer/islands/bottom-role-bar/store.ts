import { derived, get, writable } from 'svelte/store';
import { persisted } from '../../stores/persisted';
import { messages } from '../msglog/store';
import { terminals, availableRoles, activeTermId } from '../../terminal';
import { terminalsTick } from '../../stores/terminals';
import type { TerminalInstance } from '../../terminal';

export interface RoleChip {
  role: string;
  avatar?: string;
  sprite?: string;
  isPinned: boolean;
  isActive: boolean;
}

const MAX_CHIPS = 6;
const HIDDEN_ROLES = new Set(['chatgpt']);

// Roles the user recently talked to (sent a message to via chat input,
// or received a message from). Bumped ONLY on real conversation events,
// not on raw PTY output — agent_update fires on idle terminal heartbeat /
// cursor blink, which caused chip jitter.
const recentInteractions = writable<string[]>([]);

export function recordInteraction(role: string): void {
  if (!role || role === 'user') return;
  const current = get(recentInteractions);
  const filtered = current.filter((r) => r !== role);
  filtered.unshift(role);
  if (filtered.length > 12) filtered.length = 12;
  recentInteractions.set(filtered);
}

const pinnedRoles = persisted<string[]>('bottomRoleBar.pinnedRoles', []);

export function togglePin(role: string): void {
  const current = get(pinnedRoles);
  if (current.includes(role)) {
    pinnedRoles.set(current.filter((r) => r !== role));
  } else {
    pinnedRoles.set([...current, role]);
  }
}

export function isPinned(role: string): boolean {
  return get(pinnedRoles).includes(role);
}

function activeTerminalRole(): string {
  const inst = terminals.get(activeTermId);
  return inst?.role ?? '';
}

function recentRolesFromMessages(): string[] {
  const msgs = get(messages);
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    // Pick the non-'user' side of every message — covers both
    // agent→user (m.from) and user→agent (m.to). Old logic filtered
    // out any message touching 'user', which dropped the entire
    // user→agent direction (i.e. user talking to manager never
    // surfaced manager in the bar).
    const other = m.from === 'user' ? m.to : m.to === 'user' ? m.from : '';
    if (!other || seen.has(other)) continue;
    seen.add(other);
    out.push(other);
  }
  return out;
}

function activeTerminalRoles(): string[] {
  const out: string[] = [];
  for (const t of terminals.values() as Iterable<TerminalInstance>) {
    if (t.role && !out.includes(t.role)) out.push(t.role);
  }
  return out;
}

function lookupAvatar(role: string): string | undefined {
  return availableRoles.find((r) => r.role === role)?.avatar;
}

function lookupSprite(role: string): string | undefined {
  return availableRoles.find((r) => r.role === role)?.sprite;
}

function isHidden(role: string): boolean {
  return HIDDEN_ROLES.has(role);
}

export const bottomRoles = derived(
  [pinnedRoles, messages, terminalsTick, recentInteractions],
  ([$pinned, $messages, $tick, $recent]) => {
    void $messages;
    void $tick;
    const activeRole = activeTerminalRole();
    const liveRoles = new Set(activeTerminalRoles());
    const result: RoleChip[] = [];
    const seen = new Set<string>();

    for (const role of $pinned) {
      if (seen.has(role) || isHidden(role)) continue;
      if (!liveRoles.has(role)) continue;
      seen.add(role);
      result.push({
        role,
        avatar: lookupAvatar(role),
        sprite: lookupSprite(role),
        isPinned: true,
        isActive: role === activeRole,
      });
    }

    for (const role of $recent) {
      if (result.length >= MAX_CHIPS) break;
      if (seen.has(role) || isHidden(role)) continue;
      if (!liveRoles.has(role)) continue;
      seen.add(role);
      result.push({
        role,
        avatar: lookupAvatar(role),
        sprite: lookupSprite(role),
        isPinned: false,
        isActive: role === activeRole,
      });
    }

    for (const role of recentRolesFromMessages()) {
      if (result.length >= MAX_CHIPS) break;
      if (seen.has(role) || isHidden(role)) continue;
      if (!liveRoles.has(role)) continue;
      seen.add(role);
      result.push({
        role,
        avatar: lookupAvatar(role),
        sprite: lookupSprite(role),
        isPinned: false,
        isActive: role === activeRole,
      });
    }

    for (const role of activeTerminalRoles()) {
      if (result.length >= MAX_CHIPS) break;
      if (seen.has(role) || isHidden(role)) continue;
      seen.add(role);
      result.push({
        role,
        avatar: lookupAvatar(role),
        sprite: lookupSprite(role),
        isPinned: false,
        isActive: role === activeRole,
      });
    }

    return result;
  },
);
