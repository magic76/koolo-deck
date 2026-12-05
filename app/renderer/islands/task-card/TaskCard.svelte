<script lang="ts">
  import { onMount, onDestroy } from 'svelte';
  import { subscribe as subscribeWs } from '../../stores/ws.js';

  type TaskEvent = {
    worker: string;
    status: string;
    summary?: string;
    error?: string;
    timestamp?: number;
  };

  let current: TaskEvent | null = $state(null);
  let pinned = $state(false);
  let dismissTimer: ReturnType<typeof setTimeout> | null = null;
  let cardEl: HTMLDivElement | null = $state(null);

  const unsub = subscribeWs('task_completion', (msg: any) => {
    if (!msg.worker) return;
    if (dismissTimer) { clearTimeout(dismissTimer); dismissTimer = null; }
    current = { worker: msg.worker, status: msg.status || 'done', summary: msg.summary, error: msg.error, timestamp: msg.timestamp };
    pinned = false;
    // auto-dismiss 10s unless pinned
    dismissTimer = setTimeout(() => {
      if (!pinned) { current = null; }
    }, 10_000);
  });

  onDestroy(() => {
    unsub();
    if (dismissTimer) clearTimeout(dismissTimer);
  });

  function pin() { pinned = true; if (dismissTimer) { clearTimeout(dismissTimer); dismissTimer = null; } }
  function dismiss() { current = null; pinned = false; if (dismissTimer) { clearTimeout(dismissTimer); dismissTimer = null; } }
  async function jumpToRole(e: MouseEvent) {
    // Don't fire when clicking the action buttons (they have their own handlers).
    if ((e.target as HTMLElement).closest('button')) return;
    if (!current?.worker) return;
    const { focusRoleTerminal } = await import('../../terminal.js');
    focusRoleTerminal(current.worker);
    dismiss();
  }
</script>

{#if current}
  <div class="task-card" bind:this={cardEl} class:fail={current.status === 'failed'} onclick={jumpToRole} role="button" tabindex="0">
    <div class="task-card-head">
      <span class="task-card-role">{current.worker}</span>
      <span class="task-card-status">{current.status === 'failed' ? '✗ failed' : '✓ done'}</span>
      <div class="task-card-actions">
        <button type="button" class="task-card-pin" onclick={pin} title="Pin (keep visible)">📌</button>
        <button type="button" class="task-card-close" onclick={dismiss}>×</button>
      </div>
    </div>
    {#if current.summary}
      <pre class="task-card-summary">{current.summary}</pre>
    {/if}
    {#if current.error}
      <pre class="task-card-error">{current.error}</pre>
    {/if}
  </div>
{/if}

<style>
  .task-card {
    position: fixed;
    bottom: 16px;
    right: 16px;
    width: min(420px, 90vw);
    z-index: 900;
    background: var(--panel-bg, var(--bg-elev-2));
    border: 1px solid var(--border-strong);
    border-left: 3px solid var(--success);
    border-radius: 8px;
    box-shadow: 0 8px 28px rgba(0,0,0,0.55);
    overflow: hidden;
    animation: slide-in 0.25s ease-out;
    cursor: pointer;
  }
  .task-card.fail { border-left-color: var(--danger); }
  @keyframes slide-in {
    from { transform: translateX(100%); opacity: 0; }
    to { transform: translateX(0); opacity: 1; }
  }

  .task-card-head {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 12px;
    border-bottom: 1px solid var(--border);
  }
  .task-card-role {
    font-size: 13px;
    font-weight: 600;
    color: var(--accent);
    flex: 1;
  }
  .task-card-status {
    font-size: 11px;
    color: var(--success);
  }
  .task-card.fail .task-card-status { color: var(--danger); }
  .task-card-actions { display: flex; gap: 2px; }
  .task-card-actions button {
    background: none;
    border: none;
    color: var(--fg-faint);
    cursor: pointer;
    font-size: 14px;
    padding: 2px 6px;
    line-height: 1;
  }
  .task-card-actions button:hover { color: var(--fg); }

  .task-card-summary, .task-card-error {
    margin: 0;
    padding: 8px 12px;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 11px;
    line-height: 1.4;
    white-space: pre-wrap;
    word-break: break-word;
    max-height: 200px;
    overflow-y: auto;
    color: var(--fg);
  }
  .task-card-error { color: var(--danger); }
</style>
