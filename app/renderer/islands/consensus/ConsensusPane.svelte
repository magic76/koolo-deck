<script lang="ts">
  import { consensusState, pendingCount, sendSelect, sendUnselect, sendDiscuss, sendClear, sendCheck, sendReset } from './store';
  import { strings } from '../../i18n/strings';

  const s = $derived($strings);
  let editingId = $state<string | null>(null);
  let editKind = $state<'rebut' | 'ask'>('ask');
  let editText = $state('');
  let editOptionId = $state<string | ''>('');
  let editImage = $state<string | null>(null);
  let draftSelections = $state<Record<string, string>>({});
  let demoHtml = $state<string | null>(null);

  function esc(s: string): string {
    const d = document.createElement('div');
    d.textContent = s;
    return d.innerHTML;
  }

  function openDemo(html: string) {
    demoHtml = html;
  }
  function closeDemo() {
    demoHtml = null;
  }

  function portal(node: HTMLElement) {
    document.body.appendChild(node);
    return {
      destroy() {
        if (node.parentElement === document.body) node.remove();
      },
    };
  }

  function startRebut(did: string, oid: string) {
    editingId = did + '_' + oid;
    editKind = 'rebut';
    editText = '';
    editOptionId = oid;
  }
  function startAsk(did: string, oid: string) {
    editingId = did + '_' + oid + '_ask';
    editKind = 'ask';
    editText = '';
    editOptionId = oid;
    editImage = null;
  }
  async function submitDiscuss(did: string) {
    if (!editText.trim() && !editImage) { editingId = null; return; }
    sendDiscuss(did, editKind, editText, editOptionId || undefined, editImage);
    editingId = null;
    editText = '';
    editImage = null;
  }
  function cancelDiscuss() {
    editingId = null;
    editText = '';
    editImage = null;
  }
  function choose(did: string, oid: string) {
    // Optimistic: mark locally so the UI shows the selection immediately,
    // then send. The server's consensus_update confirms via d.selected.
    // Previously this was draft-only + a separate submit button — users
    // hit "select" and saw no response because the submit button lived
    // below the option list and was easy to miss.
    draftSelections[did] = oid;
    sendSelect(did, oid);
  }
  function submitChoice(did: string) {
    const optionId = draftSelections[did];
    if (!optionId) return;
    sendSelect(did, optionId);
    delete draftSelections[did];
  }
  function onImage(event: Event) {
    const file = (event.currentTarget as HTMLInputElement).files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => { editImage = typeof reader.result === 'string' ? reader.result : null; };
    reader.readAsDataURL(file);
  }
</script>

<div id="consensus-panel">
  <div id="consensus-header">
    <span class="title">{s.consensus.panelTitle}</span>
    <span class="count">{$pendingCount > 0 ? `(${$pendingCount})` : ''}</span>
    <span style="flex:1"></span>
    {#if $consensusState.decisions.length > 0}
      <span class="count">{$consensusState.decisions.length} {s.consensus.decisions}</span>
    {/if}
  </div>

  {#if $consensusState.decisions.length === 0}
    <div class="empty">{s.consensus.emptyState}</div>
  {:else}
    {#each $consensusState.decisions as d (d.id)}
      <div class="card" class:resolved={d.selected}>
        {#if d.ownerRole}<div class="owner">{d.ownerRole}</div>{/if}
        <div class="q">
          {#if d.selected}<span class="check">✓</span>{/if}
          {d.question}
          {#if d.selected}
            <button class="unselect" onclick={() => sendUnselect(d.id)}>↶</button>
          {/if}
        </div>
        {#if d.userProposed && d.options.length === 0}
          <div class="waiting">{s.proposeTopic.waiting}</div>
        {/if}
        {#each d.options as o (o.id)}
          <div class="opt" class:selected={d.selected === o.id} class:recommended={o.recommended}>
            <div class="opt-head">
              {#if o.recommended}<span class="rec">{s.consensus.recommended}</span>{/if}
              <span class="opttxt">{o.text}</span>
            </div>
            {#if o.demo}
              <button class="demo" onclick={() => openDemo(o.demo!)}>{s.consensus.viewDemo} ▸</button>
            {:else}
              <button class="demo" onclick={() => sendDiscuss(d.id, 'requestDemo', s.consensus.requestDemo, o.id)}>{s.consensus.requestDemo} ▸</button>
            {/if}
            {#if !d.selected}
              <div class="opt-acts">
                <button class="primary" class:selected-choice={draftSelections[d.id] === o.id} onclick={() => choose(d.id, o.id)}>{s.consensus.select}</button>
                <button class="rebut" onclick={() => startRebut(d.id, o.id)}>{s.consensus.rebut}</button>
                <button class="ask" onclick={() => startAsk(d.id, o.id)}>{s.consensus.ask}</button>
              </div>
            {/if}
            {#if editingId === d.id + '_' + o.id}
              <div class="inline-edit">
                <textarea bind:value={editText} placeholder={s.consensus.rebutPlaceholder} rows="2"></textarea>
                <input type="file" accept="image/*" onchange={onImage} />
                <div class="edit-acts">
                  <button class="primary" onclick={() => submitDiscuss(d.id)}>{s.consensus.send}</button>
                  <button onclick={cancelDiscuss}>{s.consensus.cancel}</button>
                </div>
              </div>
            {/if}
          </div>
        {/each}
        <div class="card-acts">
          <button class="clear" onclick={() => sendClear(d.id)}>{s.consensus.clear}</button>
          <button class="check" onclick={() => sendCheck(d.id)}>{s.consensus.check}</button>
        </div>
        {#if editingId === d.id + '_' + editOptionId + '_ask'}
          <div class="inline-edit">
            <textarea bind:value={editText} placeholder={s.consensus.askPlaceholder} rows="2"></textarea>
            <input type="file" accept="image/*" onchange={onImage} />
            <div class="edit-acts">
              <button class="primary" onclick={() => submitDiscuss(d.id)}>{s.consensus.send}</button>
              <button onclick={cancelDiscuss}>{s.consensus.cancel}</button>
            </div>
          </div>
        {/if}
        {#if d.discussion.length > 0}
          <div class="discussion">
            {#each d.discussion as m}
  <div class="msg" class:agent={m.from === 'agent'} class:user={m.from === 'user'}>
                <span class="from">{m.from === 'agent' ? s.consensus.agent : s.consensus.you}</span>
                {#if m.option}<span class="opt-ref">[{m.option}]</span>{/if}
                <span class="text">{m.text}</span>
                {#if m.img}<img class="discussion-img" src={m.img} alt="" />{/if}
              </div>
            {/each}
          </div>
        {/if}
      </div>
    {/each}

    {#if $consensusState.status === 'reached'}
      <div class="reached-banner">
        <span>{s.consensus.reached}</span>
        <button class="clear-all" onclick={sendReset}>{s.consensus.reset}</button>
      </div>
    {/if}

  {/if}

  {#if demoHtml}
    <div
      class="demo-overlay modal-root"
      role="presentation"
      use:portal
      onclick={closeDemo}
      onkeydown={(e) => { if (e.key === 'Escape') closeDemo(); }}
    >
      <div
        class="demo-frame"
        role="dialog"
        aria-modal="true"
        aria-label={s.consensus.demoTitle}
        tabindex="-1"
        onclick={(e) => e.stopPropagation()}
        onkeydown={(e) => { if (e.key === 'Escape') closeDemo(); }}
      >
        <div class="demo-bar">
          <span>{s.consensus.demoTitle}</span>
          <button onclick={closeDemo}>×</button>
        </div>
        <iframe srcdoc={demoHtml} title={s.consensus.demoTitle} sandbox="allow-scripts allow-modals"></iframe>
      </div>
    </div>
  {/if}
</div>

<style>
  #consensus-panel { padding: 12px; max-width: 520px; }
  #consensus-header { display: flex; align-items: center; gap: 6px; margin-bottom: 12px; }
  #consensus-header .title { font-weight: 600; font-size: 14px; }
  #consensus-header .count { color: var(--warning, #d29922); font-size: 12px; }
  .reset-btn { font-size: 11px; padding: 2px 8px; }
  .check-btn { color: var(--accent, #3fb950); border-color: color-mix(in srgb, var(--accent, #3fb950) 40%, transparent); }
  .empty { color: var(--fg-muted, #7d8590); text-align: center; padding: 24px; font-size: 13px; }
  .card { background: var(--bg-elev-1, #161b22); border: 1px solid var(--border, #21262d); border-radius: 8px; padding: 12px; margin-bottom: 10px; }
  .card.resolved { opacity: .55; }
  .q { font-weight: 600; font-size: 13px; margin-bottom: 8px; display: flex; align-items: center; gap: 6px; }
  .owner { color: var(--fg-muted, #7d8590); font-size: 11px; font-weight: 400; margin-bottom: 4px; }
  .check { color: var(--accent, #3fb950); }
  .unselect { font-size: 11px; margin-left: auto; opacity: .6; }
  .opt { border: 1px solid var(--border, #21262d); border-radius: 6px; padding: 8px 10px; margin-bottom: 6px; }
  .waiting { color: var(--fg-muted, #7d8590); font-size: 12px; font-style: italic; padding: 6px 2px; }
  .opt.recommended { border-color: var(--warning, #d29922); background: color-mix(in srgb, var(--warning, #d29922) 8%, transparent); }
  .opt.selected { border-color: var(--accent, #3fb950); background: color-mix(in srgb, var(--accent, #3fb950) 8%, transparent); }
  .opt-head { display: flex; align-items: center; gap: 6px; }
  .rec { font-size: 10px; color: var(--warning, #d29922); border: 1px solid var(--warning, #d29922); border-radius: 3px; padding: 0 4px; }
  .opttxt { font-size: 13px; flex: 1; }
  .demo { font-size: 11px; color: var(--accent-blue, #58a6ff); border-color: color-mix(in srgb, var(--accent-blue, #58a6ff) 30%, transparent); margin-top: 6px; }
  .opt-acts { display: flex; gap: 6px; margin-top: 6px; }
  button { font: inherit; font-size: 12px; color: var(--fg, #e6edf3); background: var(--bg-elev-2, #21262d); border: 1px solid var(--border, #30363d); border-radius: 5px; padding: 4px 10px; cursor: pointer; }
  button:hover { background: var(--bg-elev-3, #2d333b); }
  button.primary { color: var(--accent, #3fb950); border-color: color-mix(in srgb, var(--accent, #3fb950) 40%, transparent); }
  button.selected-choice { background: color-mix(in srgb, var(--accent, #3fb950) 18%, transparent); }
  .submit-choice { display: block; margin: 8px 0 4px auto; font-weight: 600; }
  button.rebut { color: var(--warning, #d29922); border-color: color-mix(in srgb, var(--warning, #d29922) 30%, transparent); }
  .ask { font-size: 11px; margin-top: 4px; opacity: .7; }
  .card-acts { display: flex; justify-content: space-between; gap: 6px; margin-top: 6px; }
  .check { font-size: 11px; color: var(--accent, #3fb950); border-color: color-mix(in srgb, var(--accent, #3fb950) 40%, transparent); }
  .clear { font-size: 11px; opacity: .7; color: var(--danger, #f85149); }
  .inline-edit { margin-top: 8px; }
  textarea { width: 100%; font: inherit; font-size: 12px; color: var(--fg); background: var(--bg); border: 1px solid var(--border-strong, var(--border)); border-radius: 5px; padding: 6px; resize: vertical; }
  input[type="file"] { color: var(--fg); background: var(--bg); border: 1px solid var(--border-strong, var(--border)); border-radius: 5px; padding: 4px; margin-top: 6px; max-width: 100%; }
  .edit-acts { display: flex; gap: 6px; margin-top: 6px; }
  .discussion { margin-top: 8px; padding-top: 8px; border-top: 1px dashed var(--border, #21262d); }
  .msg { font-size: 12px; margin: 3px 0; }
  .msg .from { font-weight: 600; margin-right: 4px; }
  .msg.agent .from { color: var(--accent, #3fb950); }
  .msg.user .from { color: var(--warning, #d29922); }
  .msg .opt-ref { color: var(--accent-blue, #58a6ff); font-size: 11px; margin-right: 4px; }
  .discussion-img { display: block; max-width: 200px; margin-top: 4px; border-radius: 4px; }
  .reached-banner { display: flex; align-items: center; justify-content: space-between; gap: 8px; background: color-mix(in srgb, var(--accent, #3fb950) 15%, transparent); border: 1px solid var(--accent, #3fb950); color: var(--accent, #3fb950); padding: 8px; border-radius: 6px; text-align: center; font-weight: 600; margin-top: 8px; }
  .clear-all { color: var(--danger, #f85149); font-size: 11px; }

  .demo-overlay { position: fixed; inset: 0; background: rgba(0,0,0,.6); z-index: 10030; display: flex; align-items: center; justify-content: center; }
  .demo-frame { background: var(--bg-elev-1, #161b22); border: 1px solid var(--border, #30363d); border-radius: 8px; width: 92vw; max-width: 1100px; height: 86vh; overflow: hidden; display: flex; flex-direction: column; }
  .demo-bar { display: flex; align-items: center; justify-content: space-between; padding: 8px 12px; border-bottom: 1px solid var(--border, #30363d); }
  .demo-frame iframe { flex: 1; border: none; width: 100%; }
</style>
