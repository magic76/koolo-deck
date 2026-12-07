<!--
  Cmd+K command palette — quick fuzzy-jump to a terminal by role / label /
  cwd / tag substring. Port of cmdk.ts (pre-s11).

  Opens via togglePalette() in the store (global Cmd+K in sidepanel.ts
  calls it). Keyboard:
    ↑ / ↓ — move selection (clamped)
    Enter — pick current, switch, close
    Esc — close without switching
    Click backdrop — close
    mouseenter on an item — update selection (matches vanilla)

  Auto-focus the input on open + auto-scroll the selected item into
  view so the selection stays visible when the user arrows past the
  fold.
-->
<script lang="ts">
  import { tick } from 'svelte';
  import {
    paletteOpen, paletteQuery, selectedIdx, matches,
    closePalette, pickMatch, avatarFor, tagFor,
    sendMode, sendBody,
  } from './store';

  let inputEl: HTMLInputElement | undefined = $state();
  let listEl: HTMLDivElement | undefined = $state();

  // Re-focus + reset-scroll when the palette opens. The store clears
  // query / idx on open, so by the time this effect runs the input is
  // empty and the list is at top.
  $effect(() => {
    if ($paletteOpen) {
      void tick().then(() => {
        inputEl?.focus();
        if (listEl) listEl.scrollTop = 0;
      });
    }
  });

  // Keep the selected item in view as the user arrows. Runs whenever
  // selectedIdx or matches changes while open.
  $effect(() => {
    void $selectedIdx;
    void $matches;
    if (!$paletteOpen) return;
    void tick().then(() => {
      const el = listEl?.querySelector<HTMLElement>(
        `.cmdk-item[data-idx="${$selectedIdx}"]`,
      );
      el?.scrollIntoView({ block: 'nearest' });
    });
  });

  // Clamp the selection if the list shrinks (e.g. user types and the
  // previously-selected index no longer exists).
  $effect(() => {
    const len = $matches.length;
    if ($selectedIdx >= len) selectedIdx.set(Math.max(0, len - 1));
  });

  function onKeyDown(e: KeyboardEvent): void {
    if (e.key === 'Escape') { e.preventDefault(); closePalette(); return; }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      selectedIdx.update((i) => Math.min(i + 1, $matches.length - 1));
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault();
      selectedIdx.update((i) => Math.max(0, i - 1));
      return;
    }
    if (e.key === 'Enter') { e.preventDefault(); pickMatch($selectedIdx); return; }
  }

  function onBackdropClick(e: MouseEvent): void {
    // Only close when the click is directly on the backdrop, not inside
    // the box. Matches vanilla's `e.target === palette` guard.
    if (e.target === e.currentTarget) closePalette();
  }

  function portal(node: HTMLElement) {
    document.body.appendChild(node);
    return {
      destroy() {
        if (node.parentElement === document.body) node.remove();
      },
    };
  }

  function onItemClick(i: number): void { pickMatch(i); }

  // Vanilla: mouseenter updated selectedIdx + re-rendered. In Svelte
  // the effect above auto-scrolls when selection changes, so we only
  // need to set the index here.
  function onItemMouseEnter(i: number): void { selectedIdx.set(i); }
</script>

{#if $paletteOpen}
  <div
    class="cmdk-palette modal-root"
    use:portal
    onclick={onBackdropClick}
    role="presentation"
  >
    <div class="cmdk-box">
      <input
        bind:this={inputEl}
        bind:value={$paletteQuery}
        type="text"
        class="cmdk-input"
        placeholder={$sendMode ? 'to <role> <message>…' : 'Jump to terminal… (type "to" to send)'}
        spellcheck="false"
        onkeydown={onKeyDown}
      />
      <div class="cmdk-list" bind:this={listEl} role="listbox">
        {#if $matches.length === 0}
          <div class="cmdk-empty">No terminals match</div>
        {:else}
          {#each $matches as t, i (t.id)}
            <!-- svelte-ignore a11y_click_events_have_key_events
                 Palette is keyboard-driven entirely through the input
                 (↑/↓/Enter/Esc) — items are mouse-only selection. -->
            <div
              class="cmdk-item"
              class:selected={i === $selectedIdx}
              data-idx={i}
              role="option"
              aria-selected={i === $selectedIdx}
              tabindex="-1"
              onclick={() => onItemClick(i)}
              onmouseenter={() => onItemMouseEnter(i)}
            >
              <span class="cmdk-avatar">{avatarFor(t)}</span>
              <span>{t.role || t.label || 'shell'}</span>
              <span class="cmdk-role">{tagFor(t)}</span>
            </div>
          {/each}
        {/if}
      </div>
      {#if $sendMode}
        <div class="cmdk-hint">
          {#if $sendBody}
            ↵ Send to selected role
          {:else}
            Type a message after the role name
          {/if}
        </div>
      {/if}
    </div>
  </div>
{/if}

<style>
  .cmdk-palette {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.5);
    display: flex;
    align-items: flex-start;
    justify-content: center;
    padding-top: 15vh;
    z-index: 99999;
  }
  .cmdk-box {
    width: 480px;
    max-width: 90vw;
    max-height: 60vh;
    display: flex;
    flex-direction: column;
    background: var(--bg-elev-1);
    border: 1px solid var(--border);
    border-radius: 8px;
    overflow: hidden;
    box-shadow: 0 10px 40px rgba(0, 0, 0, 0.5);
  }
  .cmdk-input {
    background: transparent;
    border: none;
    border-bottom: 1px solid var(--border);
    color: var(--fg);
    padding: 12px 16px;
    font-size: 14px;
    outline: none;
    font-family: inherit;
  }
  .cmdk-list {
    overflow-y: auto;
    flex: 1;
    padding: 4px 0;
  }
  .cmdk-item {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 8px 14px;
    font-size: 13px;
    color: var(--fg);
    cursor: pointer;
  }
  .cmdk-item:hover,
  .cmdk-item.selected {
    background: var(--accent-soft);
    color: var(--fg);
  }
  .cmdk-item .cmdk-role {
    color: var(--fg-muted);
    font-size: 11px;
    margin-left: auto;
  }
  .cmdk-item .cmdk-avatar {
    font-size: 16px;
  }
  .cmdk-empty {
    padding: 16px;
    text-align: center;
    color: var(--fg-faint);
    font-size: 12px;
  }
  .cmdk-hint {
    padding: 6px 14px;
    font-size: 11px;
    color: var(--fg-muted);
    border-top: 1px solid var(--border);
    text-align: center;
  }
</style>
