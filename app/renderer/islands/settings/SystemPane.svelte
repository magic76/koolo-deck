<!--
  System pane — Memory (view link + additional scan folders), Diagnostics
  entry button (opens the inline diag drawer owned by diagnostics.ts —
  we leave the existing DOM alone there), Workspace export / import.
-->
<script lang="ts">
  import { onMount } from 'svelte';
  import { getApi } from './store';
  import MemoryScanList from './MemoryScanList.svelte';
  import { versionUpdate, downloadState, versionError } from '../version-chip/store';
  import { effectiveLocale } from '../../i18n/locale';
  import { t, strings } from '../../i18n/strings';

  const api = getApi();
  let xcodeCli = $state<boolean | null>(null);
  let gitPath = $state('');
  let gitWorks = $state(false);
  let isStub = $state(false);
  let installing = $state(false);
  let installMsg = $state('');

  let updateStage = $state<'idle' | 'checking' | 'downloading' | 'downloaded' | 'installing' | 'relaunching' | 'error'>('idle');
  let updateError = $state('');
  let updateDetail = $state('');
  let checkingNow = $state(false);
  let downloadedVersion = $state('');

  const vu = $derived($versionUpdate);
  const dlState = $derived($downloadState);

  const s = $derived($strings);
  void $effectiveLocale;

  onMount(() => {
    api?.onUpdateProgress?.((p) => {
      if (p.stage === 'checking') { updateStage = 'checking'; updateDetail = ''; }
      else if (p.stage === 'fetching-release') updateStage = 'checking';
      else if (p.stage === 'downloading') { updateStage = 'downloading'; updateDetail = ''; }
      else if (p.stage === 'progress') updateDetail = p.detail || '';
      else if (p.stage === 'downloaded' || p.stage === 'exists') { updateStage = 'downloaded'; downloadedVersion = p.detail || ''; updateDetail = ''; }
      else if (p.stage === 'extracting' || p.stage === 'swapping') updateStage = 'installing';
      else if (p.stage === 'relaunching') updateStage = 'relaunching';
      else if (p.stage === 'error') { updateStage = 'error'; updateError = p.detail || ''; }
    });
  });

  // Sync auto-download state from shared store (WS-based, not IPC)
  $effect(() => {
    if (dlState === 'downloading' && (updateStage === 'idle' || updateStage === 'checking')) updateStage = 'downloading';
    if (dlState === 'ready' && (updateStage === 'idle' || updateStage === 'checking' || updateStage === 'downloading')) {
      updateStage = 'downloaded';
      downloadedVersion = vu?.latest || '';
    }
  });

  // If version check broadcasts an error, leave "checking" state
  $effect(() => {
    if ($versionError && updateStage === 'checking') {
      updateStage = 'error';
      updateError = $versionError;
    }
  });

  // Timeout fallback: if stuck in "checking" for 15s, switch to error
  let checkTimer: ReturnType<typeof setTimeout> | null = null;
  $effect(() => {
    if (updateStage === 'checking' && !checkTimer) {
      checkTimer = setTimeout(() => {
        if (updateStage === 'checking') {
          updateStage = 'error';
          updateError = 'Timeout: version check took too long';
        }
        checkTimer = null;
      }, 15000);
    } else if (updateStage !== 'checking' && checkTimer) {
      clearTimeout(checkTimer);
      checkTimer = null;
    }
  });

  async function checkNow(): Promise<void> {
    checkingNow = true;
    try { await api?.updateCheckNow?.(); } catch {}
    checkingNow = false;
  }

  async function startDownload(): Promise<void> {
    updateStage = 'checking';
    updateError = '';
    const r = await api?.updateDownload?.();
    if (r && !r.ok) {
      updateStage = 'error';
      updateError = r.error || 'Download failed';
    } else {
      // update_download spawns async and returns immediately — switch to
      // "downloading" right away so the 15s checking-timeout doesn't fire.
      // The auto_download poller will emit "downloading" / "downloaded"
      // progress via update_progress broadcast.
      updateStage = 'downloading';
    }
  }

  async function applySwap(): Promise<void> {
    updateStage = 'installing';
    updateError = '';
    const r = await api?.updateApplySwap?.();
    if (r && !r.ok) {
      updateStage = 'error';
      updateError = r.error || 'Unknown error';
    }
  }

  const stageLabel = $derived(
    updateStage === 'checking' ? s.pane.system.checkingLatestLabel
    : updateStage === 'downloading' ? (updateDetail || s.pane.system.downloadingLabel)
    : updateStage === 'installing' ? s.pane.system.installingLabel
    : updateStage === 'relaunching' ? s.pane.system.restartingLabel
    : updateStage === 'error' ? s.pane.system.failedLabel
    : ''
  );

  onMount(async () => {
    if (api?.prereqCheck) {
      const r = await api.prereqCheck();
      xcodeCli = r.xcodeCli;
      gitPath = r.gitPath ?? '';
      gitWorks = r.gitWorks ?? false;
      isStub = r.isStub ?? false;
    }
  });

  async function installXcodeCli(): Promise<void> {
    if (!api?.prereqInstallXcodeCli) return;
    installing = true;
    installMsg = '';
    const r = await api.prereqInstallXcodeCli();
    installing = false;
    installMsg = r.ok ? (r.message || 'Done') : (r.error || 'Failed');
    if (r.ok && api?.prereqCheck) {
      const c = await api.prereqCheck();
      xcodeCli = c.xcodeCli;
      gitWorks = c.gitWorks ?? false;
      isStub = c.isStub ?? false;
    }
  }

  const showPrereq = $derived(xcodeCli === false || isStub || !gitWorks);
</script>

<div class="settings-pane" data-pane="system">
  {#if updateStage !== 'idle' && updateStage !== 'error' && updateStage !== 'downloaded'}
    <div class="settings-section">
      <div class="settings-section-header">
        <h3>{s.pane.system.updateTitle}</h3>
      </div>
      <div class="settings-hint">{stageLabel}</div>
    </div>
  {/if}

  {#if updateStage === 'downloaded'}
    <div class="settings-section" style="border-color: rgba(34, 197, 94, 0.4)">
      <div class="settings-section-header">
        <h3>{s.pane.system.downloadedTitle(downloadedVersion)}</h3>
        <button type="button" onclick={applySwap}>{s.pane.system.restartNowBtn}</button>
      </div>
      <div class="settings-hint">
        {@html s.pane.system.downloadedHint}
      </div>
    </div>
  {/if}

  {#if updateStage === 'error'}
    <div class="settings-section" style="border-color: rgba(239, 68, 68, 0.4)">
      <div class="settings-section-header">
        <h3>{s.pane.system.failedTitle}</h3>
        <button type="button" onclick={() => { updateStage = 'idle'; updateError = ''; }}>{s.pane.system.dismissBtn}</button>
      </div>
      <div class="settings-hint">{updateError}</div>
    </div>
  {/if}

  {#if updateStage === 'idle' || updateStage === 'error'}
    <div class="settings-section">
      <div class="settings-section-header">
        <h3>{s.pane.system.updatesTitle}</h3>
        <button type="button" onclick={checkNow} disabled={checkingNow}>
          {checkingNow ? s.pane.system.checkingBtn : s.pane.system.checkNowBtn}
        </button>
        {#if vu?.hasUpdate && updateStage === 'idle' && dlState !== 'downloading' && dlState !== 'ready'}
          <button type="button" onclick={startDownload} class="primary" style="margin-left:6px">{s.pane.system.downloadBtn}</button>
        {/if}
      </div>
      <div class="settings-hint">
        {s.pane.system.currentLabel} <code>{vu?.current || '—'}</code>
        {#if vu}
          · {s.pane.system.latestLabel} <code>{vu.latest}</code>
          {#if vu.hasUpdate}
            <span style="color:var(--warning)">{s.pane.system.updateAvailableLabel}</span>
          {:else}
            <span style="color:var(--accent)">{s.pane.system.upToDateLabel}</span>
          {/if}
        {/if}
      </div>
      {#if vu?.hasUpdate}
        <div class="settings-hint" style="margin-top:6px;opacity:0.7">
          {#if dlState === 'downloading'}
            {s.pane.system.autoDownloadingLabel} {updateDetail}
          {:else if dlState === 'ready'}
            {s.pane.system.downloadedReadyLabel(vu.latest)}
          {:else}
            {s.pane.system.autoDownloadHint}
          {/if}
        </div>
      {/if}
    </div>
  {/if}
  {#if showPrereq}
    <div class="settings-section" style="border-color: rgba(239, 68, 68, 0.4)">
      <div class="settings-section-header">
        <h3>{s.pane.system.prereqTitle}</h3>
        {#if !xcodeCli}
          <button type="button" disabled={installing} onclick={installXcodeCli}>
            {installing ? s.pane.system.openingBtn : s.pane.system.installXcodeBtn}
          </button>
        {/if}
      </div>
      <div class="settings-hint">
        {#if !xcodeCli}
          {@html s.pane.system.xcodeNotFoundHint}
        {:else if isStub}
          {@html s.pane.system.gitStubHint}
        {:else if !gitWorks}
          {@html s.pane.system.gitNotFoundHint}
        {/if}
      </div>
      {#if gitPath}
        <div class="settings-hint" style="margin-top:4px;opacity:0.6">git: <code>{gitPath}</code></div>
      {/if}
      {#if installMsg}
        <div class="settings-hint" style="margin-top:4px">{installMsg}</div>
      {/if}
    </div>
  {/if}

  <div class="settings-section">
    <div class="settings-section-header">
      <h3>{s.pane.system.memoryTitle}</h3>
      <button type="button" id="btn-open-memory">{s.pane.system.viewBtn}</button>
    </div>
    <div class="settings-hint">
      {@html s.pane.system.memoryHint}
    </div>
    <MemoryScanList />
  </div>

  <div class="settings-section">
    <div class="settings-section-header">
      <h3>{s.pane.system.diagnosticsTitle}</h3>
      <button type="button" id="btn-open-diagnostics">{s.pane.system.openBtn}</button>
    </div>
    <div class="settings-hint">
      {s.pane.system.diagnosticsHint}
    </div>
    <div id="diag-inline" class="settings-drawer" hidden>
      <div id="diag-inline-toolbar">
        <button id="btn-diag-refresh" title={s.pane.system.refreshBtnTitle}>{s.pane.system.refreshBtn}</button>
        <button id="btn-diag-copy" title={s.pane.system.copyJsonBtnTitle}>{s.pane.system.copyJsonBtn}</button>
      </div>
      <div id="diag-body">
        <div id="diag-summary"></div>
        <pre id="diag-raw"></pre>
        <div id="diag-actions">
          <button id="btn-diag-rereg">{s.pane.system.reregMcpBtn}</button>
          <span id="diag-action-status"></span>
        </div>
      </div>
    </div>
  </div>
</div>
