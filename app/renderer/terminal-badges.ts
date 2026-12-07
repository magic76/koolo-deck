// Error detection, unread/error badges, message dedupe, and a thin
// re-export of the Cmd+F find-bar shim from the terminal island's
// store (feat/renderer-svelte, s10-prep).
//
// The find-bar used to be implemented here; it was the cleanest leaf
// of the terminal surface so it migrated first. The remaining
// exports (error detection / badge management) stay imperative for
// now — they're tightly coupled to `renderAgentSidebar` in
// terminal.ts and will move as part of s10 phase 2 once the agent
// sidebar itself becomes a Svelte island.
//
// The circular value imports (terminal-badges.ts ↔ terminal.ts) are
// safe because every cross-module access happens inside a function
// body, not at top-level — both modules are fully initialised by the
// time the UI fires the first event.

import type { TerminalInstance } from './terminal.js';
import { terminals, availableRoles } from './terminal.js';
import { bumpTerminals } from './stores/terminals';

// ---------- Find-in-scrollback (Cmd+F) ----------
// Re-exported from the terminal island's store so existing callers
// (sidepanel.ts, terminal.ts) don't change their import paths during
// the migration. The actual implementation lives in
// islands/terminal/store.ts; UI is islands/terminal/FindBar.svelte.
export {
  openFindBar,
  closeFindBar,
} from './islands/terminal/store.js';

// Kept here because it has no store to live in — a pure DOM check
// for "is the active element inside an xterm". No migration benefit.
export function isTerminalFocused(): boolean {
  const active = document.activeElement as HTMLElement | null;
  if (!active) return false;
  return !!active.closest('.xterm');
}

// ---------- Error detection ----------

const ERROR_PATTERNS: RegExp[] = [
  /\bTraceback \(most recent call last\):/,  // Python
  /\bError:\s/,                              // Node/Bash
  /\bnpm ERR!/,
  /\bfatal:\s/i,                             // git
  /\bTypeError:\s/,
  /\bReferenceError:\s/,
  /\bSyntaxError:\s/,
  /\bUncaughtException/,
  /\bFAIL\s+[./\w-]+\.(?:test|spec)\./,      // jest/vitest
  /\bSegmentation fault\b/,
  /\bpanic:\s/,                              // Go
  /\bpanicked at '/,                         // Rust
];

export function detectErrorInChunk(inst: TerminalInstance, chunk: string): void {
  if (!chunk || chunk.length === 0) return;
  if (chunk.length > 8192) chunk = chunk.slice(-8192);
  const plain = chunk.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
  for (const re of ERROR_PATTERNS) {
    const m = re.exec(plain);
    if (!m) continue;
    const start = plain.lastIndexOf('\n', m.index) + 1;
    const end = plain.indexOf('\n', m.index);
    const line = plain.slice(start, end === -1 ? undefined : end).trim();
    const snippet = line.length > 80 ? line.slice(0, 77) + '…' : line;
    const changed = !inst.hasError || inst.lastErrorSnippet !== snippet;
    inst.hasError = true;
    inst.lastErrorSnippet = snippet;
    if (changed) bumpTerminals();
    return;
  }
}

// ---------- Agent-message dedupe (bounded ring) ----------

const _seenAgentMsgIds: number[] = [];
const _seenAgentMsgSet = new Set<number>();

export function isSeenAgentMessage(id: number): boolean {
  if (typeof id !== 'number') return false;
  if (_seenAgentMsgSet.has(id)) return true;
  _seenAgentMsgSet.add(id);
  _seenAgentMsgIds.push(id);
  if (_seenAgentMsgIds.length > 256) {
    const dropped = _seenAgentMsgIds.shift();
    if (dropped !== undefined) _seenAgentMsgSet.delete(dropped);
  }
  return false;
}

// ---------- Unread/error badge management ----------

let workbenchUnread = 0;
function paintWorkbenchUnread(): void {
  const el = document.getElementById('workbench-unread-count');
  if (el) el.textContent = String(workbenchUnread);
}
export function markWorkbenchMessagesRead(): void {
  workbenchUnread = 0;
  paintWorkbenchUnread();
  let changed = false;
  for (const inst of terminals.values()) {
    if (inst.unreadMessages) { inst.unreadMessages = 0; changed = true; }
  }
  if (changed) bumpTerminals();
}
export function incrementUnreadBadges(to: string, from: string): void {
  const pane = document.getElementById('crew-convos-pane');
  if (!document.body.classList.contains('crew-collapsed') &&
      pane && !pane.classList.contains('hidden') && pane.getClientRects().length) return;
  workbenchUnread++;
  paintWorkbenchUnread();
  const tagMatch = to.startsWith('tag:') ? to.slice(4) : '';
  let dirty = false;
  for (const t of terminals.values()) {
    if (!t.role) continue;
    if (t.role === from) continue;
    let matches = false;
    if (to === '*') matches = true;
    else if (to === t.role) matches = true;
    else if (tagMatch) {
      const cfg = availableRoles.find((r) => r.role === t.role);
      if (cfg?.tag === tagMatch) matches = true;
    }
    if (!matches) continue;
    t.unreadMessages = (t.unreadMessages || 0) + 1;
    dirty = true;
  }
  if (dirty) bumpTerminals();
}

export function clearUnreadBadge(inst: TerminalInstance | undefined): void {
  if (!inst || !inst.unreadMessages) return;
  inst.unreadMessages = 0;
  bumpTerminals();
}

export function clearErrorFlag(inst: TerminalInstance | undefined): void {
  if (!inst || !inst.hasError) return;
  inst.hasError = false;
  inst.lastErrorSnippet = '';
  bumpTerminals();
}

