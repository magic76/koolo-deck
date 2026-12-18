<!--
  Right-click context menu for AgentCard. Port of showAgentCardMenu from
  terminal-sidebar.ts. Mounted once in AgentSidebar; subscribes to the
  menuState store and renders when kind === 'card'.

  Item set varies by role state:
    - Kill CLI — always.
    - Preview recall… — when a role is assigned.
    - Title… — when role assigned.

  Clicking an item closes the menu before running its handler (mirrors
  the imperative version — the menu should disappear before any modal
  opens or before a role switch churns the sidebar).
-->
<script lang="ts">
  import ContextMenu from '../../components/ContextMenu.svelte';
  import { menuState, closeMenu, openTitleEditor } from './stores/context-menu';
  import { availableRoles, clearRoleClaudeSession, clearRoleOpencodeSession, clearRoleCodexSession, clearRoleAgySession, markRoleFreshStart, renderTerminalTabs, prepareRoleLaunchCommand } from '../../terminal';
  import { titleOf } from '../../mood';
  import { domPrompt } from '../../dom-prompt';
  import { nativeConfirm } from '../../lib/confirm';
  import { t, strings } from '../../i18n/strings';

  // Named `menu` (not `state`) — a local `state` collides with Svelte's
  // `$state` rune and makes `$state(...)` resolve to a store subscription.
  let menu = $state($menuState);
  menuState.subscribe((v) => {
    menu = v;
  });

  const open = $derived(menu.kind === 'card' && menu.inst !== null);
  const inst = $derived(menu.inst);
  const cfg = $derived(inst?.role ? availableRoles.find((r) => r.role === inst.role) : undefined);

  const currentTitle = $derived(inst?.role ? titleOf(inst.role) : '');

  function worktreeApi() {
    return (window as unknown as {
      crewDeckAPI?: {
        worktreeStatus?: (args: { worktreePath: string }) => Promise<{ ok?: boolean; error?: string; branch?: string; dirtyCount?: number; ahead?: number; behind?: number; diffStat?: string }>;
        worktreeRemove?: (args: { cwd: string; worktreePath: string; force: boolean }) => Promise<{ ok?: boolean; error?: string; dirtyCount?: number }>;
      };
    }).crewDeckAPI;
  }

  async function onViewWorktreeChanges(): Promise<void> {
    const i = inst;
    closeMenu();
    if (!i?.worktreePath) return;
    try {
      const status = await worktreeApi()?.worktreeStatus?.({ worktreePath: i.worktreePath });
      if (!status?.ok) {
        alert(t().roles.worktreeStatusError(status?.error || 'unknown error'));
        return;
      }
      const lines = [
        `${t().roles.worktreeBranchLabel}: ${status.branch || i.worktreeBranch || ''}`,
        t().roles.worktreeDirtyLabel(status.dirtyCount || 0),
      ];
      if (typeof status.ahead === 'number' && typeof status.behind === 'number') {
        lines.push(t().roles.worktreeAheadBehindLabel(status.ahead, status.behind));
      }
      lines.push('', `${t().roles.worktreeDiffStatLabel}:`, status.diffStat?.trim() || t().roles.worktreeNoDiff);
      alert(`${t().roles.worktreeChangesTitle}\n\n${lines.join('\n')}`);
    } catch (error) {
      alert(t().roles.worktreeStatusError((error as Error).message || String(error)));
    }
  }

  async function onRemoveWorktree(): Promise<void> {
    const i = inst;
    const path = i?.worktreePath;
    closeMenu();
    if (!i?.role || !path) return;
    if (!await nativeConfirm(t().roles.confirmRemoveWorktree(path))) return;
    const api = worktreeApi();
    if (!api?.worktreeRemove) {
      alert(t().roles.worktreeRemoveError('worktreeRemove is unavailable'));
      return;
    }
    try {
      let result = await api.worktreeRemove({ cwd: i.cwd || cfg?.cwd || '', worktreePath: path, force: false });
      if (!result.ok && (result.dirtyCount || 0) > 0) {
        if (!await nativeConfirm(t().roles.confirmForceRemoveWorktree(result.dirtyCount || 0))) return;
        result = await api.worktreeRemove({ cwd: i.cwd || cfg?.cwd || '', worktreePath: path, force: true });
      }
      if (!result.ok) {
        alert(t().roles.worktreeRemoveError(result.error || 'unknown error'));
        return;
      }
      i.worktreePath = undefined;
      i.worktreeBranch = undefined;
      i.worktreeWarning = undefined;
      renderTerminalTabs();
      alert(t().roles.worktreeRemoveSuccess);
    } catch (error) {
      alert(t().roles.worktreeRemoveError((error as Error).message || String(error)));
    }
  }

  function onKillCli(): void {
    const i = inst;
    closeMenu();
    if (i && i.ws && i.ws.readyState === WebSocket.OPEN) {
      try { i.ws.send(JSON.stringify({ type: 'kill_pty' })); } catch { /* ignore */ }
    }
  }

  async function onPreviewRecall(): Promise<void> {
    const i = inst;
    const c = cfg;
    closeMenu();
    if (!i?.role) return;
    const mod = await import('../../memory-preview-modal');
    mod.openMemoryPreview({ role: i.role, cwd: c?.cwd || '' });
  }

  async function onNewSession(): Promise<void> {
    const i = inst;
    closeMenu();
    if (!i?.role) return;
    // Clear the in-memory + persisted session ids for all supported CLIs, and
    // mark this ROLE for a fresh start. All writes must land before kill_pty
    // fires, because the reconnect that follows re-reads storage. The fresh
    // marker is keyed by role (not the inst) so it survives the inst getting
    // rebuilt across the reconnect — the previous inst-flag approach lost it.
    i.claudeSessionId = undefined;
    i.openCodeSessionId = undefined;
    i.hasLaunchedCli = false;
    await Promise.all([
      clearRoleClaudeSession(i.role),
      clearRoleOpencodeSession(i.role),
      clearRoleCodexSession(i.role),
      clearRoleAgySession(i.role),
      markRoleFreshStart(i.role),
    ]);
    // Hand the actual relaunch to the single canonical path:
    // kill_pty → PTY dies → WS closes → reconnect → shell_spawned →
    // autoLaunchTerminal, which consumes the fresh marker and skips all
    // resume injection so it starts a clean session.
    if (i.ws && i.ws.readyState === WebSocket.OPEN) {
      i.ws.send(JSON.stringify({ type: 'kill_pty', newSession: true }));
    }
  }

  function onEditTitle(): void {
    const i = inst;
    closeMenu();
    if (i) openTitleEditor(i.id);
  }

  function onSetAvatarImage(): void {
    const i = inst;
    closeMenu();
    if (!i?.role) return;
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = 'image/png,image/jpeg,image/jpg,image/webp,image/gif';
    input.onchange = () => {
      const file = input.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = async () => {
        const dataUrl = reader.result as string;
        const w = window as unknown as { crewDeckAPI?: { saveAvatar?(args: { role: string; dataUrl: string }): Promise<{ ok: boolean; error?: string }> } };
        const api = w.crewDeckAPI;
        if (!api?.saveAvatar) { alert('saveAvatar not available'); return; }
        const r = await api.saveAvatar({ role: i.role!, dataUrl });
        if (!r.ok) { alert(`Save failed: ${r.error || 'unknown'}`); return; }
        const stored = await chrome.storage.local.get('agentRoles');
        const roles = (stored.agentRoles as any[]) || [];
        const role = roles.find((r: any) => r.role === i.role);
        if (role) {
          role.sprite = `custom:${i.role}`;
          await chrome.storage.local.set({ agentRoles: roles });
          window.dispatchEvent(new CustomEvent('agent-roles-changed', { detail: roles }));
        }
      };
      reader.readAsDataURL(file);
    };
    input.click();
  }

  async function onDuplicateRole(): Promise<void> {
    const i = inst;
    const c = cfg;
    closeMenu();
    if (!i?.role || !c) return;
    const newName = await domPrompt(`Duplicate "${i.role}" — new role name:`, '', `e.g. ${i.role}-2`);
    if (!newName) return;
    const stored = await chrome.storage.local.get('agentRoles');
    const roles = (stored.agentRoles as any[]) || [];
    if (roles.find((r: any) => r.role === newName)) {
      await domPrompt(`❌ Role "${newName}" already exists.`, '', '', { multiline: true });
      return;
    }
    roles.push({
      role: newName,
      cwd: c.cwd || '',
      systemContext: c.systemContext || '',
      model: c.model || '',
      claudeFlags: c.claudeFlags || '',
      startCommand: c.startCommand || '',
      avatar: c.avatar || '🤖',
      tag: c.tag || '',
      sprite: c.sprite || '',
      useWorktree: c.useWorktree === true,
    });
    await chrome.storage.local.set({ agentRoles: roles });
    window.dispatchEvent(new CustomEvent('agent-roles-changed', { detail: roles }));
    const { createTerminal, switchTerminal, setTerminalRole } = await import('../../terminal');
    const newInst = createTerminal({ role: newName, suppressAutoLaunch: true });
    newInst.ephemeral = true;
    switchTerminal(newInst.id);
    const startedAt = Date.now();
    while (!newInst.terminalInitialized && Date.now() - startedAt < 10000) {
      await new Promise((r) => setTimeout(r, 50));
    }
    if (!newInst.terminalInitialized) {
      alert(t().roles.worktreeInitTimeout);
      return;
    }
    setTerminalRole(newInst, newName);
    await new Promise((r) => setTimeout(r, 200));
    const newConfig = { ...c, role: newName };
    const baseCmd = [c.startCommand?.trim() || 'claude', c.claudeFlags?.trim()].filter(Boolean).join(' ');
    const cwd = newInst.worktreePath || newInst.cwd || c.cwd || '~';
    const command = await prepareRoleLaunchCommand(newName, baseCmd, newConfig, { cwd });
    if (newInst.ws?.readyState === WebSocket.OPEN) {
      newInst.ws.send('\x03');
      await new Promise((r) => setTimeout(r, 300));
      const quotedCwd = `'${cwd.replace(/'/g, "'\\''")}'`;
      const cmd = `cd ${quotedCwd} && ${command}\r`;
      newInst.ws.send(cmd);
    }
  }

</script>

<ContextMenu x={menu.x} y={menu.y} {open} onClose={closeMenu}>
  <button type="button" class="item" onclick={onKillCli}>
    <div class="label">Kill CLI (restart shell)</div>
    <div class="hint">Server-side: kills the stuck Claude/Codex/OpenCode/agy process; shell auto-respawns</div>
  </button>

  {#if inst?.role}
    <button type="button" class="item" onclick={onNewSession}>
      <div class="label">New Session</div>
      <div class="hint">Discard current session and start fresh (no --resume)</div>
    </button>
  {/if}

  {#if inst?.worktreePath}
    <button type="button" class="item" onclick={onViewWorktreeChanges}>
      <div class="label">{$strings.roles.viewWorktreeChanges}</div>
    </button>
    <button type="button" class="item" onclick={onRemoveWorktree}>
      <div class="label">{$strings.roles.removeWorktree}</div>
      <div class="hint">{inst.worktreePath}</div>
    </button>
  {/if}

  {#if inst?.role}
    <button type="button" class="item" onclick={onPreviewRecall}>
      <div class="label">Preview recall…</div>
      <div class="hint">See what this role would read via recall() + auto-memory — read-only.</div>
    </button>
  {/if}

  {#if inst?.role}
    <button type="button" class="item" onclick={onEditTitle}>
      <div class="label">{currentTitle ? `Title: ${currentTitle}` : 'Set title…'}</div>
      <div class="hint">
        {currentTitle
          ? 'Click to edit. Enter saves, empty clears. Private, never sent.'
          : 'Nickname shown above the head. Private, never sent.'}
      </div>
    </button>
  {/if}

  {#if inst?.role}
    <button type="button" class="item" onclick={onDuplicateRole}>
      <div class="label">Duplicate role…</div>
      <div class="hint">Clone this role's config + start a new terminal with a new name</div>
    </button>
  {/if}

  {#if inst?.role}
    <button type="button" class="item" onclick={onSetAvatarImage}>
      <div class="label">Set avatar image…</div>
      <div class="hint">Upload a static image (png/jpg/webp/gif) — sways gently instead of sprite animation</div>
    </button>
  {/if}

</ContextMenu>

<style>
  .item {
    display: block;
    width: 100%;
    padding: 6px 10px;
    border-radius: 4px;
    background: transparent;
    border: 0;
    color: inherit;
    font: inherit;
    text-align: left;
    cursor: pointer;
  }
  .item:hover { background: var(--bg-elev-2); }
  .label {
    color: var(--fg);
    font-weight: 500;
  }
  .hint {
    color: var(--fg-muted);
    font-size: 10px;
    margin-top: 2px;
    line-height: 1.3;
  }
</style>
