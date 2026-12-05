<!--
  Models pane — manually managed model lists for Claude and OpenCode.
  Each list feeds the sidebar model switcher and the agent switch_model
  MCP tool, routed by the role's startCommand.
-->
<script lang="ts">
  import { onMount } from 'svelte';
  import { effectiveLocale } from '../../i18n/locale';
  import { t, strings } from '../../i18n/strings';

  let modelList: string[] = $state([]);
  let opencodeModelList: string[] = $state([]);
  let newModel = $state('');
  let newOpencodeModel = $state('');

  const s = $derived($strings);
  void $effectiveLocale;

  onMount(() => {
    chrome.storage.local.get(['modelList', 'opencodeModelList'], (r) => {
      modelList = Array.isArray(r.modelList) ? r.modelList : [];
      opencodeModelList = Array.isArray(r.opencodeModelList) ? r.opencodeModelList : [];
    });
  });

  function persistModels(): void {
    const plain = $state.snapshot(modelList) as string[];
    chrome.storage.local.set({ modelList: plain });
    const w = window as unknown as { crewDeckAPI?: { settingsPatchState?(p: Record<string, unknown>): void } };
    w.crewDeckAPI?.settingsPatchState?.({ modelList: plain });
  }

  function addModel(): void {
    const m = newModel.trim();
    if (!m || modelList.includes(m)) return;
    modelList = [...modelList, m];
    newModel = '';
    persistModels();
  }

  function removeModel(idx: number): void {
    modelList = modelList.filter((_, i) => i !== idx);
    persistModels();
  }

  function persistOpencodeModels(): void {
    const plain = $state.snapshot(opencodeModelList) as string[];
    chrome.storage.local.set({ opencodeModelList: plain });
    const w = window as unknown as { crewDeckAPI?: { settingsPatchState?(p: Record<string, unknown>): void } };
    w.crewDeckAPI?.settingsPatchState?.({ opencodeModelList: plain });
  }

  function addOpencodeModel(): void {
    const m = newOpencodeModel.trim();
    if (!m || opencodeModelList.includes(m)) return;
    opencodeModelList = [...opencodeModelList, m];
    newOpencodeModel = '';
    persistOpencodeModels();
  }

  function removeOpencodeModel(idx: number): void {
    opencodeModelList = opencodeModelList.filter((_, i) => i !== idx);
    persistOpencodeModels();
  }

</script>

<div class="settings-pane" data-pane="models">
  <div class="settings-section">
    <div class="settings-section-header">
      <h3>{s.pane.models.claudeTitle}</h3>
    </div>
    <div class="settings-row">
      <!-- svelte-ignore a11y_label_has_associated_control -->
      <label>{s.pane.models.configuredLabel}</label>
      <div class="model-list">
        {#each modelList as model, i}
          <div class="model-list-item">
            <code>{model}</code>
            <button type="button" class="model-remove-btn" title={s.pane.models.removeBtnTitle} onclick={() => removeModel(i)}>×</button>
          </div>
        {/each}
        <div style="display:flex;gap:6px;align-items:center;margin-top:4px">
          <input
            type="text"
            placeholder={s.pane.models.claudeInputPlaceholder}
            style="flex:1"
            bind:value={newModel}
            onkeydown={(e: KeyboardEvent) => { if (e.key === 'Enter') addModel(); }}
          />
          <button type="button" onclick={addModel}>{s.pane.models.addBtn}</button>
        </div>
      </div>
      <div class="settings-hint">
        {@html s.pane.models.claudeHint}
      </div>
    </div>
  </div>

  <div class="settings-section">
    <div class="settings-section-header">
      <h3>{s.pane.models.opencodeTitle}</h3>
    </div>
    <div class="settings-row">
      <!-- svelte-ignore a11y_label_has_associated_control -->
      <label>{s.pane.models.configuredLabel}</label>
      <div class="model-list">
        {#each opencodeModelList as model, i}
          <div class="model-list-item">
            <code>{model}</code>
            <button type="button" class="model-remove-btn" title={s.pane.models.removeBtnTitle} onclick={() => removeOpencodeModel(i)}>×</button>
          </div>
        {/each}
        <div style="display:flex;gap:6px;align-items:center;margin-top:4px">
          <input
            type="text"
            placeholder={s.pane.models.opencodeInputPlaceholder}
            style="flex:1"
            bind:value={newOpencodeModel}
            onkeydown={(e: KeyboardEvent) => { if (e.key === 'Enter') addOpencodeModel(); }}
          />
          <button type="button" onclick={addOpencodeModel}>{s.pane.models.addBtn}</button>
        </div>
      </div>
      <div class="settings-hint">
        {@html s.pane.models.opencodeHint}
      </div>
    </div>
  </div>
</div>
