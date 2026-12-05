<script lang="ts">
  import { onMount } from 'svelte';
  import { getApi, type OpencodeContextBarStatus } from './store';
  import { effectiveLocale } from '../../i18n/locale';
  import { t, strings } from '../../i18n/strings';

  const api = getApi();
  const available = !!api?.opencodeContextBarStatus;

  let statusObj = $state<OpencodeContextBarStatus | null>(null);
  let installing = $state(false);
  let uninstalling = $state(false);

  const s = $derived($strings);
  void $effectiveLocale;

  async function refresh(): Promise<void> {
    if (!api?.opencodeContextBarStatus) return;
    statusObj = await api.opencodeContextBarStatus();
  }

  onMount(() => { void refresh(); });

  async function install(): Promise<void> {
    if (!api?.opencodeContextBarInstall) return;
    installing = true;
    const r = await api.opencodeContextBarInstall();
    installing = false;
    if (!r.ok) { alert(`Install failed: ${r.error}`); return; }
    await refresh();
  }

  async function uninstall(): Promise<void> {
    if (!api?.opencodeContextBarUninstall) return;
    uninstalling = true;
    await api.opencodeContextBarUninstall();
    uninstalling = false;
    await refresh();
  }

  const isActive = $derived(!!statusObj?.isInstalled && !!statusObj?.isInTuiJson);
  const hint = $derived.by(() => {
    if (!statusObj) return s.pane.opencodeBar.loadingHint;
    if (isActive) {
      return s.pane.opencodeBar.activeHint;
    }
    if (statusObj.bundledExists) {
      return s.pane.opencodeBar.installHint;
    }
    return s.pane.opencodeBar.notFoundHint;
  });
</script>

{#if available}
  <div class="settings-section" id="opencode-context-bar-section">
    <div class="settings-section-header">
      <h3>{s.pane.opencodeBar.title}</h3>
      {#if !isActive}
        <button type="button" id="btn-oc-context-bar-install" disabled={installing} onclick={install}>
          {installing ? s.pane.opencodeBar.installingBtn : s.pane.opencodeBar.installBtn}
        </button>
      {:else}
        <button type="button" id="btn-oc-context-bar-uninstall" disabled={uninstalling} onclick={uninstall}>
          {uninstalling ? s.pane.opencodeBar.uninstallingBtn : s.pane.opencodeBar.uninstallBtn}
        </button>
      {/if}
    </div>
    <div class="settings-hint" id="opencode-context-bar-hint">{hint}</div>
  </div>
{/if}
