<!--
  Advanced pane — worker default command, context-poller toggle,
  statusline (context bar) install helper.
  Context poller + statusline self-hide when crewDeckAPI is missing.
-->
<script lang="ts">
  import { onMount } from 'svelte';
  import { getApi } from './store';
  import StatuslineSection from './StatuslineSection.svelte';
  import OpencodeContextBarSection from './OpencodeContextBarSection.svelte';
  import { effectiveLocale } from '../../i18n/locale';
  import { t, strings } from '../../i18n/strings';

  const api = getApi();
  const hasPollerApi = !!api?.settingsSetContextPollerEnabled;

  let workerCmd = $state('');
  let pollerEnabled = $state(true);

  const s = $derived($strings);
  void $effectiveLocale;

  onMount(() => {
    chrome.storage.local.get(['workerStartCmd', 'contextPollerEnabled'], (r) => {
      workerCmd = (r.workerStartCmd as string) || '';
      pollerEnabled = (r.contextPollerEnabled as boolean | undefined) !== false;
    });
  });

  function onWorkerInput(e: Event): void {
    const v = (e.target as HTMLInputElement).value;
    workerCmd = v;
    chrome.storage.local.set({ workerStartCmd: v.trim() });
  }

  function onPollerChange(e: Event): void {
    const v = (e.target as HTMLInputElement).checked;
    pollerEnabled = v;
    chrome.storage.local.set({ contextPollerEnabled: v });
    void api?.settingsSetContextPollerEnabled?.(v);
  }
</script>

<div class="settings-pane" data-pane="advanced">
  <div class="settings-section pane-section">
    <h3>{s.pane.advanced.commandsTitle}</h3>
    <div class="settings-row">
      <label for="settings-worker-cmd">{s.pane.advanced.workerCmdLabel}</label>
      <input
        id="settings-worker-cmd"
        type="text"
        placeholder={s.pane.advanced.workerCmdPlaceholder}
        value={workerCmd}
        oninput={onWorkerInput}
      />
      <div class="settings-hint">
        {@html s.pane.advanced.workerCmdHint}
      </div>
    </div>
    {#if hasPollerApi}
      <div class="settings-row">
        <label for="settings-context-poller">{s.pane.advanced.contextPollingLabel}</label>
        <label class="toggle-switch">
          <input
            id="settings-context-poller"
            type="checkbox"
            checked={pollerEnabled}
            onchange={onPollerChange}
          />
          <span class="toggle-track"><span class="toggle-knob"></span></span>
          <span class="toggle-label">{s.pane.advanced.contextPollingToggle}</span>
        </label>
        <div class="settings-hint">
          {@html s.pane.advanced.contextPollingHint}
        </div>
      </div>
    {/if}
  </div>

  <StatuslineSection />

  <OpencodeContextBarSection />
</div>
