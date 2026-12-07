<script lang="ts">
  import { strings } from '../../i18n/strings';
  import type { TerminalInstance } from '../../terminal';
  import { availableRoles } from '../../terminal';
  import { terminalsTick } from '../../stores/terminals';
  import { computeAgentState } from '../../terminal-agent-state';

  let { inst }: { inst: TerminalInstance } = $props();
  let config = $derived((void $terminalsTick, availableRoles.find(r => r.role === inst.role)));
  let agentState = $derived((void $terminalsTick, inst.hasError ? 'error' : computeAgentState(inst) || 'offline'));
  let label = $derived(agentState === 'error' ? $strings.sidebar.workbenchError :
    agentState === 'working' ? $strings.sidebar.workbenchWorking :
    agentState === 'thinking' ? $strings.sidebar.workbenchWaiting :
    agentState === 'offline' ? $strings.sidebar.workbenchOffline : $strings.sidebar.workbenchIdle);
  let hasUnread = $derived((void $terminalsTick, (inst.unreadMessages || 0) > 0));
  let customSrc = $state('');
  let nonce = $state(0);
  $effect(() => {
    const refresh = () => { nonce++; };
    window.addEventListener('agent-roles-changed', refresh);
    return () => window.removeEventListener('agent-roles-changed', refresh);
  });
  $effect(() => {
    void nonce;
    const sprite = config?.sprite;
    customSrc = '';
    if (!sprite?.startsWith('custom:')) return;
    let cancelled = false;
    void (async () => {
      const api = (window as any).crewDeckAPI;
      for (const ext of ['png', 'gif', 'webp', 'jpg']) {
        try {
          const result = await api?.readFileBase64?.({ path: '~/.koolo-deck/avatars/' + sprite.slice(7) + '.' + ext });
          if (cancelled) return;
          if (result) { customSrc = 'data:image/' + (ext === 'jpg' ? 'jpeg' : ext) + ';base64,' + result; return; }
        } catch { /* try next supported format */ }
      }
    })();
    return () => { cancelled = true; };
  });
</script>

<span class="workbench-avatar" data-state={agentState} title={label}>
  {#if customSrc}
    <img src={customSrc} alt="" />
  {:else if config?.sprite && !config.sprite.startsWith('custom:')}
    <span class="workbench-sprite" style:background-image={"url('./assets/avatars/" + config.sprite + ".png')"}></span>
  {:else}
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="m7 9 3 3-3 3m6 0h4"/></svg>
  {/if}
  <span class="workbench-status-dot"></span>
  {#if hasUnread}<span class="workbench-unread"></span>{/if}
</span>
