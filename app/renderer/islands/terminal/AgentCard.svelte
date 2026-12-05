<!--
  Agent sidebar card — one TerminalInstance. Port of buildAgentCard from
  terminal-sidebar.ts (s10 phase 2). Style classes stay on the global
  stylesheet (styles/agent-sidebar.css) during migration — the CSS surface
  is 500+ lines with cross-module consumers (role-conflict.css,
  message-fly.css), so scoping it inside the component is its own commit.
  The component uses the same class names as the vanilla card so the
  existing CSS just keeps working.

  Context menus + inline title editor now live as Svelte components
  under islands/terminal/ (CardMenu.svelte, InlineTitleEditor.svelte).
  AgentCard opens them by writing into the context-menu store directly
  — no callback props needed.
-->
<script lang="ts">
  import type { TerminalInstance } from '../../terminal';
  import { activeTermId, availableRoles, terminals, termOrder, removeTerminal, switchTerminal, isCodexCommand, isOpenCodeCommand } from '../../terminal';
  import { computeAgentState } from '../../terminal-agent-state';
  import { titleOf } from '../../mood';
  import { setTermInGrid, applyTermGridLayout, termLayoutMode } from '../../terminal-grid';
  import { bumpTerminals, terminalsTick } from '../../stores/terminals';
  import { openCardMenu, titleEditorTermId } from './stores/context-menu';
  import { effectiveLocale } from '../../i18n/locale';
  import { t, strings } from '../../i18n/strings';

  let customAvatarLoaded = $state(false);
  let customAvatarSrc = $state('');
  $effect(() => {
    const sprite = config?.sprite;
    if (!sprite?.startsWith('custom:')) { customAvatarLoaded = false; return; }
    customAvatarLoaded = false;
    const role = sprite.slice(7);
    const dir = '/Users/ly.x/.crew-deck/avatars';
    const exts = ['png', 'gif', 'webp', 'jpg'];
    void (async () => {
      const w = window as any;
      for (const ext of exts) {
        const path = `${dir}/${role}.${ext}`;
        try {
          const result = await w.crewDeckAPI?.readFileBase64?.({ path });
          if (result) {
            const mime = ext === 'jpg' ? 'jpeg' : ext;
            customAvatarSrc = `data:image/${mime};base64,${result}`;
            customAvatarLoaded = true;
            return;
          }
        } catch {}
      }
    })();
  });

  import InlineTitleEditor from './InlineTitleEditor.svelte';
  import Modal from '../../components/Modal.svelte';

  interface Props {
    inst: TerminalInstance;
  }
  let { inst }: Props = $props();

  const COMPACT_NUDGE_PCT = 25;
  const GOSSIP_DISPLAY_TTL = 10_000;

  // Save & Compact flow state
  // Compact nudge — appears at ≥45% context. One click sends
  // /compact <note instruction>; Claude Code summarizes (preserving
  // continuation context) and continues the turn, so no separate
  // save-note / recall two-step flow is needed.
  let compactNudgeDismissed = $state(false);


  // Reactivity anchor: the terminals Map and its TerminalInstance fields
  // are plain JS (not $state proxies), so field mutations like
  // `inst.wsConnected = true` do NOT naturally trigger Svelte reruns.
  // We subscribe to the same tick signal the parent uses — every
  // bumpTerminals() call flips `_tick`, which every $derived below
  // reads via `void _tick` to anchor its dependency set. On tick change
  // Svelte re-runs each derived and the template re-renders with the
  // fresh field values. This is the bridge between the imperative
  // mutation world and Svelte's signal world for the duration of the
  // migration.
  let _tick = $state(0);
  terminalsTick.subscribe((v) => (_tick = v));

  // Per-field tick-anchored aliases. Svelte 5's $derived compares
  // values with Object.is(), so a derived that returned `inst` (same
  // object reference) on every tick never notified downstream — template
  // reads like `{inst.contextPercent}` never re-evaluated and field
  // mutations were invisible. Wrapping each field in its own derived
  // that reads _tick makes the return value the PRIMITIVE (or inner
  // ref) — Svelte diffs per-field and notifies when the value actually
  // changes.
  const contextPercent = $derived((void _tick, inst.contextPercent));
  const contextPercentStale = $derived((void _tick, inst.contextPercentStale));
  // Trustworthy when EITHER the crew-statusline marker has fired (so the
  // value is authoritatively from THIS session's last turn) OR the user
  // has typed in this terminal (proving the jsonl-poller binding tracks
  // a live session). While neither holds, the percentage is jsonl-derived
  // from a binding that may have latched onto a previous session's
  // transcript — hide the bar entirely instead of surfacing a phantom %.
  const contextTrustworthy = $derived((void _tick,
    !!inst.hasCrewStatusline || !inst.contextPercentStale
  ));
  const unreadMessages = $derived((void _tick, inst.unreadMessages || 0));
  const gossipFrom = $derived((void _tick, inst.gossipFrom));
  const inGrid = $derived((void _tick, inst.inGrid));
  const lastTask = $derived((void _tick, inst.lastTask));
  const activeSubagents = $derived((void _tick, inst.activeSubagents || []));
  const wsConnected = $derived((void _tick, inst.wsConnected));
  const role = $derived((void _tick, inst.role));

  const config = $derived((void _tick, availableRoles.find((r) => r.role === inst.role)));
  const avatar = $derived((void _tick, config?.avatar || (inst.role === 'manager' ? '👔' : inst.role ? '🤖' : '🖥️')));
  const displayName = $derived((void _tick, config?.role || inst.label));
  const isActive = $derived((void _tick, inst.id === activeTermId));
  const isMgr = $derived((void _tick, inst.role === 'manager' || config?.tag === 'manager'));
  const isGossiped = $derived((void _tick, !!inst.gossipAt && Date.now() - inst.gossipAt < GOSSIP_DISPLAY_TTL));
  const roleTitle = $derived((void _tick, titleOf(inst.role)));
  const spriteState = $derived((void _tick, computeAgentState(inst)));
  const lastStopRelative = $derived.by(() => {
    void _tick;
    const ts = inst.lastStopAt || inst.lastActivityAt;
    if (!ts) return { text: '—', cls: 'stale' };
    const diff = Date.now() - ts;
    if (diff < 30_000) return { text: 'now', cls: 'recent' };
    if (diff < 300_000) return { text: `${Math.floor(diff / 60_000)}m`, cls: 'warm' };
    if (diff < 3_600_000) return { text: `${Math.floor(diff / 60_000)}m`, cls: 'stale' };
    return { text: `${Math.floor(diff / 3_600_000)}h`, cls: 'stale' };
  });
const cliLabel = $derived.by(() => {
  void _tick;
  const cmd = config?.startCommand || '';
  if (!cmd) return '';
  if (isOpenCodeCommand(cmd)) return 'opencode';
  if (isCodexCommand(cmd)) return 'codex';
  if (/(?:^|[\s"'(=])(?:[\w./-]*\/)?claude(?:\s|$)/.test(cmd)) return 'claude';
  return '';
});
  const hasTitle = $derived(!!roleTitle);
  const accent = $derived((void _tick, config?.color));

  // Context bar — mirror of the existing innerHTML build. Split into
  // computed pieces so the template stays readable.
  const mb = $derived((void _tick, inst.transcriptSizeBytes / (1024 * 1024)));
  const sizeStr = $derived(mb >= 1 ? `${mb.toFixed(1)}M` : mb > 0 ? `${Math.round(mb * 1024)}K` : '');
  const sizeClass = $derived(mb >= 20 ? 'danger' : mb >= 10 ? 'warn' : '');
  // Suppress display when context % is in the auto-compact noise band
  // (≥ STALE_HIGH_PCT). Reasoning: Claude auto-compacts at ~83.5% raw
  // (≈ 100% normalised). The marker we'd show in this band is almost
  // always a snapshot of the ~1-second window before auto-compact
  // fires — values the user never observes in real interactive use.
  // Worse, Claude doesn't always repaint the post-compact statusline
  // to the PTY (no visible state change while idle), so the high value
  // can persist for the entire idle period as a phantom. Better to
  // hide the bar than show a number the user knows is wrong.
  const STALE_HIGH_PCT = 95;
  const ctxNoiseBand = $derived(
    (void _tick, inst.contextPercent !== null && inst.contextPercent >= STALE_HIGH_PCT)
  );
  const pctClass = $derived((void _tick,
    inst.contextPercent === null ? '' :
    inst.contextPercent >= 80 ? 'danger' :
    inst.contextPercent >= 60 ? 'warn' : 'ok'
  ));
  const ctxTooltip = $derived.by(() => {
    void _tick;
    if (inst.contextPercent === null) return '';
    if (ctxNoiseBand) return `Context near auto-compact threshold — value suppressed (was ${inst.contextPercent}%)`;
    const base = inst.contextPercentStale
      ? `Claude context ${inst.contextPercent}% (from previous session — updates on next turn)`
      : `Claude context ${inst.contextPercent}%`;
    const sizeTip = sizeStr
      ? ` · transcript ${sizeStr}B${mb >= 10 ? ' (getting big)' : ''}`
      : '';
    return base + sizeTip;
  });

  // Class string mirrors the vanilla template order. Keep each flag on
  // its own conditional so we don't silently drop one during a refactor.
  const cardClass = $derived((void _tick,
    'agent-card' +
    (isActive ? ' active' : '') +
    (isMgr ? ' manager' : '') +
    (inst.role && !isMgr ? ' worker-child' : '') +
    (inst.completedMarker ? ' completed' : '') +
    (inst.inGrid ? ' in-grid' : '') +
    (inst.hasError ? ' has-error' : '') +
    (isGossiped ? ' gossiped' : '') +
    (hasTitle ? ' has-title' : '') +
    (!inst.role ? ' shell-card' : '') +
    (accent ? ' has-accent' : '')
  ));

  const taskPreview = $derived((void _tick,
    inst.lastTask ? inst.lastTask.slice(0, 30) + (inst.lastTask.length > 30 ? '…' : '') : ''
  ));

  // Model indicator — inst.currentModel (updated on switch), fallback to config
  const currentModel = $derived.by(() => {
    void _tick;
    if (inst.currentModel) return inst.currentModel;
    const cmd = config?.startCommand || '';
    const m = cmd.match(/(?:--model|-m)\s+(?:"([^"]+)"|'([^']+)'|(\S+))/)
      || cmd.match(/(?:--model|-m)\s+(\S+)/);
    if (!m) return '';
    return (m[1] || m[2] || m[3] || '');
  });
  const shortModel = $derived(currentModel);
  // Badge stays clickable even when we can't extract a current model
  // from the user's startCommand (custom wrappers without --model). The
  // pty-side replaceModelInCmd will auto-append --model X on switch, so
  // the entry point should always be available — better to fail loudly
  // on relaunch than silently hide the button forever. Empty-state label
  // signals "no model detected" without claiming a value.
  const modelBadgeLabel = $derived(shortModel || 'model');
  let modelPickerOpen = $state(false);
  let modelOptions: string[] = $state([]);

  function openModelPicker(e: MouseEvent): void {
    e.stopPropagation();
    const cmd = config?.startCommand || '';
    const isOpencode = /(?:^|[\s"'(=])(?:[\w./-]*\/)?opencode(?:\s|$)/.test(cmd);
    const listKey = isOpencode ? 'opencodeModelList' : 'modelList';
    chrome.storage.local.get(listKey, (r) => {
      modelOptions = Array.isArray(r[listKey]) ? r[listKey] : [];
      modelPickerOpen = true;
    });
  }

  function selectModel(model: string): void {
    modelPickerOpen = false;
    if (!inst.role || !inst.ws || inst.ws.readyState !== WebSocket.OPEN) return;
    inst.ws.send(JSON.stringify({ type: 'switch_model', model }));
  }

  const cardTitle = $derived((void _tick,
    (inst.hasError && inst.lastErrorSnippet ? `⚠️ ${inst.lastErrorSnippet}` : '')
  ));

  // ---- Event handlers ----
  function onCardClick(e: MouseEvent): void {
    const t = e.target as HTMLElement;
    if (t.closest('.agent-card-close')) return;
    switchTerminal(inst.id);
  }

  function onContextMenu(e: MouseEvent): void {
    e.preventDefault();
    e.stopPropagation();
    openCardMenu(e.clientX, e.clientY, inst);
  }

  function onCloseClick(e: MouseEvent): void {
    e.stopPropagation();
    removeTerminal(inst.id);
  }

  function onCompactClick(e: MouseEvent): void {
    e.stopPropagation();
    if (compactNudgeDismissed) return;
    compactNudgeDismissed = true;
    if (!inst.ws || inst.ws.readyState !== WebSocket.OPEN) return;
    const cmd = config?.startCommand || '';
    if (isOpenCodeCommand(cmd)) {
      // opencode TUI: Ctrl+X then c triggers manual compact.
      // Send as two separate writes with a 40ms gap so the TUI registers
      // the Ctrl+X prefix before the `c` continuation byte arrives.
      inst.ws.send('\x18');
      setTimeout(() => { if (inst.ws?.readyState === WebSocket.OPEN) inst.ws.send('c'); }, 40);
      return;
    }
    const PASTE_BEGIN = '\x1b[200~';
    const PASTE_END = '\x1b[201~';
    const prompt = '/compact Summarize current state, key decisions, and the next step, then continue.';
    inst.ws.send(PASTE_BEGIN + prompt + PASTE_END + '\r');
  }

  // Drag-to-reorder. termOrder mutation mirrors the vanilla code — the
  // reorder is purely presentational, so the store bump triggers the
  // sidebar to re-render the new order.
  function onDragStart(e: DragEvent): void {
    if (!e.dataTransfer) return;
    e.dataTransfer.setData('text/plain', `crew:${inst.id}:${inst.role || ''}`);
    e.dataTransfer.effectAllowed = 'move';
    (e.currentTarget as HTMLElement).classList.add('dragging');
  }
  function onDragEnd(e: DragEvent): void {
    (e.currentTarget as HTMLElement).classList.remove('dragging');
  }
  function onDragOver(e: DragEvent): void {
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
    (e.currentTarget as HTMLElement).classList.add('drag-over');
  }
  function onDragLeave(e: DragEvent): void {
    // Guard against nested-child dragleave: only clear when the cursor
    // actually leaves the card (not when crossing into a child element
    // like close button, name picker, model badge, etc.).
    const relatedTarget = e.relatedTarget;
    const card = e.currentTarget as HTMLElement;
    if (!(relatedTarget instanceof Node) || !card.contains(relatedTarget)) {
      card.classList.remove('drag-over');
    }
  }
  function onDrop(e: DragEvent): void {
    e.preventDefault();
    (e.currentTarget as HTMLElement).classList.remove('drag-over');
    const raw = e.dataTransfer?.getData('text/plain') ?? '';
    const m = raw.match(/^crew:(\d+):/);
    const fromId = m ? Number(m[1]) : Number(raw);
    const toId = inst.id;
    if (fromId === toId || !fromId) return;
    if (!termOrder.includes(fromId)) termOrder.push(fromId);
    if (!termOrder.includes(toId)) termOrder.push(toId);
    const fromIdx = termOrder.indexOf(fromId);
    termOrder.splice(fromIdx, 1);
    const toIdx = termOrder.indexOf(toId);
    termOrder.splice(toIdx, 0, fromId);
    chrome.storage.local.set({ termOrder });
    bumpTerminals();
    if (termLayoutMode === 'grid') applyTermGridLayout();
  }
</script>

<!-- Classes + data attribute exactly match the vanilla card so the
     global agent-sidebar.css stylesheet keeps matching. --role-accent
     is only set when the role config has a color.

     a11y note: the card is a div with click but contains nested
     interactive children (close button, name picker, grid checkbox,
     model badge, compact nudge). Promoting it to <button> would create
     invalid nested-button HTML. Keyboard nav for sidebar selection
     happens via Cmd+K (palette) and Cmd+1..9 (slot switch); this card
     itself isn't part of the Tab order. -->
<!-- svelte-ignore a11y_click_events_have_key_events -->
<div
      class={`${cardClass} hover-surface`}
  data-term-id={inst.id}
  data-role={role}
  title={cardTitle}
  style={accent ? `--role-accent: ${accent}` : undefined}
  draggable="true"
  onclick={onCardClick}
  oncontextmenu={onContextMenu}
  ondragstart={onDragStart}
  ondragend={onDragEnd}
  ondragover={onDragOver}
  ondragleave={onDragLeave}
  ondrop={onDrop}
  role="button"
  tabindex="-1"
>
  <!-- Close × (top-right) — only rendered when >1 terminal exists, so
       the last one can't be accidentally closed. `terminals.size` is a
       plain Map read; we anchor it on _tick so the button appears /
       disappears when terminals are added / removed. -->
  {#if (void _tick, terminals.size > 1)}
    <button
      type="button"
      class="agent-card-close"
      title={$strings.tooltip.closeTerminal}
      onclick={onCloseClick}
    >×</button>
  {/if}

  {#if cliLabel}
    <span class="agent-card-cli-label cli-{cliLabel}" title={`CLI: ${cliLabel}`}>{cliLabel}</span>
  {/if}

  <!-- Unread badge (📨 N) — orange pill top-right under close ×. -->
  {#if unreadMessages > 0}
    <span
      class="agent-card-unread"
      title={`${unreadMessages} unread message${unreadMessages === 1 ? '' : 's'}`}
    >📨 {unreadMessages}</span>
  {/if}

  <!-- Compact nudge — appears at ≥45% context. One click fires /compact with
       a continuation-note instruction; dismissed after press. -->
  {#if !compactNudgeDismissed && role && contextPercent !== null && contextPercent >= COMPACT_NUDGE_PCT}
    <button
      type="button"
      class="agent-card-compact-nudge"
      title={`Context ${contextPercent}% — compact and continue`}
      onclick={onCompactClick}
    >📋</button>
  {/if}

  <!-- Gossip eyeball — peer's PTY mentioned this role by name. -->
  {#if isGossiped}
    <span
      class="agent-card-gossip"
      title={gossipFrom ? `Mentioned by ${gossipFrom}` : 'Someone mentioned you'}
    >👀</span>
  {/if}

  <!-- Avatar wrapper: sprite-or-emoji, plus the inline title pill that
       floats above the sprite's head. Title rendering lives INSIDE the
       avatar wrapper so it's absolute-positioned relative to the sprite,
       not the card, keeping clear of the corner indicator dots. -->
    <div class="agent-card-avatar ctx-ring-{pctClass || 'none'}" style={contextPercent !== null && contextTrustworthy && !ctxNoiseBand ? `--ctx-pct:${contextPercent}%` : ''}>
     <div class="agent-card-last-stop {lastStopRelative.cls}">{lastStopRelative.text}</div>
     {#if config?.sprite}
       {#if config.sprite.startsWith('custom:')}
         {#if customAvatarLoaded}
          <img
            class="avatar-static {spriteState}"
            src={customAvatarSrc}
            alt=""
          />
         {:else}
           <div class="avatar-static {spriteState}" style="width:32px;height:48px;"></div>
         {/if}
       {:else}
         <div
           class="avatar-sprite {spriteState}"
           style={`background-image: url('./assets/avatars/${config.sprite}.png')`}
        ></div>
      {/if}
    {:else}
      {avatar}
    {/if}
    {#if roleTitle}
      <div class="agent-card-title" title={roleTitle}>{roleTitle}</div>
    {/if}
  </div>

  <div class="agent-card-info">
    <div
      class="agent-card-name"
      title={displayName}
    >{displayName}</div>

    {#if role && !isCodexCommand(config?.startCommand || '')}
      <button
        type="button"
        class="agent-card-model"
        class:model-badge-empty={!shortModel}
        title={currentModel || 'No model detected in startCommand — click to pick. Switching will auto-append `--model <name>` on relaunch.'}
        onclick={openModelPicker}
      >{modelBadgeLabel} <span class="model-arrow">▾</span></button>
    {/if}

    {#if contextPercent !== null && contextTrustworthy && !ctxNoiseBand}
      <div class="agent-card-ctx-bar" title={`Context ${contextPercent}%`}>
        <div
          class="agent-card-ctx-bar-fill"
          style={`width:${contextPercent}%; background:${pctClass === 'danger' ? 'var(--danger)' : pctClass === 'warn' ? 'var(--warning)' : 'var(--accent)'}`}
        ></div>
      </div>
    {/if}
  </div>

  {#if lastTask}
    <div class="agent-card-task" title={lastTask}>{taskPreview}</div>
  {/if}

  {#if activeSubagents.length > 0}
    <div class="agent-card-subagents">
      {#each activeSubagents as sub}
        <div class="subagent-row" title={sub.description}>⑂ {sub.description.slice(0, 35)}{sub.description.length > 35 ? '…' : ''}</div>
      {/each}
    </div>
  {/if}

  {#if $titleEditorTermId === inst.id && inst.role}
    <!-- Rendered inside .agent-card so its absolute positioning
         (left/right/bottom: 4px) anchors to this card. Reuses the
         .agent-card-title-input class from agent-sidebar.css. -->
    <InlineTitleEditor role={inst.role} />
  {/if}
</div>

<!-- Model picker modal — opens when clicking the model badge on a role-assigned card. -->
<Modal
  bind:open={modelPickerOpen}
  title={`Switch model — ${displayName}`}
  maxWidth="380px"
  onClose={() => (modelPickerOpen = false)}
>
  {#snippet children()}
    {#if modelOptions.length > 0}
      <div class="model-picker-list">
        {#each modelOptions as m}
          <button
            type="button"
            class="model-picker-option"
            class:active={currentModel === m}
            onclick={() => selectModel(m)}
          >
            <span class="model-picker-name">{m}</span>
          </button>
        {/each}
      </div>
    {:else}
      <p class="model-picker-empty">No models configured — add in Settings</p>
    {/if}
  {/snippet}
</Modal>
