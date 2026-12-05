<!--
  Modal — centred overlay with backdrop. Load-bearing across islands
  (new-plan, settings, memory preview). Contract per
  CONVENTION.md §Shared components:

    - Bindable `open` drives visibility.
    - Default slot = body; optional `footer` snippet for action rows.
    - Closes on backdrop click + Escape; callback prop `onClose` fires
      BEFORE the parent has to flip `open`. Parent is the source of
      truth — Modal does not self-mutate the binding, it just requests.
    - Focus trap keeps Tab cycles inside the dialog while open; initial
      focus lands on the first focusable element of the body.
    - Teleports to <body> so stacking contexts / overflow:hidden
      elsewhere in the tree can't clip it.

  Focus trap is hand-rolled rather than factored into `lib/a11y.ts` —
  round-2 OQ defers the lib-vs-duplicate decision to when Popover
  also ships (same concern, same shape). Revisit then.
-->
<script lang="ts">
  import { onMount, tick, type Snippet } from 'svelte';
  import { getFocusableElements, getFocusLoopTarget } from '../lib/a11y';

  let {
    open = $bindable(false),
    title,
    width,
    maxWidth = '540px',
    onClose,
    children,
    footer,
  }: {
    open?: boolean;
    title?: string;
    width?: string;
    maxWidth?: string;
    onClose?: () => void;
    children?: Snippet;
    footer?: Snippet;
  } = $props();

  let dialogEl: HTMLDivElement | undefined = $state();
  let previousFocus: HTMLElement | null = null;

  // Svelte action that teleports the applied node into document.body on
  // mount + lifts it back to its original parent (or removes it) on
  // destroy. This escapes the caller's mount ancestry, so CSS inherited
  // through selector specificity (e.g. `#agent-sidebar-footer button
  // { flex:1 }`) no longer reaches the modal's internal buttons.
  function portal(node: HTMLElement) {
    document.body.appendChild(node);
    return {
      destroy() {
        if (node.parentElement === document.body) node.remove();
      },
    };
  }

  // When opening, remember what had focus, move focus into the dialog
  // after it mounts. When closing, restore focus — otherwise keyboard
  // users lose their place in the page behind the modal.
  $effect(() => {
    if (open) {
      previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      tick().then(() => {
        if (!dialogEl) return;
         const first = getFocusableElements(dialogEl)[0];
        (first ?? dialogEl).focus();
      });
    } else if (previousFocus) {
      previousFocus.focus();
      previousFocus = null;
    }
  });

  function requestClose() {
    onClose?.();
  }

  function onKey(e: KeyboardEvent) {
    if (!open) return;
    if (e.key === 'Escape') {
      e.stopPropagation();
      requestClose();
      return;
    }
    if (e.key !== 'Tab' || !dialogEl) return;
    // Focus trap — keep Tab inside the dialog.
    const focusables = getFocusableElements(dialogEl);
    const target = getFocusLoopTarget(focusables, document.activeElement, e.shiftKey);
    if (!target) return;
    const active = document.activeElement;
    const atBoundary = e.shiftKey ? active === focusables[0] : active === focusables[focusables.length - 1];
    if (atBoundary) { e.preventDefault(); target.focus(); }
  }

  onMount(() => {
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });
</script>

{#if open}
  <!-- Portal the modal to document.body so it escapes any inherited
       CSS from the caller's mount ancestry (flex:1 on nested buttons,
       overflow:hidden clipping, z-index stacking context). The TokenStats
       modal, for example, is mounted under #agent-sidebar-footer whose
       blanket `button { flex:1 }` rule stretched our × + action buttons
       to full-width bars. Portal fixes that class of bug in one place. -->
  <div class="modal-root" role="presentation" use:portal>
    <div
      class="modal-backdrop"
      onclick={requestClose}
      onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') requestClose(); }}
      role="button"
      tabindex="-1"
      aria-label="Close"
    ></div>
    <div
      class="modal-dialog"
      role="dialog"
      aria-modal="true"
      aria-label={title ?? 'Dialog'}
      bind:this={dialogEl}
      tabindex="-1"
      style="max-width: {maxWidth};{width ? ` width: ${width};` : ''}"
    >
      {#if title}
        <header class="modal-header">
          <h2 class="modal-title">{title}</h2>
          <button class="modal-close" onclick={requestClose} aria-label="Close">&times;</button>
        </header>
      {/if}
      <div class="modal-body">
        {#if children}{@render children()}{/if}
      </div>
      {#if footer}
        <footer class="modal-footer">{@render footer()}</footer>
      {/if}
    </div>
  </div>
{/if}

<style>
  .modal-root {
    position: fixed;
    inset: 0;
    z-index: 100;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .modal-backdrop {
    position: absolute;
    inset: 0;
    background: rgba(0, 0, 0, 0.5);
    border: none;
    padding: 0;
    cursor: pointer;
  }
  .modal-dialog {
    position: relative;
    width: min(540px, 94vw);
    max-height: 88vh;
    display: flex;
    flex-direction: column;
    background: var(--bg-elev-1);
    border: 1px solid var(--border);
    border-radius: 10px;
    box-shadow: 0 20px 60px rgba(0, 0, 0, 0.6);
    color: var(--fg);
    font: 13px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
    outline: none;
  }
  .modal-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 12px 16px;
    border-bottom: 1px solid var(--border);
  }
  .modal-title {
    margin: 0;
    font-size: 13px;
    font-weight: 600;
    color: var(--fg);
  }
  .modal-close {
    background: transparent;
    border: none;
    color: var(--fg-muted);
    font-size: 20px;
    line-height: 1;
    cursor: pointer;
    padding: 0 4px;
  }
  .modal-close:hover { color: var(--fg); }
  .modal-close:focus-visible {
    outline: 2px solid var(--focus-ring-color, var(--accent));
    outline-offset: 2px;
  }
  .modal-body {
    padding: 16px;
    overflow-y: auto;
    flex: 1 1 auto;
  }
  .modal-footer {
    padding: 10px 16px;
    border-top: 1px solid var(--border);
    display: flex;
    justify-content: flex-end;
    gap: 8px;
  }
</style>
