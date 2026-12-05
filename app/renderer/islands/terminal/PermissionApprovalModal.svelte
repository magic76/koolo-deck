<!--
  Permission approval modal — singleton mounted in AgentSidebar.
  Opens when AgentCard's "🔐 N" badge is clicked (via
  stores/permission-modal.ts). Shows all pending permission requests
  for the selected role, each with tool name, input preview, relative
  timestamp, and Allow/Deny buttons.

  Live updates: the pending list is derived from the
  pendingPermissions store, which is replaced wholesale on every
  `permission_update` WS frame from pty-server. New requests prepend
  to the list; resolved entries (by this terminal or another) vanish
  with a brief fade. No polling — purely reactive.
-->
<script lang="ts">
  import Modal from '../../components/Modal.svelte';
  import { fade } from 'svelte/transition';
  import { pendingPermissions } from '../../stores/pending-permissions';
  import { permissionModalRole, closePermissionModal } from './stores/permission-modal';
  import { sendPermissionDecide } from './store';

  // Relative timestamps need periodic refresh. Bump every 30s while
  // the modal is open so "2m ago" doesn't go stale. Interval is scoped
  // to open state — no wasted ticks when closed.
  let tsTick = $state(0);
  const open = $derived($permissionModalRole !== null);
  $effect(() => {
    if (!open) return;
    const id = setInterval(() => { tsTick++; }, 30_000);
    return () => clearInterval(id);
  });

  const role = $derived($permissionModalRole);

  // Filtered pending list for the active role. tsTick is read so the
  // derived re-computes every 30s, which refreshes relative timestamps
  // in the template without changing the list contents.
  const pendingList = $derived.by(() => {
    void tsTick;
    const r = role;
    if (!r) return [];
    return $pendingPermissions.filter((p) => p.role === r);
  });

  // Per-row loading state — disables both buttons while a decide frame
  // is in flight so the user can't double-fire allow+deny.
  let decidingIds = $state<Record<string, boolean>>({});
  let errorMsg = $state('');

  function truncate(s: string, max: number): string {
    return s.length > max ? s.slice(0, max) + '…' : s;
  }

  function relativeTime(ts: number): string {
    void tsTick;
    const diff = Date.now() - ts;
    if (diff < 60_000) return 'just now';
    const mins = Math.floor(diff / 60_000);
    if (mins < 60) return `${mins}m ago`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return `${hrs}h ago`;
    const days = Math.floor(hrs / 24);
    return `${days}d ago`;
  }

  async function onDecide(id: string, decision: 'allow' | 'deny'): Promise<void> {
    decidingIds[id] = true;
    errorMsg = '';
    const ok = await sendPermissionDecide(id, decision);
    delete decidingIds[id];
    if (!ok) {
      errorMsg = 'No live terminal connection — open a terminal first.';
    }
  }

  function onClose(): void {
    closePermissionModal();
    errorMsg = '';
  }
</script>

<Modal
  {open}
  title={role ? `Pending Approval — ${role}` : 'Pending Approval'}
  maxWidth="560px"
  {onClose}
>
  {#snippet children()}
    {#if errorMsg}
      <div class="perm-error">{errorMsg}</div>
    {/if}
    {#if pendingList.length === 0}
      <p class="perm-empty">No pending approvals.</p>
    {:else}
      <div class="perm-header">{pendingList.length} pending for {role}</div>
      <div class="perm-list">
        {#each pendingList as p (p.id)}
          <div class="perm-row" transition:fade={{ duration: 200 }}>
            <div class="perm-row-info">
              <div class="perm-tool">{p.tool}</div>
              <pre class="perm-input">{truncate(p.input, 300)}</pre>
              <div class="perm-time">{relativeTime(p.timestamp)}</div>
            </div>
            <div class="perm-actions">
              <button
                type="button"
                class="perm-allow"
                disabled={decidingIds[p.id]}
                onclick={() => onDecide(p.id, 'allow')}
              >Allow</button>
              <button
                type="button"
                class="perm-deny"
                disabled={decidingIds[p.id]}
                onclick={() => onDecide(p.id, 'deny')}
              >Deny</button>
            </div>
          </div>
        {/each}
      </div>
    {/if}
  {/snippet}
</Modal>

<style>
  .perm-header {
    font-size: 12px;
    color: var(--fg-muted);
    margin-bottom: 12px;
  }
  .perm-list {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .perm-row {
    display: flex;
    gap: 12px;
    padding: 10px;
    background: color-mix(in srgb, var(--fg) 4%, transparent);
    border: 1px solid var(--border);
    border-radius: 6px;
  }
  .perm-row-info {
    flex: 1;
    min-width: 0;
  }
  .perm-tool {
    font-weight: 600;
    color: var(--fg);
    font-size: 12px;
    margin-bottom: 4px;
  }
  .perm-input {
    font-family: 'SF Mono', 'Menlo', 'Consolas', monospace;
    font-size: 11px;
    color: var(--fg);
    background: rgba(0, 0, 0, 0.3);
    padding: 6px 8px;
    border-radius: 4px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: pre-wrap;
    word-break: break-word;
    max-height: 120px;
    overflow-y: auto;
    margin: 0 0 4px 0;
  }
  .perm-time {
    font-size: 10px;
    color: var(--fg-muted);
  }
  .perm-actions {
    display: flex;
    flex-direction: column;
    gap: 4px;
    justify-content: center;
  }
  .perm-allow {
    background: color-mix(in srgb, var(--success) 18%, transparent);
    border: 1px solid var(--success);
    color: var(--success);
    font-size: 11px;
    padding: 4px 12px;
    border-radius: 4px;
    cursor: pointer;
    white-space: nowrap;
  }
  .perm-allow:hover:not(:disabled) {
    background: color-mix(in srgb, var(--success) 18%, transparent);
  }
  .perm-deny {
    background: color-mix(in srgb, var(--danger) 18%, transparent);
    border: 1px solid var(--danger);
    color: var(--danger);
    font-size: 11px;
    padding: 4px 12px;
    border-radius: 4px;
    cursor: pointer;
    white-space: nowrap;
  }
  .perm-deny:hover:not(:disabled) {
    background: color-mix(in srgb, var(--danger) 18%, transparent);
  }
  .perm-allow:disabled,
  .perm-deny:disabled {
    opacity: 0.5;
    cursor: wait;
  }
  .perm-error {
    color: var(--danger);
    font-size: 11px;
    padding: 8px;
    background: rgba(192, 64, 64, 0.1);
    border-radius: 4px;
    margin-bottom: 12px;
  }
  .perm-empty {
    color: var(--fg-muted);
    font-size: 12px;
    text-align: center;
    padding: 20px;
  }
</style>
