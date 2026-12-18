// Settings island — shared state + API shims + helpers that outlive
// the Settings panel lifetime. The panel itself lives at
// ./SettingsPanel.svelte and is mounted once from sidepanel.ts.
//
// Exports of `loadAgentRoles`, `saveAgentRoles`, `RoleConfig`,
// `effectiveSystemContext` are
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
  useWorktree?: boolean;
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
    if (!r.role) continue;
    const content = effectiveSystemContext(r);
    try { await api.mirrorRoleSystemContext({ role: r.role, cwd: r.cwd || '', content }); }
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

// ---- Nav state -----------------------------------------------------------

export type SettingsPane =
  | 'appearance'
  | 'general'
  | 'roles'
  | 'presets'
  | 'integrations'
  | 'notifications'
  | 'advanced'
  | 'system'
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
  receiveCommands?: boolean;
  botToken: string;
  chatId: string;
  hasToken: boolean;
}

export interface SlackConfig {
  enabled: boolean;
  receiveCommands?: boolean;
  botToken: string;
  appToken: string;
  channelId: string;
  allowedUserId: string;
  hasBotToken: boolean;
  hasAppToken: boolean;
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

export interface SettingsApi {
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

  // Extension install
  extensionPath?(): Promise<string>;
  extensionReveal?(targetPath?: string): Promise<{ ok: boolean; error?: string }>;
  extensionCopyTo?(destDir: string): Promise<{ ok: boolean; path?: string; error?: string }>;

  // Directory picker (reused by several sections). Tauri's pick_directory
  // returns the chosen path string (or null), not Electron's dialog result
  // object.
  openDirectory?(): Promise<string | null>;

  // Telegram
  telegramGet?(): Promise<TelegramConfig>;
  telegramSet?(cfg: { enabled: boolean; receiveCommands: boolean; botToken: string; chatId: string }): Promise<{ ok: boolean; error?: string }>;
  telegramTest?(args?: { botToken?: string; chatId?: string }): Promise<{ ok: boolean; error?: string }>;
  telegramDiscoverChatId?(args?: { botToken?: string }): Promise<{ ok: boolean; error?: string; chatId?: string; firstName?: string; username?: string }>;

  // Slack (Socket Mode)
  slackGet?(): Promise<SlackConfig>;
  slackSet?(cfg: { enabled: boolean; receiveCommands: boolean; botToken: string; appToken: string; channelId: string; allowedUserId: string }): Promise<{ ok: boolean; error?: string }>;
  slackTest?(args?: { botToken?: string; appToken?: string; channelId?: string }): Promise<{ ok: boolean; error?: string }>;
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
