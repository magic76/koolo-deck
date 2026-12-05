<script lang="ts">
  import { switchTerminal, terminals } from '../../terminal';
  import type { TerminalInstance } from '../../terminal';
  import { bottomRoles, togglePin } from './store';
  import type { RoleChip } from './store';

  function findTerminalByRole(role: string): TerminalInstance | null {
    for (const t of terminals.values() as Iterable<TerminalInstance>) {
      if (t.role === role) return t;
    }
    return null;
  }

  function onChipClick(chip: RoleChip): void {
    const inst = findTerminalByRole(chip.role);
    if (inst) switchTerminal(inst.id);
  }

  function onChipContext(e: MouseEvent, chip: RoleChip): void {
    e.preventDefault();
    e.stopPropagation();
    togglePin(chip.role);
  }

  function onPinClick(e: MouseEvent, chip: RoleChip): void {
    e.preventDefault();
    e.stopPropagation();
    togglePin(chip.role);
  }

  function truncate(name: string, max = 14): string {
    return name.length > max ? name.slice(0, max) + '\u2026' : name;
  }

  function avatarDisplay(chip: RoleChip): string {
    if (chip.avatar) return chip.avatar;
    return chip.role ? chip.role.charAt(0).toUpperCase() : '?';
  }
</script>

{#if $bottomRoles.length > 0}
  <div class="bottom-role-bar" role="toolbar" aria-label="Quick role switcher">
    {#each $bottomRoles as chip (chip.role)}
      <button
        type="button"
        class="bottom-role-chip"
        class:active={chip.isActive}
        class:pinned={chip.isPinned}
        title={chip.isPinned ? `${chip.role} (pinned) — right-click to unpin` : `${chip.role} — right-click to pin`}
        aria-label={chip.role}
        aria-pressed={chip.isActive}
        onclick={() => onChipClick(chip)}
        oncontextmenu={(e) => onChipContext(e, chip)}
      >
        {#if chip.sprite}
          <span class="bottom-role-chip-sprite" style={`background-image: url('./assets/avatars/${chip.sprite}.png')`} aria-hidden="true"></span>
        {:else}
          <span class="bottom-role-chip-avatar" aria-hidden="true">{avatarDisplay(chip)}</span>
        {/if}
        <span class="bottom-role-chip-name">{truncate(chip.role)}</span>
        <svg class="bottom-role-chip-pin" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" width="10" height="10"
          onclick={(e) => onPinClick(e, chip)}
          style="pointer-events: auto; cursor: pointer;"
        ><path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/></svg>
      </button>
    {/each}
  </div>
{/if}

<style>
  .bottom-role-bar {
    display: flex;
    align-items: center;
    gap: var(--space-1);
    height: 36px;
    flex: 0 0 36px;
    padding: 0 var(--space-2);
    background: var(--bg-elev-1);
    overflow-x: auto;
    overflow-y: hidden;
    scrollbar-width: thin;
  }
  .bottom-role-bar::-webkit-scrollbar {
    height: 4px;
  }
  .bottom-role-bar::-webkit-scrollbar-thumb {
    background: var(--border-strong);
    border-radius: 2px;
  }

  .bottom-role-chip {
    display: flex;
    align-items: center;
    gap: 4px;
    height: 28px;
    min-width: 60px;
    max-width: 140px;
    padding: 4px 10px;
    border: 1px solid var(--border-strong);
    border-radius: 20px;
    background: var(--bg-elev-2);
    color: var(--fg-muted);
    font-size: var(--font-sm);
    font-family: inherit;
    cursor: pointer;
    flex: 0 0 auto;
    position: relative;
    transition: background 0.12s ease, color 0.12s ease;
  }
  .bottom-role-chip:hover {
    background: var(--accent-soft);
    color: var(--fg);
  }
  .bottom-role-chip.active {
    background: var(--accent-soft);
    color: var(--accent);
  }
  .bottom-role-chip.pinned {
  }

  .bottom-role-chip-avatar {
    font-size: 14px;
    line-height: 1;
    flex: 0 0 auto;
  }
  .bottom-role-chip-sprite {
    width: 16px;
    height: 32px;
    background-repeat: no-repeat;
    background-size: 96px 64px;
    background-position: 0 0;
    image-rendering: pixelated;
    image-rendering: -moz-crisp-edges;
    flex: 0 0 auto;
  }
  .bottom-role-chip-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    flex: 1 1 auto;
    min-width: 0;
  }

  .bottom-role-chip-pin {
    position: absolute;
    top: 1px;
    right: 3px;
    font-size: 10px;
    opacity: 0;
    line-height: 1;
    transition: opacity 0.12s ease;
  }
  .bottom-role-chip:hover .bottom-role-chip-pin {
    opacity: 0.6;
  }
  .bottom-role-chip.pinned .bottom-role-chip-pin {
    opacity: 0.6;
  }
  .bottom-role-chip.pinned:hover .bottom-role-chip-pin {
    opacity: 1;
  }
</style>
