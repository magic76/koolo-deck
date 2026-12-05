<!--
  Dev-only smoke mount. Proves the vite+svelte pipeline renders end-to-
  end (runes, scoped styles, props). Only appears when the window
  location hash is #svelte-smoke — zero impact on normal app runs.
  Remove once s4 Workflows replaces it with a real island.
-->
<script lang="ts">
  let { version = 'svelte-5' }: { version?: string } = $props();
  let count = $state(0);
  const doubled = $derived(count * 2);
</script>

<div class="smoke">
  <strong>Svelte pipeline OK</strong>
  <span class="version">{version}</span>
  <button onclick={() => count++}>count: {count}</button>
  <span class="doubled">×2 = {doubled}</span>
</div>

<style>
  .smoke {
    position: fixed;
    bottom: 8px;
    right: 8px;
    z-index: 9999;
    background: color-mix(in srgb, var(--success) 18%, transparent);
    color: var(--success);
    border: 1px solid var(--border);
    border-radius: 4px;
    padding: 4px 8px;
    font: 11px ui-monospace, SFMono-Regular, Menlo, monospace;
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .version { opacity: 0.7; }
  button {
    background: color-mix(in srgb, var(--success) 18%, transparent);
    color: var(--fg);
    border: none;
    border-radius: 3px;
    padding: 1px 6px;
    font: inherit;
    cursor: pointer;
  }
  .doubled { color: var(--fg); }
</style>
