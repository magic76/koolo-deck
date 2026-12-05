<!--
  Find-in-scrollback overlay. Cmd+F in a terminal opens it; input
  drives the active terminal's xterm SearchAddon via runFindBarSearch.
  Component mounts once at a fixed mount point (`#term-find-bar-mount`
  in sidepanel.html); `openFindBar` in the store re-parents the mount
  div to the active terminal's host div so the overlay floats inside
  the terminal rather than at the panel root — matches the vanilla
  behaviour byte-for-byte.

  First terminal-island leaf migrated (s10-prep). The heavy parts of
  terminal.ts still wait for s9 plans to finish before their cutover.
-->
<script lang="ts">
  import { tick } from 'svelte';
  import {
    findBarOpen, findBarQuery, findBarStatus, findBarStatusNoMatch,
    runFindBarSearch, closeFindBar,
  } from './store';

  let inputEl: HTMLInputElement | undefined = $state();

  let caseSensitive = $state(false);
  let wholeWord = $state(false);
  let regex = $state(false);

  // When the bar opens, focus + select the existing query so repeated
  // Cmd+F works like Chrome's (reopen → type to replace).
  $effect(() => {
    if ($findBarOpen) {
      void tick().then(() => inputEl?.select());
    }
  });

  function onInput(): void {
    // Live search: every keystroke re-runs findNext so the first match
    // highlights without requiring Enter. Matches vanilla feel.
    void runFindBarSearch('next');
  }

  function onKeydown(e: KeyboardEvent): void {
    if (e.key === 'Enter') {
      e.preventDefault();
      void runFindBarSearch(e.shiftKey ? 'prev' : 'next');
    } else if (e.key === 'Escape') {
      e.preventDefault();
      void closeFindBar();
    }
  }
</script>

{#if $findBarOpen}
  <div class="find-bar">
    <svg class="find-icon" viewBox="0 0 16 16" fill="none">
      <circle cx="7" cy="7" r="5" stroke="currentColor" stroke-width="1.5"/>
      <path d="M11 11l3 3" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/>
    </svg>
    <input
      type="text"
      placeholder="Find in terminal…"
      spellcheck="false"
      bind:this={inputEl}
      bind:value={$findBarQuery}
      oninput={onInput}
      onkeydown={onKeydown}
    />
    <span class="match-count" class:no-match={$findBarStatusNoMatch}>{$findBarStatus}</span>
    <button type="button" class="toggle" class:active={caseSensitive} title="Case sensitive" onclick={() => (caseSensitive = !caseSensitive)}>Aa</button>
    <button type="button" class="toggle" class:active={wholeWord} title="Whole word" onclick={() => (wholeWord = !wholeWord)}>W</button>
    <button type="button" class="toggle" class:active={regex} title="Regex" onclick={() => (regex = !regex)}>.*</button>
    <button type="button" class="action" title="Previous (Shift+Enter)" onclick={() => runFindBarSearch('prev')}>↑<span class="kbd">⇧⏎</span></button>
    <button type="button" class="action" title="Next (Enter)" onclick={() => runFindBarSearch('next')}>↓<span class="kbd">⏎</span></button>
    <button type="button" class="action close" title="Close (Escape)" onclick={() => closeFindBar()}>Close<span class="kbd">esc</span></button>
  </div>
{/if}

<style>
  .find-bar {
    position: absolute;
    top: 4px;
    right: 12px;
    z-index: 50;
    display: flex;
    align-items: center;
    gap: 8px;
    width: 480px;
    max-width: calc(100% - 24px);
    background: var(--bg-elev-1);
    border: 1px solid rgba(74, 144, 226, 0.25);
    border-radius: 6px;
    padding: 6px 14px;
    box-shadow: 0 2px 10px rgba(0, 0, 0, 0.3);
    font-family: inherit;
  }
  .find-icon {
    width: 14px;
    height: 14px;
    color: var(--accent);
    flex-shrink: 0;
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
  .match-count {
    font-size: 10px;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    color: var(--fg-muted);
    padding: 0 6px;
    background: color-mix(in srgb, var(--fg) 6%, transparent);
    border-radius: 3px;
    white-space: nowrap;
  }
  .match-count:empty { display: none; }
  .match-count.no-match { color: var(--danger); }
  .toggle, .action {
    background: transparent;
    border: 1px solid var(--border);
    color: var(--fg-muted);
    padding: 3px 8px;
    border-radius: 4px;
    font-size: 11px;
    cursor: pointer;
    transition: all 0.15s;
    display: inline-flex;
    align-items: center;
    white-space: nowrap;
  }
  .toggle:hover, .action:hover {
    background: color-mix(in srgb, var(--fg) 6%, transparent);
    color: var(--fg);
  }
  .toggle.active {
    background: rgba(74, 144, 226, 0.15);
    border-color: rgba(74, 144, 226, 0.4);
    color: var(--accent);
  }
  .kbd {
    font-size: 9px;
    background: color-mix(in srgb, var(--fg) 8%, transparent);
    padding: 1px 3px;
    border-radius: 2px;
    margin-left: 4px;
  }
  .action.close:hover { color: var(--danger); }
</style>
