<!--
  Chip — small pill for labels, counts, status. Variant drives colour;
  content is whatever the caller slots in (text, icon + text, a count).
  No interactive behaviour — wrap in a <button> at the call site if you
  need one. Keep this atom cheap so it can be used freely.
-->
<script lang="ts">
  type Variant = 'neutral' | 'info' | 'success' | 'warn' | 'danger';

  let {
    variant = 'neutral',
    title,
    children,
  }: {
    variant?: Variant;
    title?: string;
    children?: import('svelte').Snippet;
  } = $props();
</script>

<span class="chip chip-{variant}" {title}>
  {#if children}{@render children()}{/if}
</span>

<style>
  .chip {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    padding: 1px 7px;
    border-radius: 10px;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 10px;
    line-height: 1.5;
    white-space: nowrap;
  }
  .chip-neutral { background: var(--accent-soft); color: var(--fg); border: 1px solid var(--accent); }
  .chip-info    { background: var(--accent-soft); color: var(--accent); border: 1px solid var(--accent); }
  .chip-success { background: color-mix(in srgb, var(--success) 18%, transparent); color: var(--success); border: 1px solid var(--success); }
  .chip-warn    { background: color-mix(in srgb, var(--warning) 18%, transparent); color: var(--warning); border: 1px solid var(--warning); }
  .chip-danger  { background: color-mix(in srgb, var(--danger) 18%, transparent); color: var(--danger); border: 1px solid var(--danger); }
</style>
