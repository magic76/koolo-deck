<script lang="ts">
  import { onMount } from 'svelte';
  import { presets, getCustomPresets, savePresets, getDefaultPresets, type PresetItem } from '../preset-fab/store';
  import { strings } from '../../i18n/strings';
  import { effectiveLocale } from '../../i18n/locale';

  void $effectiveLocale;
  const s = $derived($strings);

  let customPresets = $state<PresetItem[]>([]);
  let editing = $state<PresetItem | null>(null);
  let isEditing = $state(false);
  let newLabel = $state('');
  let newIcon = $state('');
  let newPrompt = $state('');

  onMount(async () => {
    customPresets = await getCustomPresets();
  });

  function startAdd() {
    editing = null;
    isEditing = true;
    newLabel = '';
    newIcon = '⚡';
    newPrompt = '';
  }

  function startEdit(p: PresetItem) {
    editing = p;
    isEditing = true;
    newLabel = p.label;
    newIcon = p.icon;
    newPrompt = p.prompt;
  }

  function cancelEdit() {
    isEditing = false;
    editing = null;
  }

  async function saveEdit() {
    if (!newLabel.trim() || !newPrompt.trim()) return;
    if (editing) {
      const updated = customPresets.map((p) =>
        p.id === editing!.id
          ? { ...p, label: newLabel.trim(), icon: newIcon.trim() || '⚡', prompt: newPrompt.trim() }
          : p
      );
      customPresets = updated;
      await savePresets([...getDefaultPresets(), ...updated]);
    } else {
      const newItem: PresetItem = {
        id: `custom-${Date.now()}`,
        label: newLabel.trim(),
        icon: newIcon.trim() || '⚡',
        prompt: newPrompt.trim(),
        builtIn: false,
      };
      const updated = [...customPresets, newItem];
      customPresets = updated;
      await savePresets([...getDefaultPresets(), ...updated]);
    }
    isEditing = false;
    editing = null;
  }

  async function removePreset(id: string) {
    const updated = customPresets.filter((p) => p.id !== id);
    customPresets = updated;
    await savePresets([...getDefaultPresets(), ...updated]);
  }
</script>

<div class="settings-pane" data-pane="presets">
  <div class="settings-section">
    <h3>{s.presets.paneTitle}</h3>
    <p class="settings-hint">
      {s.presets.paneHint}
    </p>

    <div class="presets-list">
      <div class="presets-section-header">{s.presets.builtinSection}</div>
      {#each getDefaultPresets() as p (p.id)}
        <div class="preset-row preset-builtin">
          <span class="preset-icon">{p.icon}</span>
          <span class="preset-label">{p.label}</span>
          <span class="preset-prompt-preview">{p.prompt}</span>
          <span class="preset-badge">{s.presets.builtinBadge}</span>
        </div>
      {/each}

      {#if customPresets.length > 0}
        <div class="presets-section-header">{s.presets.customSection}</div>
      {/if}
      {#each customPresets as p (p.id)}
        <div class="preset-row">
          <span class="preset-icon">{p.icon}</span>
          <span class="preset-label">{p.label}</span>
          <span class="preset-prompt-preview">{p.prompt}</span>
          <div class="preset-actions">
            <button type="button" class="preset-btn" onclick={() => startEdit(p)}>{s.presets.editBtn}</button>
            <button type="button" class="preset-btn preset-btn-danger" onclick={() => removePreset(p.id)}>{s.presets.deleteBtn}</button>
          </div>
        </div>
      {/each}
    </div>

    {#if !isEditing}
      <button type="button" class="settings-primary-btn" onclick={startAdd}>{s.presets.addBtn}</button>
    {:else}
      <div class="preset-editor">
        <h4>{editing ? s.presets.editTitle : s.presets.addTitle}</h4>
        <label class="preset-field">
          <span class="preset-field-label">{s.presets.fieldLabel}</span>
          <input type="text" bind:value={newLabel} placeholder="..." maxlength="30" />
        </label>
        <label class="preset-field">
          <span class="preset-field-label">{s.presets.fieldIcon}</span>
          <input type="text" bind:value={newIcon} placeholder="⚡" maxlength="4" style="width:60px" />
        </label>
        <label class="preset-field">
          <span class="preset-field-label">{s.presets.fieldPrompt}</span>
          <textarea bind:value={newPrompt} rows="3" placeholder="..." spellcheck="false"></textarea>
        </label>
        <div class="preset-editor-actions">
          <button type="button" class="preset-btn" onclick={cancelEdit}>{s.presets.cancelBtn}</button>
          <button type="button" class="settings-primary-btn" onclick={saveEdit} disabled={!newLabel.trim() || !newPrompt.trim()}>
            {editing ? s.presets.saveBtn : s.presets.addBtn}
          </button>
        </div>
      </div>
    {/if}
  </div>
</div>

<style>
  .presets-list {
    margin: 12px 0;
  }
  .presets-section-header {
    font-size: 11px;
    font-weight: 600;
    color: #888;
    text-transform: uppercase;
    letter-spacing: 0.5px;
    margin: 12px 0 6px;
    padding-bottom: 4px;
    border-bottom: 1px solid #333;
  }
  .preset-row {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 8px 0;
    border-bottom: 1px solid rgba(255, 255, 255, 0.05);
  }
  .preset-builtin {
    opacity: 0.85;
  }
  .preset-icon {
    font-size: 18px;
    flex-shrink: 0;
    width: 24px;
    text-align: center;
  }
  .preset-label {
    font-size: 13px;
    color: #ccc;
    font-weight: 500;
    min-width: 100px;
  }
  .preset-prompt-preview {
    flex: 1;
    font-family: 'SF Mono', Menlo, monospace;
    font-size: 11px;
    color: #888;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .preset-badge {
    font-size: 10px;
    color: #666;
    padding: 2px 8px;
    border-radius: 4px;
    background: #333;
    flex-shrink: 0;
  }
  .preset-actions {
    display: flex;
    gap: 6px;
    flex-shrink: 0;
  }
  .preset-btn {
    padding: 4px 10px;
    font-size: 12px;
    border: 1px solid #444;
    border-radius: 6px;
    background: #2a2a2a;
    color: #ccc;
    cursor: pointer;
  }
  .preset-btn:hover {
    background: #333;
  }
  .preset-btn-danger {
    color: #e55;
    border-color: #533;
  }
  .preset-btn-danger:hover {
    background: #3a2222;
  }
  .preset-editor {
    margin-top: 16px;
    padding: 16px;
    background: #252526;
    border: 1px solid #454545;
    border-radius: 10px;
  }
  .preset-editor h4 {
    margin: 0 0 12px;
    font-size: 14px;
    color: #ddd;
  }
  .preset-field {
    display: flex;
    flex-direction: column;
    gap: 4px;
    margin-bottom: 10px;
  }
  .preset-field-label {
    font-size: 12px;
    color: #888;
  }
  .preset-field input,
  .preset-field textarea {
    background: #1e1e1e;
    border: 1px solid #444;
    border-radius: 6px;
    padding: 8px 10px;
    color: #ddd;
    font-size: 13px;
    font-family: inherit;
    outline: none;
  }
  .preset-field input:focus,
  .preset-field textarea:focus {
    border-color: #667eea;
  }
  .preset-editor-actions {
    display: flex;
    gap: 8px;
    justify-content: flex-end;
    margin-top: 12px;
  }
</style>
