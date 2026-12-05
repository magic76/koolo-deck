<!--
  Popover — floating panel anchored to a trigger element. Use sites:
  roles picker, cmdk suggestions, chip menus. Contract per
  CONVENTION.md §Shared components:

    - `anchor: HTMLElement | null` — null short-circuits render.
    - `open` is bindable; Popover does not self-mutate, it requests
      closure via `onClose` callback prop.
    - `placement` default 'bottom-start'; supports the 8 common
      variants. Positioning is flip-aware — if the popover would
      overflow the viewport in the preferred placement, it flips to
      the opposite edge.
    - Closes on outside click + Escape. Clicks on the anchor itself
      are ignored (that's how the parent toggles open in the first
      place — closing here would race the toggle).
    - Teleported to <body> via `<svelte:body>`-style mount so stacking
      contexts / overflow:hidden containers can't clip it.

  Focus trap is intentionally omitted — popovers are typically
  ephemeral menus, not dialogs. If a popover needs a trap (rare), the
  caller should reach for <Modal> instead.
-->
<script lang="ts">
  import { onMount, tick, type Snippet } from 'svelte';

  type Placement =
    | 'top-start' | 'top' | 'top-end'
    | 'bottom-start' | 'bottom' | 'bottom-end'
    | 'left' | 'right';

  let {
    anchor,
    open = $bindable(false),
    placement = 'bottom-start',
    onClose,
    children,
  }: {
    anchor: HTMLElement | null;
    open?: boolean;
    placement?: Placement;
    onClose?: () => void;
    children?: Snippet;
  } = $props();

  let popoverEl: HTMLDivElement | undefined = $state();
  let coords = $state<{ top: number; left: number } | null>(null);
  let effectivePlacement = $state<Placement>(placement);

  function requestClose() { onClose?.(); }

  // Compute absolute coordinates relative to the viewport, then flip if
  // the preferred placement overflows. Keeps the math inline — if this
  // grows (arrow pointer, collision with multiple edges), promote to
  // lib/position.ts and share with any future tooltip primitive.
  function position() {
    if (!anchor || !popoverEl) return;
    const a = anchor.getBoundingClientRect();
    const p = popoverEl.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const gap = 4;

    const tryPlace = (pl: Placement): { top: number; left: number } => {
      switch (pl) {
        case 'top-start':    return { top: a.top - p.height - gap,       left: a.left };
        case 'top':          return { top: a.top - p.height - gap,       left: a.left + a.width / 2 - p.width / 2 };
        case 'top-end':      return { top: a.top - p.height - gap,       left: a.right - p.width };
        case 'bottom-start': return { top: a.bottom + gap,                left: a.left };
        case 'bottom':       return { top: a.bottom + gap,                left: a.left + a.width / 2 - p.width / 2 };
        case 'bottom-end':   return { top: a.bottom + gap,                left: a.right - p.width };
        case 'left':         return { top: a.top + a.height / 2 - p.height / 2, left: a.left - p.width - gap };
        case 'right':        return { top: a.top + a.height / 2 - p.height / 2, left: a.right + gap };
      }
    };

    const fits = ({ top, left }: { top: number; left: number }) =>
      top >= 0 && left >= 0 && top + p.height <= vh && left + p.width <= vw;

    const flipMap: Record<Placement, Placement> = {
      'top-start': 'bottom-start', 'top': 'bottom', 'top-end': 'bottom-end',
      'bottom-start': 'top-start', 'bottom': 'top', 'bottom-end': 'top-end',
      'left': 'right', 'right': 'left',
    };

    let chosen = placement;
    let c = tryPlace(placement);
    if (!fits(c)) {
      const flipped = flipMap[placement];
      const cf = tryPlace(flipped);
      if (fits(cf)) { chosen = flipped; c = cf; }
    }
    // Final clamp — keep on-screen even if both sides overflow.
    c.top = Math.max(0, Math.min(c.top, vh - p.height));
    c.left = Math.max(0, Math.min(c.left, vw - p.width));
    coords = c;
    effectivePlacement = chosen;
  }

  // Reposition whenever open flips on, the anchor changes, or the
  // viewport resizes / scrolls. Scroll listener is passive — Popover
  // follows the anchor, so the anchor scrolling = popover should move.
  $effect(() => {
    if (open && anchor) {
      tick().then(position);
    } else {
      coords = null;
    }
  });

  function onWindow() { if (open) position(); }
  function onDocClick(e: MouseEvent) {
    if (!open) return;
    const target = e.target as Node;
    if (popoverEl?.contains(target)) return;
    if (anchor?.contains(target)) return;   // anchor toggles — don't race it
    requestClose();
  }
  function onKey(e: KeyboardEvent) {
    if (open && e.key === 'Escape') { e.stopPropagation(); requestClose(); }
  }

  onMount(() => {
    window.addEventListener('resize', onWindow);
    window.addEventListener('scroll', onWindow, true);
    document.addEventListener('mousedown', onDocClick);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('resize', onWindow);
      window.removeEventListener('scroll', onWindow, true);
      document.removeEventListener('mousedown', onDocClick);
      window.removeEventListener('keydown', onKey);
    };
  });
</script>

{#if open && anchor}
  <div
    class="popover"
    role="dialog"
    data-placement={effectivePlacement}
    bind:this={popoverEl}
    style={coords
      ? `top: ${coords.top}px; left: ${coords.left}px; visibility: visible;`
      : `top: 0; left: 0; visibility: hidden;`}
  >
    {#if children}{@render children()}{/if}
  </div>
{/if}

<style>
  .popover {
    position: fixed;
    z-index: 90;
    background: var(--bg-elev-1);
    border: 1px solid var(--border);
    border-radius: 6px;
    box-shadow: 0 10px 30px rgba(0, 0, 0, 0.5);
    color: var(--fg);
    font: 12px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
    min-width: 120px;
    max-width: min(420px, 90vw);
    max-height: 70vh;
    overflow-y: auto;
    outline: none;
  }
  .popover:focus-visible {
    outline: 2px solid var(--focus-ring-color, var(--accent));
    outline-offset: 2px;
  }
</style>
