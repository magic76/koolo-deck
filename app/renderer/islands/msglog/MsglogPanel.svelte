<!--
  Msglog panel — root of the Crew right-panel's Messages tab.
  Renders the header (title + "Hide acks" + Clear), filter bar, and
  newest-first list of entries. Subscribes to the `visible` derived
  store so filter/message mutations re-render declaratively.

  History load + prune kick off on first mount; a module-level guard
  prevents double-load if the panel is re-mounted (unlikely given
  per-island mount pattern, but cheap insurance).
-->
<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { get } from 'svelte/store';
  import MsglogRow from './MsglogRow.svelte';
  import MsglogFilters from './MsglogFilters.svelte';
  import {
    visible, messages, hideAcks,
    clearAll, mergeHistory, getApi,
    thinkingEntries,
    type AgentMessage,
  } from './store';
  import { terminals, type TerminalInstance } from '../../terminal';
  import { persisted } from '../../stores/persisted';
  import { terminalsTick } from '../../stores/terminals';
  import { subscribe as subscribeWs } from '../../stores/ws';
  import { recordInteraction } from '../bottom-role-bar/store';
  import { enterPeek } from '../../chat-mode';
  import { effectiveLocale } from '../../i18n/locale';
  import { t, strings } from '../../i18n/strings';

  const s = $derived($strings);
  void $effectiveLocale;

  let listEl: HTMLDivElement | undefined = $state();
  let prevTopId = $state<number | null>(null);
  // Chat mode tracking — kept for the force-snap-on-mode-flip effect
  // below (entering chat mode pulls the user to the latest reply even
  // if they were scrolled up). Ordering itself is unified: newest at
  // the bottom in both modes.
  let chatMode = $state(document.body.classList.contains('chat-mode'));
  $effect(() => {
    const obs = new MutationObserver(() => {
      chatMode = document.body.classList.contains('chat-mode');
    });
    obs.observe(document.body, { attributes: true, attributeFilter: ['class'] });
    return () => obs.disconnect();
  });

  // Chronological ordering — newest at the bottom in both modes.
  const ordered = $derived([...$visible]);

  // Head-merge predecessor is the row above (index-1).
  const withPrev = $derived.by(() => {
    const out: Array<{ m: AgentMessage; prev: AgentMessage | null }> = [];
    for (let i = 0; i < ordered.length; i++) {
      out.push({ m: ordered[i], prev: ordered[i - 1] ?? null });
    }
    return out;
  });

  // Snap to bottom. Force = pull regardless of scrollback (used on mount
  // / mode switch). Otherwise only snap when the user is already near
  // the bottom so reading older messages doesn't get yanked.
  function snapToEdge(force = false): void {
    if (!listEl) return;
    const el = listEl;
    const nearBottom = (el.scrollHeight - el.scrollTop - el.clientHeight) < 120;
    if (force || nearBottom) {
      el.scrollTop = el.scrollHeight;
      requestAnimationFrame(() => { if (listEl) listEl.scrollTop = listEl.scrollHeight; });
    }
  }

  // Auto-scroll on new message. Force-snap when a thinking entry is
  // active (user just sent, expects to see the reply flow in). Otherwise
  // respect scrollback so casual browse isn't yanked.
  $effect(() => {
    void ordered;
    if (!listEl) return;
    const newestId = ordered[ordered.length - 1]?.id ?? null;
    if (newestId == null) { prevTopId = null; return; }
    if (prevTopId == null || newestId !== prevTopId) {
      prevTopId = newestId;
      const hasThinking = $thinkingEntries.size > 0;
      void tick().then(() => snapToEdge(chatMode || hasThinking));
    }
  });

  // FORCE-snap to the right edge whenever chatMode flips on, and once
  // again after history finishes loading. Without this, entering chat
  // mode with messages already rendered leaves the scroll at the top,
  // and the user has to scroll down to see the latest reply.
  $effect(() => {
    void chatMode;
    if (!listEl) return;
    void tick().then(() => snapToEdge(true));
    // Belt-and-suspenders: a second snap after layout settles, since
    // image loads / lazy renders can grow scrollHeight after the first
    // raf. The longer 500ms delay covers chat-mode entry where the
    // panel is revealed via a tab switch + body class flip — the early
    // 80/250ms snaps can land before the list has non-zero height
    // (still display:none while the tab switch materializes), leaving
    // the user at the top instead of the bottom.
    setTimeout(() => snapToEdge(true), 80);
    setTimeout(() => snapToEdge(true), 250);
    setTimeout(() => snapToEdge(true), 500);
  });

  // One-time history load on first mount. The module-level flag guards
  // against re-load if the island re-mounts.
  let historyLoaded = $state(false);
  async function loadHistoryOnce(): Promise<void> {
    if (historyLoaded) return;
    historyLoaded = true;
    const api = getApi();
    if (!api?.msglogLoadHistory) return;
    // Best-effort prune in parallel.
    api.msglogPrune?.().catch(() => {});
    try {
      const r = await api.msglogLoadHistory({ limit: 500 });
      mergeHistory(r.messages || []);
    } catch { /* live stream still works without backlog */ }
  }

  onMount(() => {
    void loadHistoryOnce();
  });

  async function onClear(): Promise<void> {
    const deep = window.confirm(s.msglog.clearConfirm);
    if (!deep) return;
    clearAll();
    const api = getApi();
    await api?.msglogClearHistory?.();
    historyLoaded = true;  // don't re-fetch what we just cleared
  }

  function toggleHideAcks(): void {
    hideAcks.set(!get(hideAcks));
  }

  // ─── Chat input — MVP routing ────────────────────────────────────────
  // Lets the user drive multi-agent work from this panel without picking
  // a terminal tab. Parses `to <role> <text>`; falls back to the sticky
  // role (set via the dropdown). Slash commands are NOT supported yet —
  // they require a shared command parser; the synthetic local push gives
  // instant feedback before
  // pty-server's agent_message broadcast cycles back through.
  const stickyRole = persisted<string>('chatInput.stickyRole', '');
  const browserTest = !!(window as any).__crewDeckBrowserTest;
  let senderRole = $state('user');
  let pendingId = $state('');
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  let pendingRole = '';
  let inputEl = $state<HTMLTextAreaElement | undefined>();
  let inputText = $state('');
  let sendError = $state<string>('');

  // `terminals` is a plain Map (not a Svelte store), so we hook into
  // the codebase-wide `terminalsTick` store — bumped by every terminal
  // mutation path including ws onopen/onclose. Same pattern AgentCard
  // and AgentSidebar use to mirror Map state into Svelte signals.

  const roles = $derived.by(() => {
    void $terminalsTick;
    const out: string[] = [];
    for (const t of terminals.values() as Iterable<TerminalInstance>) {
      if (t.role && t.wsConnected) out.push(t.role);
    }
    out.sort();
    return Array.from(new Set(out));
  });

  $effect(() => {
    if (senderRole !== 'user' && !roles.includes(senderRole)) senderRole = 'user';
    const recipients = roles.filter(r => r !== senderRole);
    if (!recipients.includes($stickyRole)) stickyRole.set(recipients[0] || '');
  });
  onMount(() => {
    const unsubscribe = subscribeWs('user_chat_result', (msg) => {
      if (!pendingId || msg.requestId !== pendingId) return;
      clearTimeout(timeoutId);
      pendingId = '';
      if (msg.ok || msg.deduplicated) {
        inputText = '';
        if (msg.deduplicated) thinkingEntries.update(m => { m.delete(pendingRole); return m; });
      } else {
        sendError = String(msg.error || 'Message was not delivered.');
        thinkingEntries.update(m => { m.delete(pendingRole); return m; });
      }
    });
    return () => { unsubscribe(); clearTimeout(timeoutId); };
  });

  function findTerminalByRole(role: string): TerminalInstance | null {
    for (const t of terminals.values() as Iterable<TerminalInstance>) {
      if (t.role === role && t.wsConnected) return t;
    }
    return null;
  }

  async function sendChat(): Promise<void> {
    sendError = '';
    const raw = inputText.trim();
    if (!raw || pendingId) return;

    // `check <role>` / `/check <role>` / `do check <role>` — peek that
    // role's terminal without leaving chat mode persistently. Local-
    // only command; not forwarded to PTY or any external channel. Esc /
    // pill returns to chat.
    const checkMatch = raw.match(/^(?:do\s+)?\/?check\s+(\S+)\s*$/i);
    if (checkMatch) {
      const result = enterPeek(checkMatch[1]);
      if (result.ok) {
        inputText = '';
      } else {
        sendError = result.reason || `Cannot peek '${checkMatch[1]}'`;
      }
      return;
    }


    let role = $stickyRole;
    let text = raw;
    const toMatch = raw.match(/^to\s+([^\s]+)\s+([\s\S]+)$/i);
    if (toMatch) {
      role = toMatch[1];
      text = toMatch[2].trim();
    }

    const target = findTerminalByRole(role);
    if (!target) {
      sendError = `Role \`${role}\` has no live terminal — spawn it from the sidebar first.`;
      return;
    }
    if (!target.ws || target.ws.readyState !== WebSocket.OPEN) {
      sendError = `Role \`${role}\` terminal WS not open.`;
      return;
    }

    recordInteraction(role);

    // `/` prefix = raw terminal input (Claude CLI commands like /model,
    // /status, /compact). Send directly to PTY without framing.
    if (text.startsWith('/')) {
      try {
        target.ws.send('\x1b[200~' + text + '\x1b[201~');
        setTimeout(() => { try { target.ws!.send('\r'); } catch {} }, 150);
      } catch (e) {
        sendError = `send failed: ${(e as Error).message}`;
        return;
      }
      inputText = '';
      return;
    }

    const source = senderRole === 'user' ? target : findTerminalByRole(senderRole);
    if (!source?.ws || source.ws.readyState !== WebSocket.OPEN || senderRole === role) {
      sendError = 'Select a different live sender and recipient.';
      return;
    }
    pendingId = crypto.randomUUID();
    pendingRole = role;
    try {
      source.ws.send(JSON.stringify({ type: 'user_chat', requestId: pendingId, from: senderRole, content: text, to: role }));
    } catch (e) {
      pendingId = '';
      sendError = `send failed: ${(e as Error).message}`;
      return;
    }
    // Test shells do not run AI or emit Stop hooks.
    if (!browserTest) thinkingEntries.update((m) => {
      m.set(role, { role, content: `${role} is thinking…`, timestamp: Date.now() });
      return m;
    });
    timeoutId = setTimeout(() => {
      pendingId = '';
      sendError = 'No delivery acknowledgement received. Check the terminal before retrying.';
      thinkingEntries.update(m => { m.delete(role); return m; });
    }, 45000);
    // Force-snap to bottom so user sees their sent message + thinking indicator.
    void tick().then(() => { snapToEdge(true); inputEl?.focus(); });
  }

  // Paste image into chat input — read clipboard image via the same
  // main-process IPC the terminal Cmd+Shift+V uses, write to a stable
  // /tmp path (sha1-hashed filename), then insert `@<path> ` at the
  // cursor. When sent, Claude TUI reads the path as an @-attachment.
  // Falls through to default text paste when clipboard has no image.
  async function onInputPaste(e: ClipboardEvent): Promise<void> {
    const items = e.clipboardData?.items;
    if (!items) return;
    let hasImage = false;
    for (const it of items) {
      if (it.type.startsWith('image/')) { hasImage = true; break; }
    }
    if (!hasImage) return;
    e.preventDefault();
    const api = (
      window as unknown as {
        crewDeckAPI?: {
          pasteImageAsPath?: () => Promise<
            { ok: true; path: string } | { ok: false; reason: string }
          >;
        };
      }
    ).crewDeckAPI;
    if (!api?.pasteImageAsPath) {
      sendError = 'paste API not available';
      return;
    }
    try {
      const res = await api.pasteImageAsPath();
      if (!res.ok) {
        sendError = `Paste failed: ${res.reason}`;
        return;
      }
      const ta = inputEl;
      const insert = `@${res.path} `;
      if (!ta) {
        inputText = inputText + insert;
        return;
      }
      const start = ta.selectionStart ?? inputText.length;
      const end = ta.selectionEnd ?? inputText.length;
      const before = inputText.slice(0, start);
      const after = inputText.slice(end);
      inputText = before + insert + after;
      void tick().then(() => {
        if (!inputEl) return;
        const pos = before.length + insert.length;
        inputEl.selectionStart = inputEl.selectionEnd = pos;
        inputEl.focus();
      });
    } catch (err) {
      sendError = `Paste error: ${(err as Error).message}`;
    }
  }

  function onInputKeydown(e: KeyboardEvent): void {
    // Cmd/Ctrl+Enter or plain Enter (no Shift) → send. Shift+Enter →
    // newline. Matches the usual multiline chat input behavior.
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      void sendChat();
    }
  }

  function jumpToParent(parentId: number): void {
    if (!listEl) return;
    const el = listEl.querySelector<HTMLElement>(`.msglog-entry[data-msg-id="${parentId}"]`);
    if (!el) return;
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    el.classList.add('flash');
    setTimeout(() => el.classList.remove('flash'), 1500);
  }

  function onReply(m: AgentMessage): void {
    const target = m.from === 'user' ? m.to : m.from;
    stickyRole.set(target);
    inputText = `[from ${target} | id:${m.id}] `;
    void tick().then(() => { inputEl?.focus(); snapToEdge(true); });
  }

  const empty = $derived($visible.length === 0);
  const emptyText = $derived(
    $messages.length === 0
      ? s.msglog.emptyNoMessages
      : s.msglog.emptyFiltered,
  );
</script>

<div id="msglog-panel-inline">
  <div id="msglog-header">
    <span>{s.msglog.title}</span>
    <div id="msglog-header-actions">
      <button
        id="btn-msglog-noise"
        class:active={$hideAcks}
        title={$hideAcks ? s.msglog.showAcksTitle : s.msglog.hideAcksTitle}
        onclick={toggleHideAcks}
      >
        {$hideAcks ? s.msglog.showingSubstantive : s.msglog.showingAll}
      </button>
      <button
        id="btn-msglog-clear"
        title={s.msglog.clearViewTitle}
        onclick={onClear}
      >✗</button>
    </div>
  </div>

  <MsglogFilters />

  <div id="msglog-list" bind:this={listEl}>
    {#each withPrev as entry (entry.m.id + '-' + entry.m.timestamp + '-' + entry.m.from)}
      <MsglogRow message={entry.m} prev={entry.prev} onJumpToParent={jumpToParent} onReply={onReply} />
    {/each}
    {#each [...$thinkingEntries.values()] as t (t.role)}
      <div class="thinking-row">
        <span class="thinking-role">{t.role}</span>
        <span class="thinking-content">{t.content}</span>
      </div>
    {/each}
  </div>

  {#if empty}
    <div id="msglog-empty">{emptyText}</div>
  {/if}

  <!-- Chat input — `to <role> <text>` routes; bare text uses sticky.
       Slash commands await a shared parser. -->
  <div id="msglog-chat-input">
    {#if sendError}
      <div class="chat-error">⚠️ {sendError}</div>
    {/if}
    <div class="chat-input-row">
      <select class="chat-target-select chat-sender-select" aria-label="Sender role" bind:value={senderRole} disabled={!!pendingId}>
        <option value="user">user</option>
        {#each roles as r (r)}<option value={r}>{r}</option>{/each}
      </select>
      <select
        class="chat-target-select"
        value={$stickyRole}
        aria-label="Recipient role"
        disabled={!!pendingId || !roles.some(r => r !== senderRole)}
        onchange={(e) => stickyRole.set((e.currentTarget as HTMLSelectElement).value)}
        title={s.msglog.targetRoleTitle}
      >
        {#each roles.filter(r => r !== senderRole) as r (r)}
          <option value={r}>{r}</option>
        {/each}
        {#if !roles.some(r => r !== senderRole)}
          <option value="">No live recipient</option>
        {/if}
      </select>
      <textarea
        bind:this={inputEl}
        bind:value={inputText}
        disabled={!!pendingId}
        class="chat-input-textarea"
        placeholder={s.msglog.inputPlaceholder($stickyRole)}
        rows="2"
        onkeydown={onInputKeydown}
        onpaste={onInputPaste}
      ></textarea>
      <button
        class="chat-send-btn"
        onclick={() => void sendChat()}
        disabled={!inputText.trim() || !!pendingId || !$stickyRole}
        title={s.msglog.sendTitle}
      >➤</button>
    </div>
  </div>
</div>

<style>
  /* Svelte mount wrapper — rendered by sidepanel.html outside this
     component, so scoped CSS can only reach it via :global. Needs
     flex:1 + min-height:0 + flex column so #msglog-panel-inline
     (height:100%) has a bounded parent to resolve against. Without
     this the inner #msglog-list scroll region collapses. Same fix
     pattern as #plans-mount in styles/plans.css. */
  :global(#msglog-mount) {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
  }
  #msglog-panel-inline {
    display: flex;
    flex-direction: column;
    height: 100%;
    overflow: hidden;
  }
  #msglog-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 6px 10px;
    background: var(--accent-soft);
    border-bottom: 1px solid var(--border);
    font-size: 12px;
    color: var(--fg);
  }
  #msglog-header-actions {
    display: flex;
    gap: 4px;
  }
  #btn-msglog-noise {
    background: transparent;
    color: var(--fg-muted);
    border: 1px solid var(--fg-faint);
    border-radius: 3px;
    padding: 2px 7px;
    font-size: 10px;
    cursor: pointer;
    font-family: inherit;
  }
  #btn-msglog-noise:hover { background: var(--accent-soft); }
  #btn-msglog-noise.active {
    background: color-mix(in srgb, var(--success) 18%, transparent);
    border-color: var(--border);
    color: var(--success);
  }
  #btn-msglog-clear {
    background: transparent;
    color: var(--fg-muted);
    border: none;
    padding: 2px 6px;
    cursor: pointer;
    font-size: 12px;
    border-radius: 3px;
  }
  #btn-msglog-clear:hover {
    background: color-mix(in srgb, var(--danger) 18%, transparent);
    color: var(--danger);
  }
  #msglog-list {
    flex: 1;
    overflow-y: auto;
    min-height: 0;
  }
  #msglog-empty {
    padding: 18px 14px;
    color: var(--fg-faint);
    font-size: 11.5px;
    text-align: center;
  }
  /* Chat input — bottom of the panel, only meaningfully usable in
     chat-mode (full-width crew panel) but functional in the regular
     Messages tab too. Uses flex so the textarea grows to fill the row. */
  #msglog-chat-input {
    border-top: 1px solid var(--border);
    background: var(--accent-soft);
    padding: 8px 10px;
  }
  .chat-error {
    color: var(--danger);
    font-size: 11px;
    margin-bottom: 6px;
    background: color-mix(in srgb, var(--danger) 18%, transparent);
    border: 1px solid var(--border);
    border-radius: 3px;
    padding: 4px 8px;
  }
  .chat-input-row {
    display: flex;
    gap: 6px;
    align-items: stretch;
  }
  .chat-target-select {
    background: var(--accent-soft);
    color: var(--fg);
    border: 1px solid var(--border);
    border-radius: 3px;
    padding: 4px 6px;
    font-size: 11px;
    min-width: 90px;
    max-width: 160px;
    cursor: pointer;
  }
  .chat-target-select:focus { outline: none; border-color: var(--accent); }
  .chat-input-textarea {
    flex: 1;
    background: var(--accent-soft);
    color: var(--fg);
    border: 1px solid var(--border);
    border-radius: 3px;
    padding: 5px 8px;
    font-size: 12px;
    font-family: inherit;
    resize: vertical;
    min-height: 32px;
    max-height: 200px;
  }
  .chat-input-textarea:focus { outline: none; border-color: var(--accent); }
  .chat-input-textarea::placeholder { color: var(--fg-faint); }
  .chat-send-btn {
    background: var(--accent-soft);
    color: var(--fg);
    border: none;
    border-radius: 3px;
    padding: 0 14px;
    font-size: 14px;
    cursor: pointer;
    align-self: stretch;
  }
  .chat-send-btn:hover:not(:disabled) { background: var(--accent-soft); }
  .chat-send-btn:disabled {
    background: var(--accent-soft);
    color: var(--fg-faint);
    cursor: not-allowed;
  }
  .thinking-row {
    padding: 6px 12px;
    opacity: 0.7;
    font-size: 12px;
    color: var(--fg-muted);
    border-left: 2px solid var(--accent);
    margin: 4px 8px;
    white-space: pre-line;
    animation: pulse 2s ease-in-out infinite;
  }
  .thinking-role {
    font-weight: 600;
    color: var(--accent);
    margin-right: 6px;
  }
  .thinking-content {
    color: var(--fg-muted);
  }
  @keyframes pulse {
    0%, 100% { opacity: 0.7; }
    50% { opacity: 0.4; }
  }
</style>
