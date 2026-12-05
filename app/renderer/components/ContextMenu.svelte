<!--
  ContextMenu — cursor-anchored floating menu. Sibling of Popover.svelte
  (which is trigger-element-anchored); use this when the menu needs to
  appear at an arbitrary (x, y) from a mousedown / contextmenu event.

  Contract (mirrors Popover conventions — see CONVENTION.md §Shared components):

    - `x`, `y` — viewport coordinates for the desired top-left corner.
      Menu clamps itself inside the viewport (4px margin) and nudges up
      if the cursor is near the bottom edge.
    - `open` is bindable; the menu does not self-close, it calls
      `onClose` on outside mousedown / Escape / blur-style events.
    - Items are provided via the `children` snippet. The items block is
      positioned inside `position: fixed` + `z-index: 9999` so it floats
      above everything including the tile grid and message panel.
    - Mount-after-body-click: the first mousedown that OPENS the menu
      fires BEFORE this component's document listener is attached, so
      we swallow the synthetic-capture-phase one turn with a `justOpened`
      guard. Without it the menu would flash open and immediately close
      because the opening click propagates to the document.

  Scrolling: max-height capped to `calc(100vh - 20px)`; items list scrolls
  within if it exceeds the viewport. Scroll position resets on each open
  so a tall menu doesn't reuse the previous scrollTop.
-->
<script lang="ts">
  import { onMount, tick, type Snippet } from 'svelte';

  let {
    x,
    y,
    open = $bindable(false),
    onClose,
    children,
  }: {
    x: number;
    y: number;
    open?: boolean;
    onClose?: () => void;
    children?: Snippet;
  } = $props();

  let menuEl: HTMLDivElement | undefined = $state();
  let coords = $state<{ top: number; left: number } | null>(null);

  function requestClose() { onClose?.(); }

  async function position(): Promise<void> {
    if (!menuEl) return;
    await tick();
    menuEl.scrollTop = 0;
    const rect = menuEl.getBoundingClientRect();
    const maxX = Math.max(4, window.innerWidth - rect.width - 4);
    const maxY = Math.max(10, window.innerHeight - rect.height - 4);
    coords = {
      left: Math.min(x, maxX),
      top: Math.min(y, maxY),
    };
  }

  // Whenever open flips on or the (x,y) changes, re-position once the
  // rendered items have laid out so getBoundingClientRect sees real
  // dimensions.
  $effect(() => {
    if (open) {
      coords = { top: y, left: x }; // pre-position so first paint isn't off-screen
      void position();
    } else {
      coords = null;
    }
  });

  // See comment in header — the opening mousedown is still mid-propagation
  // when onMount runs; without this guard, that same event bubbles to our
  // doc listener and triggers an immediate close.
  let justOpened = true;

  function onDocMouseDown(e: MouseEvent): void {
    if (!open) return;
    if (justOpened) { justOpened = false; return; }
    const target = e.target as Node;
    if (menuEl?.contains(target)) return;
    requestClose();
  }
  function onKey(e: KeyboardEvent): void {
    if (open && e.key === 'Escape') { e.stopPropagation(); requestClose(); }
  }
  function onWindowResize(): void { if (open) void position(); }

  onMount(() => {
    document.addEventListener('mousedown', onDocMouseDown, { capture: true });
    window.addEventListener('keydown', onKey);
    window.addEventListener('resize', onWindowResize);
    return () => {
      document.removeEventListener('mousedown', onDocMouseDown, { capture: true });
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', onWindowResize);
    };
  });
</script>

{#if open}
  <div
    class="context-menu"
    role="menu"
    bind:this={menuEl}
    style={coords
      ? `top: ${coords.top}px; left: ${coords.left}px; visibility: visible;`
      : `top: 0; left: 0; visibility: hidden;`}
  >
    {#if children}{@render children()}{/if}
  </div>
{/if}

<style>
  .context-menu {
    position: fixed;
    z-index: 9999;
    min-width: 240px;
    max-width: 320px;
    max-height: calc(100vh - 20px);
    overflow-y: auto;
    overscroll-behavior: contain;
    background: var(--bg-elev-1);
    border: 1px solid var(--border);
    border-radius: 6px;
    box-shadow: 0 6px 20px rgba(0, 0, 0, 0.5);
    padding: 4px;
    font-size: 12px;
    outline: none;
  }
  .context-menu:focus-visible {
    outline: 2px solid var(--focus-ring-color, var(--accent));
    outline-offset: 2px;
  }
  .context-menu::-webkit-scrollbar { width: 6px; }
  .context-menu::-webkit-scrollbar-thumb {
    background: var(--bg-elev-2);
    border-radius: 3px;
  }
  .context-menu::-webkit-scrollbar-thumb:hover { background: var(--bg-elev-2); }
</style>
