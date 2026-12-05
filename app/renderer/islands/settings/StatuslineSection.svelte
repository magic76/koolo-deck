<!--
  Context Bar (statusline) install helper. Hidden unless crewDeckAPI
  exposes statuslineStatus (Electron full mode). Offers Install /
  Uninstall depending on current state — even when a custom statusline
  is present, we offer Install since Crew's installer chains through
  the existing statusline + appends the `⟨CONTEXT:NN%⟩` marker the
  pty-server recognises.
-->
<script lang="ts">
  import { onMount } from 'svelte';
  import { getApi, type StatuslineStatus } from './store';
  import { effectiveLocale } from '../../i18n/locale';
  import { t, strings } from '../../i18n/strings';

  const api = getApi();
  const available = !!api?.statuslineStatus;

  let statusObj = $state<StatuslineStatus | null>(null);
  let installing = $state(false);
  let uninstalling = $state(false);

  const s = $derived($strings);
  void $effectiveLocale;

  async function refresh(): Promise<void> {
    if (!api?.statuslineStatus) return;
    statusObj = await api.statuslineStatus();
  }

  onMount(() => { void refresh(); });

  async function install(): Promise<void> {
    if (!api?.statuslineInstall) return;
    installing = true;
    const r = await api.statuslineInstall();
    installing = false;
    if (!r.ok) { alert(`Install failed: ${r.error}`); return; }
    await refresh();
  }

  async function uninstall(): Promise<void> {
    if (!api?.statuslineUninstall) return;
    uninstalling = true;
    await api.statuslineUninstall();
    uninstalling = false;
    await refresh();
  }

  const hint = $derived.by(() => {
    if (!statusObj) return s.pane.statusline.loadingHint;
    if (statusObj.isCrewInstalled) {
      return s.pane.statusline.activeHint;
    }
    if (statusObj.hasAny) {
      return s.pane.statusline.customHint(statusObj.currentCommand.slice(0, 60));
    }
    return s.pane.statusline.notInstalledHint;
  });

  const showInstall = $derived(statusObj != null && !statusObj.isCrewInstalled);
  const showUninstall = $derived(!!statusObj?.isCrewInstalled);
</script>

{#if available}
  <div class="settings-section" id="statusline-section">
    <div class="settings-section-header">
      <h3>{s.pane.statusline.title}</h3>
      {#if showInstall}
        <button type="button" id="btn-statusline-install" disabled={installing} onclick={install}>
          {installing ? s.pane.statusline.installingBtn : s.pane.statusline.installBtn}
        </button>
      {/if}
      {#if showUninstall}
        <button type="button" id="btn-statusline-uninstall" disabled={uninstalling} onclick={uninstall}>
          {uninstalling ? s.pane.statusline.uninstallingBtn : s.pane.statusline.uninstallBtn}
        </button>
      {/if}
    </div>
    <div class="settings-hint" id="statusline-hint">{hint}</div>
  </div>
{/if}
