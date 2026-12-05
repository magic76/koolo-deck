<!--
  Left-rail workflow list. Pure presentation — reads `workflows` +
  `currentId` from the island store, emits row clicks back to the root
  via the `onSelect` callback prop.
-->
<script lang="ts">
  import { workflows, currentId } from './store';
  import { effectiveLocale } from '../../i18n/locale';
  import { t, strings } from '../../i18n/strings';

  const s = $derived($strings);
  void $effectiveLocale;

  let { onSelect }: { onSelect: (id: string) => void } = $props();
</script>

<div class="list">
  {#if $workflows.length === 0}
    <div class="empty">{s.workflows.listEmptyState}</div>
  {:else}
    {#each $workflows as w (w.id)}
      <button
        type="button"
        class="item"
        class:active={$currentId === w.id}
        onclick={() => onSelect(w.id)}
      >
        <span class="name">{w.name}</span>
        <span class="id">{w.id}.md</span>
      </button>
    {/each}
  {/if}
</div>

<style>
  .list {
    flex: 1;
    min-height: 80px;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .empty {
    padding: 12px 8px;
    color: var(--fg-muted);
    font-size: 11px;
    text-align: center;
  }
  .item {
    display: flex;
    flex-direction: column;
    gap: 1px;
    background: transparent;
    border: none;
    color: var(--fg);
    text-align: left;
    padding: 6px 8px;
    border-radius: 3px;
    cursor: pointer;
    font-family: inherit;
  }
  .item:hover { background: var(--bg-elev-1); }
  .item.active {
    background: var(--accent-soft);
    color: var(--fg);
  }
  .name {
    font-size: 12px;
    font-weight: 500;
  }
  .id {
    font-size: 10px;
    color: var(--fg-muted);
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  }
  .item.active .id { color: var(--accent); }
</style>
