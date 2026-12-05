<script lang="ts">
  import { switchTerminal } from '../../terminal';
  import { runningRoles } from './store';
  import type { RunningChip } from './store';

  // Static status strip living in the top-bar spacer. NOT a top-bar control —
  // it just displays which agents are currently running, so it sits inside its
  // own isolating pill (distinct background + border) to read as a separate
  // panel rather than another button. Sprites stay put and only play their
  // walk-in-place cycle: "alive" without scrolling away (unreadable) or drifting
  // in peripheral vision (annoying). Overflow scrolls horizontally inside the
  // pill; the scrollbar is hidden.

  function onActivate(chip: RunningChip): void {
    switchTerminal(chip.termId);
  }
  function onKey(e: KeyboardEvent, chip: RunningChip): void {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onActivate(chip); }
  }
  function avatarDisplay(chip: RunningChip): string {
    return chip.avatar || (chip.role ? chip.role.charAt(0).toUpperCase() : '?');
  }
</script>

<div class="ra-host">
  {#if $runningRoles.length > 0}
    <div class="ra-panel" role="toolbar" aria-label="Running agents">
      {#each $runningRoles as chip (chip.role)}
        <span
          class="ra-chip"
          role="button"
          tabindex="0"
          title={chip.role}
          aria-label={chip.role}
          onclick={() => onActivate(chip)}
          onkeydown={(e) => onKey(e, chip)}
        >
          {#if chip.sprite}
            <span class="ra-sprite" style={`background-image: url('./assets/avatars/${chip.sprite}.png')`} aria-hidden="true"></span>
          {:else}
            <span class="ra-avatar" aria-hidden="true">{avatarDisplay(chip)}</span>
          {/if}
        </span>
      {/each}
    </div>
  {/if}
</div>

<style>
  /* Fills the top-bar spacer, keeping its flex-grow so the right-side actions
     stay right-aligned. The panel hugs its content on the left; the rest of the
     spacer stays empty. */
  .ra-host {
    display: flex;
    align-items: center;
    justify-content: flex-start;
    width: 100%;
    height: 28px;
    min-width: 0;
    overflow: hidden;
  }
  /* Isolating pill: distinct inset background + border so this reads as a
     status display, not part of the top-bar controls. */
  .ra-panel {
    display: flex;
    align-items: center;
    gap: 2px;
    max-width: 100%;
    height: 22px;
    padding: 0 4px;
    border: 1px solid var(--border, rgba(255, 255, 255, 0.12));
    border-radius: 11px;
    background: var(--surface2, rgba(255, 255, 255, 0.05));
    overflow-x: auto;
    overflow-y: hidden;
    scrollbar-width: none;
  }
  .ra-panel::-webkit-scrollbar { display: none; }

  .ra-chip {
    display: flex;
    align-items: center;
    justify-content: center;
    min-width: 16px;
    height: 20px;
    padding: 0 2px;
    border-radius: 5px;
    cursor: pointer;
    flex: 0 0 auto;
  }
  .ra-chip:hover {
    background: var(--hover-bg, rgba(255, 255, 255, 0.1));
  }
  .ra-avatar {
    font-size: 15px;
    line-height: 1;
    flex: 0 0 auto;
  }
  /* Sprite sheet is 96x64 with 16x32 tiles (6 cols x 2 rows), scaled to 24px
     tall. Stepping x across the first row = walk-in-place cycle. */
  .ra-sprite {
    width: 12px;
    height: 24px;
    background-repeat: no-repeat;
    background-size: 72px 48px;
    background-position: 0 0;
    image-rendering: pixelated;
    image-rendering: -moz-crisp-edges;
    flex: 0 0 auto;
    animation: ra-walk 0.6s steps(6) infinite;
  }
  @keyframes ra-walk {
    from { background-position-x: 0; }
    to { background-position-x: -72px; }
  }
  @media (prefers-reduced-motion: reduce) {
    .ra-sprite { animation: none; }
  }
</style>
