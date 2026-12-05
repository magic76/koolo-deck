<script lang="ts">
  import { onMount, onDestroy } from 'svelte';

  type Msg = { role: 'user' | 'ai'; text: string; loading?: boolean; activity?: string };

  let messages: Msg[] = $state([]);
  let input = $state('');
  let loading = $state(false);
  let panelEl: HTMLDivElement | null = $state(null);
  let historyEl: HTMLDivElement | null = $state(null);

  type Resp = { ok: boolean; answer?: string; error?: string };
  type Api = {
    crewAiAskStream?(prompt: string, session: string): Promise<{ ok: boolean; error?: string }>;
    crewAiAsk?(p: string): Promise<Resp>;
    crewAiOnChunk?(cb: (s: string, session: string) => void): () => void;
    crewAiOnActivity?(cb: (activity: string, session: string) => void): () => void;
    crewAiOnDone?(cb: (session: string) => void): () => void;
    crewAiOnError?(cb: (e: string, session: string) => void): () => void;
  };

  let session = '';
  let cleanups: (() => void)[] = [];

  onMount(() => {
    const w = window as unknown as { crewDeckAPI?: Api };
    const api = w.crewDeckAPI;
    if (!api) return;
    if (api.crewAiOnChunk) cleanups.push(api.crewAiOnChunk((chunk, s) => {
      if (s !== session) return;
      const last = messages[messages.length - 1];
      if (last && last.role === 'ai' && last.loading) {
        last.text += chunk;
        messages = [...messages];
        scrollDown();
      }
    }));
    if (api.crewAiOnActivity) cleanups.push(api.crewAiOnActivity((activity, s) => {
      if (s !== session) return;
      const last = messages[messages.length - 1];
      if (last && last.role === 'ai' && last.loading) {
        last.activity = activity;
        messages = [...messages];
        scrollDown();
      }
    }));
    if (api.crewAiOnDone) cleanups.push(api.crewAiOnDone((s) => {
      if (s !== session) return;
      const last = messages[messages.length - 1];
      if (last && last.role === 'ai' && last.loading) {
        last.loading = false;
        last.activity = undefined;
        loading = false;
        messages = [...messages];
      }
    }));
    if (api.crewAiOnError) cleanups.push(api.crewAiOnError((err, s) => {
      if (s !== session) return;
      const last = messages[messages.length - 1];
      if (last && last.role === 'ai' && last.loading) {
        last.text = `Error: ${err}`;
        last.loading = false;
        last.activity = undefined;
        loading = false;
        messages = [...messages];
      }
    }));
  });

  onDestroy(() => { cleanups.forEach((c) => { try { c(); } catch {} }); });

  function scrollDown() {
    if (historyEl) historyEl.scrollTop = historyEl.scrollHeight;
  }

  function clearSession() {
    messages = [];
    input = '';
    session = '';
    loading = false;
  }

  async function ask() {
    const q = input.trim();
    if (!q || loading) return;
    const w = window as unknown as { crewDeckAPI?: Api };
    const api = w.crewDeckAPI;
    if (!api) return;
    input = '';
    // Build multi-turn prompt: carry prior Q&A so follow-ups have context.
    let prompt = q;
    if (messages.length > 0) {
      const prior = messages
        .filter((m) => m.text.trim())
        .map((m) => `${m.role === 'user' ? 'User' : 'Crew AI'}: ${m.text}`)
        .join('\n\n');
      prompt = `Prior conversation:\n${prior}\n\nLatest question:\n${q}`;
    }
    messages = [...messages, { role: 'user', text: q }, { role: 'ai', text: '', loading: true, activity: 'thinking…' }];
    loading = true;
    setTimeout(scrollDown, 0);
    session = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    if (api.crewAiAskStream) {
      const r = await api.crewAiAskStream(prompt, session);
      if (!r.ok) {
        const last = messages[messages.length - 1];
        if (last && last.role === 'ai' && last.loading) {
          last.text = `Error: ${r.error || 'failed to start'}`;
          last.loading = false;
          last.activity = undefined;
          loading = false;
          messages = [...messages];
        }
      }
    } else if (api.crewAiAsk) {
      const r = await api.crewAiAsk(prompt);
      const last = messages[messages.length - 1];
      if (last && last.role === 'ai' && last.loading) {
        last.text = r.ok && r.answer ? r.answer : `Error: ${r.error || 'no answer'}`;
        last.loading = false;
        last.activity = undefined;
        loading = false;
        messages = [...messages];
      }
    }
    setTimeout(scrollDown, 0);
  }

  export function openPanel() {
    panelEl?.classList.add('open');
    setTimeout(() => { panelEl?.querySelector('input')?.focus(); scrollDown(); }, 50);
  }
  export function closePanel() { panelEl?.classList.remove('open'); }

  function onKeydown(e: KeyboardEvent) {
    if (e.key === 'Enter') ask();
    if (e.key === 'Escape') { input = ''; closePanel(); }
  }
</script>

<div class="crew-ai-panel" bind:this={panelEl}>
  <div class="crew-ai-header">
    <span class="crew-ai-title">Crew Deck AI <span class="crew-ai-model">(Claude CLI · default model)</span></span>
    <div class="crew-ai-header-actions">
      <button type="button" class="crew-ai-clear" title="Clear conversation" onclick={clearSession}>⌫</button>
      <button type="button" onclick={closePanel}>×</button>
    </div>
  </div>
  <div class="crew-ai-history" bind:this={historyEl}>
    {#if messages.length === 0}
      <div class="crew-ai-empty">Ask: "how does X work" / "what did v0.8.71 change" / "where is Y"</div>
    {/if}
    {#each messages as m}
      <div class="crew-ai-msg crew-ai-{m.role}">
        <span class="crew-ai-role">{m.role === 'user' ? 'You' : 'Crew AI'}</span>
        {#if m.loading && m.activity && !m.text}
          <span class="crew-ai-activity">{m.activity}</span>
        {/if}
        {#if m.text}
          <pre class="crew-ai-text">{m.text}{#if m.loading}<span class="crew-ai-cursor">▌</span>{/if}</pre>
        {/if}
      </div>
    {/each}
  </div>
  <div class="crew-ai-input-row">
    <input
      type="text"
      placeholder={loading ? 'waiting…' : '問或追問…'}
      bind:value={input}
      disabled={loading}
      onkeydown={onKeydown}
    />
  </div>
</div>

<style>
  .crew-ai-panel {
    display: none;
    position: absolute;
    top: 36px;
    right: 8px;
    width: min(520px, 60vw);
    z-index: 750;
    background: var(--panel-bg, var(--bg-elev-2));
    border: 1px solid var(--border-strong);
    border-radius: 8px;
    box-shadow: 0 12px 32px rgba(0,0,0,0.5);
    max-height: 45vh;
    flex-direction: column;
    overflow: hidden;
  }
  .crew-ai-panel.open { display: flex; }

  .crew-ai-header {
    display: flex; align-items: center; justify-content: space-between;
    padding: 6px 12px;
    border-bottom: 1px solid var(--border);
  }
  .crew-ai-title { font-size: 12px; font-weight: 600; color: var(--accent); }
  .crew-ai-model { font-weight: 400; font-size: 10px; color: var(--fg-muted); }
  .crew-ai-header-actions { display: flex; gap: 4px; align-items: center; }
  .crew-ai-header button {
    background: none; border: none; color: var(--fg-faint);
    cursor: pointer; font-size: 13px; line-height: 1; padding: 2px 6px;
  }
  .crew-ai-clear { font-size: 12px; }
  .crew-ai-header button:hover { color: var(--danger); }

  .crew-ai-history {
    flex: 1; overflow-y: auto; padding: 10px 14px;
    font-size: 12px; line-height: 1.45;
  }
  .crew-ai-empty { color: var(--fg-faint); font-style: italic; padding: 16px 0; text-align: center; }
  .crew-ai-msg { margin-bottom: 12px; }
  .crew-ai-role { font-size: 10px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.05em; color: var(--fg-muted); display: block; margin-bottom: 3px; }
  .crew-ai-user .crew-ai-role { color: var(--accent); }
  .crew-ai-ai .crew-ai-role { color: var(--fg); }
  .crew-ai-activity {
    display: inline-block;
    color: var(--fg-muted);
    font-size: 11px;
    font-style: italic;
    padding: 2px 0;
    animation: pulse-fade 1.5s ease-in-out infinite;
  }
  @keyframes pulse-fade { 0%,100% { opacity: 0.6; } 50% { opacity: 1; } }
  .crew-ai-text {
    margin: 0;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 11px; line-height: 1.45;
    white-space: pre-wrap; word-break: break-word;
    color: var(--fg);
  }
  .crew-ai-cursor { animation: blink 1s step-end infinite; color: var(--accent); }
  @keyframes blink { 50% { opacity: 0; } }

  .crew-ai-input-row { padding: 8px 12px; border-top: 1px solid var(--border); }
  .crew-ai-input-row input {
    width: 100%; box-sizing: border-box;
    padding: 6px 10px;
    background: var(--bg-elev-1);
    border: 1px solid var(--border);
    border-radius: 5px;
    color: var(--fg);
    font-size: 12px;
  }
  .crew-ai-input-row input:focus { outline: none; border-color: var(--accent); }
  .crew-ai-input-row input:disabled { opacity: 0.5; }
</style>
