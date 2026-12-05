<!--
  My Pages — main-view component. Renders either a shell output pane
  (live ANSI-rendered) or an iframe, based on the current page's type.
  Presence/visibility of `#user-page-view` itself stays imperative
  (toggled by openPage/closePage in store.ts) until stores/ui.ts lands
  in s10; this component is what's INSIDE that container.
-->
<script lang="ts">
  import { tick } from 'svelte';
  import { currentPage, rawBuffer, exitBanner, closePage, runShell } from './store';
  import { ansiToHtml } from '../../lib/ansi';
  import { t, strings } from '../../i18n/strings';

  const s = $derived($strings);

  let outputEl: HTMLPreElement | undefined = $state();

  // Derived HTML for shell output — re-renders on every buffer change
  // because ANSI escape sequences can straddle chunk boundaries, so
  // incremental text-node appends would corrupt the parser state.
  const outputHtml = $derived(ansiToHtml($rawBuffer));

  // Auto-scroll to bottom after each render. tick() ensures the DOM has
  // the new innerHTML in place before we read scrollHeight.
  $effect(() => {
    // Read `outputHtml` so the effect re-runs when buffer changes.
    // Using `void` to silence the "unused expression" lint.
    void outputHtml;
    if (!outputEl) return;
    void tick().then(() => {
      if (outputEl) outputEl.scrollTop = outputEl.scrollHeight;
    });
  });

  function onRerun(): void {
    if ($currentPage) void runShell($currentPage.id, true);
  }
</script>

{#if $currentPage}
  <div class="header">
    <button class="back" onclick={closePage} aria-label={s.myPages.back}>&larr;</button>
    <span class="title">{$currentPage.name}</span>
    {#if $currentPage.type === 'shell' || $currentPage.type === 'exec'}
      <button class="rerun" onclick={onRerun} title={s.myPages.killAndRerun}>↻ Rerun</button>
    {/if}
  </div>
  <div class="body">
    {#if $currentPage.type === 'shell' || $currentPage.type === 'exec'}
      <div class="shell-wrap">
        <pre class="output" bind:this={outputEl}>{@html outputHtml}</pre>
        {#if $exitBanner}
          <div class="exit-banner">{$exitBanner}</div>
        {/if}
      </div>
    {:else}
      <iframe
        class="frame"
        title={$currentPage.name}
        src={$currentPage.type === 'iframe' ? ($currentPage.url || '') : `file://${$currentPage.file}`}
        sandbox="allow-scripts allow-same-origin allow-forms allow-modals"
        referrerpolicy="no-referrer"
      ></iframe>
    {/if}
  </div>
{/if}

<style>
  .header {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 10px 14px;
    border-bottom: 1px solid var(--border);
    background: var(--bg);
  }
  .back, .rerun {
    background: transparent;
    border: 1px solid var(--border);
    color: var(--fg);
    padding: 4px 10px;
    border-radius: 4px;
    cursor: pointer;
    font-size: 12px;
    font-family: inherit;
  }
  .back:hover, .rerun:hover {
    background: var(--bg-elev-2);
    color: var(--fg);
  }
  .title {
    flex: 1;
    font-weight: 500;
    color: var(--fg);
  }
  .body {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
  }
  .shell-wrap {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    background: var(--bg);
  }
  .output {
    flex: 1;
    margin: 0;
    padding: 12px 16px;
    overflow-y: auto;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 12px;
    line-height: 1.4;
    color: var(--fg);
    white-space: pre-wrap;
    word-break: break-word;
  }
  .output :global(a) {
    color: var(--accent);
    text-decoration: underline;
  }
  .output :global(a:hover) { color: var(--accent); }
  .exit-banner {
    padding: 6px 16px;
    background: var(--bg-elev-2);
    color: var(--warning);
    font-size: 11px;
    border-top: 1px solid var(--border);
  }
  .frame {
    flex: 1;
    width: 100%;
    border: none;
    background: var(--fg);
  }
</style>
