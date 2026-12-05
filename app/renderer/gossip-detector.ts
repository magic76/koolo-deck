// Zero-LLM "someone's talking about you" detector.
//
// When terminal A emits PTY output that mentions peer B's role name, flag
// B's sidebar card so the user can see the conversation is cross-referring
// them even when they're not focused on A's pane. Pure substring / word-
// boundary matching against the live roster — no inference, no LLM.
//
// Roster regex is rebuilt lazily when the role set changes. Scan cost per
// PTY chunk is O(roles) regex tests on a stripped-ANSI copy.

import { terminals, type TerminalInstance, activeTermId } from './terminal';
import { bumpTerminals } from './stores/terminals';

const ANSI_RE = /\x1B\[[0-?]*[ -/]*[@-~]/g;
// Minimum role-name length. Shorter names (be / fe / qa) pattern-match
// too many common words to be useful as gossip signal.
const MIN_ROLE_LEN = 3;
// How long a card stays flagged after the last mention. Long enough to
// catch the user's attention on return-to-keyboard, short enough that
// stale indicators don't pile up.
const GOSSIP_TTL_MS = 10_000;

interface CachedMatcher {
  rosterKey: string;   // sorted roles joined — invalidates on roster change
  matchers: Array<{ role: string; re: RegExp }>;
}

let cache: CachedMatcher | null = null;

function buildMatchers(): CachedMatcher['matchers'] {
  const matchers: CachedMatcher['matchers'] = [];
  const seen = new Set<string>();
  for (const inst of terminals.values()) {
    const role = inst.role?.trim();
    if (!role || role.length < MIN_ROLE_LEN) continue;
    if (seen.has(role)) continue;
    seen.add(role);
    // Escape regex metachars; collapse internal whitespace to \s+ so
    // "raft maintainer" matches across any whitespace. Word boundaries
    // on both ends keep "be" out of "below" etc. — belt-and-suspenders
    // on top of the MIN_ROLE_LEN guard.
    const escaped = role.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
    matchers.push({ role, re: new RegExp(`\\b${escaped}\\b`, 'i') });
  }
  return matchers;
}

function getMatchers(): CachedMatcher['matchers'] {
  const roles = Array.from(terminals.values())
    .map((t) => t.role)
    .filter((r) => !!r && r.length >= MIN_ROLE_LEN)
    .sort();
  const key = roles.join('|');
  if (!cache || cache.rosterKey !== key) {
    cache = { rosterKey: key, matchers: buildMatchers() };
  }
  return cache.matchers;
}

/**
 * Scan a PTY chunk emitted by `emitter` for mentions of any other
 * terminal's role. For each matched peer, flag their card; auto-clear
 * after GOSSIP_TTL_MS. No-op if emitter has no role (unassigned shell).
 */
export function scanForGossip(emitter: TerminalInstance, chunk: string): void {
  if (!emitter.role) return;
  if (!chunk) return;
  const plain = chunk.replace(ANSI_RE, '');
  if (plain.length < MIN_ROLE_LEN) return;
  const matchers = getMatchers();
  if (matchers.length < 2) return; // nothing to gossip about — only emitter online
  const now = Date.now();
  let flagged = false;
  for (const { role, re } of matchers) {
    if (role === emitter.role) continue;  // self-mention doesn't count
    if (!re.test(plain)) continue;
    // Find the TerminalInstance for this role (first match — duplicate
    // role rosters are rare and we'd flag any of them anyway).
    for (const target of terminals.values()) {
      if (target.role !== role) continue;
      // Don't flag the currently-focused card — user is already looking
      // at it, indicator would be noise.
      if (target.id === activeTermId) continue;
      target.gossipAt = now;
      target.gossipFrom = emitter.role;
      flagged = true;
      scheduleAutoClear(target);
      break;
    }
  }
  if (flagged) bumpTerminals();
}

const pendingClears = new Map<number, ReturnType<typeof setTimeout>>();
function scheduleAutoClear(target: TerminalInstance): void {
  const existing = pendingClears.get(target.id);
  if (existing) clearTimeout(existing);
  const timer = setTimeout(() => {
    pendingClears.delete(target.id);
    if (target.gossipAt && Date.now() - target.gossipAt >= GOSSIP_TTL_MS - 100) {
      target.gossipAt = 0;
      target.gossipFrom = '';
      bumpTerminals();
    }
  }, GOSSIP_TTL_MS);
  pendingClears.set(target.id, timer);
}

/** Clear flag when user focuses the mentioned card — same ergonomic as
 *  unread badges. Called from switchTerminal. */
export function clearGossip(inst: TerminalInstance): void {
  if (!inst.gossipAt) return;
  inst.gossipAt = 0;
  inst.gossipFrom = '';
  const timer = pendingClears.get(inst.id);
  if (timer) { clearTimeout(timer); pendingClears.delete(inst.id); }
}
