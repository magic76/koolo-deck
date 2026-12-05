<!--
  Telegram notification channel config. Self-hides when crewDeckAPI is
  not available (companion mode / legacy builds missing telegramGet).
-->
<script lang="ts">
  import { onMount } from 'svelte';
  import { getApi } from './store';
  import { effectiveLocale } from '../../i18n/locale';
  import { t, strings } from '../../i18n/strings';

  const api = getApi();
  const available = !!api?.telegramGet;

  let enabled = $state(false);
  let receiveCommands = $state(false);
  let botToken = $state('');
  let chatId = $state('');
  let hasToken = $state(false);
  let status = $state<{ text: string; isError: boolean } | null>(null);

  const s = $derived($strings);
  void $effectiveLocale;

  function flash(text: string, isError = false): void {
    status = { text, isError };
    if (!isError) setTimeout(() => {
      if (status?.text === text) status = null;
    }, 3000);
  }

  async function load(): Promise<void> {
    if (!api?.telegramGet) return;
    const r = await api.telegramGet();
    enabled = !!r.enabled;
    receiveCommands = !!r.receiveCommands;
    botToken = r.botToken;
    hasToken = !!r.hasToken;
    chatId = r.chatId || '';
  }

  onMount(() => { void load(); });

  async function save(): Promise<void> {
    if (!api?.telegramSet) return;
    const r = await api.telegramSet({ enabled, receiveCommands: enabled && receiveCommands, botToken, chatId });
    if (r.ok) { flash('Saved.'); await load(); }
    else flash(r.error || 'Save failed', true);
  }

  async function test(): Promise<void> {
    if (!api?.telegramTest) return;
    flash('Sending…');
    const r = await api.telegramTest({ botToken, chatId });
    if (r.ok) flash('✓ Sent — check your phone');
    else flash(`✗ ${r.error || 'send failed'}`, true);
  }

  async function discover(): Promise<void> {
    if (!api?.telegramDiscoverChatId) return;
    flash('Reading recent messages…');
    const r = await api.telegramDiscoverChatId({ botToken });
    if (r.ok && r.chatId) {
      chatId = r.chatId;
      const who = r.firstName || r.username || 'unknown';
      flash(`✓ Found ${who} (${r.chatId}) — click Save to keep`);
    } else {
      flash(`✗ ${r.error || 'no chat found'}`, true);
    }
  }
</script>

{#if available}
  <div class="settings-section">
    <div class="settings-section-header">
      <h3>{s.pane.telegram.title}</h3>
      <label class="switch">
        <input type="checkbox" bind:checked={enabled} />
        <span>{s.pane.telegram.enabledLabel}</span>
      </label>
    </div>
    <div class="settings-hint">
      {@html s.pane.telegram.hint}
    </div>

    <div class="settings-row" style="margin-top:8px">
      <label for="tg-bot-token">{s.pane.telegram.botTokenLabel}</label>
      <input
        id="tg-bot-token"
        type="password"
        placeholder={hasToken ? s.pane.telegram.botTokenSavedPlaceholder : s.pane.telegram.botTokenPlaceholder}
        autocomplete="off"
        spellcheck="false"
        bind:value={botToken}
      />
      <div class="settings-hint">{@html s.pane.telegram.botTokenHint}</div>
    </div>

    <div class="settings-row" style="margin-top:6px">
      <label for="tg-chat-id">{s.pane.telegram.chatIdLabel}</label>
      <div style="display:flex;gap:6px;align-items:center">
        <input id="tg-chat-id" type="text" placeholder={s.pane.telegram.chatIdPlaceholder} spellcheck="false" style="flex:1" bind:value={chatId} />
        <button id="btn-tg-discover" type="button" title={s.pane.telegram.autoDetectBtnTitle} onclick={discover}>{s.pane.telegram.autoDetectBtn}</button>
      </div>
      <div class="settings-hint">{@html s.pane.telegram.chatIdHint}</div>
    </div>

    <div class="settings-row" style="margin-top:8px">
      <label class="switch">
        <input type="checkbox" bind:checked={receiveCommands} disabled={!enabled} />
        <span>{s.pane.telegram.remoteLabel}</span>
      </label>
      <div class="settings-hint">{s.pane.telegram.remoteHint}</div>
    </div>

    <div style="display:flex;gap:6px;align-items:center;margin-top:10px;flex-wrap:wrap">
      <button id="btn-tg-save" type="button" onclick={save}>{s.pane.telegram.saveBtn}</button>
      <button id="btn-tg-test" type="button" onclick={test}>{s.pane.telegram.testBtn}</button>
      {#if status}
        <span style="font-size:11px;color:{status.isError ? 'var(--danger)' : 'var(--success)'}">{status.text}</span>
      {/if}
    </div>
  </div>
{/if}
