import { derived, writable } from 'svelte/store';
import { terminals, availableRoles } from '../../terminal';
import { terminalsTick } from '../../stores/terminals';
import { computeAgentState } from '../../terminal-agent-state';
import type { TerminalInstance } from '../../terminal';

// Running-agents indicator that lives in the top-bar spacer (between the "?"
// button and the right-side actions). Surfaces the roles whose agent is
// actively working as walking sprites. See RunningAgents.svelte.
export interface RunningChip {
  role: string;
  avatar?: string;
  sprite?: string;
  termId: number;
}

const HIDDEN_ROLES = new Set(['chatgpt']);

// "Running" = the same state the sidebar avatar shows as busy: working
// (recent output) or thinking (task in flight, briefly quiet). Reusing
// computeAgentState keeps this consistent with the sidebar walking avatar,
// rather than a narrower dispatch-only signal.
function isRunning(t: TerminalInstance): boolean {
  const st = computeAgentState(t);
  return st === 'working' || st === 'thinking';
}

// computeAgentState is time-based (now - lastActivity), and activity-only
// updates don't always bump terminalsTick, so a plain terminalsTick derived
// would miss a role going idle. A light 2s heartbeat re-evaluates so idle
// roles drop and freshly-busy roles appear without needing a tick.
const heartbeat = writable(0);
setInterval(() => heartbeat.update((n) => n + 1), 2000);

export const runningRoles = derived([terminalsTick, heartbeat], () => {
  const out: RunningChip[] = [];
  const seen = new Set<string>();
  for (const t of terminals.values() as Iterable<TerminalInstance>) {
    if (!t.role || t.ephemeral || HIDDEN_ROLES.has(t.role)) continue;
    if (!isRunning(t)) continue;
    if (seen.has(t.role)) continue;
    seen.add(t.role);
    const cfg = availableRoles.find((r) => r.role === t.role);
    out.push({ role: t.role, avatar: cfg?.avatar, sprite: cfg?.sprite, termId: t.id });
  }
  return out;
});
