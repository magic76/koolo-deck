<script lang="ts">
  import { onMount } from 'svelte';
  import { terminals, activeTermId, switchTerminal, termOrder, openFindBar, unparkNativeTerms } from '../../terminal';
  import type { TerminalInstance } from '../../terminal';
  import { applyGridSpec } from '../../terminal-grid';
  import { terminalsTick } from '../../stores/terminals';
  import { strings } from '../../i18n/strings';
  import { computeAgentState } from '../../terminal-agent-state';
  import WorkbenchAvatar from './WorkbenchAvatar.svelte';

  let overview = $state(false);
  let previewTick = $state(0);
  let active = $derived((void $terminalsTick, terminals.get(activeTermId)));
  let ordered = $derived((void $terminalsTick, [...terminals.values()].sort((a,b) =>
    (termOrder.indexOf(a.id) < 0 ? Number.MAX_SAFE_INTEGER : termOrder.indexOf(a.id)) -
    (termOrder.indexOf(b.id) < 0 ? Number.MAX_SAFE_INTEGER : termOrder.indexOf(b.id)))));
  let activeId = $derived((void $terminalsTick, activeTermId));
  let identities = $derived.by(() => {
    void $terminalsTick;
    return new Map([...terminals.values()].map(inst => [inst.id, {
      name: inst.role || inst.label,
      status: stateLabel(inst),
      path: inst.shellCwd || inst.cwd || '',
    }]));
  });
  let previews = $derived.by(() => {
    void previewTick;
    void $terminalsTick;
    return overview ? new Map(ordered.map(inst => [inst.id, preview(inst)])) : new Map<number, string>();
  });
  function stateLabel(inst: TerminalInstance) {
    const state = computeAgentState(inst);
    return inst.hasError ? $strings.sidebar.workbenchError : state === 'working' ? $strings.sidebar.workbenchWorking :
      state === 'thinking' ? $strings.sidebar.workbenchWaiting : !state ? $strings.sidebar.workbenchOffline : $strings.sidebar.workbenchIdle;
  }
  function preview(inst: TerminalInstance): string {
    const buf = inst.term?.buffer.active;
    if (!buf) return '';
    const lines: string[] = [];
    for (let i = Math.max(0, buf.length - 80); i < buf.length; i++) lines.push(buf.getLine(i)?.translateToString(true) ?? '');
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
    return lines.slice(-10).join('\n');
  }
  function setOverview(value: boolean) {
    if (overview === value) return;
    overview = value;
    document.body.classList.toggle('workbench-overview', value);
    document.getElementById('btn-workbench-overview')?.setAttribute('aria-pressed', String(value));
    if (!value) requestAnimationFrame(() => {
      for (const inst of terminals.values()) {
        if (inst.termEl?.offsetWidth && inst.termEl.offsetHeight) inst.fitAddon?.fit();
      }
    });
  }
  function select(inst: TerminalInstance) {
    setOverview(false);
    applyGridSpec('1');
    switchTerminal(inst.id);
    unparkNativeTerms();
  }
  onMount(() => {
    const toggle = () => { setOverview(!overview); if (!overview) unparkNativeTerms(); };
    const close = () => setOverview(false);
    const btn = document.getElementById('btn-workbench-overview');
    btn?.addEventListener('click', toggle);
    window.addEventListener('workbench-terminal-selected', close);
    window.addEventListener('workbench-grid-selected', close);
    const timer = window.setInterval(() => { if (overview) previewTick++; }, 700);
    return () => {
      clearInterval(timer);
      btn?.removeEventListener('click', toggle);
      window.removeEventListener('workbench-terminal-selected', close);
      window.removeEventListener('workbench-grid-selected', close);
      document.body.classList.remove('workbench-overview');
    };
  });
</script>

{#snippet identity(inst: TerminalInstance)}
  <WorkbenchAvatar {inst}/>
  <span class="workbench-identity">
    <strong>{identities.get(inst.id)?.name}</strong>
    <span class="workbench-status-text">{identities.get(inst.id)?.status}</span>
    <span class="workbench-path" title={identities.get(inst.id)?.path}>{identities.get(inst.id)?.path}</span>
  </span>
{/snippet}
{#if overview}
  <div class="workbench-overview-list">
    {#each ordered as inst (inst.id)}
      <button type="button" class="workbench-preview" data-role={inst.role} class:active={inst.id === activeId} onclick={() => select(inst)}>
        <span class="workbench-preview-head">{@render identity(inst)}<span aria-hidden="true" class="workbench-preview-arrow">→</span></span>
        <pre>{previews.get(inst.id) || $strings.sidebar.workbenchNoOutput}</pre>
      </button>
    {/each}
  </div>
{:else if active}
  <div class="workbench-active-head">
    {@render identity(active)}
    <button class="workbench-find" type="button" title={$strings.sidebar.workbenchFind} aria-label={$strings.sidebar.workbenchFind} onclick={() => openFindBar()}>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><circle cx="10" cy="10" r="6"/><path d="m15 15 5 5"/></svg>
      <span>{$strings.sidebar.workbenchFind}</span>
    </button>
  </div>
{/if}
