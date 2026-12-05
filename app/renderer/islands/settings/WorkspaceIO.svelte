<!--
  Workspace export / import — backs up or restores the user's roles,
  layout, and app settings as a single JSON bundle. Memory files are
  intentionally NOT included — they live inside each project's
  .claude/memory/ and are per-project, not per-workspace.
-->
<script lang="ts">
  import { WORKSPACE_KEYS } from './store';
  import { effectiveLocale } from '../../i18n/locale';
  import { t, strings } from '../../i18n/strings';
  import { nativeConfirm } from '../../lib/confirm';

  let status = $state<{ text: string; isError: boolean } | null>(null);
  let fileInputEl: HTMLInputElement | undefined = $state();

  const s = $derived($strings);
  void $effectiveLocale;

  function flash(text: string, isError = false): void {
    status = { text, isError };
    if (!isError) setTimeout(() => {
      if (status?.text === text) status = null;
    }, 4000);
  }

  async function exportWs(): Promise<void> {
    const data = await chrome.storage.local.get([...WORKSPACE_KEYS]);
    const bundle = { _crewDeckVersion: 1, _exported: new Date().toISOString(), ...data };
    const json = JSON.stringify(bundle, null, 2);
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `crew-deck-workspace-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    flash(`Exported ${Math.round(json.length / 1024)}KB`);
  }

  function openImport(): void { fileInputEl?.click(); }

  async function onImport(e: Event): Promise<void> {
    const target = e.target as HTMLInputElement;
    const file = target.files?.[0];
    if (!file) return;
    target.value = '';
    try {
      const text = await file.text();
      const raw = JSON.parse(text);
      if (!raw._crewDeckVersion) { flash('Unrecognised file — missing version header.', true); return; }
      const { _crewDeckVersion: _v, _exported: _e, ...payload } = raw;
      const count = Object.keys(payload).length;
      if (!(await nativeConfirm(`Import ${count} settings from "${file.name}"?\nThis overwrites your current workspace.`))) return;
      await chrome.storage.local.set(payload);
      flash(`Imported from ${file.name}. Reload the app to apply all changes.`);
    } catch (err: unknown) {
      flash(`Import failed: ${err instanceof Error ? err.message : String(err)}`, true);
    }
  }
</script>

  <div class="settings-section">
    <h3>{s.pane.workspaceIO.title}</h3>
    <div class="settings-hint">
      {@html s.pane.workspaceIO.hint}
    </div>
  <div class="settings-row" style="margin-top:8px; display:flex; gap:8px">
    <button type="button" id="btn-workspace-export" class="settings-primary-btn" onclick={exportWs}>{s.pane.workspaceIO.exportBtn}</button>
    <button type="button" id="btn-workspace-import" class="settings-primary-btn" onclick={openImport}>{s.pane.workspaceIO.importBtn}</button>
    <input
      id="workspace-import-file"
      type="file"
      accept="application/json,.json"
      style="display:none"
      bind:this={fileInputEl}
      onchange={onImport}
    />
  </div>
  {#if status}
    <div id="workspace-io-status" class="settings-hint" style="color:{status.isError ? 'var(--danger)' : 'var(--success)'}">{status.text}</div>
  {/if}
  </div>
