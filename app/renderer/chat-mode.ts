// Chat mode — toggles between terminal layout and a focused
// messages view. In chat mode the terminal grid is hidden and the
// crew-panel takes over the main area; the stable workspace top bar remains
// above both surfaces so it never needs to be reparented.
//
// Peek mode — temporarily exits chat mode to show one role's terminal
// without persisting the mode change. Triggered by `check <role>` in
// the chat input. While peeking, a "← 回 chat (Esc)" pill is shown so
// the user knows how to come back; Esc or pill-click restores chat
// mode at the same scroll position.
//
// State persisted in chrome.storage.local.appMode (only on the
// explicit toggle, NOT during peek).

import { switchTerminal, terminals } from './terminal';

const STORAGE_KEY = 'appMode';
const BODY_CLASS = 'chat-mode';
const PEEK_CLASS = 'peek-mode';
const PILL_ID = 'peek-back-pill';

// True while peek mode is active (we exited chat-mode without
// persisting). Used by Esc handler + pill click to know whether to
// snap back.
let peekActive = false;
type AppMode = 'terminal' | 'chat';

function applyMode(mode: AppMode): void {
  const enabled = mode === 'chat';
  document.body.classList.toggle(BODY_CLASS, enabled);
  const btn = document.getElementById('btn-chat-mode');
  if (btn) {
    btn.classList.toggle('active', enabled);
    btn.title = enabled
      ? 'Exit chat mode (show terminals)'
      : 'Chat mode (hide terminals, focus on messages)';
  }
  if (enabled) {
    // Auto-select the Messages tab so the user lands on chat, not a
    // stale Plans tab. Other tabs stay reachable; we don't hide them.
    const convosTab = document.querySelector<HTMLButtonElement>('.crew-tab[data-tab="convos"]');
    convosTab?.click();
    document.body.classList.remove('crew-panel-collapsed');
    // Focus the chat input so user can start typing immediately. The
    // textarea is inside MsglogPanel — wait a frame for the tab switch
    // to materialize the panel before reaching for it.
    requestAnimationFrame(() => {
      const ta = document.querySelector<HTMLTextAreaElement>('.chat-input-textarea');
      ta?.focus();
    });
  }
}

function ensurePeekPill(): HTMLButtonElement {
  let pill = document.getElementById(PILL_ID) as HTMLButtonElement | null;
  if (pill) return pill;
  pill = document.createElement('button');
  pill.id = PILL_ID;
  pill.type = 'button';
  pill.textContent = '← 回 chat (Esc)';
  pill.title = 'Return to chat mode';
  pill.addEventListener('click', () => exitPeek());
  document.body.appendChild(pill);
  return pill;
}

/** Enter peek mode: switch to the named role's terminal without
 *  persisting the mode change. No-op if the role has no terminal. */
export function enterPeek(role: string): { ok: boolean; reason?: string } {
  let target: number | null = null;
  for (const t of terminals.values()) {
    if (t.role === role) { target = t.id; break; }
  }
  if (target == null) return { ok: false, reason: `role '${role}' has no terminal` };
  // Only meaningful while we're currently in chat mode. If terminal
  // mode is already showing, just switch — no peek pill needed.
  const fromChat = document.body.classList.contains(BODY_CLASS);
  if (fromChat) {
    applyMode('terminal');
    document.body.classList.add(PEEK_CLASS);
    peekActive = true;
    ensurePeekPill();
  }
  switchTerminal(target);
  return { ok: true };
}

/** Exit peek mode: re-enter chat without persisting. Refocus the chat
 *  input so the user can keep typing without re-clicking. */
export function exitPeek(): void {
  if (!peekActive) return;
  peekActive = false;
  document.body.classList.remove(PEEK_CLASS);
  applyMode('chat');
  // Microtask + rAF: applyMode flips classes synchronously but the
  // crew-panel layout settles a frame later. Without the rAF the
  // textarea is still display:none-ish at focus time.
  requestAnimationFrame(() => {
    const ta = document.querySelector<HTMLTextAreaElement>('.chat-input-textarea');
    ta?.focus();
  });
}

export async function initChatMode(): Promise<void> {
  let initial: AppMode = 'terminal';
  try {
    const r = await chrome.storage.local.get(STORAGE_KEY);
    if (r?.[STORAGE_KEY] === 'chat') initial = 'chat';
  } catch { /* fail-open to terminal */ }
  applyMode(initial);

  const btn = document.getElementById('btn-chat-mode');
  if (btn) {
    btn.addEventListener('click', async () => {
      const isChat = document.body.classList.contains(BODY_CLASS);
      const next: AppMode = isChat ? 'terminal' : 'chat';
      // Manual toggle resets peek state — we're now in a persisted mode.
      peekActive = false;
      document.body.classList.remove(PEEK_CLASS);
      applyMode(next);
      try { await chrome.storage.local.set({ [STORAGE_KEY]: next }); } catch { /* ignore */ }
    });
  }

  // Esc returns from peek mode. Capture-phase so we beat xterm's own
  // key handling when the user is focused on a peeked terminal.
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !peekActive) return;
    e.preventDefault();
    e.stopPropagation();
    exitPeek();
  }, true);

  // In chat mode, Enter from anywhere outside the input should focus
  // the input — Slack-style. Without this the user has to click the
  // textarea before they can type.
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.shiftKey || e.metaKey || e.ctrlKey || e.altKey) return;
    if (!document.body.classList.contains(BODY_CLASS)) return;
    if (peekActive) return;
    const t = e.target as HTMLElement | null;
    if (!t) return;
    const tag = t.tagName;
    if (tag === 'TEXTAREA' || tag === 'INPUT' || t.isContentEditable) return;
    e.preventDefault();
    const ta = document.querySelector<HTMLTextAreaElement>('.chat-input-textarea');
    ta?.focus();
  });
}
