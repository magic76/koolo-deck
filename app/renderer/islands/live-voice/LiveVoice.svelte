<script lang="ts">
  import { onMount } from 'svelte';
  import { strings } from '../../i18n/strings.js';
  import {
    phase, transcript, errorMessage, isMuted, apiKey,
    selectedVoice, selectedModel, selectedStyle, micLevel, canInterrupt, aiAudioMuted, typeMode, callElapsed,
    loadSettings, saveApiKey, saveVoice, saveModel, saveStyle, saveCanInterrupt,
    startLiveSession, endLiveSession, setMuted, setAiAudioMuted, setTypeMode, interruptAi, captureRegionForCall, captureLatestScreen, previewVoice,
    formatElapsed, stagedSend, cancelStagedSend,
    LIVE_VOICES, LIVE_MODELS, STYLE_OPTIONS, DEFAULT_VOICE, DEFAULT_MODEL,
    type LiveStyle,
  } from './live-voice.js';

  const s = $derived($strings.liveVoice);

  let showSettings = $state(false);
  let keyInput = $state('');
  let voiceInput = $state(DEFAULT_VOICE);
  let modelInput = $state(DEFAULT_MODEL);
  let styleInput = $state<LiveStyle>('normal');
  let canInterruptInput = $state(false);
  let previewStatus = $state('');

  const phaseLabel = $derived(
    $phase === 'connecting' ? `⚡ ${s.phaseConnecting}`
    : $phase === 'listening' ? `🎙️ ${s.phaseListening}`
    : $phase === 'speaking' ? `🔊 ${s.phaseSpeaking}`
    : $phase === 'draining' ? `🔁 ${s.phaseDraining}`
    : $phase === 'cooldown' ? `⏳ ${s.phaseCooldown}`
    : `🟢 ${s.phaseIdle}`
  );

  const isConnected = $derived($phase !== 'idle');
  const micBars = $derived(Math.min(5, Math.ceil($micLevel * 20)));

  onMount(() => { void loadSettings().then(() => {
    apiKey.subscribe((v) => { keyInput = v; });
    selectedVoice.subscribe((v) => { voiceInput = v; });
    selectedModel.subscribe((v) => { modelInput = v; });
    selectedStyle.subscribe((v) => { styleInput = v; });
    canInterrupt.subscribe((v) => { canInterruptInput = v; });
  }); });

  function toggleCall() {
    if (isConnected) endLiveSession();
    else void startLiveSession();
  }
  function toggleMute() { setMuted(!$isMuted); }
  function toggleAiMute() { setAiAudioMuted(!$aiAudioMuted); }
  function toggleTypeMode() { void setTypeMode(!$typeMode); }
  function toggleSettings() { showSettings = !showSettings; }
  async function saveSettings() {
    await saveApiKey(keyInput.trim());
    await saveVoice(voiceInput);
    await saveModel(modelInput.trim());
    await saveStyle(styleInput);
    showSettings = false;
  }
  async function onBargeToggle() {
    await saveCanInterrupt(canInterruptInput);
  }
  async function tryPreview() {
    previewStatus = '⏳ 播放中…';
    try { previewStatus = await previewVoice(voiceInput); }
    catch (e) { previewStatus = `試聽失敗：${e instanceof Error ? e.message : String(e)}`; }
  }

  const transcriptEl = $derived($transcript);

  // Keep the transcript pinned to the latest line so each reply is visible
  // without the user scrolling. Runs after the DOM updates for every change.
  let transcriptContainer: HTMLDivElement | null = $state(null);
  $effect(() => {
    // Touch the reactive values so this re-runs on any transcript change,
    // including streamed text growing the last line.
    transcriptEl.length;
    transcriptEl.at(-1)?.text;
    const el = transcriptContainer;
    if (el) requestAnimationFrame(() => { el.scrollTop = el.scrollHeight; });
  });
</script>

<div class="lv-panel" data-phase={$phase}>
  <div class="lv-header">
    <span class="lv-title">🎙️ {s.title}</span>
    <span class="lv-phase">{phaseLabel}</span>
    {#if isConnected}
      <span class="lv-timer">⏱ {formatElapsed($callElapsed)}</span>
    {/if}
    {#if isConnected && $phase === 'listening'}
      <span class="lv-mic-indicator">
        {#each Array(5) as _, i}
          <span class="lv-mic-bar" class:active={i < micBars}></span>
        {/each}
      </span>
    {/if}
    <div class="lv-actions">
      <button class="lv-btn" title={s.settings} onclick={toggleSettings}>⚙️</button>
      <button class="lv-btn" title={$isMuted ? s.unmute : s.mute} onclick={toggleMute}>
        {$isMuted ? '🔇' : '🎙️'}
      </button>
      <button class="lv-btn lv-call" class:active={isConnected} onclick={toggleCall}>
        {isConnected ? '⏹' : '📞'}
      </button>
    </div>
  </div>
  {#if isConnected}
    <div class="lv-model-row">
      <span class="lv-model-tag">{modelInput.replace('models/', '')}</span>
    </div>
    <div class="lv-interrupt-row">
      <label class="lv-barge-toggle" title={s.bargeInHint}>
        <input type="checkbox" bind:checked={canInterruptInput} onchange={onBargeToggle} />
        <span>{s.bargeIn}</span>
      </label>
      <div class="lv-interrupt-actions">
        <button class="lv-shot-btn" class:active={$typeMode} title={$typeMode ? s.typeModeOn : s.typeMode} onclick={toggleTypeMode}>
          ⌨️ {$typeMode ? s.typeModeOn : s.typeMode}
        </button>
        <button class="lv-shot-btn" class:active={$aiAudioMuted} title={$aiAudioMuted ? s.aiUnmute : s.aiMute} onclick={toggleAiMute}>
          {$aiAudioMuted ? '🔕' : '🔊'} {$aiAudioMuted ? s.aiUnmute : s.aiMute}
        </button>
        <button class="lv-shot-btn" title={s.regionShot} onclick={captureRegionForCall}>
          🖼 {s.regionShot}
        </button>
        <button class="lv-shot-btn" title={s.latestShot} onclick={captureLatestScreen}>
          📸 {s.latestShot}
        </button>
        <button class="lv-interrupt-btn" title={s.interrupt} onclick={interruptAi} disabled={$phase !== 'speaking' && $phase !== 'draining'}>
          ✋ {s.interrupt}
        </button>
      </div>
    </div>
  {/if}

  {#if showSettings}
    <div class="lv-settings">
      <label class="lv-field">
        <span>
          {s.apiKey}
          {#if keyInput && keyInput.length > 8}
            <span class="lv-key-preview">···{keyInput.slice(-4)}</span>
          {/if}
        </span>
        <input type="password" bind:value={keyInput} placeholder="AIza..." />
        <a class="lv-key-link" href="https://aistudio.google.com/apikey" target="_blank" rel="noopener">
          Google AI Studio ↗
        </a>
      </label>
      <label class="lv-field">
        <span>{s.voice}</span>
        <select bind:value={voiceInput}>
          {#each LIVE_VOICES as [name, desc]}
            <option value={name}>{name} — {desc}</option>
          {/each}
        </select>
        <button class="lv-preview-btn" onclick={tryPreview}>🔊 {s.preview}</button>
        {#if previewStatus}<span class="lv-preview-status">{previewStatus}</span>{/if}
      </label>
      <label class="lv-field">
        <span>{s.model}</span>
        <select bind:value={modelInput}>
          {#each LIVE_MODELS as [id, label]}
            <option value={id}>{label}</option>
          {/each}
        </select>
      </label>
      <label class="lv-field">
        <span>{s.style}</span>
        <select bind:value={styleInput}>
          {#each STYLE_OPTIONS as [id, label]}
            <option value={id}>{label}</option>
          {/each}
        </select>
      </label>
      <button class="lv-save" onclick={saveSettings}>{s.save}</button>
    </div>
  {/if}

  {#if $errorMessage}
    <div class="lv-error">⚠️ {$errorMessage}</div>
  {/if}

  {#if $stagedSend}
    <div class="lv-send-card">
      <div class="lv-send-head">
        <span class="lv-send-to">📨 送給 <b>{$stagedSend.role}</b></span>
        <span class="lv-send-count">{$stagedSend.secondsLeft}s</span>
        <button class="lv-send-cancel" onclick={cancelStagedSend}>取消</button>
      </div>
      <div class="lv-send-body">{$stagedSend.message}</div>
      {#if $stagedSend.hasShot}<div class="lv-send-shot">🖼 附截圖</div>{/if}
    </div>
  {/if}

  <div class="lv-transcript" bind:this={transcriptContainer}>
    {#if transcriptEl.length === 0}
      <div class="lv-empty">{s.emptyHint}</div>
    {:else}
      {#each transcriptEl as entry}
        <div class="lv-line" data-role={entry.role}>
          <span class="lv-role">
            {entry.role === 'user' ? '🗣️' : entry.role === 'model' ? '✨' : '⚙️'}
          </span>
          <span class="lv-text">{entry.text}</span>
        </div>
      {/each}
    {/if}
  </div>
</div>

<style>
  .lv-panel {
    display: flex;
    flex-direction: column;
    flex: 1;
    min-height: 0;
    background: var(--bg-elev-1);
    border: 1px solid var(--border);
    border-radius: 8px;
    overflow: hidden;
    margin: 4px 6px;
  }
  .lv-panel[data-phase="listening"] { border-color: var(--accent, #60a5fa); }
  .lv-panel[data-phase="speaking"] { border-color: #f59e0b; }
  /* Relay card — shown while a message counts down to auto-send. */
  .lv-send-card {
    margin: 4px 8px 0;
    border: 1px solid var(--accent, #60a5fa);
    border-radius: 8px;
    background: color-mix(in srgb, var(--accent, #60a5fa) 12%, var(--bg-elev-1));
    padding: 6px 8px;
    flex-shrink: 0;
  }
  .lv-send-head {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 11px;
    color: var(--fg);
  }
  .lv-send-to { font-weight: 600; }
  .lv-send-to b { color: var(--accent, #60a5fa); }
  .lv-send-count {
    margin-left: auto;
    font-family: ui-monospace, SFMono-Regular, monospace;
    font-size: 11px;
    color: var(--accent, #60a5fa);
    min-width: 22px;
    text-align: right;
  }
  .lv-send-cancel {
    background: transparent;
    border: 1px solid var(--fg-muted, #6b7280);
    border-radius: 6px;
    padding: 2px 10px;
    font-size: 11px;
    color: var(--fg);
    cursor: pointer;
    transition: background .15s, border-color .15s;
  }
  .lv-send-cancel:hover { background: #ef444422; border-color: #ef4444; color: #ef4444; }
  .lv-send-body {
    margin-top: 4px;
    font-size: 12px;
    line-height: 1.4;
    color: var(--fg);
    word-break: break-word;
    white-space: pre-wrap;
    max-height: 96px;
    overflow-y: auto;
  }
  .lv-send-shot { margin-top: 3px; font-size: 10px; color: var(--fg-muted); }
  .lv-header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px 6px;
    padding: 6px 10px;
    border-bottom: 1px solid var(--border);
    background: var(--bg-elev-2);
    flex-shrink: 0;
  }
  .lv-title { display: none; }
  .lv-model-tag {
    font-size: 9px;
    font-family: ui-monospace, SFMono-Regular, monospace;
    color: var(--fg-muted);
    background: var(--bg-elev-1);
    border: 1px solid var(--border);
    border-radius: 3px;
    padding: 1px 4px;
  }
  .lv-phase {
    font-weight: 600;
    font-size: 12px;
    color: var(--fg);
    margin-left: 0;
    white-space: nowrap;
  }
  .lv-timer {
    font-size: 10px;
    font-family: ui-monospace, SFMono-Regular, monospace;
    color: var(--fg-muted);
    margin-left: 2px;
    white-space: nowrap;
  }
  .lv-actions { margin-left: auto; display: flex; gap: 3px; }
  .lv-btn {
    background: var(--bg-elev-2);
    border: 1px solid var(--border);
    border-radius: 5px;
    padding: 3px 6px;
    font-size: 12px;
    cursor: pointer;
    transition: background .15s;
  }
  .lv-btn:hover { background: color-mix(in srgb, var(--fg) 10%, var(--bg-elev-2)); }
  .lv-call.active { background: #ef4444; border-color: #ef4444; }
  .lv-model-row {
    padding: 2px 10px;
    background: var(--bg-elev-2);
    border-bottom: 1px solid var(--border);
  }
  .lv-interrupt-row {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 6px;
    padding: 6px 10px;
    border-bottom: 1px solid var(--border);
    background: var(--bg-elev-2);
  }
  .lv-barge-toggle {
    display: flex;
    align-items: center;
    gap: 4px;
    font-size: 11px;
    color: var(--fg-muted);
    cursor: pointer;
    white-space: nowrap;
    flex-shrink: 0;
  }
  .lv-barge-toggle input { cursor: pointer; }
  .lv-interrupt-actions { display: flex; flex-wrap: wrap; gap: 5px; align-items: center; justify-content: flex-end; }
  .lv-shot-btn {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    background: var(--bg-elev-1);
    border: 1px solid var(--border);
    border-radius: 7px;
    padding: 5px 9px;
    font-size: 11px;
    line-height: 1;
    color: var(--fg);
    white-space: nowrap;
    cursor: pointer;
    transition: background .15s, border-color .15s;
  }
  .lv-shot-btn:hover { background: color-mix(in srgb, var(--fg) 8%, var(--bg-elev-1)); border-color: var(--fg-muted); }
  .lv-shot-btn.active {
    background: var(--accent-soft, #60a5fa22);
    border-color: var(--accent, #60a5fa);
    color: var(--accent, #60a5fa);
  }
  .lv-interrupt-btn {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    background: transparent;
    border: 1px solid #f59e0b;
    border-radius: 7px;
    padding: 5px 10px;
    font-size: 11px;
    line-height: 1;
    color: #f59e0b;
    white-space: nowrap;
    cursor: pointer;
    transition: background .15s;
  }
  .lv-interrupt-btn:disabled { opacity: 0.3; cursor: not-allowed; border-color: var(--border); color: var(--fg-faint); }
  .lv-interrupt-btn:not(:disabled):hover { background: #f59e0b22; }
  .lv-mic-indicator {
    display: inline-flex;
    gap: 2px;
    align-items: center;
    height: 14px;
    margin-left: 4px;
  }
  .lv-mic-bar {
    width: 3px;
    height: 4px;
    background: var(--border);
    border-radius: 2px;
    transition: height .1s, background .1s;
  }
  .lv-mic-bar.active {
    background: #22c55e;
    height: 14px;
  }
  .lv-settings {
    padding: 8px 10px;
    display: flex;
    flex-direction: column;
    gap: 6px;
    border-bottom: 1px solid var(--border);
    background: var(--bg-elev-1);
  }
  .lv-field { display: flex; flex-direction: column; gap: 2px; font-size: 10px; color: var(--fg-muted); }
  .lv-key-link { align-self: flex-start; margin-top: 2px; font-size: 10px; color: var(--accent, #60a5fa); text-decoration: none; }
  .lv-key-link:hover { text-decoration: underline; }
  .lv-field input, .lv-field select {
    background: var(--bg-elev-2);
    border: 1px solid var(--border);
    border-radius: 4px;
    padding: 4px 6px;
    font-size: 11px;
    color: var(--fg);
  }
  .lv-preview-btn {
    align-self: flex-start;
    background: var(--accent-soft);
    border: 1px solid var(--accent);
    border-radius: 4px;
    padding: 3px 8px;
    font-size: 10px;
    cursor: pointer;
    margin-top: 2px;
  }
  .lv-preview-status { font-size: 10px; color: var(--fg-faint); margin-top: 2px; }
  .lv-save {
    align-self: flex-start;
    background: var(--accent-soft);
    border: 1px solid var(--accent);
    border-radius: 4px;
    padding: 4px 12px;
    font-size: 11px;
    cursor: pointer;
  }
  .lv-error {
    padding: 4px 10px;
    color: #ef4444;
    font-size: 10px;
    background: color-mix(in srgb, #ef4444 10%, transparent);
  }
  .lv-transcript {
    flex: 1;
    overflow-y: auto;
    padding: 6px 10px;
    display: flex;
    flex-direction: column;
    gap: 3px;
    min-height: 40px;
  }
  .lv-empty {
    color: var(--fg-faint);
    font-size: 10px;
    text-align: center;
    padding: 12px 4px;
  }
  .lv-line {
    display: flex;
    gap: 4px;
    font-size: 11px;
    line-height: 1.4;
    padding: 2px 6px;
    border-left: 3px solid transparent;
    border-radius: 0 3px 3px 0;
  }
  .lv-line[data-role="user"] {
    border-left-color: #22c55e;
  }
  .lv-line[data-role="user"] .lv-text {
    color: var(--fg);
    font-weight: 700;
    font-size: 12px;
  }
  .lv-line[data-role="model"] {
    border-left-color: var(--accent, #60a5fa);
  }
  .lv-line[data-role="model"] .lv-text {
    color: var(--accent, #60a5fa);
    font-weight: 400;
  }
  .lv-line[data-role="system"] {
    border-left-color: var(--fg-muted, #6b7280);
  }
  .lv-line[data-role="system"] .lv-text {
    color: var(--fg-muted);
    font-style: italic;
  }
  .lv-role { flex-shrink: 0; }
  .lv-text { word-break: break-word; }
  .lv-interrupt-badge {
    font-size: 10px;
    color: #f59e0b;
    background: #f59e0b22;
    border: 1px solid #f59e0b66;
    border-radius: 4px;
    padding: 1px 5px;
    margin-left: 4px;
  }
</style>
