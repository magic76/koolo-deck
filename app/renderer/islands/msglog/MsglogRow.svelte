<!--
  Single msglog entry — card-based layout with type-specific left border,
  meta row (avatar + from → to + type tag), markdown body, and footer
  with timestamp + Reply/Copy actions. Takes the previous message as a
  prop so canMergeHead can hide the meta row when the same sender
  continues a burst.

  Click-to-jump: replies scroll their parent into view + flash. Callback
  prop `onJumpToParent` lets the panel root own the smooth-scroll.
  Reply button prefills the chat input via `onReply` callback.
-->
<script lang="ts">
  import MsglogBody from './MsglogBody.svelte';
  import {
    canMergeHead, fmtRelative, roleHue, getRoleCfg, classifyType,
    type AgentMessage,
  } from './store';
  import { enterPeek } from '../../chat-mode';
  import { effectiveLocale } from '../../i18n/locale';
  import { t, strings } from '../../i18n/strings';

  const s = $derived($strings);
  void $effectiveLocale;

  let {
    message,
    prev,
    onJumpToParent,
    onReply,
  }: {
    message: AgentMessage;
    prev: AgentMessage | null;
    onJumpToParent?: (parentId: number) => void;
    onReply?: (m: AgentMessage) => void;
  } = $props();

  let chatMode = $state(document.body.classList.contains('chat-mode'));
  $effect(() => {
    const obs = new MutationObserver(() => {
      chatMode = document.body.classList.contains('chat-mode');
    });
    obs.observe(document.body, { attributes: true, attributeFilter: ['class'] });
    return () => obs.disconnect();
  });

  const merged = $derived(!chatMode && canMergeHead(prev, message));
  const roleCfg = $derived(getRoleCfg(message.from));
  const hue = $derived(roleHue(message.from));
  const isThreadRoot = $derived(message.replyTo == null);
  const isReply = $derived(message.replyTo != null);
  const msgType = $derived(classifyType(message));
  const typeLabel = $derived(message.kind === 'report' ? 'Report' : msgType.charAt(0).toUpperCase() + msgType.slice(1));

  let copied = $state(false);

  function onEntryClick(e: MouseEvent): void {
    if (!isReply || message.replyTo == null) return;
    if ((e.target as HTMLElement).closest('button')) return;
    onJumpToParent?.(message.replyTo);
  }

  function onAvatarClick(e: MouseEvent): void {
    e.stopPropagation();
    if (!message.from) return;
    enterPeek(message.from);
  }

  function onReplyClick(e: MouseEvent): void {
    e.stopPropagation();
    onReply?.(message);
  }

  async function onCopyClick(e: MouseEvent): Promise<void> {
    e.stopPropagation();
    try {
      await navigator.clipboard.writeText(message.rawContent || message.content);
      copied = true;
      setTimeout(() => { copied = false; }, 1200);
    } catch { /* clipboard denied */ }
  }

  function toLabel(to: string): string {
    if (to === '*') return s.msglog.broadcastLabel;
    if (to.startsWith('tag:')) return to;
    return to;
  }
</script>

<div
  class="msglog-entry msg-card msg-{msgType}"
  class:urgent={message.priority === 'urgent'}
  class:reply={isReply}
  class:merged
  class:clickable={isReply}
  class:from-user={message.from === 'user'}
  data-msg-id={message.id}
  data-msg-kind={message.kind || 'message'}
  data-task-id={message.taskId || undefined}
  style="--role-hue: {hue};"
  title={isReply ? s.msglog.jumpToParentTitle(message.replyTo!) : undefined}
  onclick={onEntryClick}
  role="presentation"
>
  {#if !merged}
    <div class="msg-meta">
      {#if message.from !== 'user'}
        <div
          class="msg-avatar"
          class:clickable-avatar={!!message.from}
          title={message.from ? s.msglog.peekTitle(message.from) : undefined}
          onclick={message.from ? onAvatarClick : undefined}
          role="presentation"
        >
          {#if roleCfg?.avatar}
            {roleCfg.avatar}
          {:else}
            {(message.from || '?').slice(0, 2).toUpperCase()}
          {/if}
        </div>
      {/if}
      {#if message.kind === 'report'}
        <span class="msg-status" class:failed={message.status === 'failed'}>
          {message.status === 'failed' ? '✗' : '✓'}
        </span>
      {/if}
      <span class="msg-from">{message.from}</span>
      <span class="msg-arrow">→</span>
      <span class="msg-to">{toLabel(message.to)}</span>
      <span class="msg-type-tag tag-{msgType}">{typeLabel}</span>
    </div>
  {/if}

  <MsglogBody content={message.content} rawContent={message.rawContent} />

  <div class="msg-footer">
    <span class="msg-time" title={new Date(message.timestamp).toLocaleString()}>
      {fmtRelative(message.timestamp)}
    </span>
    <div class="msg-actions">
      <button
        type="button"
        class="act-btn"
        onclick={onReplyClick}
        onpointerdown={(e) => e.stopPropagation()}
      >{s.msglog.reply}</button>
      <button
        type="button"
        class="act-btn"
        onclick={onCopyClick}
        onpointerdown={(e) => e.stopPropagation()}
      >{copied ? s.msglog.copied : s.msglog.copy}</button>
    </div>
  </div>
</div>

<style>
  .msglog-entry {
    background: color-mix(in srgb, var(--fg) 2%, transparent);
    border: 1px solid color-mix(in srgb, var(--fg) 5%, transparent);
    border-radius: 6px;
    padding: 10px 12px;
    margin: 0 10px 8px;
    transition: background 0.15s, border-color 0.15s;
    position: relative;
  }
  .msglog-entry.msg-reply {
    border-left: 3px solid #4ec9b0;
    background: rgba(78, 201, 176, 0.04);
  }
  .msglog-entry.msg-handoff {
    border-left: 3px solid #4a90e2;
    background: rgba(74, 144, 226, 0.04);
  }
  .msglog-entry.msg-broadcast {
    border-left: 3px solid #f0a848;
    background: rgba(240, 168, 72, 0.04);
  }
  .msglog-entry:hover {
    background: color-mix(in srgb, var(--fg) 5%, transparent);
    border-color: color-mix(in srgb, var(--fg) 10%, transparent);
  }
  .msglog-entry.merged {
    padding-top: 6px;
    margin-top: -4px;
  }
  .msglog-entry.clickable { cursor: pointer; }
  .msglog-entry.urgent {
    border-left: 3px solid #c85a5a;
    background: rgba(200, 90, 90, 0.08);
  }
  .msglog-entry.from-user {
    background: rgba(60, 100, 200, 0.12);
  }
  .msglog-entry.from-user .msg-meta {
    justify-content: flex-end;
  }

  .msg-meta {
    display: flex;
    align-items: center;
    gap: 6px;
    margin-bottom: 6px;
  }
  .msg-avatar {
    width: 18px;
    height: 18px;
    border-radius: 50%;
    background: var(--bg-elev-2);
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 10px;
    flex-shrink: 0;
    color: var(--fg);
  }
  .msg-avatar.clickable-avatar {
    cursor: pointer;
    transition: filter 0.1s;
  }
  .msg-avatar.clickable-avatar:hover {
    filter: brightness(1.3);
    box-shadow: 0 0 0 2px hsl(var(--role-hue), 60%, 55%);
  }
  .msg-status {
    font-size: 10px;
    color: var(--success);
  }
  .msg-status.failed {
    color: #c85a5a;
  }
  .msg-from {
    color: var(--success);
    font-weight: 600;
    font-size: 10.5px;
  }
  .msg-arrow {
    color: var(--fg-faint);
    font-size: 10px;
  }
  .msg-to {
    color: var(--fg-muted);
    font-size: 10.5px;
  }
  .msg-type-tag {
    font-size: 9px;
    padding: 1px 5px;
    border-radius: 3px;
    text-transform: uppercase;
    letter-spacing: 0.3px;
    font-weight: 600;
    margin-left: auto;
  }
  .msg-type-tag.tag-reply {
    background: rgba(78, 201, 176, 0.15);
    color: var(--success);
  }
  .msg-type-tag.tag-handoff {
    background: rgba(74, 144, 226, 0.15);
    color: var(--accent);
  }
  .msg-type-tag.tag-broadcast {
    background: rgba(240, 168, 72, 0.15);
    color: #f0a848;
  }

  .msg-footer {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-top: 6px;
    font-size: 9px;
    color: var(--fg-faint);
  }
  .msg-actions {
    margin-left: auto;
    display: flex;
    gap: 4px;
  }
  .act-btn {
    background: transparent;
    border: 1px solid color-mix(in srgb, var(--fg) 6%, transparent);
    color: var(--fg-faint);
    padding: 1px 6px;
    border-radius: 3px;
    font-size: 9px;
    cursor: pointer;
    transition: color 0.15s, border-color 0.15s;
    font-family: inherit;
  }
  .act-btn:hover {
    color: var(--fg);
    border-color: color-mix(in srgb, var(--fg) 15%, transparent);
  }

  :global(.msglog-entry.flash) {
    animation: msglog-flash 1.5s ease-out;
  }
  @keyframes msglog-flash {
    0%   { background: rgba(158, 196, 232, 0.35); }
    100% { background: transparent; }
  }
</style>
