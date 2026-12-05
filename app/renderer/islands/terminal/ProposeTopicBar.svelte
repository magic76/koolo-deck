<script lang="ts">
  import { tick } from 'svelte';
  import {
     proposeBarOpen, proposeBarQuery,
    submitProposeTopic, closeProposeBar,
  } from './store';
  import { strings } from '../../i18n/strings';

  let inputEl: HTMLInputElement | undefined = $state();

  $effect(() => {
    if ($proposeBarOpen) {
      void tick().then(() => inputEl?.focus());
    }
  });

  function onKeydown(e: KeyboardEvent): void {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      e.stopPropagation();
      submitProposeTopic();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      void closeProposeBar();
    }
  }
</script>

{#if $proposeBarOpen}
  <div class="propose-bar">
    <input
      type="text"
      placeholder={$strings.proposeTopic.placeholder}
      spellcheck="false"
      bind:this={inputEl}
      bind:value={$proposeBarQuery}
      onkeydown={onKeydown}
    />
    <button type="button" class="action primary" onclick={submitProposeTopic}>{$strings.proposeTopic.submit}</button>
    <button type="button" class="action close" onclick={() => closeProposeBar()}>×</button>
  </div>
{/if}

<style>
  .propose-bar {
    position: absolute;
    bottom: 8px;
    right: 12px;
    z-index: 50;
    display: flex;
    align-items: center;
    gap: 6px;
    width: 420px;
    max-width: calc(100% - 24px);
    background: var(--bg-elev-1);
    border: 1px solid rgba(74, 144, 226, 0.25);
    border-radius: 6px;
    padding: 6px 10px;
    box-shadow: 0 2px 10px rgba(0, 0, 0, 0.3);
    font-family: inherit;
  }
  input {
    flex: 1;
    min-width: 100px;
    background: var(--bg);
    border: 1px solid rgba(74, 144, 226, 0.3);
    border-radius: 4px;
    padding: 4px 8px;
    color: var(--fg);
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 12px;
    outline: none;
  }
  input:focus {
    border-color: var(--accent);
    box-shadow: 0 0 0 2px rgba(74, 144, 226, 0.2);
  }
  .action {
    background: transparent;
    border: 1px solid var(--border);
    color: var(--fg-muted);
    padding: 3px 10px;
    border-radius: 4px;
    font-size: 11px;
    cursor: pointer;
    transition: all 0.15s;
    white-space: nowrap;
  }
  .action:hover {
    background: color-mix(in srgb, var(--fg) 6%, transparent);
    color: var(--fg);
  }
  .action.primary {
    color: var(--accent);
    border-color: color-mix(in srgb, var(--accent) 40%, transparent);
  }
  .action.close:hover { color: var(--danger); }
</style>
