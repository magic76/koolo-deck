<!-- Read-only message card: one metadata row and the message body. -->
<script lang="ts">
  import MsglogBody from './MsglogBody.svelte';
  import {
    fmtRelative, roleHue, getRoleCfg, classifyType,
    type AgentMessage,
  } from './store';
  import { enterPeek } from '../../chat-mode';
  import { effectiveLocale } from '../../i18n/locale';
  import { strings } from '../../i18n/strings';

  const s = $derived($strings);
  void $effectiveLocale;

  let {
    message,
    onJumpToParent,
  }: {
    message: AgentMessage;
    onJumpToParent?: (parentId: number) => void;
  } = $props();

  const roleCfg = $derived(getRoleCfg(message.from));
  const hue = $derived(roleHue(message.from));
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
      {#if msgType !== 'reply' || isReply}<span class="msg-type-tag tag-{msgType}">{typeLabel}</span>{/if}
      <span class="msg-time" title={new Date(message.timestamp).toLocaleString()}>
        {fmtRelative(message.timestamp)}
      </span>
      <button
        type="button"
        class="msg-copy"
        aria-label={s.msglog.copy}
        title={copied ? s.msglog.copied : s.msglog.copy}
        onclick={onCopyClick}
        onpointerdown={(e) => e.stopPropagation()}
      >
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          {#if copied}
            <path d="m5 12 4 4L19 6" />
          {:else}
            <rect x="8" y="8" width="13" height="13" rx="2" />
            <path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3" />
          {/if}
        </svg>
      </button>
  </div>
  <MsglogBody content={message.content} rawContent={message.rawContent} />
</div>

<style>
  .msglog-entry {
    background: color-mix(in srgb, var(--fg) 2%, transparent);
    border: 1px solid color-mix(in srgb, var(--fg) 5%, transparent);
    border-radius: 6px;
    padding: 5px 8px;
    margin: 0 8px 4px;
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
  .msglog-entry.clickable { cursor: pointer; }
  .msglog-entry.urgent {
    border-left: 3px solid #c85a5a;
    background: rgba(200, 90, 90, 0.08);
  }
  .msglog-entry.from-user {
    background: rgba(60, 100, 200, 0.12);
  }

  .msg-meta {
    display: flex;
    align-items: center;
    gap: 4px;
    margin-bottom: 3px;
    min-width: 0;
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
    flex-shrink: 0;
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

  .msg-from, .msg-to {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .msg-time {
    margin-left: auto;
    flex-shrink: 0;
    font-size: 9px;
    color: var(--fg-muted);
    white-space: nowrap;
  }
  .msg-copy {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    width: 18px;
    height: 18px;
    padding: 0;
    background: transparent;
    border: 0;
    border-radius: 3px;
    color: var(--fg-muted);
    cursor: pointer;
    opacity: 0;
    pointer-events: none;
  }
  .msglog-entry:hover .msg-copy,
  .msglog-entry:focus-within .msg-copy {
    opacity: 1;
    pointer-events: auto;
  }
  .msg-copy:hover { color: var(--fg); }
  .msg-copy:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }

  :global(.msglog-entry.flash) {
    animation: msglog-flash 1.5s ease-out;
  }
  @keyframes msglog-flash {
    0%   { background: rgba(158, 196, 232, 0.35); }
    100% { background: transparent; }
  }
</style>
