<!--
  System pane — Memory (view link + additional scan folders), Diagnostics
  entry button (opens the inline diag drawer owned by diagnostics.ts —
  we leave the existing DOM alone there), Workspace export / import.
-->
<script lang="ts">
  import { onMount } from 'svelte';
  import { getApi } from './store';
  import MemoryScanList from './MemoryScanList.svelte';
  import { effectiveLocale } from '../../i18n/locale';
  import { t, strings } from '../../i18n/strings';

  const api = getApi();
  let xcodeCli = $state<boolean | null>(null);
  let gitPath = $state('');
  let gitWorks = $state(false);
  let isStub = $state(false);
  let installing = $state(false);
  let installMsg = $state('');

  const s = $derived($strings);
  void $effectiveLocale;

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
