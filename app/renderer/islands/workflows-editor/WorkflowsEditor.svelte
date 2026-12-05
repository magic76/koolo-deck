<!--
  Workflows editor — Settings → Workflows pane root.

  CRUD on the *.md files under ~/.koolo-deck/workflows/ that feed the
  + New Plan form's picker. Layout: left rail lists files + "+ New" +
  "Load defaults…"; right pane is a textarea editor with Save / Delete.
  The list is fetched on mount; external edits appear on the next mount.

  First Svelte island — the pattern here is the reference for the
  migration: island root owns layout + WS/IPC wiring; child components
  are props-driven with callback-prop events; store.ts holds the
  reactive state; CSS is scoped.
-->
<script lang="ts">
  import { onMount } from 'svelte';
  import { get } from 'svelte/store';
  import {
    workflows, currentId, currentContent, status,
    writeStatus, getApi,
  } from './store';
  import WorkflowsList from './WorkflowsList.svelte';
  import WorkflowsEditorForm from './WorkflowsEditorForm.svelte';
  import LoadDefaultsModal from './LoadDefaultsModal.svelte';
  import { effectiveLocale } from '../../i18n/locale';
  import { t, strings } from '../../i18n/strings';

  const s = $derived($strings);
  void $effectiveLocale;

  let newId = $state('');
  let defaultsOpen = $state(false);

  // Pull the workflow list on mount. There is no fs-watcher push: the
  // Electron main process used to emit onWorkflowsUpdated, but the Tauri
  // hub has no watcher, so external edits only show up on the next mount.
  onMount(() => {
    const api = getApi();
    if (!api?.workflowsList) return;
    void (async () => {
      try {
        workflows.set(await api.workflowsList());
      } catch {
        workflows.set([]);
      }
    })();
  });

  async function selectWorkflow(id: string): Promise<void> {
    const api = getApi();
    if (!api) return;
    const res = await api.workflowsRead({ id });
    if (!res.ok) {
      writeStatus(`read failed: ${res.reason}`, true);
      return;
    }
    currentId.set(id);
    currentContent.set(res.content);
  }

  async function createNew(): Promise<void> {
    const api = getApi();
    if (!api) return;
    const id = newId.trim();
    if (!id) { writeStatus('need an id', true); return; }
    if (!/^[A-Za-z0-9_-]+$/.test(id)) {
      writeStatus('id: only letters, digits, - and _', true);
      return;
    }
    // Check the just-read store for a collision before writing.
    const existing = get(workflows);
    if (existing.some((w) => w.id === id)) {
      writeStatus('id already exists', true);
      return;
    }
    const seed = `# ${id}\n\n\`Scope: (fill in)\`\n\nDescribe the workflow here.\n`;
    const res = await api.workflowsWrite(id, seed);
    if (!res.ok) {
      writeStatus(`create failed: ${res.reason}`, true);
      return;
    }
    newId = '';
    workflows.set(await api.workflowsList());
    await selectWorkflow(id);
  }

  function onNewIdKeydown(e: KeyboardEvent): void {
    if (e.key === 'Enter') {
      e.preventDefault();
      void createNew();
    }
  }
</script>

<div class="workflows-editor">
  <div class="sidebar">
    <WorkflowsList onSelect={selectWorkflow} />
    <div class="new-row">
      <input
        type="text"
        placeholder={s.workflows.newIdPlaceholder}
        spellcheck="false"
        bind:value={newId}
        onkeydown={onNewIdKeydown}
      />
      <button type="button" onclick={createNew}>{s.workflows.newButton}</button>
    </div>
    <button type="button" class="secondary" onclick={() => { defaultsOpen = true; }}>
      {s.workflows.loadDefaults}
    </button>
  </div>
  <div class="main">
    {#if $currentId}
      <WorkflowsEditorForm onDeleted={() => { currentId.set(null); currentContent.set(''); }} />
    {:else}
      <div class="empty">{s.workflows.emptyState}</div>
    {/if}
  </div>
</div>

<LoadDefaultsModal bind:open={defaultsOpen} onClose={() => { defaultsOpen = false; }} />

<style>
  .workflows-editor {
    display: flex;
    gap: 12px;
    height: calc(100vh - 220px);
    min-height: 280px;
  }
  .sidebar {
    width: 220px;
    flex-shrink: 0;
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 8px;
    background: var(--bg-elev-1);
    border: 1px solid var(--border);
    border-radius: 6px;
  }
  .new-row {
    display: flex;
    gap: 4px;
  }
  .new-row input {
    flex: 1;
    min-width: 0;
    background: var(--bg);
    border: 1px solid var(--border);
    color: var(--fg);
    padding: 4px 6px;
    border-radius: 4px;
    font-size: 11px;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  }
  .new-row input:focus {
    outline: none;
    border-color: var(--border);
  }
  .new-row button {
    background: var(--bg-elev-2);
    border: 1px solid var(--border);
    color: var(--fg);
    padding: 4px 8px;
    border-radius: 4px;
    font-size: 11px;
    cursor: pointer;
  }
  .new-row button:hover { background: var(--bg-elev-2); color: var(--fg); }
  .secondary {
    background: transparent;
    border: 1px dashed var(--border);
    color: var(--accent);
    padding: 6px 10px;
    border-radius: 4px;
    font-size: 11.5px;
    cursor: pointer;
    text-align: left;
    font-family: inherit;
  }
  .secondary:hover {
    background: var(--accent-soft);
    border-color: var(--border-strong);
    color: var(--fg);
  }
  .main {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
  }
  .empty {
    padding: 24px;
    color: var(--fg-muted);
    font-size: 12px;
    text-align: center;
    border: 1px dashed var(--border);
    border-radius: 6px;
  }
</style>
