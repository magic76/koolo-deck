<!--
  Slack Socket Mode notification & remote-control config. Self-hides when
  crewDeckAPI is not available (companion mode / legacy builds missing slackGet).
-->
<script lang="ts">
  import { onMount } from 'svelte';
  import { getApi } from './store';

  const api = getApi();
  const available = !!api?.slackGet;

  let enabled = $state(false);
  let receiveCommands = $state(false);
  let botToken = $state('');
  let appToken = $state('');
  let channelId = $state('');
  let allowedUserId = $state('');
  let hasBotToken = $state(false);
  let hasAppToken = $state(false);
  let status = $state<{ text: string; isError: boolean } | null>(null);

  function flash(text: string, isError = false): void {
    status = { text, isError };
    if (!isError) {
      setTimeout(() => {
        if (status?.text === text) status = null;
      }, 3500);
    }
  }

  async function load(): Promise<void> {
    if (!api?.slackGet) return;
    const r = await api.slackGet();
    enabled = !!r.enabled;
    receiveCommands = !!r.receiveCommands;
    botToken = r.botToken || '';
    appToken = r.appToken || '';
    channelId = r.channelId || '';
    allowedUserId = r.allowedUserId || '';
    hasBotToken = !!r.hasBotToken;
    hasAppToken = !!r.hasAppToken;
  }

  onMount(() => {
    void load();
  });

  async function save(): Promise<void> {
    if (!api?.slackSet) return;
    const r = await api.slackSet({
      enabled,
      receiveCommands: enabled && receiveCommands,
      botToken,
      appToken,
      channelId,
      allowedUserId,
    });
    if (r.ok) {
      flash('Saved.');
      await load();
    } else {
      flash(r.error || 'Save failed', true);
    }
  }

  async function test(): Promise<void> {
    if (!api?.slackTest) return;
    flash('Testing…');
    const r = await api.slackTest({ botToken, appToken, channelId });
    if (r.ok) flash('✓ Sent — check Slack (Socket Mode OK)');
    else flash(`✗ ${r.error || 'test failed'}`, true);
  }
</script>

{#if available}
  <div class="settings-section" style="margin-top:16px">
    <div class="settings-section-header">
      <h3>Slack (Socket Mode)</h3>
      <label class="switch">
        <input type="checkbox" bind:checked={enabled} />
        <span>Enabled</span>
      </label>
    </div>
    <div class="settings-hint">
      Connect via outbound Slack Socket Mode WebSocket — no public webhook or tunnel required.
      Bot scopes: <code>chat:write</code>, <code>im:history</code> (or <code>channels:history</code>);
      Event Subscriptions: <code>message.im</code> (or <code>app_mention</code>);
      App-Level Token scope: <code>connections:write</code>.
    </div>

    <div class="settings-row" style="margin-top:8px">
      <label for="slack-bot-token">Bot User OAuth Token (<code>xoxb-...</code>)</label>
      <input
        id="slack-bot-token"
        type="password"
        placeholder={hasBotToken ? 'Saved (leave blank or masked to keep)' : 'xoxb-...'}
        autocomplete="off"
        spellcheck="false"
        bind:value={botToken}
      />
    </div>

    <div class="settings-row" style="margin-top:6px">
      <label for="slack-app-token">App-Level Token for Socket Mode (<code>xapp-...</code>)</label>
      <input
        id="slack-app-token"
        type="password"
        placeholder={hasAppToken ? 'Saved (leave blank or masked to keep)' : 'xapp-1-...'}
        autocomplete="off"
        spellcheck="false"
        bind:value={appToken}
      />
    </div>

    <div class="settings-row" style="margin-top:6px">
      <label for="slack-channel-id">Channel / DM ID(s) (<code>D...</code> or <code>C...</code>, comma-separated)</label>
      <input
        id="slack-channel-id"
        type="text"
        placeholder="D0123456789, C0987654321"
        spellcheck="false"
        bind:value={channelId}
      />
      <div class="settings-hint">
        Comma-separated IDs supported. Commands reply in the channel they came from; notifications go to the first ID.
      </div>
    </div>

    <div class="settings-row" style="margin-top:6px">
      <label for="slack-user-id">Allowed User ID(s) (<code>U...</code>, comma-separated)</label>
      <input
        id="slack-user-id"
        type="text"
        placeholder="U0123456789, U0987654321"
        spellcheck="false"
        bind:value={allowedUserId}
      />
      <div class="settings-hint">
        Only messages from these Slack member IDs in the allowed channel(s) are accepted.
      </div>
    </div>

    <div class="settings-row" style="margin-top:8px">
      <label class="switch">
        <input type="checkbox" bind:checked={receiveCommands} disabled={!enabled} />
        <span>Receive remote commands (<code>status</code>, <code>send</code>, <code>check</code>, <code>press</code>, <code>cancel</code>)</span>
      </label>
    </div>

    <div style="display:flex;gap:6px;align-items:center;margin-top:10px;flex-wrap:wrap">
      <button id="btn-slack-save" type="button" onclick={save}>Save</button>
      <button id="btn-slack-test" type="button" onclick={test}>Test</button>
      {#if status}
        <span style="font-size:11px;color:{status.isError ? 'var(--danger)' : 'var(--success)'}">{status.text}</span>
      {/if}
    </div>
  </div>
{/if}
