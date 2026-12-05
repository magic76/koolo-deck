<!--
  General pane — Quick start (Terminal Command + project root), Agent
  Roles link, Help (re-show onboarding). All inputs persist to
  chrome.storage.local; role-related nav buttons delegate to other
  views (Roles, Welcome).
-->
<script lang="ts">
  import { onMount } from 'svelte';
  import { setProjectRoot } from '../../project-root';
  import { openRolesView } from '../../roles';
  import { getApi } from './store';
  import { localePref, setLocalePref, type LocalePref } from '../../i18n/locale';
  import { effectiveLocale } from '../../i18n/locale';
  import { t, strings } from '../../i18n/strings';

  let terminalCmd = $state('claude --model sonnet');
  let projectRoot = $state('');
  let petEnabled = $state(false);
  let notchHelperEnabled = $state(true);
  let curLang = $state<LocalePref>('auto');

  const s = $derived($strings);
  void $effectiveLocale;

  onMount(() => {
    chrome.storage.local.get(['terminalCmd', 'startCmd', 'projectRoot', 'petEnabled', 'notchHelperEnabled', 'appLang'], (r) => {
      petEnabled = r.petEnabled === true;
      notchHelperEnabled = r.notchHelperEnabled !== false;
      terminalCmd = (r.startCmd as string) || (r.terminalCmd as string) || 'claude --model sonnet';
      projectRoot = (r.projectRoot as string) || '';
      curLang = (r.appLang as LocalePref) || 'auto';
    });
  });

  function onCmdInput(e: Event): void {
    const v = (e.target as HTMLInputElement).value;
    terminalCmd = v;
    chrome.storage.local.set({ terminalCmd: v.trim() });
  }

  function onCmdChange(): void {
    // Legacy behaviour: 'startCmd' is the persisted name; 'terminalCmd'
    // is a live-update shadow. Keep both in sync on blur.
    chrome.storage.local.set({ startCmd: terminalCmd.trim() });
  }

  function onRootInput(e: Event): void {
    const v = (e.target as HTMLInputElement).value;
    projectRoot = v;
    const root = v.trim();
    chrome.storage.local.set({ projectRoot: root });
    setProjectRoot(root);
  }

  async function pickRoot(): Promise<void> {
    const api = getApi();
    if (!api?.openDirectory) return;
    const r = await api.openDirectory();
    if (r.canceled || !r.filePaths?.length) return;
    const picked = r.filePaths[0];
    projectRoot = picked;
    chrome.storage.local.set({ projectRoot: picked });
    setProjectRoot(picked);
  }

  function showWelcome(): void {
    window.dispatchEvent(new CustomEvent('welcome-show-walkthrough'));
  }

  function onPetToggle(): void {
    chrome.storage.local.set({ petEnabled });
    const w = window as unknown as { crewDeckAPI?: { settingsPatchState?(p: Record<string, unknown>): void } };
    w.crewDeckAPI?.settingsPatchState?.({ petEnabled });
    restartCrewNotch();
  }

  function onNotchHelperToggle(): void {
    chrome.storage.local.set({ notchHelperEnabled });
    const w = window as unknown as { crewDeckAPI?: { settingsPatchState?(p: Record<string, unknown>): void } };
    w.crewDeckAPI?.settingsPatchState?.({ notchHelperEnabled });
    restartCrewNotch();
  }

  function restartCrewNotch(): void {
    const anyEnabled = notchHelperEnabled || petEnabled;
    if (anyEnabled) {
      fetch('http://127.0.0.1:18317/enable', { method: 'POST' }).catch(() => {});
    } else {
      fetch('http://127.0.0.1:18317/disable', { method: 'POST' }).catch(() => {});
    }
  }


</script>

<div class="settings-pane" data-pane="general">
  <div class="settings-section pane-section">
    <h3>{s.pane.general.quickStartTitle}</h3>
    <div class="settings-row">
      <label for="settings-terminal-cmd">{s.pane.general.terminalCmdLabel}</label>
      <input
        id="settings-terminal-cmd"
        type="text"
        placeholder={s.pane.general.terminalCmdPlaceholder}
        value={terminalCmd}
        oninput={onCmdInput}
        onchange={onCmdChange}
      />
      <div class="settings-hint">
        {@html s.pane.general.terminalCmdHint}
      </div>
    </div>
    <div class="settings-row">
      <label for="settings-project-root">{s.pane.general.projectRootLabel}</label>
      <div style="display:flex;gap:6px;align-items:center">
        <input
          id="settings-project-root"
          type="text"
          placeholder={s.pane.general.projectRootPlaceholder}
          style="flex:1"
          value={projectRoot}
          oninput={onRootInput}
        />
        <button type="button" id="btn-pick-project-root" title={s.pane.general.pickRootTitle} onclick={pickRoot}>📁</button>
      </div>
      <div class="settings-hint">
        {s.pane.general.projectRootHint}
      </div>
    </div>
    <div class="settings-row">
      <!-- svelte-ignore a11y_label_has_associated_control -->
      <label>{s.pane.general.onboardingLabel}</label>
      <div>
        <button type="button" onclick={showWelcome}>{s.pane.general.showWelcomeBtn}</button>
      </div>
      <div class="settings-hint">
        {s.pane.general.onboardingHint}
      </div>
    </div>
  </div>

  <div class="settings-section pane-section">
    <div class="settings-section-header">
      <h3>{s.pane.general.agentRolesTitle}</h3>
      <button type="button" id="btn-open-roles" onclick={() => openRolesView()}>{s.pane.general.manageBtn}</button>
    </div>
    <div class="settings-hint">
      {s.pane.general.agentRolesHint}
    </div>
  </div>

  <div class="settings-section pane-section">
    <h3>{s.pane.general.dynamicIslandTitle}</h3>
    <div class="settings-row">
      <label class="toggle-switch">
        <input type="checkbox" bind:checked={notchHelperEnabled} onchange={onNotchHelperToggle} />
        <span class="toggle-track"><span class="toggle-knob"></span></span>
        <span class="toggle-label">{s.pane.general.dynamicIslandToggle}</span>
      </label>
      <div class="settings-hint">
        {s.pane.general.dynamicIslandHint}
      </div>
    </div>
  </div>

  <div class="settings-section pane-section">
    <h3>{s.pane.general.desktopPetTitle}</h3>
    <div class="settings-row">
      <label class="toggle-switch">
        <input type="checkbox" bind:checked={petEnabled} onchange={onPetToggle} />
        <span class="toggle-track"><span class="toggle-knob"></span></span>
        <span class="toggle-label">{s.pane.general.desktopPetToggle}</span>
      </label>
      <div class="settings-hint">
        {s.pane.general.desktopPetHint}
      </div>
    </div>
  </div>

  <div class="settings-section pane-section">
    <div class="settings-section-header">
      <h3>{s.settings.langLabel}</h3>
    </div>
    <div class="settings-row">
      <select bind:value={curLang} onchange={() => { setLocalePref(curLang); const w = window as unknown as { crewDeckAPI?: { settingsPatchState?(p: Record<string, unknown>): void } }; w.crewDeckAPI?.settingsPatchState?.({ appLang: curLang }); }}>
        <option value="auto">{s.settings.langAuto}</option>
        <option value="en">{s.settings.langEn}</option>
        <option value="zh-TW">{s.settings.langZhTW}</option>
        <option value="zh-CN">{s.settings.langZhCN}</option>
        <option value="vn">{s.settings.langVn}</option>
      </select>
    </div>
  </div>

  <div class="settings-section pane-section">
    <div class="settings-section-header">
      <h3>{s.pane.general.helpTitle}</h3>
      <button type="button" onclick={showWelcome}>{s.pane.general.showOnboardingBtn}</button>
    </div>
    <div class="settings-hint">{s.pane.general.helpHint}</div>
  </div>
</div>
