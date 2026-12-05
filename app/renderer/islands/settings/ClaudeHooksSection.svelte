<!--
  Claude Code hooks installer. Two hooks ship together:
    - Notification hook: forwards Claude's permission/idle alerts
    - Stop hook: stamps lastStopAt on each turn end for cleaner idle detect
  Both are observational (can't block Claude). Pair travels together —
  no useful "install just one" mode.
-->
<script lang="ts">
  import { onMount } from 'svelte';
  import { getApi } from './store';
  import { effectiveLocale } from '../../i18n/locale';
  import { t, strings } from '../../i18n/strings';

  interface ClaudeHookEntry {
    name: string;
    matcher: string;
    scriptCopied: boolean;
    wiredInSettings: boolean;
    bundledScriptExists: boolean;
  }

  interface ClaudeHooksStatus {
    allInstalled: boolean;
    hooks: ClaudeHookEntry[];
  }

  const api = getApi();
  const available = !!api?.claudeHooksStatus;

  let statusObj = $state<ClaudeHooksStatus | null>(null);
  let installing = $state(false);
  let uninstalling = $state(false);

  const s = $derived($strings);
  void $effectiveLocale;

  async function refresh(): Promise<void> {
    if (!api?.claudeHooksStatus) return;
    statusObj = (await api.claudeHooksStatus()) as ClaudeHooksStatus;
  }

  onMount(() => { void refresh(); });

  async function install(): Promise<void> {
    if (!api?.claudeHooksInstall) return;
    installing = true;
    const r = await api.claudeHooksInstall();
    installing = false;
    if (!r.ok) { alert(`Install failed: ${r.error}`); return; }
    await refresh();
  }

  async function uninstall(): Promise<void> {
    if (!api?.claudeHooksUninstall) return;
    uninstalling = true;
    await api.claudeHooksUninstall();
    uninstalling = false;
    await refresh();
  }

  const hint = $derived.by(() => {
    if (!statusObj) return s.pane.claudeHooks.loadingHint;
    if (statusObj.allInstalled) {
      return s.pane.claudeHooks.installedHint;
    }
    const partial = statusObj.hooks.some((h) => h.scriptCopied || h.wiredInSettings);
    if (partial) {
      return s.pane.claudeHooks.partialHint;
    }
    return s.pane.claudeHooks.notInstalledHint;
  });

  const showInstall = $derived(statusObj != null && !statusObj.allInstalled);
  const showUninstall = $derived(statusObj != null && statusObj.allInstalled);
</script>

{#if available}
  <div class="settings-section" id="claude-hooks-section">
    <div class="settings-section-header">
      <h3>{s.pane.claudeHooks.title}</h3>
      {#if showInstall}
        <button type="button" disabled={installing} onclick={install}>
          {installing ? s.pane.claudeHooks.installingBtn : s.pane.claudeHooks.installBtn}
        </button>
      {/if}
      {#if showUninstall}
        <button type="button" disabled={uninstalling} onclick={uninstall}>
          {uninstalling ? s.pane.claudeHooks.uninstallingBtn : s.pane.claudeHooks.uninstallBtn}
        </button>
      {/if}
    </div>
    <div class="settings-hint">{hint}</div>
  </div>
{/if}
