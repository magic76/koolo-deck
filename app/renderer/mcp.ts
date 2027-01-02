import { activeTabId, getSession } from '../../shared/state.js';
import { createTerminal, removeTerminal, switchTerminal, setTerminalRole, terminals, deckDebugState, sendToPtyServer, waitForTerminalReady, roleConfigExists, recordLaunchCommand, prepareRoleLaunchCommand, prepareSessionMcpLaunch, syncRolePersonaForLaunch, ensureRoleWorktree, resolveRoleCwd } from './terminal.js';
import { subscribe as subscribeWs } from './stores/ws.js';

interface RoleConfig {
  role: string;
  cwd: string;
  systemContext: string;
  model: string;
  claudeFlags: string;
  startCommand: string;
  avatar: string;
  tag?: string;
  sprite?: string;
  useWorktree?: boolean;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

async function waitForTerminalInit(inst: { terminalInitialized?: boolean }, timeoutMs = 10000): Promise<void> {
  const start = Date.now();
  while (!inst.terminalInitialized && Date.now() - start < timeoutMs) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (!inst.terminalInitialized) throw new Error('Timed out waiting for terminal_init');
}

// Origin gate (renderer-side) — mirrors extension's now-permissive
// isOriginAllowed: any tab whose URL parses cleanly is allowed through.
// Kept as a thin wrapper so call sites can keep their existing
// `if (!allowed)` branch without churn while we phase the contract out.
async function isOriginAllowed(tabId: number): Promise<{ allowed: boolean; origin: string | null }> {
  let tab: chrome.tabs.Tab | undefined;
  try { tab = await chrome.tabs.get(tabId); } catch { return { allowed: false, origin: null }; }
  if (!tab) return { allowed: false, origin: null };
  let url = tab.url || '';
  if (!url) {
    const session = (await import('../../shared/state.js')).sessions.get(tabId);
    url = session?.tabUrl || '';
  }
  let origin: string | null = null;
  try { origin = new URL(url).origin; } catch { return { allowed: false, origin: null }; }
  return { allowed: true, origin };
}

export async function handleMcpRequest(req: any): Promise<any> {
  // If this terminal is watching a specific tab, use it for all browser tool calls.
  const effectiveTabId: number = (req.__watched_tab as number | undefined) ?? activeTabId;
  switch (req.type) {
    case 'get_current_page': {
      if (!effectiveTabId) throw new Error('No active tab');
      const tab = await chrome.tabs.get(effectiveTabId);
      return { url: tab.url, title: tab.title, id: tab.id };
    }

    case 'get_page_content': {
      if (!effectiveTabId) throw new Error('No active tab');
      const tabId = effectiveTabId;
      const selector = req.selector || null;
      const results = await chrome.scripting.executeScript({
        target: { tabId },
        func: (sel: string | null) => {
          let el: Element | null = null;
          if (sel) el = document.querySelector(sel);
          else el = document.querySelector('main, article, [role="main"], #content, #main-content, .main-content, .content');
          const target = el || document.body;
          const headings: string[] = [];
          target.querySelectorAll('h1, h2, h3, h4').forEach((h) => {
            const level = h.tagName.toLowerCase();
            const prefix = level === 'h1' ? '#' : level === 'h2' ? '##' : level === 'h3' ? '###' : '####';
            headings.push(`${prefix} ${(h as HTMLElement).innerText.trim()}`);
          });
          const text = (target as HTMLElement).innerText || '';
          const truncated = text.slice(0, 8000);
          return {
            url: location.href,
            title: document.title,
            headings: headings.slice(0, 30),
            content: truncated + (text.length > 8000 ? '\n\n... (truncated)' : ''),
          };
        },
        args: [selector],
      });
      const result = results[0]?.result;
      if (!result) throw new Error('Failed to extract page content');
      const parts: string[] = [];
      parts.push(`URL: ${result.url}`);
      parts.push(`Title: ${result.title}`);
      if (result.headings.length > 0) parts.push(`\nPage Structure:\n${result.headings.join('\n')}`);
      parts.push(`\nContent:\n${result.content}`);
      return parts.join('\n');
    }

    case 'get_console_errors': {
      // Console/network error collection panels were removed in 724d50e;
      // the MCP tool signature is kept for backwards compatibility but
      // always returns empty arrays now.
      if (!effectiveTabId) throw new Error('No active tab');
      return { consoleErrors: [], networkFailures: [] };
    }

    case 'take_screenshot': {
      if (!effectiveTabId) throw new Error('No active tab');
      const screenshotTabId = effectiveTabId;
      const tab = await chrome.tabs.get(screenshotTabId);
      if (!tab.active) {
        await chrome.tabs.update(screenshotTabId, { active: true });
        await new Promise((r) => setTimeout(r, 300));
      }
      return new Promise((resolve, reject) => {
        chrome.runtime.sendMessage({ type: 'take_screenshot' }, (response: string | null) => {
          if (chrome.runtime.lastError) { reject(new Error(chrome.runtime.lastError.message)); return; }
          if (!response) { reject(new Error('Failed to capture screenshot')); return; }
          resolve(response);
        });
      });
    }

    case 'query_selector': {
      if (!effectiveTabId) throw new Error('No active tab');
      const tabId = effectiveTabId;
      const results = await chrome.scripting.executeScript({
        target: { tabId },
        func: (sel: string) => {
          const els = document.querySelectorAll(sel);
          return Array.from(els).slice(0, 10).map((el) => {
            const rect = el.getBoundingClientRect();
            const styles = window.getComputedStyle(el);
            return {
              tag: el.tagName.toLowerCase(),
              id: el.id || undefined,
              classes: Array.from(el.classList),
              text: (el as HTMLElement).innerText?.slice(0, 200) || '',
              boundingBox: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
              styles: { color: styles.color, backgroundColor: styles.backgroundColor, fontSize: styles.fontSize, display: styles.display, position: styles.position },
            };
          });
        },
        args: [req.selector],
      });
      return results[0]?.result || [];
    }

    case 'get_open_tabs': {
      const tabs = await chrome.tabs.query({});
      return tabs.map((t) => ({ id: t.id, url: t.url, title: t.title, active: t.active }));
    }

    case 'get_api_requests': {
      if (!effectiveTabId) throw new Error('No active tab');
      const tabId = effectiveTabId;
      try {
        const result = await chrome.tabs.sendMessage(tabId, { type: 'get_api_requests' });
        let requests = result || [];
        // Filter by URL pattern if provided
        if (req.urlPattern) {
          const pattern = req.urlPattern.toLowerCase();
          requests = requests.filter((r: any) => r.url.toLowerCase().includes(pattern));
        }
        // Filter by method if provided
        if (req.method) {
          const m = req.method.toUpperCase();
          requests = requests.filter((r: any) => r.method === m);
        }
        // Filter by status if provided
        if (req.statusFilter === 'error') {
          requests = requests.filter((r: any) => r.status >= 400 || r.status === 0);
        } else if (req.statusFilter === 'success') {
          requests = requests.filter((r: any) => r.status >= 200 && r.status < 400);
        }
        return JSON.stringify(requests.slice(-50), null, 2);
      } catch {
        return '[]';
      }
    }

    case 'fill_input': {
      if (!effectiveTabId) throw new Error('No active tab');
      const tabId = effectiveTabId;
      const results = await chrome.scripting.executeScript({
        target: { tabId },
        func: (selector: string, value: string) => {
          const el = document.querySelector(selector) as HTMLInputElement | HTMLTextAreaElement | null;
          if (!el) return { success: false, error: `Element not found: ${selector}` };
          el.focus();
          // Use native input setter to trigger React/Vue/etc change detection
          const nativeSetter = Object.getOwnPropertyDescriptor(
            el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype,
            'value'
          )?.set;
          if (nativeSetter) nativeSetter.call(el, value);
          else el.value = value;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          return { success: true };
        },
        args: [req.selector, req.value],
      });
      return results[0]?.result || { success: false, error: 'Script execution failed' };
    }

    case 'click_element': {
      if (!effectiveTabId) throw new Error('No active tab');
      const tabId = effectiveTabId;
      const results = await chrome.scripting.executeScript({
        target: { tabId },
        func: (selector: string) => {
          const el = document.querySelector(selector) as HTMLElement | null;
          if (!el) return { success: false, error: `Element not found: ${selector}` };
          el.click();
          return { success: true, tag: el.tagName.toLowerCase(), text: el.innerText?.slice(0, 100) };
        },
        args: [req.selector],
      });
      return results[0]?.result || { success: false, error: 'Script execution failed' };
    }

    case 'spawn_worker': {
      const roleName = req.roleName as string;
      if (!roleName) throw new Error('roleName is required');

      // overrideCommand — when present, bypass role's startCommand + claudeFlags
      // and run EXACTLY this string in the cwd. Lets the caller strip
      // `--continue` (which would otherwise trigger Claude's
      // resume picker and stall the respawn) or swap profile flags per-event.
      let overrideCommand = typeof req.overrideCommand === 'string'
        ? req.overrideCommand.trim()
        : '';

      // Read role config + user's preferred terminal command from chrome.storage
      const result = await chrome.storage.local.get(['agentRoles', 'startCmd', 'terminalCmd']);
      const roles: RoleConfig[] = result.agentRoles || [];
      const config = roles.find((r) => r.role === roleName);
      if (!config) throw new Error(`Role '${roleName}' not found in settings (configure it in Agent Roles first)`);
      const alreadyRunning = Array.from(terminals.values()).find(
        (terminal) => terminal.role === roleName && terminal.hasLaunchedCli,
      );
      if (alreadyRunning) {
        return { ok: true, role: roleName, terminalId: alreadyRunning.id, alreadyExisted: true };
      }
      const resolvedCwd = await resolveRoleCwd(config);
      let launchConfig: RoleConfig = { ...config, cwd: resolvedCwd || config.cwd || '' };
      let launchWorktree: { worktreePath?: string; branch?: string } | null = null;
      let launchWorktreeError = '';
      if (config.useWorktree) {
        const result = await ensureRoleWorktree(launchConfig.cwd, roleName);
        if (result.ok && result.worktreePath) {
          launchWorktree = result;
          launchConfig = { ...launchConfig, cwd: result.worktreePath };
        } else {
          launchWorktreeError = result.error || 'Could not create a Git worktree';
        }
      }
      // Role-bound terminals use the role's startCommand; if the user left
      // it blank, default to `claude`. Global terminalCmd/startCmd are only
      // used by plain (unroled) shells, not by role spawns.
      let baseCmd = (config.startCommand?.trim() || 'claude').trim();
      if ((window as any).__crewDeckBrowserTest && !overrideCommand && /^(?:\/bin\/)?sh$/.test(baseCmd)) {
        // The hub already creates an interactive /bin/sh; do not launch
        // nested shells or wait for an AI-specific readiness banner.
        const inst = Array.from(terminals.values()).find(t => t.role === roleName)
          || createTerminal({ role: roleName });
        switchTerminal(inst.id);
        const start = Date.now();
        while (!inst.wsConnected && Date.now() - start < 10000) await new Promise(r => setTimeout(r, 50));
        if (!inst.wsConnected) throw new Error('Test terminal connection timed out');
        return { ok: true, role: roleName, terminalId: inst.id, command: baseCmd };
      }
      const freshStart = !!req.freshStart;
      if (overrideCommand) {
        await syncRolePersonaForLaunch(launchConfig as any, false, launchConfig.cwd);
        overrideCommand = await prepareSessionMcpLaunch(overrideCommand);
      } else {
        const rawWithFlags = launchConfig.claudeFlags?.trim()
          ? `${baseCmd} ${launchConfig.claudeFlags.trim()}`
          : baseCmd;
        baseCmd = await prepareRoleLaunchCommand(roleName, rawWithFlags, launchConfig as any, {
          freshStart,
          roles: roles as any,
          cwd: launchConfig.cwd,
        });
      }

      // Reuse existing terminal if role already has one — BUT verify the CLI
      // is actually running. When the user Cmd+Q's the app and reopens after
      // the orphan grace period expires, the renderer rehydrates terminals
      // from chrome.storage (role binding intact), gets a fresh shell from
      // pty-server, and `hasLaunchedCli` stays false because this session
      // never actually started Claude. Returning alreadyExisted:true in
      // that state hands the caller a stuck terminal where every handoff
      // gets typed into a bare zsh prompt. Kick the startCommand here so
      // the caller's next dispatch lands in Claude.
      for (const existing of terminals.values()) {
        if (existing.role !== roleName) continue;
        if (launchConfig.cwd) existing.cwd = launchConfig.cwd;
        if (launchWorktree) {
          existing.worktreePath = launchWorktree.worktreePath;
          existing.worktreeBranch = launchWorktree.branch;
          existing.worktreeWarning = undefined;
        } else if (config.useWorktree) {
          existing.worktreePath = undefined;
          existing.worktreeBranch = undefined;
          existing.worktreeWarning = launchWorktreeError || 'Could not create a Git worktree';
        }
        switchTerminal(existing.id);
        await waitForTerminalInit(existing);
        if (existing.ws?.readyState === WebSocket.OPEN) {
          let cmd: string;
          if (overrideCommand) {
            cmd = overrideCommand.endsWith('\r') ? overrideCommand : overrideCommand + '\r';
          } else {
            // cd with HOME fallback: `cd CWD || cd` — if the configured
            // cwd doesn't exist on this machine (default helper config
            // points at ~/git/crew-deck which most users don't have),
            // fall back to $HOME so the CLI still launches instead of
            // silently failing on the && short-circuit. The shell still
            // prints the original cd error so the user sees what gave
            // up, but execution continues.
            const cwdPart = launchConfig.cwd ? `cd ${shellQuote(launchConfig.cwd)} || cd; ` : '';
            // `hash -r` clears zsh/bash command hash before launch —
            // self-updating CLIs replace their binary at
            // the same path, poisoning the previous session's hash entry
            // and producing a "command not found" on the next manual
            // retype after Ctrl+C. Stderr-redirected so non-zsh/bash
            // shells silently no-op.
            cmd = `hash -r 2>/dev/null; ${cwdPart}${baseCmd}\r`;
          }
          existing.ws.send('\x03');
          await new Promise((r) => setTimeout(r, 300));
          recordLaunchCommand(existing, cmd);
          existing.ws.send(cmd);
          existing.hasLaunchedCli = true;
        }
        const readyRelaunch = await waitForTerminalReady(existing, { timeoutMs: 20000 });
        return { ok: true, role: roleName, terminalId: existing.id, cwd: launchConfig.cwd, command: baseCmd, ready: readyRelaunch, relaunched: true };
      }

      // Create new terminal and show it
      const inst = createTerminal({ role: roleName, suppressAutoLaunch: true });
      switchTerminal(inst.id);

      // Wait for WebSocket to connect (PTY spawned)
      await new Promise<void>((resolve, reject) => {
        const start = Date.now();
        const check = setInterval(() => {
          if (inst.terminalInitialized) { clearInterval(check); resolve(); }
          else if (Date.now() - start > 10000) { clearInterval(check); reject(new Error('Timed out waiting for terminal to connect')); }
        }, 100);
      });

      // The role was assigned before WebSocket open so terminal_init used the
      // worktree cwd. Send the explicit assignment for server-side routing.
      setTerminalRole(inst, roleName);

      // Small delay so the role registration message reaches pty-server before we write
      await new Promise((r) => setTimeout(r, 150));

      // Start claude in the role's cwd using the user's configured command.
      // Append claudeFlags from role config (e.g. "--continue" if user wants session resume).
      if (inst.ws?.readyState === WebSocket.OPEN) {
        let cmd: string;
        if (overrideCommand) {
          // Caller is driving the spawn verbatim — trust them completely. Still
          // ensure a trailing \r so the shell actually runs the line.
          cmd = overrideCommand.endsWith('\r') ? overrideCommand : overrideCommand + '\r';
        } else {
          // cd with HOME fallback — see comment in the relaunch branch
          // above. Same rationale: tolerate missing cwd so the CLI still
          // launches when the configured directory doesn't exist on this
          // machine (helper bootstrap default of ~/git/crew-deck etc.).
          const cwdPart = launchConfig.cwd ? `cd ${shellQuote(launchConfig.cwd)} || cd; ` : '';
          // hash -r — see comment in the relaunch branch above. Same
          // rationale: clear zsh/bash command hash before fresh spawn so
          // a previously-stale entry can't shadow the real binary.
          cmd = `hash -r 2>/dev/null; ${cwdPart}${baseCmd}\r`;
        }

        // Some CLI wrappers (e.g. cc) show an interactive upgrade dialog on first run.
        // Send Ctrl+C after a short delay to dismiss any blocking interactive prompt,
        // then send the actual startup command. Ctrl+C at an empty shell prompt is harmless.
        inst.ws.send('\x03');
        await new Promise((r) => setTimeout(r, 300));
        recordLaunchCommand(inst, cmd);
        inst.ws.send(cmd);
      }

      // Wait for the Claude CLI banner / prompt so the caller can dispatch
      // immediately without their handoff being swallowed by the startup
      // window. Resolves false on timeout (non-Claude shells, slow boot);
      // callers may still proceed but with a heads-up.
      const ready = await waitForTerminalReady(inst, { timeoutMs: 20000 });
      return { ok: true, role: roleName, terminalId: inst.id, cwd: launchConfig.cwd, command: baseCmd, ready };
    }

    case 'spawn_adhoc_worker': {
      // Ephemeral worker spawned dynamically by the manager. Unlike
      // spawn_worker, no pre-configured role is needed — cwd + systemContext
      // are inlined by the caller. The terminal is flagged `ephemeral` so
      // the sidebar groups it separately and the user can tell it apart
      // from persistent team members.
      const roleName = (req.roleName as string || '').trim();
      const cwd = (req.cwd as string || '').trim();
      const systemContext = (req.systemContext as string || '').trim();
      const startCommand = ((req.startCommand as string) || '').trim();
      if (!roleName) throw new Error('roleName is required');
      if (!cwd) throw new Error('cwd is required');

      // Name collision check — don't silently hijack an existing role.
      for (const existing of terminals.values()) {
        if (existing.role === roleName) {
          throw new Error(`Role '${roleName}' already in use by terminal #${existing.id}. Pick a different name or kill_worker first.`);
        }
      }

      // Fallback priority:
      //   1. startCommand explicitly passed by the manager (per-call override)
      //   2. workerStartCmd — user-configured default for ad-hoc workers
      //   3. startCmd — user's personal terminal default (whatever they type
      //      into the start overlay when opening a plain shell)
      //   4. legacy terminalCmd (same field under an older key)
      //   5. literal 'claude' — matches the new top-level default
      const result = await chrome.storage.local.get(['workerStartCmd', 'startCmd', 'terminalCmd']);
      const baseCmd = (
        startCommand ||
        result.workerStartCmd ||
        result.startCmd ||
        result.terminalCmd ||
        'claude'
      ).trim();

      const inst = createTerminal();
      inst.ephemeral = true;
      switchTerminal(inst.id);

      await new Promise<void>((resolve, reject) => {
        const start = Date.now();
        const check = setInterval(() => {
          if (inst.wsConnected) { clearInterval(check); resolve(); }
          else if (Date.now() - start > 10000) { clearInterval(check); reject(new Error('Timed out waiting for ephemeral worker to connect')); }
        }, 100);
      });

      // Register a synthetic role in chrome.storage so pty-server routing
      // (send_message, write_to_terminal) finds this terminal by role.
      // The role record is transient — it's cleared when the terminal
      // closes (see removeTerminal in terminal.ts — we can add cleanup there
      // in a follow-up if stale synthetic roles become a problem).
      const stored = await chrome.storage.local.get('agentRoles');
      const roles: RoleConfig[] = stored.agentRoles || [];
      if (!roles.find((r) => r.role === roleName)) {
        roles.push({
          role: roleName,
          cwd,
          systemContext,
          model: '',
          claudeFlags: '',
          startCommand: baseCmd,
          avatar: '🛠️',
          tag: 'ephemeral',
          sprite: '',
        });
        await chrome.storage.local.set({ agentRoles: roles });
        window.dispatchEvent(new CustomEvent('agent-roles-changed', { detail: roles }));
      }

      setTerminalRole(inst, roleName);
      await new Promise((r) => setTimeout(r, 150));

      if (inst.ws?.readyState === WebSocket.OPEN) {
        inst.ws.send('\x03');
        await new Promise((r) => setTimeout(r, 300));
        const launchCmd = await prepareSessionMcpLaunch(baseCmd);
        const cmd = `cd ${shellQuote(cwd)} && ${launchCmd}\r`;
        recordLaunchCommand(inst, cmd);
        inst.ws.send(cmd);
      }

      // Nudge the terminal display after the command is in flight.
      // We deliberately do NOT use reloadTerminal here — disposing xterm right
      // when PTY output starts arriving would drop all that output (inst.term
      // becomes null and write() calls are silently ignored).
      // A fit+refresh is enough to fix canvas sizing without losing output.
      setTimeout(() => {
        inst.fitAddon?.fit();
        inst.term?.refresh(0, (inst.term?.rows ?? 1) - 1);
      }, 500);

      // Wait for CLI readiness so the caller's follow-up handoff doesn't
      // race the Claude boot window. See spawn_worker comment above.
      const ready = await waitForTerminalReady(inst, { timeoutMs: 20000 });
      return {
        ok: true,
        role: roleName,
        terminalId: inst.id,
        sessionId: inst.sessionId,
        cwd,
        ephemeral: true,
        command: baseCmd,
        ready,
      };
    }

    case 'kill_worker': {
      const roleName = req.roleName as string;
      if (!roleName) throw new Error('roleName is required');

      for (const inst of terminals.values()) {
        if (inst.role === roleName) {
          removeTerminal(inst.id);
          return { ok: true, role: roleName, terminalId: inst.id };
        }
      }

      throw new Error(`No terminal found with role '${roleName}'`);
    }

    case 'update_role_config': {
      const roleName = req.roleName as string;
      if (!roleName) throw new Error('roleName is required');

      const stored = await new Promise<{ agentRoles?: RoleConfig[] }>((resolve) => {
        chrome.storage.local.get('agentRoles', (r) => resolve(r as any));
      });
      const roles: RoleConfig[] = stored.agentRoles || [];
      const entry = roles.find((r) => r.role === roleName);

      const updatable = ['systemContext', 'model', 'startCommand', 'cwd', 'avatar', 'tag', 'claudeFlags'] as const;

      if (!entry) {
        // CREATE: role not found → upsert as a new role.
        // cwd is required (spawn_worker needs a working dir); startCommand
        // defaults to `claude` so the role is spawnable out of the
        // box without the user configuring a launch command first.
        const cwd = (req.cwd as string | undefined)?.trim();
        if (!cwd) throw new Error(`create role '${roleName}': cwd is required`);
        const created: RoleConfig = {
          role: roleName,
          cwd,
          systemContext: (req.systemContext as string | undefined) ?? '',
          model: (req.model as string | undefined) ?? '',
          claudeFlags: (req.claudeFlags as string | undefined) ?? '',
          startCommand: (req.startCommand as string | undefined)?.trim() || 'claude',
          avatar: (req.avatar as string | undefined) ?? '🤖',
          tag: (req.tag as string | undefined) ?? '',
          sprite: (req.sprite as string | undefined) ?? '',
        };
        roles.push(created);
        await new Promise<void>((resolve) => {
          chrome.storage.local.set({ agentRoles: roles }, () => resolve());
        });
        window.dispatchEvent(new CustomEvent('agent-roles-changed', { detail: roles }));
        return { ok: true, role: roleName, created: true, changed: ['__create__'] };
      }

      // UPDATE existing
      const changed: string[] = [];
      for (const key of updatable) {
        if (req[key] !== undefined && req[key] !== entry[key]) {
          (entry as any)[key] = req[key];
          changed.push(key);
        }
      }

      if (changed.length === 0) return { ok: true, role: roleName, changed: [] };

      await new Promise<void>((resolve) => {
        chrome.storage.local.set({ agentRoles: roles }, () => resolve());
      });
      window.dispatchEvent(new CustomEvent('agent-roles-changed', { detail: roles }));

      return { ok: true, role: roleName, changed };
    }

    case 'watch_tab': {
      // Determine which tab to watch
      const tabId: number = req.tabId ?? activeTabId;
      if (!tabId) throw new Error('No active tab to watch');

      const tab = await chrome.tabs.get(tabId);
      const url = tab.url || '';

      // Tell pty-server to register: when this tab reloads, notify the caller's terminal.
      // __caller_session is injected by pty-server when it forwards this request to extension.
      const callerSession: string = req.__caller_session || '';
      const registered = sendToPtyServer({ type: 'register_tab_watch', tabId, sessionId: callerSession });
      if (!registered) throw new Error('watch_tab: no terminal WebSocket connected — open a terminal first');

      return { watching: true, tabId, url };
    }

    case 'unwatch_tab': {
      const tabId: number | undefined = req.tabId;
      const callerSession: string = req.__caller_session || '';

      sendToPtyServer({ type: 'unregister_tab_watch', tabId, sessionId: callerSession });

      return { unwatched: true, tabId: tabId ?? 'all' };
      // Note: unwatch is best-effort; silent failure is acceptable (tab may already be unwatched)
    }

    case 'get_html': {
      const tabId = effectiveTabId;
      if (!tabId) throw new Error('No active tab');
      const selector = req.selector as string | null || null;
      const maxLen: number = req.maxLength ?? 30000;
      const results = await chrome.scripting.executeScript({
        target: { tabId },
        func: (sel: string | null, max: number) => {
          const el = sel ? document.querySelector(sel) : document.documentElement;
          if (!el) return null;
          const html = (el as HTMLElement).outerHTML;
          return html.length > max ? html.slice(0, max) + '\n<!-- truncated -->' : html;
        },
        args: [selector, maxLen],
      });
      const result = results[0]?.result;
      if (result == null) throw new Error(selector ? `Element not found: ${selector}` : 'Failed to get HTML');
      return result;
    }

    case 'evaluate': {
      const tabId = effectiveTabId;
      if (!tabId) throw new Error('No active tab');
      // Same origin gate as evaluate_script — this case used to be
      // ungated, which meant any MCP caller could run arbitrary JS in
      // any tab. Closed with the same allowlist as browser_call.
      const { allowed, origin } = await isOriginAllowed(tabId);
      if (!allowed) return { ok: false, error: `origin-denied: ${origin ?? '(unknown)'} could not be resolved` };
      const script = req.function as string;
      if (!script) throw new Error('function is required — pass a JS function body string, e.g. "return document.title"');
      const results = await chrome.scripting.executeScript({
        target: { tabId },
        world: 'MAIN' as any,
        func: (s: string) => {
          try {
            // eslint-disable-next-line no-new-func
            const result = new Function(s)();
            if (result instanceof Promise) {
              return { ok: false, error: 'Async functions are not supported — use a synchronous expression or return a resolved value' };
            }
            // Ensure result is JSON-serializable
            return { ok: true, result: JSON.parse(JSON.stringify(result ?? null)) };
          } catch (e: any) {
            return { ok: false, error: String(e.message ?? e) };
          }
        },
        args: [script],
      });
      return results[0]?.result || { ok: false, error: 'Script execution failed' };
    }

    case 'evaluate_script': {
      // Mirror of extension/background/mcp-handlers.ts 'evaluate_script'.
      // Superset of the older 'evaluate' — supports typed args + async fns.
      // Same origin gate (localhost free, other origins need opt-in).
      const tabId = effectiveTabId;
      if (!tabId) return { error: 'no-tab' };
      const { allowed, origin } = await isOriginAllowed(tabId);
      if (!allowed) return { error: 'origin-denied', origin };
      const src = String(req.function || '');
      if (!src) return { error: 'empty-source' };
      const rawArgs = Array.isArray(req.args) ? req.args : [];
      let callArgs: any[];
      try { callArgs = JSON.parse(JSON.stringify(rawArgs)); }
      catch { return { error: 'not-serializable', side: 'args' }; }
      const results = await chrome.scripting.executeScript({
        target: { tabId },
        world: 'MAIN' as any,
        func: async (source: string, fnArgs: any[]) => {
          // CSP-safe two-path execution, see
          // extension/background/mcp-handlers.ts for the same comment.
          let fn: Function | null = null;
          try { fn = new Function('args', `return (${source}).apply(null, args);`); } catch { fn = null; }
          if (fn) {
            try {
              const v = await Promise.resolve().then(() => (fn as Function)(fnArgs));
              try { return { ok: JSON.parse(JSON.stringify(v ?? null)) }; }
              catch { return { error: 'not-serializable', side: 'return' }; }
            } catch (e: any) {
              return { error: 'throw', message: String(e?.message ?? e) };
            }
          }
          const nonceSrc = document.querySelector('script[nonce]') as (HTMLScriptElement | null);
          const nonce = nonceSrc?.nonce || '';
          const stashKey = '__mcpEval_' + Math.random().toString(36).slice(2);
          const script = document.createElement('script');
          if (nonce) script.nonce = nonce;
          const argsLiteral = JSON.stringify(fnArgs);
          script.textContent =
            '(async () => { try {' +
            '  const __r = await (' + source + ').apply(null, ' + argsLiteral + ');' +
            '  window[' + JSON.stringify(stashKey) + '] = { ok: true, value: __r };' +
            '} catch (e) {' +
            '  window[' + JSON.stringify(stashKey) + '] = { ok: false, err: String(e && e.message || e) };' +
            '} })();';
          document.documentElement.appendChild(script);
          script.remove();
          const started = Date.now();
          while (!(window as any)[stashKey] && Date.now() - started < 5000) {
            await new Promise((r) => setTimeout(r, 20));
          }
          const result = (window as any)[stashKey];
          try { delete (window as any)[stashKey]; } catch { /* ignore */ }
          if (!result) return { error: 'csp-blocked', message: 'Neither new Function nor nonced <script> tag could execute — page CSP is stricter than expected.' };
          if (!result.ok) return { error: 'throw', message: result.err };
          try { return { ok: JSON.parse(JSON.stringify(result.value ?? null)) }; }
          catch { return { error: 'not-serializable', side: 'return' }; }
        },
        args: [src, callArgs],
      });
      return results[0]?.result ?? { error: 'throw', message: 'MAIN-world execution returned no result' };
    }

    case 'browser_call': {
      // Mirror of extension/background/mcp-handlers.ts 'browser_call'.
      // Safer than evaluate_script — the page must opt in by registering a
      // function on window.__crewRpc; we can only call registered names.
      const tabId = effectiveTabId;
      if (!tabId) return { error: 'no-tab' };
      const { allowed, origin } = await isOriginAllowed(tabId);
      if (!allowed) return { error: 'origin-denied', origin };
      const name = String(req.name || '');
      if (!name) return { error: 'not-whitelisted', name };
      const rawArgs = Array.isArray(req.args) ? req.args : [];
      let callArgs: any[];
      try { callArgs = JSON.parse(JSON.stringify(rawArgs)); }
      catch { return { error: 'not-serializable', side: 'args' }; }
      const results = await chrome.scripting.executeScript({
        target: { tabId },
        world: 'MAIN' as any,
        func: (fnName: string, fnArgs: any[]) => {
          const rpc = (window as any).__crewRpc;
          if (!rpc || typeof rpc !== 'object') return { error: 'not-opted-in' };
          const fn = rpc[fnName];
          if (typeof fn !== 'function') return { error: 'not-whitelisted', name: fnName };
          return Promise.resolve().then(() => fn.apply(rpc, fnArgs)).then(
            (v) => {
              try { const rt = JSON.parse(JSON.stringify(v ?? null)); return { ok: rt }; }
              catch { return { error: 'not-serializable', side: 'return' }; }
            },
            (e: any) => ({ error: 'throw', message: String(e?.message ?? e) }),
          );
        },
        args: [name, callArgs],
      });
      return results[0]?.result ?? { error: 'throw', message: 'MAIN-world execution returned no result' };
    }

    case 'inspect_react': {
      // Mirror of extension/background/mcp-handlers.ts inspect_react case.
      // Read React component state via fiber tree — locate by CSS selector
      // (walk up DOM→fiber→nearest fn/class) OR by component name (DFS from
      // React root). Runs in MAIN world.
      const tabId = effectiveTabId;
      if (!tabId) throw new Error('No active tab');

      const selector = typeof req.selector === 'string' ? req.selector : null;
      const componentName = typeof req.componentName === 'string' ? req.componentName : null;
      const handle = typeof req.handle === 'string' ? req.handle : null;
      const depth = typeof req.depth === 'number' ? Math.max(0, Math.min(4, req.depth)) : 1;
      const returnTrail = req.returnTrail === true;
      if (!selector && !componentName && !handle) {
        return { error: 'bad-args', message: 'Pass selector, componentName, or handle' };
      }

      const results = await chrome.scripting.executeScript({
        target: { tabId },
        world: 'MAIN' as any,
        func: (sel: string | null, name: string | null, handleArg: string | null, childDepth: number, trailFlag: boolean) => {
          // Wrap the ENTIRE body in a try/catch so any parse/ref error still
          // yields a JSON-serializable return instead of letting Electron's
          // shim pass back `undefined`. The previous version's inner
          // try/catch sat inside the main block — if the sanitize function
          // itself threw at declaration time (parser bug under Electron),
          // the catch never ran and executeScript returned no result.
          try {
            // React 16 uses __reactInternalInstance$ prefix.
            // React 17+ uses __reactFiber$. Support both.
            const FIBER_PREFIXES = ['__reactFiber$', '__reactInternalInstance$'];
            const CONTAINER_PREFIXES = ['__reactContainer$', '__reactContainere$'];

            const sanitize = (v: any, seen?: WeakSet<object>, d?: number): any => {
              if (seen === undefined) seen = new WeakSet();
              if (d === undefined) d = 0;
              if (v === null || v === undefined) return v;
              if (d > 4) return '<depth-limit>';
              const t = typeof v;
              if (t === 'string' || t === 'number' || t === 'boolean') return v;
              if (t === 'function') return '<fn: ' + (v.name || 'anonymous') + '>';
              if (t === 'symbol') return String(v);
              if (t !== 'object') return '<' + t + '>';
              if (seen.has(v)) return '<circular>';
              seen.add(v);
              if (v instanceof Element) {
                const cls = v.className ? '.' + String(v.className).split(' ').filter(Boolean).slice(0, 3).join('.') : '';
                return '<Element: ' + v.tagName.toLowerCase() + (v.id ? '#' + v.id : '') + cls + '>';
              }
              if (Array.isArray(v)) return v.slice(0, 50).map((x) => sanitize(x, seen, d! + 1));
              const out: any = {};
              let count = 0;
              for (const k of Object.keys(v)) {
                if (count++ >= 30) { out['...'] = '(' + (Object.keys(v).length - 30) + ' more)'; break; }
                try { out[k] = sanitize(v[k], seen, d! + 1); } catch { out[k] = '<getter-threw>'; }
              }
              return out;
            };

            const fiberName = (fiber: any): string => {
              if (!fiber || !fiber.type) return '<anonymous>';
              const tt = fiber.type;
              if (typeof tt === 'string') return tt;
              return tt.displayName || tt.name || (tt.$$typeof ? '<special>' : '<unknown>');
            };

            const nearestOwner = (fiber: any): any => {
              let n = fiber;
              while (n) {
                const tt = n.type;
                if (typeof tt === 'function' || (tt && typeof tt === 'object')) return n;
                n = n.return;
              }
              return null;
            };

            const fiberFromDom = (el: Element): any => {
              for (const pfx of FIBER_PREFIXES) {
                const k = Object.keys(el).find((x) => x.startsWith(pfx));
                if (k) return (el as any)[k];
              }
              return null;
            };

            const findContainerFiber = (): any => {
              const roots = [
                document.getElementById('root'),
                document.getElementById('__next'),
                document.getElementById('__APP'),
                document.body,
              ];
              for (const r of roots) {
                if (!r) continue;
                for (const pfx of CONTAINER_PREFIXES) {
                  const k = Object.keys(r).find((x) => x.startsWith(pfx));
                  if (k) {
                    const container = (r as any)[k];
                    return container?.stateNode?.current ?? container?.current ?? null;
                  }
                }
              }
              return null;
            };

            const findByName = (root: any, target: string): any => {
              const stack = [root];
              while (stack.length) {
                const n = stack.pop();
                if (!n) continue;
                if (fiberName(n) === target) return n;
                if (n.child) stack.push(n.child);
                if (n.sibling) stack.push(n.sibling);
              }
              return null;
            };

            const dumpHooks = (fiber: any): any[] => {
              const out: any[] = [];
              let hook = fiber.memoizedState;
              let i = 0;
              while (hook && i < 30) {
                out.push(sanitize(hook.memoizedState));
                hook = hook.next;
                i += 1;
              }
              return out;
            };

            const childrenNames = (fiber: any, maxDepth: number, d?: number): any[] => {
              if (d === undefined) d = 0;
              if (d >= maxDepth) return [];
              const out: any[] = [];
              let c = fiber.child;
              let i = 0;
              while (c && i < 20) {
                const entry: any = { name: fiberName(c) };
                const sub = childrenNames(c, maxDepth, d + 1);
                if (sub.length) entry.children = sub;
                out.push(entry);
                c = c.sibling;
                i += 1;
              }
              return out;
            };

            let target: any = null;
            let reusedHandle = false;
            if (handleArg) {
              const store = (window as any).__mcpInspectHandles;
              const fiber = store && store[handleArg];
              if (fiber) { target = fiber; reusedHandle = true; }
            }
            if (!target && sel) {
              const el = document.querySelector(sel);
              if (!el) return { error: 'not-found', message: 'selector did not match: ' + sel };
              const fiber = fiberFromDom(el);
              if (!fiber) {
                const keys = Object.keys(el).filter((k) => k.startsWith('_') || k.includes('$'));
                return { error: 'no-react', message: 'Element has no fiber prefix (tried ' + FIBER_PREFIXES.join(', ') + '). Found __ keys: ' + keys.join(', ') };
              }
              target = nearestOwner(fiber);
              if (target && typeof target.type === 'string') target = nearestOwner(target.return);
            } else if (!target && name) {
              const root = findContainerFiber();
              if (!root) return { error: 'no-react-root', message: 'Could not locate React root.' };
              target = findByName(root, name);
              if (!target) return { error: 'not-found', message: 'No component named ' + name + ' in fiber tree.' };
            }
            if (!target) return { error: 'not-found', message: 'no target after lookup' };

            const typeIsCtxProvider = target.type && target.type.$$typeof && String(target.type.$$typeof).indexOf('react.provider') !== -1;
            const isClassComponent = target.tag === 1 ||
              (target.stateNode && target.stateNode.isReactComponent);
            const w: any = window as any;
            if (!w.__mcpInspectHandles) w.__mcpInspectHandles = {};
            let myHandle = handleArg;
            if (!myHandle || w.__mcpInspectHandles[myHandle] !== target) {
              myHandle = 'h-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
              w.__mcpInspectHandles[myHandle] = target;
            }

            const trail: any[] = [];
            if (trailFlag) {
              let cur: any = target;
              let hops = 0;
              while (cur && hops < 50) {
                const p = cur.memoizedProps;
                const propKeys = p && typeof p === 'object' && !Array.isArray(p) ? Object.keys(p).slice(0, 8) : [];
                trail.push({ name: fiberName(cur), tag: cur.tag, propKeys });
                cur = cur.return;
                hops += 1;
              }
            }

            const out: any = {
              ok: true,
              handle: myHandle,
              reusedHandle,
              name: fiberName(target),
              props: sanitize(target.memoizedProps),
              contextValue: typeIsCtxProvider ? sanitize(target.memoizedProps && target.memoizedProps.value) : null,
              children: childrenNames(target, childDepth + 1),
            };
            if (isClassComponent) {
              out.kind = 'class';
              out.classState = sanitize(target.stateNode && target.stateNode.state);
              out.classProps = sanitize(target.stateNode && target.stateNode.props);
              out.hooks = [];
            } else {
              out.kind = 'function';
              out.hooks = dumpHooks(target);
            }
            if (trailFlag) out.trail = trail;
            return out;
          } catch (outerErr: any) {
            return {
              error: 'throw',
              message: String(outerErr && (outerErr.message || outerErr)),
              stack: outerErr && outerErr.stack ? String(outerErr.stack).split('\n').slice(0, 5).join('\n') : null,
            };
          }
        },
        args: [selector, componentName, handle, depth, returnTrail],
      });
      return results[0]?.result ?? { error: 'throw', message: 'MAIN-world execution returned no result' };
    }

    case 'navigate_to': {
      const tabId = effectiveTabId;
      if (!tabId) throw new Error('No active tab');
      const url = req.url as string;
      if (!url) throw new Error('url is required');
      if (!url.startsWith('http')) throw new Error(`navigate_to only supports http/https URLs, got: ${url}`);
      await chrome.tabs.update(tabId, { url });
      await new Promise(r => setTimeout(r, 300));
      return { ok: true, url };
    }

    case 'scroll': {
      const tabId = effectiveTabId;
      if (!tabId) throw new Error('No active tab');
      const results = await chrome.scripting.executeScript({
        target: { tabId },
        func: (sel: string | null, x: number, y: number) => {
          const el = sel ? document.querySelector(sel) : null;
          if (el) {
            el.scrollBy({ left: x, top: y, behavior: 'smooth' });
          } else {
            window.scrollBy({ left: x, top: y, behavior: 'smooth' });
          }
          return { ok: true };
        },
        args: [req.selector || null, req.x || 0, req.y || 0],
      });
      return results[0]?.result || { ok: true };
    }

    case 'hover': {
      const tabId = effectiveTabId;
      if (!tabId) throw new Error('No active tab');
      const results = await chrome.scripting.executeScript({
        target: { tabId },
        func: (selector: string) => {
          const el = document.querySelector(selector) as HTMLElement | null;
          if (!el) return { success: false, error: `Element not found: ${selector}` };
          el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, cancelable: true }));
          el.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true, cancelable: true }));
          return { success: true };
        },
        args: [req.selector],
      });
      return results[0]?.result || { success: false, error: 'Script execution failed' };
    }

    case 'press_key': {
      const tabId = effectiveTabId;
      if (!tabId) throw new Error('No active tab');
      const key = req.key as string;
      if (!key) throw new Error('key is required');
      const results = await chrome.scripting.executeScript({
        target: { tabId },
        func: (k: string) => {
          const el = document.activeElement || document.body;
          const parts = k.split('+');
          const mainKey = parts[parts.length - 1];
          const init: KeyboardEventInit = {
            key: mainKey,
            bubbles: true,
            cancelable: true,
            ctrlKey: parts.includes('Control') || parts.includes('ControlOrMeta'),
            shiftKey: parts.includes('Shift'),
            altKey: parts.includes('Alt'),
            metaKey: parts.includes('Meta') || parts.includes('ControlOrMeta'),
          };
          el.dispatchEvent(new KeyboardEvent('keydown', init));
          el.dispatchEvent(new KeyboardEvent('keypress', init));
          el.dispatchEvent(new KeyboardEvent('keyup', init));
          return { success: true, key: k };
        },
        args: [key],
      });
      return results[0]?.result || { success: false, error: 'Script execution failed' };
    }

    case 'select_option': {
      const tabId = effectiveTabId;
      if (!tabId) throw new Error('No active tab');
      if (!req.values) throw new Error('values is required');
      const values: string[] = Array.isArray(req.values) ? req.values : [String(req.values)];
      const results = await chrome.scripting.executeScript({
        target: { tabId },
        func: (selector: string, vals: string[]) => {
          const el = document.querySelector(selector) as HTMLSelectElement | null;
          if (!el) return { success: false, error: `Element not found: ${selector}` };
          if (el.tagName !== 'SELECT') return { success: false, error: `Not a <select> element: ${selector}` };
          Array.from(el.options).forEach(opt => { opt.selected = false; });
          let matched = 0;
          for (const opt of Array.from(el.options)) {
            if (vals.includes(opt.value) || vals.includes(opt.text)) {
              opt.selected = true;
              matched++;
            }
          }
          if (matched === 0) return { success: false, error: `No options matched: ${vals.join(', ')}` };
          // Trigger React/Vue change detection via native setter
          const nativeSetter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
          if (nativeSetter && vals.length === 1) nativeSetter.call(el, vals[0]);
          el.dispatchEvent(new Event('change', { bubbles: true }));
          el.dispatchEvent(new Event('input', { bubbles: true }));
          return { success: true, selected: vals, matchedCount: matched };
        },
        args: [req.selector, values],
      });
      return results[0]?.result || { success: false, error: 'Script execution failed' };
    }

    default:
      throw new Error(`Unknown request type: ${req.type}`);
  }
}

// ---- ws_hub broadcast → handleMcpRequest bridge ------------------------------
// ws_hub broadcasts spawn_worker_request / spawn_adhoc_worker_request /
// kill_worker_request / update_role_config_request to every connected ws
// (including this renderer). terminal.ts forwards them to dispatchWsInbound
// (stores/ws.ts), which fans out to per-type subscribers registered here.
// Each subscriber maps the broadcast shape to the handleMcpRequest shape:
//   spawn_worker_request      {role, cwd}              → {type:'spawn_worker', roleName}
//   spawn_adhoc_worker_request {roleName, cwd, ...}    → {type:'spawn_adhoc_worker', ...}
//   kill_worker_request        {role}                  → {type:'kill_worker', roleName}
//   update_role_config_request {role, config}         → {type:'update_role_config', roleName, ...config}
// Without these, MCP spawn_worker / update_role_config / etc. broadcast into
// the void — the backend acks {ok:true,queued:true} but nothing happens.

function logLifecycleError(action: string, error: unknown): void {
  console.warn(
    `[mcp] ${action} failed:`,
    error instanceof Error ? error.message : String(error),
  );
}

// Dedup: ws_hub broadcasts role requests to EVERY connected ws — and each
// terminal opens its own ws, so N terminals = N copies of the same frame.
// dispatchWsInbound fans each copy to the subscriber, which would otherwise
// run the handler N times (e.g. upsert pushing N duplicate roles). Dedup by
// `${type}|${role}` within a short window so only the first copy runs.
const DEDUP_TTL_MS = 2000;
const handledRecently = new Map<string, number>();

function shouldHandle(type: string, role: string): boolean {
  const key = `${type}|${role}`;
  const now = (typeof performance !== 'undefined' && performance.now)
    ? performance.now()
    : Date.now();
  const last = handledRecently.get(key);
  if (last !== undefined && now - last < DEDUP_TTL_MS) return false;
  handledRecently.set(key, now);
  // Bounded cleanup: drop expired entries occasionally so the map can't grow.
  if (handledRecently.size > 64) {
    for (const [k, t] of handledRecently) {
      if (now - t >= DEDUP_TTL_MS) handledRecently.delete(k);
    }
  }
  return true;
}

// introspect_deck asks for the renderer's state. The broadcast lands once per
// terminal WS; answer the first and only on one open socket — the hub resolves
// the request by id, so a second reply would just be dropped there.
subscribeWs('introspect_request', (msg) => {
  const id = typeof msg.id === 'string' ? msg.id : '';
  if (!id || !shouldHandle('introspect_request', id)) return;
  const ws = Array.from(terminals.values()).find((t) => t.ws?.readyState === WebSocket.OPEN)?.ws;
  ws?.send(JSON.stringify({ __mcp: true, id, data: deckDebugState() }));
});

// Card HTML rendering request: loaded on first use so the main bundle does not carry it.
subscribeWs('card_html_request', (msg) => {
  const id = typeof msg.id === 'string' ? msg.id : '';
  if (!id || !shouldHandle('card_html_request', id)) return;
  const ws = Array.from(terminals.values()).find((t) => t.ws?.readyState === WebSocket.OPEN)?.ws;
  const reply = (data: { html: string } | { error: string }) => ws?.send(JSON.stringify({ __mcp: true, id, data }));
  void import('./islands/cards/lenient.js')
    .then(({ renderCard }) => {
      const markdown = typeof msg.markdown === 'string' ? msg.markdown : '';
      const title = typeof msg.title === 'string' ? msg.title : '';
      const { html } = renderCard(markdown, title);
      // The theme / copy-source toolbar is for a live page; in a picture it
      // only covers the title.
      reply({ html: html.replace('</head>', '<style>.am-toolbar{display:none!important}</style></head>') });
    })
    .catch((e: unknown) => reply({ error: String((e as Error)?.message ?? e) }));
});

subscribeWs('spawn_worker_request', (msg) => {
  const roleName = typeof msg.role === 'string' ? msg.role : '';
  if (!shouldHandle('spawn_worker_request', roleName)) return;
  void handleMcpRequest({ type: 'spawn_worker', roleName }).catch((error: unknown) => {
    logLifecycleError('spawn_worker_request', error);
  });
});

subscribeWs('spawn_adhoc_worker_request', (msg) => {
  const roleName = typeof msg.roleName === 'string' ? msg.roleName : '';
  if (!shouldHandle('spawn_adhoc_worker_request', roleName)) return;
  const cwd = typeof msg.cwd === 'string' ? msg.cwd : '';
  const systemContext = typeof msg.systemContext === 'string' ? msg.systemContext : undefined;
  const startCommand = typeof msg.startCommand === 'string' ? msg.startCommand : undefined;
  void handleMcpRequest({
    type: 'spawn_adhoc_worker',
    roleName,
    cwd,
    systemContext,
    startCommand,
  }).catch((error: unknown) => {
    logLifecycleError('spawn_adhoc_worker_request', error);
  });
});

subscribeWs('kill_worker_request', (msg) => {
  const roleName = typeof msg.role === 'string' ? msg.role : '';
  if (!shouldHandle('kill_worker_request', roleName)) return;
  void handleMcpRequest({ type: 'kill_worker', roleName }).catch((error: unknown) => {
    logLifecycleError('kill_worker_request', error);
  });
});

subscribeWs('update_role_config_request', (msg) => {
  const roleName = typeof msg.role === 'string' ? msg.role : '';
  if (!shouldHandle('update_role_config_request', roleName)) return;
  const config = msg.config && typeof msg.config === 'object' ? msg.config as Record<string, unknown> : {};
  void handleMcpRequest({
    type: 'update_role_config',
    roleName,
    ...config,
  }).catch((error: unknown) => {
    logLifecycleError('update_role_config_request', error);
  });
});
