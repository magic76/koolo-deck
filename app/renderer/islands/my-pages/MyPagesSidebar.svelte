<!--
  My Pages — left sidebar section. Collapsible, auto-hides when the page
  list is empty so users without any ~/.config/crew-deck/user-pages/
  entries don't see an orphan header. Wires the live fs-watcher +
  live chunk/exit subscriptions because this component mounts once and
  stays mounted while the panel is open, whereas the main-view
  component may come and go as the user opens/closes pages.
-->
<script lang="ts">
  import { onMount } from 'svelte';
  import { get } from 'svelte/store';
  import {
    pages, currentPageId, sidebarCollapsed, exitBanner,
    openPage, closePage, appendOutput, getApi,
    type UserPage,
  } from './store';
  import { t, strings } from '../../i18n/strings';
  import { effectiveLocale } from '../../i18n/locale';

  const s = $derived($strings);
  void $effectiveLocale;

  function defaultIcon(type: UserPage['type']): string {
    return type === 'shell' ? '🖥' : type === 'exec' ? '⚡' : type === 'iframe' ? '🌐' : '📄';
  }

  function titleFor(p: UserPage): string {
    const suffix = p.type === 'shell' ? ' · shell'
      : p.type === 'exec' ? ' · exec'
      : p.type === 'iframe' ? ' · iframe'
      : ' · html';
    return p.name + suffix;
  }

  onMount(() => {
    const api = getApi();
    if (!api?.userPagesList) return;

    let unsubList: (() => void) | null = null;
    let unsubOutput: (() => void) | null = null;
    let unsubExit: (() => void) | null = null;

    void (async () => {
      try { pages.set(await api.userPagesList()); } catch { pages.set([]); }
    })();

    unsubList = api.onUserPagesUpdated?.((next) => {
      pages.set(next);
      // If the currently-open page disappeared, bail so the user isn't
      // staring at stale content.
      const cur = get(currentPageId);
      if (cur && !next.find((p) => p.id === cur)) closePage();
    }) ?? null;

    unsubOutput = api.onUserPagesOutput?.(({ id, chunk }) => {
      if (id !== get(currentPageId)) return;
      appendOutput(chunk);
    }) ?? null;

    unsubExit = api.onUserPagesExit?.(({ id, code }) => {
      if (id !== get(currentPageId)) return;
      exitBanner.set(`⏹ Process exited (code ${code ?? 'signal'})`);
    }) ?? null;

    return () => {
      unsubList?.();
      unsubOutput?.();
      unsubExit?.();
    };
  });

  let helpOpen = $state(false);

  function toggleCollapsed(): void {
    sidebarCollapsed.update((v) => !v);
  }

  function toggleHelp(e: MouseEvent): void {
    e.stopPropagation();
    helpOpen = !helpOpen;
  }

  async function deletePage(e: MouseEvent, p: UserPage): Promise<void> {
    e.stopPropagation();
    e.preventDefault();
    const api = getApi() as any;
    if (!api?.userPagesDelete) return;
    await api.userPagesDelete({ id: p.id });
    // Fallback refresh: the Rust side emits user-pages-updated after
    // delete, but if that event is ever dropped/lost the sidebar would
    // keep showing the deleted item. Re-list explicitly so the ✗ is
    // visibly effective either way.
    try { pages.set(await api.userPagesList()); } catch { /* list failed */ }
  }
</script>

{#if $pages.length > 0}
  <div class="section" class:collapsed={$sidebarCollapsed}>
    <div class="header-row">
      <button
        class="header"
        type="button"
        aria-expanded={$sidebarCollapsed ? 'false' : 'true'}
        onclick={toggleCollapsed}
      >
        <span class="caret">▾</span>
        <span>{s.myPages.sectionLabel}</span>
      </button>
      <button class="help-btn" type="button" title={s.myPages.howToAdd} onclick={toggleHelp}>?</button>
    </div>
    {#if helpOpen}
      <div class="help-popup">
        <div class="help-title">{s.myPages.helpTitleConfig}</div>
        <div class="help-body">
          <p>{@html s.myPages.createFolderHint}</p>
          <p><b>{s.myPages.helpTypesLabel}:</b></p>
          <ul>
            <li><b>exec</b> — {s.myPages.helpTypeExec}</li>
            <li><b>shell</b> — {s.myPages.helpTypeShell}</li>
            <li><b>iframe</b> — {s.myPages.helpTypeIframe}</li>
            <li><b>html</b> — {s.myPages.helpTypeHtml}</li>
          </ul>
          <p><b>{s.myPages.helpExampleLabel}:</b></p>
          <pre>{`{\n  "name": "Prod PRs",\n  "icon": "📋",\n  "type": "exec",\n  "cmd": "bash ~/scripts/prod-prs.sh",\n  "cwd": "~/git/mono"\n}`}</pre>
          <p><b>{s.myPages.helpFieldsLabel}:</b> name (required), icon, type (required), cmd (shell/exec), cwd, url (iframe), file (html), timeoutMs (exec)</p>
        </div>
        <button class="help-close" type="button" onclick={toggleHelp}>{s.myPages.gotIt}</button>
      </div>
    {/if}
    {#if !$sidebarCollapsed}
      <div class="list">
        {#each $pages as p (p.id)}
          <div
            class="item"
            class:active={$currentPageId === p.id}
            role="button"
            tabindex="0"
            title={titleFor(p)}
            onclick={() => openPage(p.id)}
            onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openPage(p.id); } }}
          >
            <span class="icon">{p.icon || defaultIcon(p.type)}</span>
            <span class="name">{p.name}</span>
            <!-- ✗ is its own button (NOT nested inside the item button) so its
                 onclick fires reliably. Nesting interactive content inside a
                 <button> is invalid HTML and WKWebView dropped the inner
                 click, making ✗ look dead. -->
            <button
              class="delete-btn"
              type="button"
              title={s.myPages.deletePage}
              onclick={(e) => deletePage(e, p)}
            >✗</button>
          </div>
        {/each}
      </div>
    {/if}
  </div>
{:else}
  <div class="section empty">
    <div class="header-row">
      <span class="header" title={s.myPages.emptyState}>
        <span class="caret-placeholder">▾</span>
        <span>{s.myPages.sectionLabel}</span>
      </span>
      <button class="help-btn" type="button" title={s.myPages.howToAdd} onclick={toggleHelp}>?</button>
    </div>
    {#if helpOpen}
      <div class="help-popup">
        <div class="help-title">{s.myPages.helpTitleEmpty}</div>
        <div class="help-body">
          <p>{s.myPages.introParagraph}</p>
          <p>{@html s.myPages.createFolderHint}</p>
          <p><b>{s.myPages.helpTypesLabel}:</b></p>
          <ul>
            <li><b>exec</b> — {s.myPages.helpTypeExec}</li>
            <li><b>shell</b> — {s.myPages.helpTypeShell}</li>
            <li><b>iframe</b> — {s.myPages.helpTypeIframe}</li>
            <li><b>html</b> — {s.myPages.helpTypeHtml}</li>
          </ul>
          <p><b>{s.myPages.helpExampleLabel}:</b></p>
          <pre>{`{\n  "name": "Prod PRs",\n  "icon": "📋",\n  "type": "exec",\n  "cmd": "bash ~/scripts/prod-prs.sh",\n  "cwd": "~/git/mono"\n}`}</pre>
          <p><b>{s.myPages.helpFieldsLabel}:</b> name (required), icon, type (required), cmd (shell/exec), cwd, url (iframe), file (html), timeoutMs (exec)</p>
        </div>
        <button class="help-close" type="button" onclick={toggleHelp}>{s.myPages.gotIt}</button>
      </div>
    {/if}
  </div>
{/if}

<style>
  .section {
    margin-bottom: 6px;
  }
  .header {
    display: flex;
    align-items: center;
    gap: 6px;
    width: 100%;
    background: transparent;
    border: none;
    color: var(--fg-muted);
    padding: 4px 8px;
    font-size: 10.5px;
    text-transform: uppercase;
    letter-spacing: 0.4px;
    font-weight: 600;
    cursor: pointer;
    text-align: left;
  }
  .header:hover { color: var(--fg); }
  .caret {
    display: inline-block;
    font-size: 8px;
    transition: transform 0.12s;
  }
  .section.collapsed .caret { transform: rotate(-90deg); }
  .list {
    display: flex;
    flex-direction: column;
    gap: 1px;
    padding: 2px 4px;
  }
  .item {
    display: flex;
    align-items: center;
    gap: 8px;
    background: transparent;
    border: none;
    color: var(--fg);
    padding: 5px 8px;
    border-radius: 4px;
    font-size: 12px;
    cursor: pointer;
    text-align: left;
    font-family: inherit;
  }
  .item:hover { background: var(--bg-elev-1); }
  .item.active {
    background: var(--accent-soft);
    color: var(--fg);
  }
  .icon {
    font-size: 13px;
    width: 16px;
    text-align: center;
  }
  .name {
    flex: 1;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .delete-btn {
    opacity: 0;
    color: var(--fg-muted);
    font-size: 11px;
    padding: 2px 4px;
    border-radius: 3px;
    transition: opacity 0.1s, color 0.1s;
  }
  .item:hover .delete-btn { opacity: 1; }
  .delete-btn:hover { color: var(--danger); background: color-mix(in srgb, var(--danger) 13%, transparent); }
  .header-row {
    display: flex;
    align-items: center;
  }
  .help-btn {
    background: transparent;
    border: 1px solid var(--border-strong);
    color: var(--fg-muted);
    font-size: 9px;
    width: 14px;
    height: 14px;
    border-radius: 7px;
    cursor: pointer;
    display: flex;
    align-items: center;
    justify-content: center;
    margin-left: auto;
    margin-right: 8px;
    padding: 0;
  }
  .help-btn:hover { color: var(--fg); border-color: var(--fg-faint); }
  .help-popup {
    background: var(--bg-elev-1);
    border: 1px solid var(--border-strong);
    border-radius: 6px;
    padding: 10px 12px;
    margin: 4px 8px 8px;
    font-size: 11px;
    color: var(--fg);
    line-height: 1.5;
  }
  .help-title { font-weight: 600; color: var(--fg); margin-bottom: 6px; }
  .help-body p { margin: 4px 0; }
  .help-body ul { margin: 4px 0; padding-left: 16px; }
  .help-body li { margin: 2px 0; }
  .help-body code { background: var(--bg-elev-2); padding: 1px 4px; border-radius: 3px; font-size: 10px; }
  .help-body pre {
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 4px;
    padding: 6px 8px;
    font-size: 10px;
    overflow-x: auto;
    margin: 4px 0;
    white-space: pre;
  }
  .help-close {
    margin-top: 8px;
    background: var(--bg-elev-2);
    border: none;
    color: var(--fg);
    padding: 3px 10px;
    border-radius: 4px;
    font-size: 10px;
    cursor: pointer;
  }
  .help-close:hover { background: var(--bg-elev-2); }
  .section.empty .header {
    cursor: default;
    opacity: 0.7;
  }
  .caret-placeholder {
    display: inline-block;
    font-size: 8px;
    opacity: 0.6;
  }
</style>
