<!--
  Codex CLI hooks installer. Three hooks ship together:
    - Stop: stamps lastStopAt on each turn end for cleaner idle detect
    - SessionStart: seeds crew-deck session id into the new Codex session
    - PermissionRequest: surfaces permission prompts in Crew Deck's approval UI
  Codex enforces a trust gate — on first launch after install the user
  must open Codex and run /hooks to approve crew-deck's hooks. Skip
  state (codex not installed) is informational, not an error.
-->
<script lang="ts">
  import { onMount } from 'svelte';
  import { getApi, type CodexHooksStatus } from './store';
  import { effectiveLocale } from '../../i18n/locale';
  import { t, strings } from '../../i18n/strings';

  const api = getApi();
  const available = !!api?.codexHooksStatus;

  let statusObj = $state<CodexHooksStatus | null>(null);
  let installing = $state(false);
  let uninstalling = $state(false);
  let skipMsg = $state<string | null>(null);
  let errMsg = $state<string | null>(null);

  const s = $derived($strings);
  void $effectiveLocale;

  async function refresh(): Promise<void> {
    if (!api?.codexHooksStatus) return;
    statusObj = await api.codexHooksStatus();
  }

  onMount(() => { void refresh(); });

  async function install(): Promise<void> {
    if (!api?.codexHooksInstall) return;
    installing = true;
    skipMsg = null;
    errMsg = null;
    const r = await api.codexHooksInstall();
    installing = false;
    if (!r.ok) { errMsg = r.error ?? 'Unknown error'; return; }
    if (r.skipped) { skipMsg = r.skipped; return; }
    await refresh();
  }

  async function uninstall(): Promise<void> {
    if (!api?.codexHooksUninstall) return;
    uninstalling = true;
    errMsg = null;
    const r = await api.codexHooksUninstall();
    uninstalling = false;
    if (!r.ok) { errMsg = r.error ?? 'Unknown error'; return; }
    await refresh();
  }

  const statusHint = $derived.by(() => {
    if (skipMsg === 'codex not installed') {
      return s.pane.codexHooks.codexNotInstalledHint;
    }
    if (!statusObj) return s.pane.codexHooks.loadingHint;
    if (statusObj.allInstalled) {
      return s.pane.codexHooks.activeHint;
    }
    const partial = statusObj.hooks.some((h) => h.scriptCopied || h.wiredInToml);
    if (partial) {
      return s.pane.codexHooks.partialHint;
    }
    return s.pane.codexHooks.notInstalledHint;
  });

  const showInstall = $derived(statusObj != null && !statusObj.allInstalled);
  const showUninstall = $derived(statusObj != null && statusObj.allInstalled);
</script>

{#if available}
  <div class="settings-section" id="codex-hooks-section">
    <div class="settings-section-header">
      <h3>{s.pane.codexHooks.title}</h3>
      {#if showInstall}
        <button type="button" disabled={installing} onclick={install}>
          {installing ? s.pane.codexHooks.installingBtn : s.pane.codexHooks.installBtn}
        </button>
      {/if}
      {#if showUninstall}
        <button type="button" disabled={uninstalling} onclick={uninstall}>
          {uninstalling ? s.pane.codexHooks.uninstallingBtn : s.pane.codexHooks.uninstallBtn}
        </button>
      {/if}
    </div>
    <div class="settings-hint">
      {@html s.pane.codexHooks.mainHint}
    </div>
    <div class="settings-hint">{statusHint}</div>
    {#if errMsg}
      <div class="settings-hint" style="color:var(--danger)">{errMsg}</div>
    {/if}
  </div>
{/if}
