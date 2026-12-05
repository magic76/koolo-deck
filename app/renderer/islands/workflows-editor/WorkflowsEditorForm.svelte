<!--
  Right-pane editor. Reads currentId + currentContent + status from the
  store; owns the textarea binding. Save/Delete are self-contained
  because they only touch IPC + store — nothing the root needs to know.
  `onDeleted` callback lets root drop its selection when a delete
  succeeds (so the empty state renders).
-->
<script lang="ts">
  import { currentId, currentContent, status, writeStatus, getApi, workflows } from './store';
  import { effectiveLocale } from '../../i18n/locale';
  import { t, strings } from '../../i18n/strings';
  import { nativeConfirm } from '../../lib/confirm';

  const s = $derived($strings);
  void $effectiveLocale;

  let { onDeleted }: { onDeleted: () => void } = $props();

  async function save(): Promise<void> {
    const api = getApi();
    if (!api || !$currentId) return;
    const res = await api.workflowsWrite($currentId, $currentContent);
    if (res.ok) writeStatus('saved');
    else writeStatus(`save failed: ${res.reason}`, true);
  }

  async function remove(): Promise<void> {
    const api = getApi();
    if (!api || !$currentId) return;
    const id = $currentId;
    if (!(await nativeConfirm(`Delete workflow "${id}.md"? This can't be undone.`))) return;
    const res = await api.workflowsDelete(id);
    if (!res.ok) {
      writeStatus(`delete failed: ${res.reason}`, true);
      return;
    }
    // Proactively refresh — fs-watcher push will also fire, but the
    // user expects the list to update the moment they confirm.
    workflows.set(await api.workflowsList());
    onDeleted();
  }
</script>

<div class="form">
  <div class="header">
    <span class="current-id">{$currentId}.md</span>
    {#if $status}
      <span class="status" class:error={$status.isError}>{$status.text}</span>
    {/if}
  </div>
  <textarea
    spellcheck="false"
    placeholder={s.workflows.editorPlaceholder}
    bind:value={$currentContent}
  ></textarea>
  <div class="actions">
    <button type="button" onclick={save}>{s.workflows.saveButton}</button>
    <button type="button" class="danger" onclick={remove}>{s.workflows.deleteButton}</button>
  </div>
</div>

<style>
  .form {
    display: flex;
    flex-direction: column;
    flex: 1;
    min-height: 0;
    gap: 8px;
  }
  .header {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 8px;
    padding: 4px 2px;
  }
  .current-id {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 11.5px;
    color: var(--accent);
  }
  .status {
    font-size: 11px;
    color: var(--success);
    opacity: 0.9;
  }
  .status.error { color: var(--danger); }
  textarea {
    flex: 1;
    min-height: 180px;
    resize: vertical;
    background: var(--bg);
    border: 1px solid var(--border);
    color: var(--fg);
    padding: 10px 12px;
    border-radius: 6px;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 12px;
    line-height: 1.5;
    tab-size: 2;
  }
  textarea:focus {
    outline: none;
    border-color: var(--border);
  }
  .actions {
    display: flex;
    gap: 6px;
    justify-content: flex-end;
  }
  .actions button {
    background: var(--bg-elev-2);
    color: var(--fg);
    border: 1px solid var(--border);
    border-radius: 4px;
    padding: 6px 14px;
    cursor: pointer;
    font-size: 12px;
    font-family: inherit;
  }
  .actions button:hover {
    background: var(--accent-soft);
    color: var(--fg);
  }
  .actions button.danger {
    background: color-mix(in srgb, var(--danger) 18%, transparent);
    border-color: var(--border-strong);
    color: var(--danger);
  }
  .actions button.danger:hover {
    background: color-mix(in srgb, var(--danger) 18%, transparent);
    color: var(--fg);
  }
</style>
