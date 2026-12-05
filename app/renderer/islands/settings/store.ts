// Settings island — shared state + API shims + helpers that outlive
// the Settings panel lifetime. The panel itself lives at
// ./SettingsPanel.svelte and is mounted once from sidepanel.ts.
//
// Exports of `loadAgentRoles`, `saveAgentRoles`, `RoleConfig`,
// `applyInitialOfficeButtonVisibility`, `effectiveSystemContext` are
// re-exported from the top-level `settings.ts` shim so un-migrated
// consumers (roles.ts, mood.ts, memory-viewer.ts) keep working. When
// those files migrate (s10+), they'll import from here directly and
// the shim goes.

import { writable } from 'svelte/store';

export interface RoleConfig {
  role: string;
  cwd: string;
  protocol?: string;
  systemContext: string;
  model: string;
  claudeFlags: string;
  startCommand: string;
  avatar: string;
  tag?: string;
  sprite?: string;
  color?: string;
}

// Combine protocol + systemContext into the single blob pty-server seeds
// at spawn time. Null-safe and order-stable so repeated calls are
// idempotent. Called at set_terminal_role send + spawn_adhoc_worker.
export function effectiveSystemContext(role: Pick<RoleConfig, 'protocol' | 'systemContext'>): string {
  const proto = (role.protocol || '').trim();
  const intro = (role.systemContext || '').trim();
  if (proto && intro) return `${proto}\n\n${intro}`;
  return proto || intro;
}

const ROLES_KEY = 'agentRoles';

export async function loadAgentRoles(): Promise<RoleConfig[]> {
  const result = await chrome.storage.local.get(ROLES_KEY);
  return result[ROLES_KEY] || [];
}

export async function saveAgentRoles(roles: RoleConfig[]): Promise<void> {
  await chrome.storage.local.set({ [ROLES_KEY]: roles });
  window.dispatchEvent(new CustomEvent('agent-roles-changed', { detail: roles }));
  // Mirror each role's effective systemContext into its private memory
  // file so it survives /clear and new sessions. recall() and
  // load_my_persona() both read this file. Best-effort; mirror failures
  // shouldn't block the settings save.
  void mirrorAllRoles(roles);
}

async function mirrorAllRoles(roles: RoleConfig[]): Promise<void> {
  const api = (
    window as unknown as {
      crewDeckAPI?: {
        mirrorRoleSystemContext?: (a: { role: string; cwd: string; content: string }) =>
          Promise<{ ok: boolean; error?: string }>;
      };
    }
  ).crewDeckAPI;
  if (!api?.mirrorRoleSystemContext) return;
  for (const r of roles) {
    if (!r.role || !r.cwd) continue;
    const content = effectiveSystemContext(r);
    if (!content) continue;
    try { await api.mirrorRoleSystemContext({ role: r.role, cwd: r.cwd, content }); }
    catch (e) { console.warn(`[settings] mirror failed for '${r.role}':`, (e as Error).message); }
  }
}

// One-shot boot migration. Reads every existing role from chrome.storage
// and mirrors its systemContext. Idempotent — re-runs are cheap (the
// IPC handler fence-replaces in place).
export async function migrateRoleMemoryMirror(): Promise<void> {
  const roles = await loadAgentRoles();
  if (!roles.length) return;
  await mirrorAllRoles(roles);
}

// ---- Office-button visibility --------------------------------------------

// Show / hide the sidebar's Office-view button. Called from both the
// settings checkbox change-handler and from boot so stored preference
// is honoured before the user even opens Settings.
export function applyOfficeButtonVisibility(_show?: boolean): void {
  const btn = document.getElementById('btn-show-office') as HTMLButtonElement | null;
  if (!btn) return;
  btn.hidden = false;
}

export function applyInitialOfficeButtonVisibility(): void {
  applyOfficeButtonVisibility();
}

// ---- Nav state -----------------------------------------------------------

export type SettingsPane =
  | 'appearance'
  | 'general'
  | 'roles'
  | 'models'
  | 'workflows'
  | 'presets'
  | 'integrations'
  | 'mcp-servers'
  | 'notifications'
  | 'advanced'
  | 'hooks'
  | 'system'
  | 'workspace-io'
  | 'help';

export const activePane = writable<SettingsPane>('general');

// ---- crewDeckAPI surface -------------------------------------------------
//
// Narrow interface just for the Settings panel's callers. Each sub-
// component destructures the method(s) it needs and checks for
// presence; companion mode ships without crewDeckAPI and the relevant
// sections self-hide.

export interface TelegramConfig {
  enabled: boolean;
  botToken: string;
  chatId: string;
  hasToken: boolean;
}

export interface StatuslineStatus {
  isCrewInstalled: boolean;
  hasAny: boolean;
  currentCommand: string;
}

export interface OpencodeContextBarStatus {
  isInstalled: boolean;
  isInTuiJson: boolean;
  bundledExists: boolean;
  installedPath: string;
}

export interface McpServerEntry {
  name: string;
  config: Record<string, unknown>;
  enabled: boolean;
  targets: string[];
}

export interface CodexHooksStatus {
  allInstalled: boolean;
  hooks: Array<{
    name: string;
    matcher: string;
    scriptCopied: boolean;
    wiredInToml: boolean;
    bundledScriptExists: boolean;
  }>;
}

export interface SettingsApi {
  // Office button
  // (no API call — localStorage only)

  // Context poller
  settingsSetContextPollerEnabled?(enabled: boolean): Promise<{ ok: boolean }>;

  // Notify sound
  settingsGetNotifySoundEnabled?(): Promise<boolean>;
  settingsSetNotifySoundEnabled?(enabled: boolean): Promise<{ ok: boolean }>;

  // Statusline
  statuslineStatus?(): Promise<StatuslineStatus>;
  statuslineInstall?(): Promise<{ ok: boolean; error?: string }>;
  statuslineUninstall?(): Promise<{ ok: boolean }>;

  // Opencode context bar
  opencodeContextBarStatus?(): Promise<OpencodeContextBarStatus>;
  opencodeContextBarInstall?(): Promise<{ ok: boolean; error?: string }>;
  opencodeContextBarUninstall?(): Promise<{ ok: boolean }>;

  // MCP Servers
  mcpServersList?(): Promise<McpServerEntry[]>;
  mcpServersDelete?(args: { name: string; targets: string[] }): Promise<{ ok: boolean; error?: string }>;
  mcpServersToggle?(args: { name: string; enabled: boolean; targets: string[] }): Promise<{ ok: boolean; error?: string }>;
  mcpServersEdit?(args: { name: string; config: Record<string, unknown>; targets: string[] }): Promise<{ ok: boolean; error?: string }>;
  prereqCheck?(): Promise<{ xcodeCli: boolean; gitPath?: string; gitWorks?: boolean; isStub?: boolean }>;
  prereqInstallXcodeCli?(): Promise<{ ok: boolean; message?: string; error?: string }>;

  // Claude Code hooks
  claudeHooksStatus?(): Promise<{ allInstalled: boolean; hooks: Array<{ name: string; matcher: string; scriptCopied: boolean; wiredInSettings: boolean; bundledScriptExists: boolean }> }>;
  claudeHooksInstall?(): Promise<{ ok: boolean; error?: string }>;
  claudeHooksUninstall?(): Promise<{ ok: boolean; error?: string }>;

  // Codex CLI hooks
  codexHooksStatus?(): Promise<CodexHooksStatus>;
  codexHooksInstall?(): Promise<{ ok: boolean; skipped?: string; error?: string }>;
  codexHooksUninstall?(): Promise<{ ok: boolean; error?: string }>;

  // Extension install
  extensionPath?(): Promise<string>;
  extensionReveal?(targetPath?: string): Promise<{ ok: boolean; error?: string }>;
  extensionCopyTo?(destDir: string): Promise<{ ok: boolean; path?: string; error?: string }>;

  // Directory picker (reused by several sections)
  openDirectory?(): Promise<{ canceled?: boolean; filePaths: string[] }>;

  // Telegram
  telegramGet?(): Promise<TelegramConfig>;
  telegramSet?(cfg: { enabled: boolean; botToken: string; chatId: string }): Promise<{ ok: boolean }>;
  telegramTest?(args?: { botToken?: string; chatId?: string }): Promise<{ ok: boolean; error?: string }>;
  telegramDiscoverChatId?(args?: { botToken?: string }): Promise<{ ok: boolean; error?: string; chatId?: string; firstName?: string; username?: string }>;

  // Self-update (two-phase: download → confirm → swap + relaunch)
  updateDownload?(): Promise<{ ok: boolean; latest?: string; zipPath?: string; error?: string }>;
  updateApplySwap?(): Promise<{ ok: boolean; latest?: string; error?: string }>;
  updateCheckNow?(): Promise<{ latest: string; current: string; hasUpdate: boolean; url: string } | null>;
  onUpdateProgress?(cb: (p: { stage: string; detail?: string }) => void): void;
}

export function getApi(): SettingsApi | null {
  const api = (window as unknown as { crewDeckAPI?: SettingsApi }).crewDeckAPI;
  if (!api) {
    // Companion mode is expected to be null here — skip the warn to
    // avoid noise. Full mode always has crewDeckAPI; a miss there is a
    // wiring bug the dev tools will surface via the null-guard paths.
    const mode = document.body?.dataset?.mode;
    if (mode === 'full') {
      console.warn('[settings] crewDeckAPI missing in full mode — wiring bug?');
    }
  }
  return api ?? null;
}

// ---- Settings workspace keys --------------------------------------------

export const WORKSPACE_KEYS = [
  'agentRoles',
  'terminalCmd', 'workerStartCmd', 'projectRoot',
  'startCmd', 'termLayoutMode', 'panelMode',
  'terminalState', 'termOrder', 'gridColFrs', 'gridRowFrs',
  'inGridTerminalIds', 'sidebarCollapsed',
] as const;
