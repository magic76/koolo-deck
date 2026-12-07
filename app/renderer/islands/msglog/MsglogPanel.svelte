<!--
  Msglog panel — root of the Crew right-panel's Messages tab.
  Renders the header (title + "Hide acks" + Clear), filter bar, and
  chronological list of entries. Subscribes to the `visible` derived
  store so filter/message mutations re-render declaratively.

  History load + prune kick off on first mount; a module-level guard
  prevents double-load if the panel is re-mounted (unlikely given
  per-island mount pattern, but cheap insurance).
-->
<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { nativeConfirm } from '../../lib/confirm';
  import { get } from 'svelte/store';
  import MsglogRow from './MsglogRow.svelte';
  import MsglogFilters from './MsglogFilters.svelte';
  import {
    visible, messages, hideAcks,
    clearAll, mergeHistory, getApi,
  } from './store';
  import { effectiveLocale } from '../../i18n/locale';
  import { strings } from '../../i18n/strings';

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

  // Auto-scroll on new messages; preserve scrollback in terminal mode.
  $effect(() => {
    void ordered;
    if (!listEl) return;
    const newestId = ordered[ordered.length - 1]?.id ?? null;
    if (newestId == null) { prevTopId = null; return; }
    if (prevTopId == null || newestId !== prevTopId) {
      prevTopId = newestId;
      void tick().then(() => snapToEdge(chatMode));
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
    const deep = await nativeConfirm(s.msglog.clearConfirm);
    if (!deep) return;
    clearAll();
    const api = getApi();
    await api?.msglogClearHistory?.();
    historyLoaded = true;  // don't re-fetch what we just cleared
  }

  function toggleHideAcks(): void {
    hideAcks.set(!get(hideAcks));
  }

  function jumpToParent(parentId: number): void {
    if (!listEl) return;
    const el = listEl.querySelector<HTMLElement>(`.msglog-entry[data-msg-id="${parentId}"]`);
    if (!el) return;
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    el.classList.add('flash');
    setTimeout(() => el.classList.remove('flash'), 1500);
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
    {#each ordered as message (message.id + '-' + message.timestamp + '-' + message.from)}
      <MsglogRow {message} onJumpToParent={jumpToParent} />
    {/each}
  </div>

  {#if empty}
    <div id="msglog-empty">{emptyText}</div>
  {/if}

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
</style>
