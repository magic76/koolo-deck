<!--
  Notifications pane — sound toggle and Telegram notification config.
-->
<script lang="ts">
  import { onMount } from 'svelte';
  import { getApi } from './store';
  import TelegramConfig from './TelegramConfig.svelte';
  import SlackConfig from './SlackConfig.svelte';
  import { effectiveLocale } from '../../i18n/locale';
  import { t, strings } from '../../i18n/strings';

  let notifySoundOn = $state(true);

  const s = $derived($strings);
  void $effectiveLocale;

  onMount(() => {
    const api = getApi();
    if (!api?.settingsGetNotifySoundEnabled) return;
    void api.settingsGetNotifySoundEnabled().then((enabled) => {
      notifySoundOn = enabled !== false;
    });
  });

  function onSoundChange(e: Event): void {
    const checked = (e.target as HTMLInputElement).checked;
    notifySoundOn = checked;
    void getApi()?.settingsSetNotifySoundEnabled?.(checked);
  }
</script>

<div class="settings-pane" data-pane="notifications">
  <div class="settings-section pane-section">
    <h3>{s.pane.notifications.soundTitle}</h3>
    <div class="settings-row">
      <label class="toggle-switch">
        <input
          id="settings-notify-sound"
          type="checkbox"
          checked={notifySoundOn}
          onchange={onSoundChange}
        />
        <span class="toggle-track"><span class="toggle-knob"></span></span>
        <span class="toggle-label">{@html s.pane.notifications.soundToggle}</span>
      </label>
      <div class="settings-hint">
        {s.pane.notifications.soundHint}
      </div>
    </div>
  </div>

  <TelegramConfig />
  <SlackConfig />
</div>
