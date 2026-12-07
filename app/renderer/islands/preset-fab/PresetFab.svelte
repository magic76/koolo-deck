<script lang="ts">
  import { onMount, onDestroy } from 'svelte';
  import { presets, loadPresets, getDefaultPresets, type PresetItem } from './store';
  import { getActiveTerminal, parkNativeTerms, unparkNativeTerms } from '../../terminal';
  import { strings } from '../../i18n/strings';
  import { effectiveLocale } from '../../i18n/locale';

  let menuOpen = $state(false);
  let fabEl: HTMLButtonElement | null = $state(null);
  let hoverTimer: ReturnType<typeof setTimeout> | null = null;
  let menuEl: HTMLDivElement | null = $state(null);
  let wrapEl: HTMLDivElement | null = $state(null);
  let intervalId = 0;

  void $effectiveLocale;
  const s = $derived($strings);

  onMount(() => {
    void loadPresets();
    reparentToActive();
    intervalId = window.setInterval(reparentToActive, 500);
    // The pane's own 💭 button is native (a DOM button would be covered by the
    // native view), so it asks for this menu over an event instead of a click.
    window.addEventListener('crew:open-presets', onOpenRequest);
  });

  onDestroy(() => {
    if (intervalId) clearInterval(intervalId);
    window.removeEventListener('crew:open-presets', onOpenRequest);
  });

  function onOpenRequest() {
    openMenu();
  }

  function reparentToActive() {
    if (!wrapEl) return;
    const inst = getActiveTerminal();
    const target = inst?.termEl;
    if (target && wrapEl.parentElement !== target) {
      target.appendChild(wrapEl);
    }
  }

  $effect(() => {
    void $effectiveLocale;
    void $strings;
    void loadPresets();
  });

  function openMenu() {
    parkNativeTerms();
    menuOpen = true;
  }

  function closeMenu() {
    if (!menuOpen) return;
    menuOpen = false;
    // We parked the views to be reachable; hand them back.
    unparkNativeTerms();
  }

  function onFabEnter() {
    if (hoverTimer) clearTimeout(hoverTimer);
    hoverTimer = setTimeout(() => openMenu(), 200);
  }

  function onFabLeave() {
    if (hoverTimer) {
      clearTimeout(hoverTimer);
      hoverTimer = null;
    }
  }

  function pickPreset(p: PresetItem) {
    injectIntoTerminal(p.prompt);
    closeMenu();
  }

  function injectIntoTerminal(text: string) {
    const inst = getActiveTerminal();
    if (!inst?.ws || inst.ws.readyState !== WebSocket.OPEN) return;
    const PASTE_BEGIN = '\x1b[200~';
    const PASTE_END = '\x1b[201~';
    inst.ws.send(PASTE_BEGIN + text + PASTE_END);
    // Focus the terminal so the user can edit and Enter
    inst.term?.focus();
  }

  function onDocClick(e: MouseEvent) {
    const target = e.target as Node;
    if (fabEl && !fabEl.contains(target) && !menuEl?.contains(target)) {
      closeMenu();
    }
  }

  function onKeydown(e: KeyboardEvent) {
    if (e.key === 'Escape') closeMenu();
  }

  $effect(() => {
    if (menuOpen) {
      document.addEventListener('click', onDocClick);
      document.addEventListener('keydown', onKeydown);
    }
    return () => {
      document.removeEventListener('click', onDocClick);
      document.removeEventListener('keydown', onKeydown);
    };
  });
</script>

<!-- Floating action button — bottom-right of terminal area -->
<div class="preset-fab-wrap" bind:this={wrapEl}>
  {#if menuOpen}
    <div class="preset-menu" bind:this={menuEl}>
      <div class="preset-menu-header">{s.presets.menuHeader}</div>
      {#each $presets as p (p.id)}
        <button
          type="button"
          class="preset-menu-item"
          onclick={() => pickPreset(p)}
          title={p.prompt}
        >
          <span class="preset-item-icon">{p.icon}</span>
          <span class="preset-item-text">
            <span class="preset-item-label">{p.label}</span>
            <span class="preset-item-prompt">{p.prompt}</span>
          </span>
        </button>
      {/each}
    </div>
  {/if}
  <button
    type="button"
    class="preset-fab"
    bind:this={fabEl}
    onclick={() => (menuOpen ? closeMenu() : openMenu())}
    onmouseenter={onFabEnter}
    onmouseleave={onFabLeave}
    title={s.presets.fabTitle}
    aria-label={s.presets.fabTitle}
  >
    <span class="preset-fab-icon">💭</span>
  </button>
</div>

<style>
  .preset-fab-wrap {
    position: absolute;
    bottom: 12px;
    right: 12px;
    z-index: 100;
    pointer-events: none;
  }
  .preset-fab {
    pointer-events: auto;
    width: 40px;
    height: 40px;
    border-radius: 10px;
    border: 1px solid rgba(120, 130, 150, 0.35);
    cursor: pointer;
    background: rgba(50, 52, 64, 0.9);
    backdrop-filter: blur(8px);
    box-shadow: 0 2px 10px rgba(0, 0, 0, 0.35);
    display: flex;
    align-items: center;
    justify-content: center;
    transition: background 0.15s ease, border-color 0.15s ease, transform 0.15s ease;
  }
  .preset-fab:hover {
    background: rgba(70, 74, 90, 0.95);
    border-color: rgba(160, 170, 200, 0.5);
    transform: scale(1.08);
  }
  .preset-fab-icon {
    font-size: 28px;
    display: flex;
    align-items: center;
    justify-content: center;
    opacity: 0.95;
  }
  .preset-menu {
    pointer-events: auto;
    position: absolute;
    bottom: 56px;
    right: 0;
    width: 320px;
    max-height: 400px;
    overflow-y: auto;
    background: #252526;
    border: 1px solid #454545;
    border-radius: 10px;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.4);
    z-index: 101;
  }
  .preset-menu-header {
    padding: 10px 14px;
    font-size: 11px;
    font-weight: 600;
    color: #888;
    text-transform: uppercase;
    letter-spacing: 0.5px;
    border-bottom: 1px solid #333;
    position: sticky;
    top: 0;
    background: #252526;
  }
  .preset-menu-item {
    width: 100%;
    border: none;
    background: transparent;
    cursor: pointer;
    display: flex;
    gap: 10px;
    align-items: flex-start;
    padding: 12px 14px;
    border-bottom: 1px solid #333;
    transition: background 0.15s ease;
  }
  .preset-menu-item:last-child {
    border-bottom: none;
  }
  .preset-menu-item:hover {
    background: #333;
  }
  .preset-item-icon {
    font-size: 18px;
    flex-shrink: 0;
    line-height: 1.4;
  }
  .preset-item-text {
    flex: 1;
    min-width: 0;
  }
  .preset-item-label {
    display: block;
    font-size: 13px;
    color: #ccc;
    font-weight: 500;
    margin-bottom: 2px;
  }
  .preset-item-prompt {
    display: block;
    font-family: 'SF Mono', Menlo, monospace;
    font-size: 11px;
    color: #888;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .preset-menu-item:hover .preset-item-label {
    color: #fff;
  }
  .preset-menu-item:hover .preset-item-prompt {
    color: #aaa;
  }
</style>
