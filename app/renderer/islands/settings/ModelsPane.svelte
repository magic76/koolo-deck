<!--
  Models pane — Claude and OpenCode model lists. Each list feeds the
  sidebar model switcher and the agent switch_model MCP tool, routed by
  the role's startCommand.
-->
<script lang="ts">
  import { onMount } from 'svelte';
  import { effectiveLocale } from '../../i18n/locale';
  import { t, strings } from '../../i18n/strings';

  let modelList: string[] = $state([]);
  let opencodeModelList: string[] = $state([]);
  let modelTiers: Record<string, string> = $state({});
  let opencodeModelTiers: Record<string, string> = $state({});
  let newModel = $state('');
  let newOpencodeModel = $state('');

  const s = $derived($strings);
  void $effectiveLocale;

  onMount(() => {
    chrome.storage.local.get(['modelList', 'opencodeModelList', 'modelTiers', 'opencodeModelTiers'], (r) => {
      modelList = Array.isArray(r.modelList) ? r.modelList : [];
      opencodeModelList = Array.isArray(r.opencodeModelList) ? r.opencodeModelList : [];
      modelTiers = (r.modelTiers && typeof r.modelTiers === 'object') ? r.modelTiers : {};
      opencodeModelTiers = (r.opencodeModelTiers && typeof r.opencodeModelTiers === 'object') ? r.opencodeModelTiers : {};
    });
  });

  function persistModels(): void {
    const plain = $state.snapshot(modelList) as string[];
    const tiers = $state.snapshot(modelTiers) as Record<string, string>;
    chrome.storage.local.set({ modelList: plain, modelTiers: tiers });
    const w = window as unknown as { crewDeckAPI?: { settingsPatchState?(p: Record<string, unknown>): void } };
    w.crewDeckAPI?.settingsPatchState?.({ modelList: plain, modelTiers: tiers });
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
    const tiers = $state.snapshot(opencodeModelTiers) as Record<string, string>;
    chrome.storage.local.set({ opencodeModelList: plain, opencodeModelTiers: tiers });
    const w = window as unknown as { crewDeckAPI?: { settingsPatchState?(p: Record<string, unknown>): void } };
    w.crewDeckAPI?.settingsPatchState?.({ opencodeModelList: plain, opencodeModelTiers: tiers });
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

  async function syncOpencodeModels(): Promise<void> {
    const w = window as unknown as { crewDeckAPI?: { listOpencodeModels?(): Promise<{ ok: boolean; models?: string[]; tiers?: Record<string, string>; error?: string }> } };
    const api = w.crewDeckAPI;
    if (!api?.listOpencodeModels) {
      alert('Sync unavailable in this build (preload missing listOpencodeModels)');
      return;
    }
    const r = await api.listOpencodeModels();
    if (!r.ok || !r.models?.length) {
      alert(`Sync failed: ${r.error || 'no opencode models found'}`);
      return;
    }
    opencodeModelList = r.models;
    opencodeModelTiers = r.tiers || {};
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
            {#if modelTiers[model]}<span class="model-tier-badge tier-{modelTiers[model]}">{modelTiers[model]}</span>{/if}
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
      <button type="button" onclick={syncOpencodeModels} title={s.pane.models.syncOpencodeBtnTitle}>{s.pane.models.syncBtn}</button>
    </div>
    <div class="settings-row">
      <!-- svelte-ignore a11y_label_has_associated_control -->
      <label>{s.pane.models.configuredLabel}</label>
      <div class="model-list">
        {#each opencodeModelList as model, i}
          <div class="model-list-item">
            {#if opencodeModelTiers[model]}<span class="model-tier-badge tier-{opencodeModelTiers[model]}">{opencodeModelTiers[model]}</span>{/if}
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
