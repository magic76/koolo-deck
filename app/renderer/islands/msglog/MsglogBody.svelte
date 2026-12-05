<!--
  Body of a single msglog entry — markdown render + collapse logic +
  spill-path expander. Split out of MsglogRow because the collapse
  concern is cohesive and isolates the one piece of imperative DOM
  reach-in (scrollHeight measurement for the height-based collapse).

  Parent handles the optional recipient chip (rendered on its own row
  above this component) so Body stays purely about content + collapse.
-->
<script lang="ts">
  import { tick } from 'svelte';
  import { renderMarkdown, sanitizeContent } from '../../lib/markdown';
  import { getApi } from './store';
  import { effectiveLocale } from '../../i18n/locale';
  import { t, strings } from '../../i18n/strings';

  const s = $derived($strings);
  void $effectiveLocale;

  let {
    content,
    rawContent,
  }: { content: string; rawContent?: string } = $props();

  // Chat mode forces full expansion — char + height collapse paths
  // are bypassed so messages render in full from the start. Tracked
  // via MutationObserver since body.classList toggles are imperative.
  let chatMode = $state(document.body.classList.contains('chat-mode'));
  $effect(() => {
    const obs = new MutationObserver(() => {
      chatMode = document.body.classList.contains('chat-mode');
    });
    obs.observe(document.body, { attributes: true, attributeFilter: ['class'] });
    return () => obs.disconnect();
  });

  // pty-server flattens send_message content (newlines → spaces) before
  // logging — fine for terminal-mode compact rows, but in chat mode
  // markdown structure (lists, code blocks, headings) gets crushed into
  // one squashed paragraph. Use the preserved-newlines rawContent when
  // we have it AND we're in card-style chat mode.
  const effectiveContent = $derived(
    chatMode && rawContent ? rawContent : content,
  );
  const sanitized = $derived(sanitizeContent(effectiveContent));
  const html = $derived(renderMarkdown(sanitized.clean));

  // Char-threshold collapse — long single-paragraph payloads (handoff
  // bodies, pasted context dumps) render in 2–3 lines so the height
  // measurement below misses them. 200 char cutoff, 80 char preview.
  const CHAR_COLLAPSE_THRESHOLD = 200;
  const CHAR_COLLAPSE_PREVIEW = 80;
  const isLong = $derived(!chatMode && sanitized.clean.length > CHAR_COLLAPSE_THRESHOLD);
  const previewText = $derived(
    isLong ? sanitized.clean.slice(0, CHAR_COLLAPSE_PREVIEW).replace(/\s+$/, '') + '… ' : '',
  );
  let charOpen = $state(false);

  // Height-threshold collapse — for content that's long in lines but
  // not char count (bulleted lists, code blocks). Measured via
  // scrollHeight after mount + any html change. Skipped when the char
  // path already collapsed, to avoid double-collapse.
  const COLLAPSE_LINE_LIMIT = 6;
  const LINE_HEIGHT_PX = 18;
  const maxHeight = COLLAPSE_LINE_LIMIT * LINE_HEIGHT_PX + 8;
  let bodyEl: HTMLDivElement | undefined = $state();
  let needsHeightCollapse = $state(false);
  let heightOpen = $state(false);

  $effect(() => {
    void html; void charOpen; void chatMode;
    if (isLong || chatMode) { needsHeightCollapse = false; return; }
    void tick().then(() => {
      if (!bodyEl) return;
      requestAnimationFrame(() => {
        if (!bodyEl) return;
        needsHeightCollapse = bodyEl.scrollHeight > maxHeight;
      });
    });
  });

  // Delegated click handler for code-copy buttons inside the {@html}
  // output. Svelte can't attach listeners inside raw HTML, so we listen
  // at the body root and dispatch by class.
  async function onBodyClick(e: MouseEvent): Promise<void> {
    const target = e.target as HTMLElement | null;
    const copyBtn = target?.closest<HTMLButtonElement>('.msglog-code-copy');
    if (!copyBtn) return;
    e.stopPropagation();
    try {
      const raw = decodeURIComponent(copyBtn.dataset.copy || '');
      await navigator.clipboard.writeText(raw);
      const prev = copyBtn.textContent;
      copyBtn.textContent = '✓';
      setTimeout(() => { copyBtn.textContent = prev ?? '⧉'; }, 1200);
    } catch { /* clipboard denied */ }
  }

  // Spill expander — fetch the full .md file from the main process and
  // swap it in. One-shot; no re-collapse once expanded.
  let spillLoading = $state(false);
  let spillError = $state<string | null>(null);
  let spillFullHtml = $state<string | null>(null);
  async function expandSpill(): Promise<void> {
    if (!sanitized.spillPath) return;
    spillLoading = true;
    spillError = null;
    try {
      const api = getApi();
      const r = await api?.msglogReadSpill({ path: sanitized.spillPath });
      if (r?.content) spillFullHtml = renderMarkdown(r.content);
      else spillError = r?.error || 'read failed';
    } catch (err) {
      spillError = (err as Error).message;
    } finally {
      spillLoading = false;
    }
  }
</script>

{#if spillFullHtml}
  <div class="msglog-spill-full" onclick={onBodyClick} role="presentation">
    {@html spillFullHtml}
  </div>
{:else}
  <div
    class="msglog-body"
    class:collapsed={needsHeightCollapse && !heightOpen}
    style={needsHeightCollapse && !heightOpen ? `max-height: ${maxHeight}px;` : ''}
    bind:this={bodyEl}
    onclick={onBodyClick}
    role="presentation"
  >
    {#if isLong && !charOpen}
      <p class="msglog-p">{previewText}</p>
    {:else}
      {@html html}
    {/if}
  </div>
  {#if isLong}
    <button type="button" class="msglog-expand msglog-expand-char" onclick={() => (charOpen = !charOpen)}>
      {charOpen ? s.msglog.collapse : s.msglog.expand}
    </button>
  {:else if needsHeightCollapse}
    <button type="button" class="msglog-expand" onclick={() => (heightOpen = !heightOpen)}>
      {heightOpen ? s.msglog.collapse : s.msglog.expand}
    </button>
  {/if}
{/if}

{#if sanitized.spillPath && !spillFullHtml}
  <button
    type="button"
    class="msglog-spill-btn"
    title={sanitized.spillPath}
    disabled={spillLoading}
    onclick={expandSpill}
  >
    {#if spillLoading}…{:else if spillError}Error: {spillError}{:else}{s.msglog.openFullContent}{/if}
  </button>
{/if}

<style>
  .msglog-body {
    font-size: 11px;
    line-height: 1.5;
    color: var(--fg);
    /* pre-wrap + overflow-wrap:anywhere so:
       (1) source whitespace is preserved (Chrome won't synthesize spaces
           into text/plain at wrap boundaries),
       (2) long URLs / paths break at any character instead of overflowing.
       Pairs with the .msglog-ic padding removal below: the wrap-boundary
       serializer quirk that caused stray spaces in copied output is
       triggered by inline-element padding, so killing both at once. */
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    overflow: hidden;
    position: relative;
  }
  .msglog-body.collapsed {
    mask-image: linear-gradient(to bottom, #000 70%, transparent);
    -webkit-mask-image: linear-gradient(to bottom, #000 70%, transparent);
  }
  .msglog-body :global(.msglog-p) { margin: 0 0 4px; }
  .msglog-body :global(.msglog-p:last-child) { margin-bottom: 0; }
  .msglog-body :global(.msglog-ic) {
    background: color-mix(in srgb, var(--fg) 6%, transparent);
    padding: 1px 4px;
    border-radius: 2px;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 10px;
    color: #f0a848;
  }
  .msglog-body :global(.msglog-code) {
    background: var(--bg);
    border: 1px solid var(--bg-elev-2);
    border-radius: 4px;
    padding: 8px 10px;
    margin: 4px 0;
    position: relative;
    overflow-x: auto;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 11px;
    line-height: 1.45;
  }
  .msglog-body :global(.msglog-code-copy) {
    position: absolute;
    top: 4px;
    right: 4px;
    background: var(--bg-elev-2);
    color: var(--accent);
    border: 1px solid var(--border);
    border-radius: 3px;
    padding: 1px 6px;
    font-size: 11px;
    cursor: pointer;
    opacity: 0.7;
  }
  .msglog-body :global(.msglog-code-copy:hover) { opacity: 1; }
  .msglog-body :global(.msglog-list-ul),
  .msglog-body :global(.msglog-list-ol) {
    margin: 4px 0;
    padding-left: 20px;
  }
  .msglog-expand {
    background: transparent;
    border: 1px solid var(--border);
    color: var(--accent);
    padding: 1px 8px;
    border-radius: 10px;
    font-size: 10px;
    cursor: pointer;
    margin-top: 4px;
  }
  .msglog-expand:hover { background: var(--accent-soft); }
  .msglog-spill-btn {
    margin-top: 6px;
    background: var(--accent-soft);
    border: 1px solid var(--border);
    color: var(--accent);
    padding: 3px 10px;
    border-radius: 3px;
    font-size: 11px;
    cursor: pointer;
  }
  .msglog-spill-btn:hover:not(:disabled) {
    background: var(--accent-soft);
    color: var(--fg);
  }
  .msglog-spill-btn:disabled { opacity: 0.5; cursor: default; }
  .msglog-spill-full {
    font-size: 12px;
    line-height: 1.5;
    color: var(--fg);
  }
</style>
