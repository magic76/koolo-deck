<!--
  Load-defaults picker. Wraps the shared <Modal> atom. Fetches bundled
  defaults on open, disables already-installed rows, offers:
    - Add selected (N) — primary, only installs the checked missing rows
    - Replace all with bundled — secondary, overwrites every matching
      user file with the bundled version (confirm() gate)
  Both paths re-fetch the workflows list on success so the sidebar
  reflects the copy without a round-trip via the fs watcher.
-->
<script lang="ts">
  import Modal from '../../components/Modal.svelte';
  import { workflows, writeStatus, getApi, type DefaultEntry } from './store';
  import { nativeConfirm } from '../../lib/confirm';

  let {
    open = $bindable(false),
    onClose,
  }: {
    open?: boolean;
    onClose?: () => void;
  } = $props();

  let defaults = $state<DefaultEntry[]>([]);
  let checked = $state<Record<string, boolean>>({});
  let loading = $state(false);

  // Fetch + reset check state whenever the modal opens. Keeping this
  // reactive (rather than fetching on every render) means we don't
  // reload the list if the parent re-renders for unrelated reasons.
  let wasOpen = false;
  $effect(() => {
    if (open && !wasOpen) {
      wasOpen = true;
      void load();
    } else if (!open && wasOpen) {
      wasOpen = false;
    }
  });

  async function load(): Promise<void> {
    const api = getApi();
    if (!api?.workflowsListDefaults) { defaults = []; return; }
    loading = true;
    try {
      defaults = await api.workflowsListDefaults();
    } catch {
      defaults = [];
    } finally {
      loading = false;
    }
    // Default: pre-tick missing rows; already-added rows are always unchecked.
    const next: Record<string, boolean> = {};
    for (const d of defaults) next[d.id] = !d.alreadyExists;
    checked = next;
  }

  function pickedIds(): string[] {
    return defaults
      .filter((d) => !d.alreadyExists && checked[d.id])
      .map((d) => d.id);
  }

  async function addSelected(): Promise<void> {
    const api = getApi();
    if (!api?.workflowsLoadDefault) return;
    const ids = pickedIds();
    if (ids.length === 0) return;
    const results = await Promise.all(ids.map((id) => api.workflowsLoadDefault(id, false)));
    const added = ids.filter((_, i) => results[i].ok);
    writeStatus(
      `defaults: added ${added.length}${added.length === ids.length ? '' : ` (${ids.length - added.length} failed)`}`,
    );
    workflows.set(await api.workflowsList());
    close();
  }

  async function replaceAll(): Promise<void> {
    const api = getApi();
    if (!api?.workflowsLoadAllDefaults) return;
    if (!(await nativeConfirm('Replace all matching workflows with the bundled defaults? Your edits to those files will be overwritten.'))) return;
    const res = await api.workflowsLoadAllDefaults(true);
    if (res.ok) {
      writeStatus(`defaults: added ${res.added.length}, replaced ${res.replaced.length}, skipped ${res.skipped.length}`);
      workflows.set(await api.workflowsList());
    }
    close();
  }

  function close(): void {
    open = false;
    onClose?.();
  }
</script>

<Modal bind:open title="Load bundled default workflows" maxWidth="540px" onClose={close}>
  <p class="hint">
    Tick the defaults you want to add. Already-added workflows are shown
    for reference but can't be re-added (delete the existing one first).
  </p>
  <div class="list">
    {#if loading}
      <div class="empty">Loading…</div>
    {:else if defaults.length === 0}
      <div class="empty">No bundled defaults were found — the app build may be missing the assets folder.</div>
    {:else}
      {#each defaults as d (d.id)}
        <label class="row" class:disabled={d.alreadyExists}>
          <input
            type="checkbox"
            bind:checked={checked[d.id]}
            disabled={d.alreadyExists}
          />
          <span class="name">{d.name}</span>
          <span class="id">{d.id}.md</span>
          <span class="status">{d.alreadyExists ? 'Already added' : 'Available'}</span>
        </label>
      {/each}
    {/if}
  </div>

  {#snippet footer()}
    <button type="button" class="cancel" onclick={close}>Cancel</button>
    <button type="button" class="replace" onclick={replaceAll} title="Overwrite every matching workflow with the bundled version. Your edits to those files will be lost.">
      Replace all with bundled
    </button>
    <button type="button" class="submit" onclick={addSelected} disabled={pickedIds().length === 0}>
      {pickedIds().length === 0 ? 'Add selected' : `Add selected (${pickedIds().length})`}
    </button>
  {/snippet}
</Modal>

<style>
  .hint {
    font-size: 11px;
    color: var(--fg-muted);
    line-height: 1.5;
    margin: 0 0 10px;
  }
  .list {
    display: flex;
    flex-direction: column;
    gap: 4px;
    overflow-y: auto;
    max-height: 48vh;
    padding: 4px;
    border: 1px solid var(--border);
    border-radius: 4px;
    background: var(--bg-elev-1);
  }
  .empty {
    padding: 10px;
    color: var(--fg-muted);
    font-size: 11.5px;
    text-align: center;
  }
  .row {
    display: grid;
    grid-template-columns: auto 1fr auto auto;
    gap: 8px;
    align-items: center;
    padding: 6px 8px;
    border-radius: 3px;
    cursor: pointer;
    font-size: 11.5px;
  }
  .row:hover:not(.disabled) { background: var(--bg-elev-1); }
  .row.disabled {
    opacity: 0.55;
    cursor: default;
  }
  .name { color: var(--fg); }
  .id {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 10.5px;
    color: var(--fg-muted);
  }
  .status {
    font-size: 10px;
    color: var(--fg-muted);
    text-transform: uppercase;
    letter-spacing: 0.3px;
  }
  .row.disabled .status { color: var(--fg-faint); }
  button {
    background: var(--bg-elev-2);
    color: var(--fg);
    border: 1px solid var(--border);
    border-radius: 4px;
    padding: 5px 12px;
    font-size: 11.5px;
    cursor: pointer;
    font-family: inherit;
  }
  button:hover:not(:disabled) {
    background: var(--accent-soft);
    color: var(--fg);
  }
  button:disabled {
    opacity: 0.45;
    cursor: default;
  }
  .replace {
    background: color-mix(in srgb, var(--danger) 18%, transparent);
    border-color: var(--border-strong);
    color: var(--danger);
  }
  .replace:hover {
    background: color-mix(in srgb, var(--danger) 18%, transparent);
    color: var(--fg);
  }
  .submit {
    background: color-mix(in srgb, var(--success) 18%, transparent);
    border-color: var(--border);
    color: var(--success);
    font-weight: 500;
  }
  .submit:hover:not(:disabled) {
    background: color-mix(in srgb, var(--success) 18%, transparent);
    color: var(--fg);
  }
</style>
