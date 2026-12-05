<!--
  Inline title editor overlay — appears at the bottom of an AgentCard
  when the user picks "Set title…" from the context menu. Port of
  openTitleInput from terminal-sidebar.ts.

  Contract: AgentCard renders this conditionally when titleEditorTermId
  matches its own inst.id. Enter saves via setRoleTitle. Escape / blur
  closes without saving. Positioning inherits from the existing
  .agent-card-title-input CSS in styles/agent-sidebar.css — we reuse the
  class so the absolute-positioned anchor behaviour stays consistent
  with the vanilla look.

  Blur uses a small setTimeout so click-saving via the keyboard handler
  lands before the blur-close path fires (matches vanilla).
-->
<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { closeTitleEditor } from './stores/context-menu';
  import { setRoleTitle, titleOf, TITLE_MAX_LEN } from '../../mood';

  let {
    role,
  }: {
    role: string;
  } = $props();

  // Capture initial title once — the editor's lifecycle is "open → type →
  // Enter / Escape / blur to close". Re-reading titleOf(role) reactively
  // would overwrite the user's in-progress input on every tick.
  // svelte-ignore state_referenced_locally
  let value = $state(titleOf(role));
  let inputEl: HTMLInputElement | undefined = $state();

  onMount(() => {
    void (async () => {
      await tick();
      inputEl?.focus();
      inputEl?.select();
    })();
  });

  function onKeyDown(e: KeyboardEvent): void {
    if (e.key === 'Enter') {
      e.preventDefault();
      void setRoleTitle(role, value);
      closeTitleEditor();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closeTitleEditor();
    }
  }

  function onBlur(): void {
    // Delay so a click inside the input (e.g. selection) doesn't
    // race-close the editor. Same 100ms as the vanilla version.
    setTimeout(closeTitleEditor, 100);
  }

  // Stop clicks inside the input from bubbling to the card and
  // triggering switchTerminal.
  function onClick(e: MouseEvent): void { e.stopPropagation(); }
</script>

<input
  bind:this={inputEl}
  bind:value
  type="text"
  maxlength={TITLE_MAX_LEN}
  placeholder="title / nickname (empty to clear)"
  class="agent-card-title-input"
  onkeydown={onKeyDown}
  onblur={onBlur}
  onclick={onClick}
/>

<style>
  .agent-card-title-input {
    background: var(--bg-elev-2);
    border-color: var(--accent);
    box-shadow: 0 0 0 2px rgba(74, 144, 226, 0.25);
  outline: none;
  }
  .agent-card-title-input:focus {
    border-color: var(--accent);
    box-shadow: 0 0 0 2px rgba(74, 144, 226, 0.25);
  }
</style>
