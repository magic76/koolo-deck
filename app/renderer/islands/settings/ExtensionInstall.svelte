<!--
  Browser extension install helper — display the bundled or user-picked
  install path, copy on click, Show-in-Finder button, Copy to folder
  picker. Persists the chosen dir to extensionInstallPath. Self-hides
  when crewDeckAPI.extensionPath is unavailable.
-->
<script lang="ts">
  import { onMount } from 'svelte';
  import { getApi } from './store';
  import { effectiveLocale } from '../../i18n/locale';
  import { t, strings } from '../../i18n/strings';

  const api = getApi();
  const available = !!api?.extensionPath;

  let bundledPath = $state('');
  let customPath = $state('');
  const displayPath = $derived(customPath || bundledPath);
  const isCustom = $derived(!!customPath);

  let copyPathEcho = $state<string | null>(null);
  let copyStatus = $state<{ text: string; color: string } | null>(null);
  let copying = $state(false);

  const s = $derived($strings);
  void $effectiveLocale;

  function flashStatus(text: string, color = 'var(--success)', durMs = 5000): void {
    copyStatus = { text, color };
    setTimeout(() => { if (copyStatus?.text === text) copyStatus = null; }, durMs);
  }

  async function loadPath(): Promise<void> {
    if (!api?.extensionPath) return;
    // The Tauri command returns { path: "..." }, not a bare string — reading it
    // directly rendered the path box as "[object Object]".
    const res = await api.extensionPath() as unknown;
    bundledPath = (res && typeof res === 'object' ? (res as { path?: string }).path : res as string) || '';
    const r = await chrome.storage.local.get('extensionInstallPath');
    customPath = (r.extensionInstallPath as string | undefined) || '';
  }

  onMount(() => { void loadPath(); });

  async function onCopyPath(): Promise<void> {
    if (!displayPath) return;
    try {
      await navigator.clipboard.writeText(displayPath);
      copyPathEcho = displayPath;
      setTimeout(() => { copyPathEcho = null; }, 1200);
    } catch { /* user can still ⌘C — the box has user-select:all */ }
  }

  async function reveal(): Promise<void> {
    await api?.extensionReveal?.(displayPath);
  }

  async function copyTo(): Promise<void> {
    if (!api?.openDirectory || !api?.extensionCopyTo) return;
    copying = true;
    try {
      const dest = await api.openDirectory();
      if (!dest) return;
      flashStatus('Copying…', 'var(--fg-muted)', 30_000);
      const r = await api.extensionCopyTo(dest);
      if (!r.ok) { flashStatus(`Copy failed: ${r.error || ''}`, 'var(--danger)'); return; }
      await chrome.storage.local.set({ extensionInstallPath: r.path });
      flashStatus('Copied ✓ reload extension in chrome://extensions');
      await loadPath();
    } finally {
      copying = false;
    }
  }

  async function resetPath(): Promise<void> {
    await chrome.storage.local.remove('extensionInstallPath');
    flashStatus('Reset — Chrome will still load from the old path until you re-pick in chrome://extensions', 'var(--fg-muted)');
    await loadPath();
  }
</script>

{#if available}
  <div class="settings-section">
    <div class="settings-section-header">
      <h3>{s.pane.extension.title}</h3>
      <button type="button" id="btn-reveal-extension" onclick={reveal}>{s.pane.extension.showInFinderBtn}</button>
    </div>
    <div class="settings-hint">
      {@html s.pane.extension.hintIntro}
      {@html s.pane.extension.installLabel}
      <ol style="margin:4px 0 4px 16px;padding:0;line-height:1.7">
        {#each s.pane.extension.installSteps as step}
          <li>{@html step}</li>
        {/each}
      </ol>
      <div
        id="extension-path-box"
        title={s.pane.extension.pathBoxTitle}
        style="margin-top:6px;padding:6px 8px;background:color-mix(in srgb, var(--fg) 5%, transparent);border:1px solid color-mix(in srgb, var(--fg) 10%, transparent);border-radius:4px;font-family:monospace;font-size:10px;word-break:break-all;cursor:pointer;user-select:all"
        onclick={onCopyPath}
        onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); void onCopyPath(); } }}
        role="button"
        tabindex="0"
      >
        {copyPathEcho ? `Copied ✓ ${copyPathEcho}` : displayPath}
      </div>
      <div style="margin-top:8px;display:flex;gap:6px;align-items:center;flex-wrap:wrap">
        <button type="button" id="btn-ext-copy-to" disabled={copying} onclick={copyTo}>{s.pane.extension.copyToFolderBtn}</button>
        {#if isCustom}
          <button type="button" id="btn-ext-reset-path" onclick={resetPath}>{s.pane.extension.resetToBundledBtn}</button>
        {/if}
        {#if copyStatus}
          <span style="font-size:10px;color:{copyStatus.color}">{copyStatus.text}</span>
        {/if}
      </div>
      <div style="margin-top:6px;font-size:10px;color:var(--fg-muted)">
        {@html s.pane.extension.pathHint}
      </div>
      <div style="margin-top:6px">{s.pane.extension.afterInstallHint}</div>
      <div style="margin-top:8px;padding:6px 8px;background:rgba(255,180,0,0.08);border-left:3px solid rgba(255,180,0,0.5);border-radius:3px;font-size:11px;line-height:1.5">
        {@html s.pane.extension.updateHint}
      </div>
    </div>
  </div>
{/if}
