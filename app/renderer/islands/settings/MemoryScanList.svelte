<!--
  Additional Memory Scan Folders — paths outside the default project
  root that get included when scanning memory. Useful when a user
  works across multiple projects without switching the Default
  Working Directory.
-->
<script lang="ts">
  import { onMount } from 'svelte';
  import { getApi } from './store';
  import { effectiveLocale } from '../../i18n/locale';
  import { t, strings } from '../../i18n/strings';

  let folders = $state<string[]>([]);
  let input = $state('');

  const s = $derived($strings);
  void $effectiveLocale;

  async function load(): Promise<void> {
    const r = await chrome.storage.local.get('memoryScanFolders');
    folders = (r.memoryScanFolders as string[] | undefined) || [];
  }

  async function save(next: string[]): Promise<void> {
    folders = next;
    await chrome.storage.local.set({ memoryScanFolders: next });
  }

  async function addFolder(path: string): Promise<void> {
    const p = path.trim();
    if (!p) return;
    if (folders.includes(p)) { input = ''; return; }
    await save([...folders, p]);
    input = '';
  }

  async function removeFolder(f: string): Promise<void> {
    await save(folders.filter((x) => x !== f));
  }

  function onKey(e: KeyboardEvent): void {
    if (e.key === 'Enter') { e.preventDefault(); void addFolder(input); }
  }

  async function pickFolder(): Promise<void> {
    const api = getApi();
    if (!api?.openDirectory) return;
    const r = await api.openDirectory();
    if (r.canceled || !r.filePaths?.length) return;
    await addFolder(r.filePaths[0]);
  }

  onMount(() => {
    void load();
    const onFocus = () => { void load(); };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  });
</script>

<div class="settings-row" style="margin-top:8px">
  <!-- svelte-ignore a11y_label_has_associated_control -->
  <label>{s.pane.memoryScan.title}</label>
  <div id="mem-scan-folders">
    {#if folders.length === 0}
      <div style="font-size:11px;color:var(--fg-faint)">{s.pane.memoryScan.emptyHint}</div>
    {:else}
      {#each folders as f (f)}
        <div style="display:flex;align-items:center;gap:6px;margin:3px 0">
          <span style="flex:1;font-size:11px;font-family:monospace;color:var(--fg);word-break:break-all">{f}</span>
          <button
            type="button"
            style="background:transparent;border:none;color:color-mix(in srgb, var(--danger) 18%, transparent);cursor:pointer;font-size:14px;padding:0 4px"
            onclick={() => removeFolder(f)}
          >×</button>
        </div>
      {/each}
    {/if}
  </div>
  <div style="display:flex;gap:6px;margin-top:4px">
    <input
      id="mem-scan-new"
      type="text"
      placeholder={s.pane.memoryScan.inputPlaceholder}
      style="flex:1"
      bind:value={input}
      onkeydown={onKey}
    />
    <button type="button" id="btn-mem-scan-pick" title={s.pane.memoryScan.pickBtnTitle} onclick={pickFolder}>📁</button>
    <button type="button" id="btn-mem-scan-add" onclick={() => addFolder(input)}>{s.pane.memoryScan.addBtn}</button>
  </div>
  <div class="settings-hint">
    {@html s.pane.memoryScan.hint}
  </div>
</div>
