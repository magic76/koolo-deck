import { inferAgentType } from './agent-type.js';
// MCP Scope picker for the Role editor. Reads user-scope MCPs from
// ~/.claude.json, shows a checklist, writes a role-specific subset to
// ~/.claude/role-configs/<role>.json, and optionally updates the role's
// Launch Command to include `--mcp-config <path> --strict-mcp-config`.
//
// Background: on litellm-proxied Claude Code, every MCP registered in user
// scope is injected into the system prompt on every turn. A frontend role
// doesn't need the keter log MCP; a manager doesn't need figma. Slimming
// per role shrinks prefill, speeds up responses.
//
// See app/ipc/mcp-config.ts for the file layout and path rules.

type RoleLike = {
  role: string;
  startCommand?: string;
};

type UserServer = { name: string; config: Record<string, unknown> };

// crew MCP is required — without it the role can't talk back to other
// agents. We lock the checkbox and refuse to write a config that omits it.
const REQUIRED_MCP = 'crew';

// Flags we emit into the Launch Command when auto mode is active. Detection
// is the presence of BOTH flags + --mcp-config pointing to a path under
// ~/.claude/role-configs/. Anything else is "manual mode" — we don't touch.
const STRICT_FLAG = '--strict-mcp-config';
const CONFIG_FLAG = '--mcp-config';

function isAutoLaunchCommand(cmd: string): boolean {
  if (inferAgentType(cmd) !== 'claude') return false;
  const hasStrict = cmd.includes(STRICT_FLAG);
  // Accept either our canonical path or any --mcp-config pointing at a
  // file under role-configs/ — if the user hand-wrote the path once, the
  // picker shouldn't stop managing it from then on.
  const configMatch = /--mcp-config\s+(\S+)/.exec(cmd);
  const pathLooksOurs = !!configMatch && configMatch[1].includes('/role-configs/');
  return hasStrict && pathLooksOurs;
}

// Widens the auto-mode door: if the command looks like a claude launcher
// (claude, a custom wrapper → claude, etc.) and doesn't
// already carry MCP flags, we treat it as "picker-adoptable" on next save
// so users don't have to hand-craft --mcp-config just because they run
// a wrapped `claude` command. A completely custom command
// (no `claude` anywhere) still stays manual — we only take over things
// that plausibly feed Claude CLI.
function looksLikeClaudeLauncher(cmd: string): boolean {
  if (inferAgentType(cmd) !== 'claude') return false;
  if (cmd.includes(CONFIG_FLAG) || cmd.includes(STRICT_FLAG)) return false;
  return true;
}

function buildLaunchCommand(existing: string, configPath: string): string {
  // Start from "claude --continue" if the current command is empty or only
  // contains the claude stub. If the user added other flags
  // (--dangerously-skip-permissions, a custom binary, etc.) we preserve
  // them but replace the --mcp-config path and make sure --strict is there.
  const base = existing.trim();

  // Drop any existing --mcp-config + its argument.
  let cleaned = base.replace(/--mcp-config\s+\S+/g, '').replace(/\s{2,}/g, ' ').trim();
  // Drop existing --strict-mcp-config so we can re-add in canonical position.
  cleaned = cleaned.replace(/--strict-mcp-config/g, '').replace(/\s{2,}/g, ' ').trim();

  return `${cleaned} ${CONFIG_FLAG} ${configPath} ${STRICT_FLAG}`.replace(/\s+/g, ' ').trim();
}

// Read a role's previously-saved MCP selection. Returns a set of enabled
// server names. If the role has no file yet, returns null — meaning
// "unconfigured" and the picker defaults to all-enabled.
async function loadCurrentSelection(
  roleName: string,
): Promise<{ selected: Set<string> | null; path: string | null; serversInFile: string[] }> {
  const api = (window as any).crewDeckAPI;
  if (!api?.mcpConfigReadRoleConfig) return { selected: null, path: null, serversInFile: [] };
  try {
    const res = await api.mcpConfigReadRoleConfig({ roleName });
    if (res.error) return { selected: null, path: null, serversInFile: [] };
    if (!res.exists) return { selected: null, path: res.path ?? null, serversInFile: [] };
    const keys = Object.keys(res.mcpServers || {});
    return { selected: new Set(keys), path: res.path, serversInFile: keys };
  } catch {
    return { selected: null, path: null, serversInFile: [] };
  }
}

async function fetchUserServers(): Promise<UserServer[]> {
  const api = (window as any).crewDeckAPI;
  if (!api?.mcpConfigListUserServers) return [];
  try { return await api.mcpConfigListUserServers(); } catch { return []; }
}

async function writeRoleSelection(
  roleName: string,
  serverNames: string[],
): Promise<{ ok: true; path: string; missing: string[] } | { ok: false; message: string }> {
  const api = (window as any).crewDeckAPI;
  if (!api?.mcpConfigWriteRoleConfig) return { ok: false, message: 'IPC bridge missing (rebuild renderer)' };
  const res = await api.mcpConfigWriteRoleConfig({ roleName, serverNames });
  if ('error' in res) return { ok: false, message: res.message || res.error };
  return { ok: true, path: res.path, missing: res.missing };
}

type CreateArgs = {
  role: RoleLike;
  // Called after every change. Receives the (possibly updated) role
  // reference. roles.ts persists + re-renders on this callback.
  onRoleUpdated: () => void;
  // Called when we want to update the Launch Command input without
  // firing that input's own "change" handler. Passing the current value
  // gives the caller control over merge policy.
  setLaunchCommand: (next: string) => void;
  getLaunchCommand: () => string;
};

export function createMcpPickerSection(args: CreateArgs): HTMLElement {
  const { role, onRoleUpdated, setLaunchCommand, getLaunchCommand } = args;

  const wrap = document.createElement('div');
  wrap.className = 'roles-field';
  wrap.innerHTML = `
    <div class="roles-field-label">
      <span>MCP Scope</span>
      <span class="roles-field-hint">
        Check the MCPs this role needs. Only those are passed to claude via
        <code>--mcp-config &lt;file&gt; --strict-mcp-config</code>, slimming
        the system prompt. <code>crew</code> is required for agent-to-agent
        messaging — don't uncheck.
      </span>
    </div>
  `;

  // Quick actions row — check all / check only crew. Keep minimal: hard-
  // coded role templates (Frontend / Backend / Manager) were dropped
  // because the MCP names used by different users vary too much to bake
  // in, leaving those buttons a no-op for anyone not on the original
  // Binance setup.
  const actions = document.createElement('div');
  actions.className = 'roles-mcp-templates';
  actions.style.cssText = 'display:flex;gap:6px;flex-wrap:wrap;margin:4px 0 8px 0';
  const allBtn = document.createElement('button');
  allBtn.type = 'button';
  allBtn.className = 'roles-mcp-template-btn';
  allBtn.textContent = 'Check all';
  allBtn.title = 'Enable every MCP installed in ~/.claude.json (same behavior as before this picker existed).';
  allBtn.addEventListener('click', () => applyPreset(userServers.map((s) => s.name)));
  actions.appendChild(allBtn);
  const minBtn = document.createElement('button');
  minBtn.type = 'button';
  minBtn.className = 'roles-mcp-template-btn';
  minBtn.textContent = 'Crew only';
  minBtn.title = 'Only crew — smallest possible prefill. Agent can still talk to peers but loses all other tools.';
  minBtn.addEventListener('click', () => applyPreset([REQUIRED_MCP]));
  actions.appendChild(minBtn);
  wrap.appendChild(actions);

  // Checkbox container
  const listEl = document.createElement('div');
  listEl.className = 'roles-mcp-list';
  listEl.style.cssText = 'display:flex;flex-direction:column;gap:3px;max-height:240px;overflow-y:auto;padding:6px;background:var(--bg-elev-1);border:1px solid var(--border);border-radius:4px';
  wrap.appendChild(listEl);

  // Status line — shows file path, missing MCPs, and whether Launch Command
  // was auto-updated or left alone.
  const statusEl = document.createElement('div');
  statusEl.className = 'roles-mcp-status';
  statusEl.style.cssText = 'font-size:11px;color:var(--fg-muted);margin-top:6px;line-height:1.5';
  wrap.appendChild(statusEl);

  // ---- State ----
  let userServers: UserServer[] = [];
  // Names selected right now. Reflects checkbox state.
  let selected = new Set<string>();
  // Names present in the existing role JSON but not in user scope (deleted
  // from ~/.claude.json since last save). Rendered greyed-out with a warning.
  let orphanNames: string[] = [];
  // Path we expect the role config to live at. Populated after first write
  // or if an existing file was read. Used when updating Launch Command.
  let configPath: string | null = null;

  async function init() {
    listEl.textContent = 'Loading…';
    const [servers, current] = await Promise.all([
      fetchUserServers(),
      loadCurrentSelection(role.role),
    ]);
    userServers = servers;
    configPath = current.path;

    if (current.selected) {
      selected = new Set(current.selected);
      // Detect orphans — in file but not in user scope.
      const userNames = new Set(servers.map((s) => s.name));
      orphanNames = current.serversInFile.filter((n) => !userNames.has(n));
    } else {
      // No existing config → default to all-selected (preserves current
      // behavior for roles that haven't opted in yet).
      selected = new Set(servers.map((s) => s.name));
      orphanNames = [];
    }
    selected.add(REQUIRED_MCP); // crew always on

    render();

    // One-time adopt on open: if the role has a saved JSON AND the
    // Launch Command is claude-launcher-shaped but missing the MCP flags,
    // append them now without waiting for the user to toggle a checkbox.
    // Previously this only fired on persist(), so users who opened the
    // picker without changing anything never saw their command updated.
    // current.selected !== null means the role-configs/<role>.json exists.
    if (configPath && current.selected !== null) {
      const cmd = getLaunchCommand();
      if (!isAutoLaunchCommand(cmd) && looksLikeClaudeLauncher(cmd)) {
        setLaunchCommand(buildLaunchCommand(cmd, configPath));
        onRoleUpdated();
        renderStatus();
      }
    }
  }

  function render() {
    listEl.innerHTML = '';
    if (userServers.length === 0 && orphanNames.length === 0) {
      listEl.innerHTML = '<div style="color:var(--fg-muted);font-size:11px">No MCPs found in <code>~/.claude.json</code>. Register some first (CLI <code>claude mcp add</code>).</div>';
      renderStatus();
      return;
    }

    const names = [...userServers.map((s) => s.name), ...orphanNames].sort((a, b) => {
      if (a === REQUIRED_MCP) return -1;
      if (b === REQUIRED_MCP) return 1;
      return a.localeCompare(b);
    });

    for (const name of names) {
      const isOrphan = orphanNames.includes(name);
      const isRequired = name === REQUIRED_MCP;
      const row = document.createElement('label');
      row.style.cssText = 'display:flex;align-items:center;gap:6px;cursor:' + (isRequired ? 'default' : 'pointer') + ';font-size:12px;padding:2px 4px;border-radius:3px';
      if (isOrphan) row.style.opacity = '0.55';
      row.addEventListener('mouseenter', () => { if (!isRequired) row.style.background = 'var(--bg-elev-2)'; });
      row.addEventListener('mouseleave', () => { row.style.background = ''; });

      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = selected.has(name);
      cb.disabled = isRequired;
      cb.addEventListener('change', () => {
        if (cb.checked) selected.add(name); else selected.delete(name);
        selected.add(REQUIRED_MCP);
        persist();
      });

      const label = document.createElement('span');
      label.style.cssText = 'flex:1;font-family:monospace';
      label.textContent = name;

      row.append(cb, label);

      if (isRequired) {
        const lock = document.createElement('span');
        lock.textContent = '🔒';
        lock.style.cssText = 'font-size:11px';
        lock.title = 'Required — removing this breaks agent-to-agent messaging.';
        row.appendChild(lock);
      }
      if (isOrphan) {
        const warn = document.createElement('span');
        warn.textContent = '⚠ missing';
        warn.style.cssText = 'font-size:10px;color:#c88';
        warn.title = 'This MCP is in the saved role config but not in ~/.claude.json. It will be dropped on next save.';
        row.appendChild(warn);
      }

      listEl.appendChild(row);
    }

    renderStatus();
  }

  function renderStatus() {
    const parts: string[] = [];
    if (configPath) parts.push(`File: <code>${configPath}</code>`);
    const launchCmd = getLaunchCommand();
    if (isAutoLaunchCommand(launchCmd)) {
      parts.push('<span style="color:#8c8">Launch Command is auto-managed.</span>');
    } else if (looksLikeClaudeLauncher(launchCmd)) {
      parts.push('<span style="color:#8c8">Claude-launcher command detected — picker will append <code>--mcp-config</code> + <code>--strict-mcp-config</code> on next save.</span>');
    } else if (launchCmd) {
      parts.push('<span style="color:#cc8">Launch Command is custom — picker saved the JSON but won\'t rewrite the command. Add <code>--mcp-config &lt;path&gt; --strict-mcp-config</code> manually.</span>');
    } else {
      parts.push('<span style="color:#8c8">Launch Command will be generated on save.</span>');
    }
    if (orphanNames.length > 0) {
      parts.push(`<span style="color:#c88">${orphanNames.length} MCP(s) missing from ~/.claude.json — will be dropped next save.</span>`);
    }
    statusEl.innerHTML = parts.join('<br>');
  }

  async function persist() {
    if (inferAgentType(getLaunchCommand()) !== 'claude') return;
    const selectedList = Array.from(selected);
    const res = await writeRoleSelection(role.role, selectedList);
    if (!res.ok) {
      statusEl.innerHTML = `<span style="color:#c88">Save failed: ${res.message}</span>`;
      return;
    }
    configPath = res.path;
    // Orphans were included in the write attempt but dropped server-side;
    // re-read just to be safe and resync UI state.
    orphanNames = [];

    // Maybe update Launch Command. Three entry points to auto mode:
    //   1. already auto-managed (both flags present + canonical path)
    //   2. empty command → use the default claude --continue template
    //   3. claude-launcher-shaped command missing the flags — append the
    //      flags while preserving whatever else the user wrote
    const current = getLaunchCommand();
    if (isAutoLaunchCommand(current) || looksLikeClaudeLauncher(current)) {
      const next = buildLaunchCommand(current, configPath);
      setLaunchCommand(next);
    }

    onRoleUpdated();
    renderStatus();
  }

  function applyPreset(preset: string[]) {
    // Intersect preset with installed MCPs — only check items the user actually has.
    const installed = new Set(userServers.map((s) => s.name));
    const next = new Set<string>();
    for (const n of preset) if (installed.has(n)) next.add(n);
    // Always include crew.
    next.add(REQUIRED_MCP);
    selected = next;
    persist().then(render);
  }

  init();

  return wrap;
}
