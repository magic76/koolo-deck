<script lang="ts">
  import { onMount } from 'svelte';

  type BulletinUpdate = {
    timestamp: number;
    kind: string;
    text: string;
  };

  type BulletinTask = {
    taskId: string;
    dispatcher: string;
    worker: string;
    taskSummary: string;
    dispatchedAt: number;
    attempt: number;
    status: string;
    updatedAt: number;
    reportSummary: string | null;
    error: string | null;
    artifacts: string[];
    updates: BulletinUpdate[];
  };

  type Filter = 'all' | 'active' | 'done' | 'failed';

  let tasks = $state<BulletinTask[]>([]);
  let filter = $state<Filter>('all');
  let expanded = $state<string | null>(null);
  let lastUpdatedAt = $state<number | null>(null);
  let error = $state<string | null>(null);
  let loading = $state(true);
  let refreshing = false;

  let visibleTasks = $derived(tasks.filter((task) => {
    if (filter === 'active') return task.status !== 'done' && task.status !== 'failed';
    if (filter === 'done') return task.status === 'done';
    if (filter === 'failed') return task.status === 'failed';
    return true;
  }));

  let counts = $derived({
    all: tasks.length,
    active: tasks.filter((task) => task.status !== 'done' && task.status !== 'failed').length,
    done: tasks.filter((task) => task.status === 'done').length,
    failed: tasks.filter((task) => task.status === 'failed').length,
  });

  async function refresh() {
    if (refreshing) return;
    const invoke = (window as any).__TAURI__?.core?.invoke;
    if (typeof invoke !== 'function') {
      error = 'Tauri 介面尚未就緒';
      loading = false;
      return;
    }
    refreshing = true;
    try {
      const result = await invoke('bulletin_snapshot');
      tasks = Array.isArray(result) ? result as BulletinTask[] : [];
      lastUpdatedAt = Date.now();
      error = null;
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause);
    } finally {
      loading = false;
      refreshing = false;
    }
  }

  function statusLabel(status: string): string {
    if (status === 'done') return 'Agent 回報完成';
    if (status === 'failed') return '回報失敗';
    if (status === 'running') return '執行中';
    return '已派發';
  }

  function relativeTime(timestamp: number): string {
    if (!timestamp) return '時間未知';
    const elapsed = Math.max(0, Date.now() - timestamp);
    if (elapsed < 60_000) return '剛剛';
    if (elapsed < 60 * 60_000) return `${Math.floor(elapsed / 60_000)} 分鐘前`;
    if (elapsed < 24 * 60 * 60_000) return `${Math.floor(elapsed / (60 * 60_000))} 小時前`;
    return new Date(timestamp).toLocaleString('zh-TW', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  }

  function fullTime(timestamp: number): string {
    return timestamp ? new Date(timestamp).toLocaleString('zh-TW') : '時間未知';
  }

  function isStale(task: BulletinTask): boolean {
    return task.status !== 'done' && task.status !== 'failed' && Date.now() - task.updatedAt > 5 * 60_000;
  }

  function toggle(taskId: string) {
    expanded = expanded === taskId ? null : taskId;
  }

  onMount(() => {
    void refresh();
    const poll = window.setInterval(() => {
      if (!document.hidden) void refresh();
    }, 2000);
    const refreshOnFocus = () => void refresh();
    window.addEventListener('focus', refreshOnFocus);
    document.addEventListener('visibilitychange', refreshOnFocus);
    return () => {
      window.clearInterval(poll);
      window.removeEventListener('focus', refreshOnFocus);
      document.removeEventListener('visibilitychange', refreshOnFocus);
    };
  });
</script>

<svelte:head>
  <title>Koolo Deck — 工作公告欄</title>
</svelte:head>

<div class="bulletin-shell">
  <header class="bulletin-header">
    <div>
      <div class="eyebrow"><span class="live-dot"></span> HUB EVENT FEED</div>
      <h1>工作公告欄</h1>
      <p>依照任務事件與 agent 回報即時更新，內容直接來自 Koolo Deck Hub。</p>
    </div>
    <button class="refresh-button" type="button" onclick={refresh} disabled={refreshing}>
      <span aria-hidden="true">{refreshing ? '◌' : '↻'}</span> 更新
    </button>
  </header>

  <div class="sync-line">
    <span>本機事件紀錄</span>
    <span>{lastUpdatedAt ? `同步於 ${new Date(lastUpdatedAt).toLocaleTimeString('zh-TW')}` : '等待同步'}</span>
  </div>

  <nav class="filters" aria-label="任務篩選">
    <button type="button" class:active={filter === 'all'} onclick={() => filter = 'all'}>全部 <span>{counts.all}</span></button>
    <button type="button" class:active={filter === 'active'} onclick={() => filter = 'active'}>進行中 <span>{counts.active}</span></button>
    <button type="button" class:active={filter === 'done'} onclick={() => filter = 'done'}>已完成 <span>{counts.done}</span></button>
    <button type="button" class:active={filter === 'failed'} onclick={() => filter = 'failed'}>失敗 <span>{counts.failed}</span></button>
  </nav>

  {#if error}
    <div class="connection-error" role="status">
      <span>公告欄暫時無法讀取 Hub 紀錄。</span>
      <button type="button" onclick={refresh}>重試</button>
      <small>{error}</small>
    </div>
  {/if}

  {#if loading}
    <div class="empty-state">正在讀取本機任務紀錄…</div>
  {:else if visibleTasks.length === 0}
    <div class="empty-state">
      <strong>{filter === 'all' ? '目前還沒有已追蹤的任務' : '沒有符合條件的任務'}</strong>
      <span>使用 handoff 派發任務後，進度和 report_done 回報會顯示在這裡。</span>
    </div>
  {:else}
    <section class="task-list" aria-label="任務事件">
      {#each visibleTasks as task (task.taskId)}
        {@const latest = task.updates[task.updates.length - 1]}
        <article class:failed={task.status === 'failed'} class:completed={task.status === 'done'} class="task">
          <div class="task-top">
            <div class="task-identity">
              <span class="worker">{task.worker || 'Unknown agent'}</span>
              <span class="task-meta">{task.dispatcher ? `由 ${task.dispatcher} 派發` : ''}{task.attempt > 1 ? ` · 第 ${task.attempt} 次` : ''}</span>
            </div>
            <div class="task-state">
              {#if isStale(task)}<span class="stale">久未更新</span>{/if}
              <span class="status" class:failed={task.status === 'failed'} class:done={task.status === 'done'}>{statusLabel(task.status)}</span>
            </div>
          </div>

          <p class="task-summary">{task.taskSummary || '（沒有任務摘要）'}</p>

          <div class="task-latest">
            <span class="latest-kind">{latest?.kind === 'progress' ? '最新進度' : latest?.kind === 'reported' ? '完成回報' : '派發'}</span>
            <span class="latest-text">{latest?.text || task.taskSummary || '等待 agent 更新'}</span>
            <time title={fullTime(task.updatedAt)}>{relativeTime(task.updatedAt)}</time>
          </div>

          {#if task.reportSummary}
            <div class="report">
              <span class="section-label">Agent 回報</span>
              <pre>{task.reportSummary}</pre>
            </div>
          {/if}
          {#if task.error}
            <div class="report report-error">
              <span class="section-label">錯誤</span>
              <pre>{task.error}</pre>
            </div>
          {/if}

          {#if task.artifacts.length > 0}
            <div class="artifacts">
              <span class="section-label">產出</span>
              {#each task.artifacts as artifact (artifact)}
                {#if /^https?:\/\//i.test(artifact)}
                  <a href={artifact} target="_blank" rel="noreferrer">{artifact}</a>
                {:else}
                  <code>{artifact}</code>
                {/if}
              {/each}
            </div>
          {/if}

          <div class="task-footer">
            <code title={task.taskId}>{task.taskId}</code>
            <button type="button" onclick={() => toggle(task.taskId)} aria-expanded={expanded === task.taskId}>
              {expanded === task.taskId ? '收合歷程' : `查看歷程（${task.updates.length}）`}
            </button>
          </div>
          {#if expanded === task.taskId}
            <ol class="timeline">
              {#each task.updates as update, index (`${update.timestamp}-${update.kind}-${index}`)}
                <li>
                  <span class="timeline-dot" class:failed={update.kind === 'reported' && task.status === 'failed'}></span>
                  <div><strong>{update.kind === 'dispatched' ? '已派發' : update.kind === 'reported' ? 'Agent 回報' : '進度更新'}</strong><p>{update.text || '（沒有文字內容）'}</p></div>
                  <time title={fullTime(update.timestamp)}>{relativeTime(update.timestamp)}</time>
                </li>
              {/each}
            </ol>
          {/if}
        </article>
      {/each}
    </section>
  {/if}
</div>

<style>
  :global(*) { box-sizing: border-box; }
  :global(html), :global(body) { margin: 0; min-width: 420px; min-height: 100%; background: #111713; color: #edf4ef; font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
  :global(body) { min-height: 100vh; }
  button { font: inherit; }
  .bulletin-shell { max-width: 1120px; margin: 0 auto; padding: 28px clamp(18px, 4vw, 46px) 42px; }
  .bulletin-header { display: flex; align-items: flex-start; justify-content: space-between; gap: 20px; padding-bottom: 20px; border-bottom: 1px solid #2a3b31; }
  .eyebrow { display: flex; align-items: center; gap: 8px; color: #92a99a; font-size: 11px; font-weight: 700; letter-spacing: .13em; }
  .live-dot { width: 8px; height: 8px; border-radius: 50%; background: #6dd59a; box-shadow: 0 0 10px #6dd59a66; }
  h1 { margin: 6px 0 4px; font-size: clamp(22px, 3vw, 30px); line-height: 1.2; letter-spacing: -.03em; }
  .bulletin-header p { margin: 0; color: #a7b8ac; }
  .refresh-button { flex: none; border: 1px solid #34483b; border-radius: 9px; padding: 8px 12px; color: #e5f1e8; background: #1b2920; cursor: pointer; }
  .refresh-button:hover { background: #26392d; }
  .refresh-button:disabled { opacity: .65; cursor: wait; }
  .refresh-button span { display: inline-block; margin-right: 4px; font-size: 18px; line-height: 1; vertical-align: -1px; }
  .sync-line { display: flex; justify-content: space-between; gap: 12px; margin: 13px 1px 16px; color: #829789; font-size: 12px; }
  .filters { display: flex; gap: 7px; margin-bottom: 15px; overflow-x: auto; }
  .filters button { border: 1px solid transparent; border-radius: 20px; padding: 6px 11px; color: #9aac9f; background: transparent; cursor: pointer; white-space: nowrap; }
  .filters button:hover, .filters button.active { border-color: #385342; color: #e7f4eb; background: #1b2a20; }
  .filters button span { margin-left: 5px; color: #789080; font-size: 11px; }
  .task-list { display: grid; gap: 11px; }
  .task { overflow: hidden; border: 1px solid #2b3a30; border-left: 3px solid #789987; border-radius: 12px; background: #151e18; box-shadow: 0 8px 24px #0002; }
  .task.completed { border-left-color: #62c98d; }
  .task.failed { border-left-color: #ec6c6c; }
  .task-top { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; padding: 13px 15px 0; }
  .task-identity { display: flex; flex-wrap: wrap; align-items: baseline; gap: 8px; min-width: 0; }
  .worker { color: #a9d6b7; font-weight: 700; }
  .task-meta { color: #83968a; font-size: 12px; }
  .task-state { display: flex; align-items: center; gap: 7px; flex: none; }
  .status, .stale { border-radius: 20px; padding: 3px 8px; color: #d2e3d7; background: #29392e; font-size: 11px; white-space: nowrap; }
  .status.done { color: #9ae8b4; background: #193b28; }
  .status.failed { color: #ffabab; background: #452122; }
  .stale { color: #ffcf85; background: #45351f; }
  .task-summary { margin: 8px 15px 12px; color: #f0f4f1; white-space: pre-wrap; overflow-wrap: anywhere; font-weight: 560; }
  .task-latest { display: grid; grid-template-columns: 76px minmax(0, 1fr) auto; align-items: baseline; gap: 10px; margin: 0 15px; padding: 10px 0; border-top: 1px solid #27362c; border-bottom: 1px solid #27362c; }
  .latest-kind, .section-label { color: #82998a; font-size: 11px; font-weight: 700; white-space: nowrap; }
  .latest-text { color: #bfd0c4; white-space: pre-wrap; overflow-wrap: anywhere; }
  time { color: #819287; font-size: 11px; white-space: nowrap; }
  .report, .artifacts { margin: 10px 15px 0; display: grid; gap: 5px; }
  .report pre { margin: 0; color: #d6e7db; font: inherit; white-space: pre-wrap; overflow-wrap: anywhere; }
  .report-error pre { color: #ffabab; }
  .artifacts a, .artifacts code { justify-self: start; max-width: 100%; overflow-wrap: anywhere; color: #9bd6ad; }
  .artifacts code { padding: 2px 5px; border-radius: 5px; background: #202d24; }
  .task-footer { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 11px 15px; }
  .task-footer code { color: #718478; font-size: 11px; }
  .task-footer button, .connection-error button { border: 1px solid #34483b; border-radius: 7px; padding: 4px 8px; color: #a9d6b7; background: #1b2920; cursor: pointer; font-size: 12px; }
  .timeline { display: grid; gap: 0; margin: 0; padding: 0 15px 14px 20px; list-style: none; }
  .timeline li { display: grid; grid-template-columns: 12px minmax(0, 1fr) auto; align-items: start; gap: 8px; padding: 8px 0; border-top: 1px solid #27362c; }
  .timeline-dot { width: 7px; height: 7px; margin-top: 7px; border-radius: 50%; background: #70c991; }
  .timeline-dot.failed { background: #ec6c6c; }
  .timeline strong { color: #96aa9c; font-size: 11px; }
  .timeline p { margin: 2px 0 0; color: #d0ddd4; white-space: pre-wrap; overflow-wrap: anywhere; }
  .empty-state, .connection-error { display: grid; gap: 6px; margin-top: 28px; padding: 25px; border: 1px dashed #34483b; border-radius: 12px; color: #9caf9f; text-align: center; }
  .empty-state strong { color: #e1ece4; }
  .connection-error { border-color: #8b4b4b; }
  .connection-error button { justify-self: center; }
  .connection-error small { color: #c98e8e; overflow-wrap: anywhere; }
  @media (max-width: 620px) {
    .bulletin-header { flex-direction: column; }
    .refresh-button { align-self: flex-start; }
    .task-latest { grid-template-columns: 1fr auto; }
    .latest-kind { grid-column: 1 / -1; }
    .task-top { flex-direction: column; }
    .task-state { align-self: flex-start; }
  }
</style>
