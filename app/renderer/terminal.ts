import { inferAgentType, withAgentType, type AgentType } from './agent-type.js';
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { SearchAddon } from "@xterm/addon-search";
import { WebglAddon } from "@xterm/addon-webgl";
import { SerializeAddon } from "@xterm/addon-serialize";
import { registerImageHover } from "./image-hover.js";
import { sessions, activeTabId, getSession } from "../../shared/state.js";
import { getProjectRootSetting } from "./project-root.js";
// agent_message / plan_update / plan_delete now flow
// through stores/ws.ts — each island's store self-registers a
// subscriber at module-load, so forwarding the raw payload below is
// enough. Direct imports of pushMessage / pushPlan / removePlan /
// isSeenAgentMessage / incrementUnreadBadges are
// gone from this file.
import { dispatchWsInbound } from "./stores/ws.js";
import { deliverPlanFromUserResult } from "./new-plan.js";
import { BUSY_TIMEOUT_MS, computeAgentState } from "./terminal-agent-state.js";
import { bumpTerminals } from "./stores/terminals.js";
import {
  openFindBar,
  closeFindBar,
  isTerminalFocused,
  detectErrorInChunk,
  clearUnreadBadge,
  clearErrorFlag,
} from "./terminal-badges.js";
import {
  termLayoutMode,
  applyTermLayout,
  applyTermGridLayout,
  setTermInGrid,
  focusGridTerminal,
  toggleGridZoom,
  getGridColFrs,
  getGridRowFrs,
  setGridColFrs,
  setGridRowFrs,
} from "./terminal-grid.js";
import { scanForGossip, clearGossip } from "./gossip-detector.js";
import { bumpRecency } from "./terminal-recency.js";
import { t as i18nStrings } from "./i18n/strings.js";
// Re-export the public API for callers that used to grab these from
// terminal.ts (find-bar + grid controls + sidebar).
export { openFindBar, closeFindBar, isTerminalFocused };
export {
  termLayoutMode,
  applyTermLayout,
  applyTermGridLayout,
  setTermInGrid,
  focusGridTerminal,
  toggleGridZoom,
};
// Sidebar filter/render primitives live in stores/terminals — re-exported
// here so sidepanel.ts (+ any other legacy caller) can keep importing
// from './terminal.js' during the migration. Direct imports from
// './stores/terminals' are preferred for new code.

const PTY_WS_URL = `ws://${(window as any).__crewDeckBrowserTest ? "127.0.0.1" : "localhost"}:${(window as any).__crewDeckPort || 18316}`;

export interface TerminalInstance {
  agentType?: AgentType;
  id: number;
  label: string;
  sessionId: string; // stable across reconnects — used to reclaim the correct orphaned shell
  role: string; // empty string means no role assigned
  ws: WebSocket | null;
  wsConnected: boolean;
  /** Counter for consecutive WS reconnect failures, used to drive
   *  exponential backoff. Reset to 0 on successful onopen. */
  _wsReconnectAttempts?: number;
  term: Terminal | null;
  fitAddon: FitAddon | null;
  searchAddon?: SearchAddon;
  serializeAddon?: SerializeAddon;
  termEl: HTMLDivElement | null;
  syncedUrl: string;
  syncedTitle: string;
  /** Ephemeral workers are spawned dynamically by a manager (via
   *  spawn_adhoc_worker) and collected in the "Ephemeral" sidebar group.
   *  They won't appear in the main Team group and their role is transient. */
  ephemeral?: boolean;
  /** When true (checked in the sidebar), this terminal participates in the
   *  tile grid layout. The PTY stays alive regardless; this only controls
   *  whether a pane is rendered in the grid view. */
  inGrid?: boolean;
  /** Count of messages addressed to this terminal's role that have arrived
   *  while it was NOT the focused terminal. Cleared on focus. Drives the
   *  📨 N badge in the sidebar card. */
  unreadMessages?: number;
  /** True when the most recent PTY output chunks contained an error-ish
   *  pattern (Traceback, npm ERR!, fatal:, Error:). Cleared on focus.
   *  Drives the pulsing orange dot on the sidebar card. */
  hasError?: boolean;
  /** A short snippet of the matched error (first ~60 chars), surfaced in
   *  the card tooltip so the user can see what to look at before opening
   *  the terminal. */
  lastErrorSnippet?: string;
  /** Set when a CLI has definitely been launched in this terminal — either
   *  the user pressed the start overlay's Launch button, typed something,
   *  or the server told us Claude/Codex registered MCP. Used to decide
   *  whether switchTerminal should show the launch overlay. */
  hasLaunchedCli?: boolean;
  // Agent status (pushed from pty-server via agent_update messages)
  lastActivityAt: number; // epoch ms — derive idle/working from age
  lastTask: string; // last dispatched task preview (up to 80 chars)
  contextPercent: number | null; // Claude context bar %
  contextPercentStale: boolean; // true until user has typed in this terminal this session
  /** True once a `🧠NN%` marker from crew-statusline has been seen for this
   *  terminal. Pushed by pty-server. While false, contextPercent values
   *  come purely from jsonl polling — historically prone to misbinding to
   *  a previous session's transcript and surfacing a phantom 100%. The
   *  sidebar uses this flag to hide the bar entirely until either the
   *  marker arrives or the user has typed (proving the binding tracks
   *  this session). */
  hasCrewStatusline?: boolean;
  transcriptSizeBytes: number; // jsonl file size
  completedMarker: string; // set when report_done fires (value is the completion source), cleared after 10s
  taskStartedAt: number; // set when dispatched — drives "busy" walking state
  taskEndedAt: number; // set when completed — clears busy state
  lastStopAt: number; // epoch ms — set when agent's turn ends (Stop hook)
  /** Claude CLI's own session UUID, extracted from the transcript jsonl
   *  path (basename without .jsonl). Pushed by pty-server once the context
   *  poller binds this terminal to a jsonl. Used by image-hover.ts to
   *  resolve the correct ~/.claude/image-cache/<uuid>/ folder — Claude
   *  ignores CLAUDE_SESSION_ID for cache dir naming and uses its own
   *  internal UUID instead. */
  claudeSessionId?: string;
  /** Codex rollout/session UUID from `session_meta.payload.id`. Pushed by
   *  pty-server after it binds this terminal to a rollout jsonl. Used to
   *  relaunch Codex with `resume <id>` after kill_pty / model-switch
   *  respawns without persisting resume flags into the role startCommand. */
  codexSessionId?: string;
  codexRolloutPath?: string;
  /** OpenCode session id (ses_xxx) from ~/.local/share/opencode/opencode.db.
   *  Pushed by pty-server after the poller binds this terminal to a session
   *  row. Used to relaunch opencode with `-s <id>` after kill_pty /
   *  model-switch respawns without persisting resume flags into the role
   *  startCommand. */
  openCodeSessionId?: string;
  activeSubagents?: Array<{ id: string; description: string; startedAt: number | null }>;
  /** "Someone's talking about you" indicator. gossipAt = last-mention
   *  epoch ms; gossipFrom = role that mentioned us. Sidebar shows a 👀
   *  badge when fresh (< 10s). Cleared on focus or TTL expiry. Set by
   *  gossip-detector.scanForGossip on incoming PTY chunks. */
  gossipAt?: number;
  gossipFrom?: string;
  /** Current model ID — updated on model switch, falls back to role config
   *  startCommand. Used by the sidebar card badge. */
  currentModel?: string;
}

export const terminals = new Map<number, TerminalInstance>();
export let activeTermId = 0;
let termCounter = 0;

// Cached role configs (loaded from chrome.storage, updated via 'agent-roles-changed' event)
interface RoleConfig {
  role: string;
  cwd: string;
  protocol?: string;
  systemContext: string;
  model: string;
  claudeFlags: string;
  startCommand: string;
  agentType?: AgentType;
  avatar: string;
  tag?: string;
  sprite?: string;
  title?: string;
  color?: string;
}

// Combine protocol + systemContext into the single blob pty-server
// seeds on first dispatch. Mirrors the helper in settings.ts — kept
// inline here to avoid the cross-module cycle (settings.ts already
// imports from terminal.ts transitively).
function mergeRoleContext(r: RoleConfig | null): RoleConfig | null {
  if (!r) return r;
  const proto = (r.protocol || "").trim();
  const intro = (r.systemContext || "").trim();
  const combined = proto && intro ? `${proto}\n\n${intro}` : proto || intro;
  return { ...r, systemContext: combined };
}
export let availableRoles: RoleConfig[] = [];

// Load roles on module init and listen for changes
chrome.storage.local.get("agentRoles", (result) => {
  availableRoles = (result.agentRoles || []).map(withAgentType);
  renderTerminalTabs();
});
window.addEventListener("agent-roles-changed", ((e: CustomEvent) => {
  availableRoles = (e.detail || []).map(withAgentType);
  renderTerminalTabs();
  // Role configs (incl. startCommand) changed — refresh every terminal's
  // Launch button so edits in Settings reflect immediately.
  //
  // Also push the fresh config down to pty-server for every ALREADY-RUNNING
  // role-assigned terminal. Without this, the server keeps a snapshot of
  // whatever config we sent at role-assignment time, so Settings edits to
  // cwd / systemContext / model stay invisible to MCP tools (remember,
  // recall, list_terminals, write_to_terminal context injection, …) until
  // the user re-assigns the role or restarts the app.
  for (const t of terminals.values()) {
    refreshLaunchButton(t);
    if (!t.role || !t.ws || t.ws.readyState !== WebSocket.OPEN) continue;
    const config = mergeRoleContext(
      availableRoles.find((r) => r.role === t.role) || null,
    );
    t.ws.send(
      JSON.stringify({
        type: "set_terminal_role",
        sessionId: t.sessionId,
        role: t.role,
        config,
      }),
    );
  }
}) as EventListener);

export interface FileItem {
  path: string;
  type: "file" | "dir";
}

const pendingFileSearches = new Map<string, (items: FileItem[]) => void>();

// ---------- Terminal readiness (for spawn_worker / spawn_adhoc_worker) ----------
//
// When an agent spawns a new worker and immediately hands off a task, the
// Claude CLI inside the PTY isn't guaranteed to be ready to accept input
// yet — there's a 2–5 s window while the shell cd's, Claude boots, and
// the banner renders. Dispatches fired into that window get swallowed by
// shell stdin, Claude's welcome screen, or the bypass-permissions dialog.
//
// `waitForTerminalReady` accumulates raw PTY output per terminal and
// resolves once a Claude-CLI-ready fingerprint appears. Spawn handlers
// await this before returning, so any subsequent `handoff` from the
// caller lands after the prompt is live.
//
// Readiness fingerprints (any one matches):
//   - `shift+tab` literal — appears in Claude CLI's bypass-permissions
//     banner. ANSI-resistant (the chars are plain text, not split by
//     cursor-move escapes like the space-separated words above them).
//   - `❯` U+276F — Claude's prompt glyph, only printed once the CLI is
//     ready for input.
//   - `Welcome back` — `claude --continue` resume banner.
//
// On timeout we resolve anyway (rather than reject) — the worker might
// be a non-Claude shell or a custom startCommand without these markers.
// Caller sees `ready:false` and decides whether to retry/warn.
interface ReadinessWaiter {
  buffer: string;
  resolve: (ready: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
}
const readinessWaiters = new Map<number, ReadinessWaiter>();
const READINESS_MARKERS = /shift\+tab|❯|Welcome back/;

export function waitForTerminalReady(
  inst: TerminalInstance,
  opts: { timeoutMs?: number } = {},
): Promise<boolean> {
  const type = inst.agentType ?? inferAgentType(availableRoles.find(r => r.role === inst.role)?.startCommand);
  if (type === 'shell') return Promise.resolve(false);
  const timeoutMs = opts.timeoutMs ?? 20000;
  // Already has a waiter (double-spawn?) — let the prior one race to
  // finish; new caller piggybacks by returning an immediately-resolving
  // promise that trusts the next readiness event or the original timeout.
  const existing = readinessWaiters.get(inst.id);
  if (existing)
    return new Promise((resolve) => {
      const prev = existing.resolve;
      existing.resolve = (r) => {
        prev(r);
        resolve(r);
      };
    });
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      readinessWaiters.delete(inst.id);
      resolve(false);
    }, timeoutMs);
    readinessWaiters.set(inst.id, {
      buffer: "",
      resolve: (r) => {
        clearTimeout(timer);
        readinessWaiters.delete(inst.id);
        resolve(r);
      },
      timer,
    });
  });
}

function feedReadinessWaiter(inst: TerminalInstance, chunk: string) {
  const w = readinessWaiters.get(inst.id);
  if (!w) return;
  w.buffer += chunk;
  // Bound buffer so long pre-ready streams don't grow unbounded.
  if (w.buffer.length > 16384) w.buffer = w.buffer.slice(-8192);
  if (inst.agentType === 'claude' && READINESS_MARKERS.test(w.buffer)) w.resolve(true);
}

export function requestFileSearch(
  query: string,
  root: string,
  mode?: "search" | "list",
  dir?: string,
): Promise<FileItem[]> {
  return new Promise((resolve) => {
    let connectedInst: TerminalInstance | undefined;
    for (const inst of terminals.values()) {
      if (inst.ws?.readyState === WebSocket.OPEN) {
        connectedInst = inst;
        break;
      }
    }
    if (!connectedInst) {
      resolve([]);
      return;
    }
    const id = Math.random().toString(36).slice(2);
    const timeout = setTimeout(() => {
      pendingFileSearches.delete(id);
      resolve([]);
    }, 5000);
    pendingFileSearches.set(id, (items) => {
      clearTimeout(timeout);
      pendingFileSearches.delete(id);
      resolve(items);
    });
    connectedInst.ws!.send(
      JSON.stringify({ type: "search_files", id, query, root, mode, dir }),
    );
  });
}

// Callbacks injected by init to avoid circular deps
let _onTermData: ((inst: TerminalInstance, data: string) => void) | null = null;
let _onMcpRequest: ((req: any) => Promise<any>) | null = null;
let _onMcpReceived: (() => void) | null = null;
let _onConnectionChange: (() => void) | null = null;
let _onShellStatus: ((adopted: boolean) => void) | null = null;
// Show / hide the Launch button based on the terminal's current state.
// Hidden when the CLI has already been launched, or the role has no
// configured startCommand (nothing to auto-send), or the terminal has
// no role at all.
export function refreshLaunchButton(inst: TerminalInstance) {
  const btn = inst.termEl?.querySelector(
    ".term-launch-btn",
  ) as HTMLButtonElement | null;
  if (!btn) return;
  // Show for any role terminal that hasn't launched a CLI yet — the actual
  // command (role.startCommand or global terminalCmd fallback) is resolved
  // at click time so a missing config doesn't hide the button. Shells
  // without a role still hide (nothing reasonable to launch).
  const show = !!inst.role && !inst.hasLaunchedCli;
  btn.style.display = show ? "" : "none";
  if (show) btn.textContent = `Launch ${inst.role}`;
}

/**
 * Auto-launch a role-assigned terminal's configured startCommand.
 *
 * Called by the shell_spawned handler so users don't have to click Launch
 * on each terminal after an app restart. Mirrors the manual launchBtn
 * click handler's command-resolution order (role.startCommand → global
 * terminalCmd) but runs unattended.
 *
 * Skipped if:
 *   - terminal has no role (nothing to launch)
 *   - CLI already flagged as launched
 *   - no command configured anywhere (same fallback Settings → Set Launch Command)
 *   - the PTY was orphan-adopted (shell_adopted) — CLI already running there
 *
 * Delayed ~500ms to give the freshly-spawned shell time to paint its
 * prompt; writing the command before that lands before the shell is ready
 * to read and the prompt appears mid-command.
 */
export function saveRoleClaudeSession(role: string, claudeSessionId: string): void {
  chrome.storage.local.get('roleClaudeSessions', (r) => {
    const map: Record<string, string> = (r as any).roleClaudeSessions || {};
    if (map[role] === claudeSessionId) return;
    map[role] = claudeSessionId;
    chrome.storage.local.set({ roleClaudeSessions: map });
  });
}

export function clearRoleClaudeSession(role: string): Promise<void> {
  return new Promise((resolve) => {
    chrome.storage.local.get('roleClaudeSessions', (r) => {
      const map: Record<string, string> = (r as any).roleClaudeSessions || {};
      delete map[role];
      chrome.storage.local.set({ roleClaudeSessions: map }, () => resolve());
    });
  });
}

export function saveRoleCodexSession(role: string, codexSessionId: string): void {
  chrome.storage.local.get('roleCodexSessions', (r) => {
    const map: Record<string, string> = (r as any).roleCodexSessions || {};
    if (map[role] === codexSessionId) return;
    map[role] = codexSessionId;
    chrome.storage.local.set({ roleCodexSessions: map });
  });
}

export function saveRoleOpencodeSession(role: string, openCodeSessionId: string): void {
  chrome.storage.local.get('roleOpencodeSessions', (r) => {
    const map: Record<string, string> = (r as any).roleOpencodeSessions || {};
    if (map[role] === openCodeSessionId) return;
    map[role] = openCodeSessionId;
    chrome.storage.local.set({ roleOpencodeSessions: map });
  });
}

export function clearRoleOpencodeSession(role: string): Promise<void> {
  return new Promise((resolve) => {
    chrome.storage.local.get('roleOpencodeSessions', (r) => {
      const map: Record<string, string> = (r as any).roleOpencodeSessions || {};
      delete map[role];
      chrome.storage.local.set({ roleOpencodeSessions: map }, () => resolve());
    });
  });
}

export function clearRoleCodexSession(role: string): Promise<void> {
  return new Promise((resolve) => {
    chrome.storage.local.get('roleCodexSessions', (r) => {
      const map: Record<string, string> = (r as any).roleCodexSessions || {};
      delete map[role];
      chrome.storage.local.set({ roleCodexSessions: map }, () => resolve());
    });
  });
}

// New Session "fresh start" marker, keyed by ROLE (not by the in-memory
// TerminalInstance). The instance object can be rebuilt across the kill_pty →
// reconnect cycle while keeping the same numeric id, so a flag on `inst` gets
// lost. Storage keyed by role survives that — it's the single source of truth
// the reconnect's autoLaunchTerminal reads. Written by CardMenu before it
// fires kill_pty; consumed (read-and-delete, one-shot) by autoLaunchTerminal.
export function markRoleFreshStart(role: string): Promise<void> {
  return new Promise((resolve) => {
    chrome.storage.local.get('roleFreshStart', (r) => {
      const map: Record<string, boolean> = (r as any).roleFreshStart || {};
      map[role] = true;
      chrome.storage.local.set({ roleFreshStart: map }, () => resolve());
    });
  });
}

export function takeRoleFreshStart(role: string): Promise<boolean> {
  return new Promise((resolve) => {
    chrome.storage.local.get('roleFreshStart', (r) => {
      const map: Record<string, boolean> = (r as any).roleFreshStart || {};
      const was = map[role] === true;
      if (was) {
        delete map[role];
        chrome.storage.local.set({ roleFreshStart: map }, () => resolve(true));
      } else {
        resolve(false);
      }
    });
  });
}

export function recordLaunchCommand(inst: TerminalInstance, cmd: string): void {
  inst.agentType = inferAgentType(cmd);
  if (!inst.ws || inst.ws.readyState !== WebSocket.OPEN) return;
  try {
    inst.ws.send(JSON.stringify({ type: "launch_command", command: cmd }));
  } catch {}
}

export function isCodexCommand(cmd: string): boolean {
  return inferAgentType(cmd) === 'codex';
}

export function isOpenCodeCommand(cmd: string): boolean {
  return inferAgentType(cmd) === 'opencode';
}

function hasResumeArg(cmd: string): boolean {
  return /(?:^|\s)(?:resume|--resume|-r)(?:\s|$)/.test(cmd);
}

function hasOpencodeResumeArg(cmd: string): boolean {
  return /(?:^|\s)(?:-s|--session)(?:\s|$)/.test(cmd);
}

// Fire `load_my_persona()` as the initial prompt on NEW opencode sessions so
// the per-role persona loads before the agent responds to anything. Skipped
// on resume (`-s`/`--session`) since the persona is already in context, and
// when the startCommand already carries a `--prompt`. opencode's `--prompt`
// flag sends an initial user message that the agent runs on boot.
export function withOpencodePersonaPrompt(cmd: string): string {
  if (!isOpenCodeCommand(cmd)) return cmd;
  if (hasOpencodeResumeArg(cmd)) return cmd;
  if (/(?:^|\s)--prompt(?:\s|$)/.test(cmd)) return cmd;
  return cmd + ' --prompt "load_my_persona()"';
}

function withCodexResume(cmd: string, sessionId?: string): string {
  if (!sessionId || !isCodexCommand(cmd) || hasResumeArg(cmd)) return cmd;
  return cmd.replace(/((?:^|[\s"'(=])(?:[\w./-]*\/)?codex)(?=\s|$)/, `$1 resume ${sessionId}`);
}

function withOpencodeResume(cmd: string, sessionId?: string): string {
  if (!sessionId || !isOpenCodeCommand(cmd) || hasOpencodeResumeArg(cmd)) return cmd;
  // Inject `-s <id>` right after the `opencode` token. opencode accepts
  // `-s` / `--session` (see `opencode --help`).
  return cmd.replace(/((?:^|[\s"'(=])(?:[\w./-]*\/)?opencode)(?=\s|$)/, `$1 -s ${sessionId}`);
}

// OpenCode models use provider/model identifiers. Do not guess a provider
// for a bare model name; let OpenCode use its configured default instead.
export function withOpencodeModel(cmd: string, model?: string): string {
  // First, sanitize any EXISTING unquoted --model / -m flag in the cmd.
  // Quote unquoted model ids so shell metacharacters cannot be expanded or
  // interpreted as operators. Idempotent: skips already-quoted flags.
  cmd = cmd.replace(
    /(^|\s)(--model|-m)\s+(['"]?)([^\s'"]+)(['"]?)/g,
    (full, lead, flag, q1, id, q2) => {
      // Already quoted (matched pair) → leave alone.
      if ((q1 === "'" && q2 === "'") || (q1 === '"' && q2 === '"')) return full;
      // Unquoted → wrap in single quotes.
      return `${lead}${flag} '${id}'`;
    },
  );
  if (!model || !isOpenCodeCommand(cmd)) return cmd;
  if (/(?:^|\s)(?:-m|--model)(?:\s|$)/.test(cmd)) return cmd; // already has a model flag
  if (!model.includes('/')) return cmd;
  // Wrap the model id in single quotes so shell metacharacters in the id
  // (e.g. brackets, `(`/`)`, `&`, `|`, `*`) are not expanded by the shell.
  // Single quotes are safe — model ids never contain single quotes.
  return cmd.replace(/((?:^|[\s"'(=])(?:[\w./-]*\/)?opencode)(?=\s|$)/, `$1 -m '${model}'`);
}

// Single source of truth for Codex auto-resume injection. Loads the role's
// persisted codex session id (roleCodexSessions, written on bind by the store)
// and rewrites `<…> codex` → `<…> codex resume <id>`. No-op for non-codex
// commands, already-resuming commands, freshStart respawns, or a missing id.
// EVERY launch path (terminal.ts autoLaunch + manual Launch, mcp.ts relaunch +
// fresh spawn) must funnel through this so resume can't be missed on one path
// again — that omission was the recurring bug.
export async function applyCodexResume(
  role: string | undefined,
  cmd: string,
  opts: { freshStart?: boolean } = {},
): Promise<string> {
  if (opts.freshStart || !role || !isCodexCommand(cmd) || hasResumeArg(cmd)) return cmd;
  const stored = await new Promise<Record<string, string>>((resolve) => {
    chrome.storage.local.get('roleCodexSessions', (r) =>
      resolve((r as any).roleCodexSessions || {}),
    );
  });
  return withCodexResume(cmd, stored[role]);
}

// Single source of truth for OpenCode auto-resume injection. Loads the role's
// persisted opencode session id (roleOpencodeSessions, written on bind by the
// store) and rewrites `<…> opencode` → `<…> opencode -s <id>`. No-op for
// non-opencode commands, already-resuming commands (`-s`/`--session` present),
// freshStart respawns, or a missing id. Mirrors applyCodexResume so every
// launch path (terminal.ts autoLaunch + mcp.ts spawn_worker) funnels through
// one place.
export async function applyOpencodeResume(
  role: string | undefined,
  cmd: string,
  opts: { freshStart?: boolean } = {},
): Promise<string> {
  if (opts.freshStart || !role || !isOpenCodeCommand(cmd) || hasOpencodeResumeArg(cmd)) return cmd;
  const stored = await new Promise<Record<string, string>>((resolve) => {
    chrome.storage.local.get('roleOpencodeSessions', (r) =>
      resolve((r as any).roleOpencodeSessions || {}),
    );
  });
  return withOpencodeResume(cmd, stored[role]);
}

async function autoLaunchTerminal(inst: TerminalInstance): Promise<void> {
  if (!inst.role || inst.hasLaunchedCli) return;
  // New Session marker lives in storage keyed by role (survives inst rebuild
  // across the kill_pty → reconnect cycle). Read-and-delete: one-shot.
  const freshStart = await takeRoleFreshStart(inst.role);
  const cfg = availableRoles.find((r) => r.role === inst.role) || null;
  let cmd = (cfg?.startCommand || "").trim();
  if (!cmd) {
    const stored = await new Promise<{ terminalCmd?: string }>((resolve) => {
      chrome.storage.local.get("terminalCmd", (r) =>
        resolve(r as { terminalCmd?: string }),
      );
    });
    cmd = (stored.terminalCmd || "").trim();
  }
  if (!cmd) return;
  // The test hub has already spawned an interactive /bin/sh.
  if ((window as any).__crewDeckBrowserTest && /^(?:\/bin\/)?sh$/.test(cmd)) { inst.hasLaunchedCli = true; refreshLaunchButton(inst); return; }
  // Fresh start: skip ALL resume injection (claude/codex/opencode) and strip
  // any resume flags baked into the startCommand, so the respawn starts clean.
  if (freshStart) {
    if (inferAgentType(cmd) !== 'shell') cmd = cmd
      .replace(/--resume\s+\S+/g, '')
      .replace(/-r\s+\S+/g, '')
      .replace(/(?:-s|--session)\s+\S+/g, '')
      .replace(/--continue/g, '')
      .replace(/\s{2,}/g, ' ')
      .trim();
    cmd = withOpencodeModel(cmd, cfg?.model);
    cmd = withOpencodePersonaPrompt(cmd);
    setTimeout(() => {
      if (!inst.ws || inst.ws.readyState !== WebSocket.OPEN) return;
      if (inst.hasLaunchedCli) return;
      recordLaunchCommand(inst, cmd);
      inst.ws.send(cmd + "\r");
      inst.hasLaunchedCli = true;
      refreshLaunchButton(inst);
    }, 300);
    return;
  }
  cmd = await applyCodexResume(inst.role, cmd);
  cmd = await applyOpencodeResume(inst.role, cmd);
  cmd = withOpencodeModel(cmd, cfg?.model);
  cmd = withOpencodePersonaPrompt(cmd);
  // Load saved Claude session for this role (survives terminal remove/re-add)
  if (inferAgentType(cmd) === 'claude' && !inst.claudeSessionId) {
    const stored = await new Promise<Record<string, string>>((resolve) => {
      chrome.storage.local.get('roleClaudeSessions', (r) =>
        resolve((r as any).roleClaudeSessions || {}),
      );
    });
    if (stored[inst.role!]) inst.claudeSessionId = stored[inst.role!];
  }
  if (inst.claudeSessionId && !cmd.includes('--resume') && !cmd.includes('-r ')) {
    if (inferAgentType(cmd) === 'claude') {
      cmd = cmd.replace('--continue', '').trim() + ` --resume ${inst.claudeSessionId}`;
    }
    // codex resume handled by applyCodexResume() below
  }
  setTimeout(() => {
    if (!inst.ws || inst.ws.readyState !== WebSocket.OPEN) return;
    if (inst.hasLaunchedCli) return; // user beat us to it — don't double-launch
    recordLaunchCommand(inst, cmd);
    inst.ws.send(cmd + "\r");
    inst.hasLaunchedCli = true;
    refreshLaunchButton(inst);
  }, 500);
}

/**
 * Launch a fresh session — no --resume, no session restore.
 * Used by "New Session" context menu. Reads startCommand from config
 * and sends it verbatim.
 */

export function setTermCallbacks(cbs: {
  onTermData: (inst: TerminalInstance, data: string) => void;
  onMcpRequest: (req: any) => Promise<any>;
  onMcpReceived?: () => void;
  onConnectionChange?: () => void;
  onShellStatus?: (adopted: boolean) => void;
}) {
  _onTermData = cbs.onTermData;
  _onMcpRequest = cbs.onMcpRequest;
  _onMcpReceived = cbs.onMcpReceived || null;
  _onConnectionChange = cbs.onConnectionChange || null;
  _onShellStatus = cbs.onShellStatus || null;
}

// DOM refs
export const terminalContainer = document.getElementById("terminal-container")!;

// Setters so extracted modules (terminal-grid.ts) can update activeTermId
// and fire the registered connectionChange callback without touching private
// bindings in this module.
export function setActiveTermId(id: number) {
  activeTermId = id;
}
export function fireConnectionChange() {
  _onConnectionChange?.();
}

// Agent sidebar elements (Phase 2 redesign)
const agentListEl = document.getElementById("agent-list");
const btnNewAgent = document.getElementById("btn-new-agent");
const btnShowChart = document.getElementById("btn-show-chart");

btnNewAgent?.addEventListener("click", () => {
  window.dispatchEvent(new CustomEvent("open-spawn-picker"));
});

// Periodic tick: bumps the terminals store once a second so AgentCard
// re-evaluates time-dependent $derived values — statusClass (which
// reads lastActivityAt via computeAgentState), the .stuck modifier,
// and the stuck-minute tooltip counter. All card output is rendered
// by AgentCard.svelte off the tick; we don't touch DOM classes here.
// Svelte's per-attribute diffing makes the every-second re-eval cheap
// for the ~10-30 cards this app shows.
// Periodic tick: only bump when something visible would actually change.
// Without this guard, every 1s wakes up 30+ $derived per card × N cards =
// hundreds of reactive computations even when nothing transitioned. A
// stale tick under load contributed to renderer-process CPU spikes.
const _lastStateByTermId = new Map<number, string>();
setInterval(() => {
  let dirty = false;
  for (const t of terminals.values()) {
    const state = computeAgentState(t);
    const stuck = t.role && t.taskStartedAt > t.taskEndedAt && t.lastActivityAt
      ? Date.now() - t.lastActivityAt > 60_000 : false;
    const key = `${state}|${stuck ? '1' : '0'}|${t.contextPercentStale ? '1' : '0'}`;
    if (_lastStateByTermId.get(t.id) !== key) {
      _lastStateByTermId.set(t.id, key);
      dirty = true;
    }
  }
  if (dirty) bumpTerminals();
}, 2000);

// Sidebar width cycle: narrow (avatar-only) → standard → wide (2-col grid).
// Mode stored in chrome.storage; old sidebarCollapsed=true maps to 'narrow'
// for backward compat. Button label reflects the current mode.
type SidebarMode = "standard" | "row" | "wide";
const btnSidebarCollapse = document.getElementById("btn-sidebar-collapse");
const agentSidebarEl = document.getElementById("agent-sidebar");
const SIDEBAR_MODES: SidebarMode[] = ["standard", "row", "wide"];
const SIDEBAR_LABELS: Record<SidebarMode, string> = {
  standard: "▦",
  row: "☰",
  wide: "‹",
};
function applySidebarMode(mode: SidebarMode) {
  if (!agentSidebarEl) return;
  agentSidebarEl.classList.remove("collapsed", "sidebar-wide", "sidebar-row");
  agentSidebarEl.style.width = "";
  agentSidebarEl.style.minWidth = "";
  if (mode === "wide") agentSidebarEl.classList.add("sidebar-wide");
  else if (mode === "row") agentSidebarEl.classList.add("sidebar-row");
  agentSidebarEl.dataset.mode = mode;
  if (btnSidebarCollapse) {
    const svg = mode === "row"
      ? '<svg width="16" height="16" viewBox="0 0 16 16" fill="none"><rect x="2" y="3" width="12" height="2" rx="1" fill="currentColor"/><rect x="2" y="7" width="8" height="2" rx="1" fill="currentColor"/><rect x="2" y="11" width="5" height="2" rx="1" fill="currentColor"/></svg>'
      : '<svg width="16" height="16" viewBox="0 0 16 16" fill="none"><rect x="3" y="8" width="3" height="6" rx="1" fill="currentColor"/><rect x="7" y="5" width="3" height="9" rx="1" fill="currentColor"/><rect x="11" y="2" width="3" height="12" rx="1" fill="currentColor"/></svg>';
    btnSidebarCollapse.innerHTML = svg;
  }
  setTimeout(() => getActiveTerminal()?.fitAddon?.fit(), 100);
}
chrome.storage.local.get(["sidebarMode"], (r) => {
  const stored = (r.sidebarMode as SidebarMode) || "standard";
  applySidebarMode(SIDEBAR_MODES.includes(stored) ? stored : "standard");
});
btnSidebarCollapse?.addEventListener("click", () => {
  const current = (agentSidebarEl?.dataset.mode as SidebarMode) || "standard";
  const next =
    SIDEBAR_MODES[(SIDEBAR_MODES.indexOf(current) + 1) % SIDEBAR_MODES.length];
  applySidebarMode(next);
  chrome.storage.local.set({ sidebarMode: next });
});

// Explicit sidebar / tile ordering by term ID. Mutated via drag-and-drop on
// agent cards and persisted to chrome.storage. Terminals not present fall
// through to ID-order. A new terminal appends to the end. Exported so
// terminal-grid.ts can consult it when ordering tiles.
export let termOrder: number[] = [];

export function createTerminal(opts?: {
  sessionId?: string;
  role?: string;
  label?: string;
}): TerminalInstance {
  const id = ++termCounter;
  const inst: TerminalInstance = {
    id,
    label: opts?.label || `Terminal ${id}`,
    sessionId: opts?.sessionId || crypto.randomUUID(),
    role: opts?.role || "",
    ws: null,
    wsConnected: false,
    term: null,
    fitAddon: null,
    termEl: null,
    syncedUrl: "",
    syncedTitle: "",
    lastActivityAt: 0,
    lastTask: "",
    contextPercent: null,
    contextPercentStale: true,
    transcriptSizeBytes: 0,
    completedMarker: "",
    taskStartedAt: 0,
    taskEndedAt: 0,
    lastStopAt: 0,
    inGrid: false,
  };
  terminals.set(id, inst);
  if (terminals.size === 1) activeTermId = id;
  if (!termOrder.includes(id)) termOrder.push(id);
  connectTerminalWs(inst);
  // Eagerly init xterm.js for ALL terminals (not just the active one).
  // Background terminals with inst.term=null drop all ws data — when the
  // user first switches to them, xterm has no idea what state the PTY is in
  // (CLI may be in alternate screen, mouse tracking on, etc) causing broken
  // scroll. By mounting early (hidden), xterm tracks the full PTY state
  // stream so switching is just a display:none toggle.
  setTimeout(() => initTerminalUI(inst), 0);
  window.dispatchEvent(new CustomEvent("agents-changed"));
  saveTerminalState();
  return inst;
}

// Persist terminal sessionId→role mapping so roles survive extension reload.
// Only save terminals that have a role (untitled ones aren't worth restoring).
export function saveTerminalState() {
  const state = Array.from(terminals.values())
    .filter((t) => t.role)
    .map((t) => ({
      sessionId: t.sessionId,
      role: t.role,
      label: t.label,
      inGrid: !!t.inGrid,
    }));
  chrome.storage.local.set({ terminalState: state });
}

export async function restoreTerminalState(): Promise<boolean> {
  const result = await chrome.storage.local.get([
    "terminalState",
    "gridColFrs",
    "gridRowFrs",
    "termOrder",
  ]);
  const state: Array<{
    sessionId: string;
    role: string;
    label: string;
    inGrid?: boolean;
  }> = result.terminalState || [];
  if (Array.isArray(result.gridColFrs)) setGridColFrs(result.gridColFrs);
  if (Array.isArray(result.gridRowFrs)) setGridRowFrs(result.gridRowFrs);
  if (Array.isArray(result.termOrder)) termOrder = result.termOrder;
  if (state.length === 0) return false;
  for (const entry of state) {
    const inst = createTerminal({
      sessionId: entry.sessionId,
      role: entry.role,
      label: entry.label,
    });
    if (entry.inGrid) inst.inGrid = true;
  }
  return true;
}

// Persist just the grid-related state (called after checkbox toggles, divider
// drags). Terminal list is saved separately via saveTerminalState.
export function persistGridState(): void {
  const inGridIds = Array.from(terminals.values())
    .filter((t) => t.inGrid)
    .map((t) => t.id);
  chrome.storage.local.set({
    inGridTerminalIds: inGridIds,
    gridColFrs: getGridColFrs(),
    gridRowFrs: getGridRowFrs(),
    termOrder,
  });
  saveTerminalState();
}

function connectTerminalWs(inst: TerminalInstance) {
  if (
    inst.ws?.readyState === WebSocket.OPEN ||
    inst.ws?.readyState === WebSocket.CONNECTING
  )
    return;

  const ws = new WebSocket(PTY_WS_URL);
  inst.ws = ws;

  // Flow-controlled xterm write. Small chunks (<16KB) go straight
  // through for minimal echo latency. Large chunks (Claude dumping a
  // massive tool result, 100KB+ JSON blobs) are split into 16KB
  // slices with a setTimeout(0) yield between each so the event loop
  // can process paints, WS messages, and user input. Without this,
  // a single 200KB write blocks the renderer's main thread for 2-3s
  // (confirmed via `sample` — 2510/2510 samples in V8 JS execution).
  const CHUNK_SIZE = 16 * 1024;
  let writeQueue: string[] = [];
  let writeDraining = false;

  let postBurstRefreshTimer = 0;
  function scheduleBurstRefresh() {
    // Self-heal: xterm.js 6.1 beta's WebGL renderer occasionally marks
    // rows dirty during heavy output bursts but skips the actual repaint
    // on the next frame, leaving cells with stale glyphs / atlas garbage
    // until the user resizes (which forces a full redraw). After a write
    // burst settles, force a refresh of the visible viewport so the
    // canvas matches the buffer without user intervention.
    clearTimeout(postBurstRefreshTimer);
    postBurstRefreshTimer = window.setTimeout(() => {
      const t = inst.term;
      if (!t || !inst.termEl || inst.termEl.offsetWidth === 0) return;
      try { t.refresh(0, t.rows - 1); } catch {}
    }, 250);
  }

  function drainWriteQueue() {
    if (!inst.term || writeQueue.length === 0) {
      writeDraining = false;
      scheduleBurstRefresh();
      return;
    }
    const chunk = writeQueue.shift()!;
    inst.term.write(chunk);
    if (writeQueue.length > 0) {
      setTimeout(drainWriteQueue, 0);
    } else {
      writeDraining = false;
      scheduleBurstRefresh();
    }
  }

  function scheduleWrite(data: string) {
    if (!inst.term) return;
    if (typeof data !== 'string' || data.length <= CHUNK_SIZE) {
      if (writeDraining) {
        writeQueue.push(data);
      } else {
        inst.term.write(data);
      }
      return;
    }
    for (let i = 0; i < data.length; i += CHUNK_SIZE) {
      writeQueue.push(data.slice(i, i + CHUNK_SIZE));
    }
    if (!writeDraining) {
      writeDraining = true;
      drainWriteQueue();
    }
  }

  ws.onopen = async () => {
    inst.wsConnected = true;
    bumpTerminals();
    inst._wsReconnectAttempts = 0;  // reset backoff counter on success
    // Send session ID first so pty-server can reclaim the correct orphaned shell
    const cols = inst.term?.cols ?? 80;
    const rows = inst.term?.rows ?? 24;
    // Include this terminal's cwd so the server spawns the PTY there.
    // Precedence: role-specific cwd > in-memory Project Root > fresh read
    // from chrome.storage (covers the app-restart case where the Settings
    // module hasn't finished hydrating by the time terminals reconnect).
    const roleConfig = inst.role
      ? availableRoles.find((r) => r.role === inst.role)
      : null;
    let cwd =
      (roleConfig?.cwd && roleConfig.cwd.trim()) ||
      getProjectRootSetting() ||
      "";
    if (!cwd) {
      const stored = await new Promise<{ projectRoot?: string }>((resolve) => {
        chrome.storage.local.get("projectRoot", (r) => resolve(r as any));
      });
      cwd = (stored.projectRoot || "").trim();
    }
    ws.send(
      JSON.stringify({
        type: "terminal_init",
        sessionId: inst.sessionId,
        intendedRole: inst.role,
        cols,
        rows,
        cwd,
      }),
    );
    if (inst.role) {
      const config = mergeRoleContext(
        availableRoles.find((r) => r.role === inst.role) || null,
      );
      ws.send(
        JSON.stringify({
          type: "set_terminal_role",
          sessionId: inst.sessionId,
          role: inst.role,
          config,
        }),
      );
    }
    renderTerminalTabs();
    _onConnectionChange?.();
  };

  ws.onmessage = async (event) => {
    const data = event.data as string;
    if (typeof data === "string" && data.startsWith('{"__mcp":')) {
      _onMcpReceived?.();
      try {
        const req = JSON.parse(data);
        const response = await _onMcpRequest?.(req);
        ws.send(JSON.stringify({ __mcp: true, id: req.id, data: response }));
      } catch (err: any) {
        try {
          const req = JSON.parse(data);
          ws.send(
            JSON.stringify({
              __mcp: true,
              id: req.id,
              error: err.message || "Unknown error",
            }),
          );
        } catch {}
      }
      return;
    }
    // File search results
    if (
      typeof data === "string" &&
      data.startsWith('{"type":"search_files_result"')
    ) {
      try {
        const m = JSON.parse(data);
        pendingFileSearches.get(m.id)?.(m.items || []);
      } catch {}
      return;
    }
    // Shell status from server
    if (
      typeof data === "string" &&
      (data.startsWith('{"type":"shell_adopted"') ||
        data.startsWith('{"type":"shell_spawned"'))
    ) {
      try {
        const msg = JSON.parse(data);
        const adopted = msg.type === "shell_adopted";
        _onShellStatus?.(adopted);
        if ((window as any).__crewDeckBrowserTest) inst.ws?.send(JSON.stringify({ type: 'browser_test_history' }));
        // After orphan adoption, the server has just replayed the hot buffer.
        // Force a viewport refresh so xterm recalculates the scrollable area
        // (WebGL renderer can miss it when chunks arrive before layout settles).
        if (adopted && inst.term) {
          setTimeout(() => {
            inst.fitAddon?.fit();
            inst.term?.scrollToBottom();
          }, 100);
        }
        // Auto-launch: when a FRESH shell spawns for a role-assigned terminal,
        // send the configured startCommand automatically. Saves clicking Launch
        // on every terminal after app restart. Skipped for orphan adoption
        // (shell_adopted) because the CLI is likely still running in that PTY.
        //
        // Reset hasLaunchedCli on a fresh spawn so a kill_pty → auto-reconnect
        // cycle re-fires the startCommand instead of leaving the user at a
        // bare zsh prompt. The previous CLI is provably dead when the server
        // sends shell_spawned (not shell_adopted), so the "don't double-
        // launch" guard that flag was protecting no longer applies.
        if (!adopted && inst.role) {
          inst.hasLaunchedCli = false;
          autoLaunchTerminal(inst);
        }
      } catch {}
      return;
    }
    // Broadcast fan-out via stores/ws.ts. Each listed type has a
    // subscriber in an island store that owns the handling end-to-end:
    //   * plan_update / plan_delete    → islands/plans/store.ts
    //   * agent_message                → islands/msglog/store.ts (dedup
    //                                    by id, push, badge increment)
    //   * agent_update                 → islands/terminal/store.ts
    //                                    (field mutations, tick bump,
    //                                    dispatch / completion animations,
    //                                    office broadcast)
    //                                    (debug log; Wave 3 may toast)
    // Dispatcher is a no-op for types nobody subscribed to, so the
    // per-terminal branches below still catch search_files_result /
    // shell_* / role_conflict / plan_from_user_result.
    // Any JSON with a "type" field is a system event → dispatch to WS
    // inbound handler, never print to terminal. Blacklist approach:
    // new broadcast types are filtered automatically. Types below have
    // special per-terminal handling and are excluded from the catch-all.
    if (
      typeof data === "string" &&
      data.startsWith('{"type":"') &&
      !data.startsWith('{"type":"switch_model_result"') &&
      !data.startsWith('{"type":"capture_terminal"') &&
      !data.startsWith('{"type":"serialize_terminal"') &&
      !data.startsWith('{"type":"plan_from_user_result"') &&
      !data.startsWith('{"type":"role_conflict"') &&
      !data.startsWith('{"type":"search_files_result"') &&
      !data.startsWith('{"type":"shell_adopted"') &&
      !data.startsWith('{"type":"shell_spawned"')
    ) {
      dispatchWsInbound(data);
      return;
    }
    // Model switch confirmation from pty-server
    if (
      typeof data === "string" &&
      data.startsWith('{"type":"switch_model_result"')
    ) {
      try {
        const msg = JSON.parse(data);
        if (msg.ok) {
          inst.currentModel = msg.newCmd?.match(/(?:--model|-m)\s+(?:"([^"]+)"|'([^']+)'|(\S+))/)?.[1] || msg.newCmd?.match(/(?:--model|-m)\s+(\S+)/)?.[1];
          // Patch availableRoles directly with the fresh startCommand
          // from ws_hub's response (msg.startCommand/msg.model) — NOT a
          // localStorage re-read. The localStorage is stale because
          // save_state debounce (800ms) hasn't fired yet, so a re-read
          // would give the OLD model. autoLaunchTerminal reads availableRoles
          // for the respawn command, so this must be in sync.
          if (msg.startCommand) {
            const cfg = availableRoles.find((r) => r.role === inst.role);
            if (cfg) {
              cfg.startCommand = msg.startCommand;
              if (msg.model) cfg.model = msg.model;
            }
            chrome.storage.local.set({ agentRoles: availableRoles });
          }
          window.dispatchEvent(new CustomEvent('agent-roles-changed', { detail: availableRoles }));
        } else if (msg.error) {
          // Surface the rejection so the user knows why nothing happened
          // (previously the UI silently dropped failures, leaving users
          // wondering whether the click registered).
          alert(`Model switch failed: ${msg.error}`);
        }
        bumpTerminals();
      } catch {}
      return;
    }
    // Screenshot capture request from pty-server — get xterm viewport
    // as a base64 PNG and send it back.
    // Non-active terminals don't have a mounted xterm instance (t.term is
    // null). We switch to the target and STAY there — the user is typically
    // away from the keyboard when an MCP screenshot request arrives, so leaving
    // them on the captured terminal is harmless and removes the race where
    // the previously-active terminal's pixels were still on screen during
    // capturePage (root cause of "screenshotted the wrong terminal" reports).
    if (
      typeof data === "string" &&
      data.startsWith('{"type":"capture_terminal"')
    ) {
      // body.chat-mode hides #terminal-container with display:none, which
      // makes the entire terminal grid unrenderable — getBoundingClientRect
      // returns 0×0 and capturePage gets a stale frame from before chat
      // mode was toggled (typically the previously-active terminal). Force
      // the container visible inline (specificity beats the class rule)
      // for the duration of capture, then restore. Flicker is acceptable
      // — remote captures can arrive while the user is away.
      let restoreContainer: (() => void) | null = null;
      if (terminalContainer && document.body.classList.contains('chat-mode')) {
        const prev = terminalContainer.style.display;
        terminalContainer.style.display = 'block';
        restoreContainer = () => { terminalContainer.style.display = prev; };
      }
      const finishCapture = (payload: Record<string, unknown>) => {
        try { inst.ws.send(JSON.stringify({ type: 'capture_terminal_result', ...payload })); } catch {}
        if (restoreContainer) { try { restoreContainer(); } catch {} restoreContainer = null; }
      };
      try {
        const msg = JSON.parse(data);
        const role = msg.role as string;
        const id = msg.id as string;
        const targetInst = Array.from(terminals.values()).find(
          (t) => t.role === role,
        );
        if (!targetInst) {
          finishCapture({ role, id, error: 'no terminal for role ' + role });
          return;
        }
        const needsSwitch = !targetInst.term || targetInst.id !== activeTermId;
        if (needsSwitch) {
          switchTerminal(targetInst.id);
          // Wait for xterm to mount + paint. 100ms was too short — on cold
          // mounts the WebGL canvas hadn't drawn yet and capturePage picked
          // up pixels from the previously-active terminal showing through.
          // 350ms covers the slow-machine case; force a refresh in between
          // to make sure the buffer is on-screen before capture.
          await new Promise((r) => setTimeout(r, 200));
          if (targetInst.term) {
            try { targetInst.term.refresh(0, targetInst.term.rows - 1); } catch {}
          }
          await new Promise((r) => setTimeout(r, 150));
        }
        // Even when no switch was needed, force a refresh + wait two paint
        // cycles before capturePage. Without this, the renderer's
        // compositor returned the PREVIOUS frame: xterm batches its draws
        // and capturePage races the next composite. Symptom: `do s <role>`
        // returned the screenshot from the prior moment unless
        // the user ran the command twice (the first capture happened to
        // trigger the redraw the second one then snapshotted).
        //
        // Race RAF with a setTimeout fallback so we don't hang when the
        // app is in background. Chromium throttles / pauses RAF on
        // hidden windows (Electron default backgroundThrottling=true);
        // A remote screenshot can arrive while the user is away → app is
        // backgrounded → double-RAF never resolves → pty-server 15s
        // timeout. setTimeout still ticks in background so it always
        // completes the wait, at the cost of catching a slightly older
        // frame when the app IS visible (RAF would have fired first
        // and won the race).
        if (targetInst.term) {
          try { targetInst.term.refresh(0, targetInst.term.rows - 1); } catch {}
        }
        await new Promise<void>((r) => {
          let done = false;
          const finish = () => { if (!done) { done = true; r(); } };
          requestAnimationFrame(() => requestAnimationFrame(finish));
          setTimeout(finish, 200);
        });
        const termEl = targetInst.term?.element;
        if (!termEl) {
          finishCapture({ role, id, error: 'xterm not mounted for role ' + role });
          return;
        }
        // In grid mode the target pane may be display:none (other panes
        // are hidden when not the active one; if grid-zoomed every pane
        // except the zoomed one is hidden). xterm never lays out a hidden
        // element — getBoundingClientRect returns 0×0 and capturePage
        // catches nothing. Force the termEl visible inline for the
        // duration of capture, then restore. The flicker is acceptable
        // (remote screenshots can arrive while the user is away). This mirrors the
        // chat-mode container fix at line 1165 but at the pane level.
        let restoreTermEl: (() => void) | null = null;
        if (termEl.style.display === 'none' || getComputedStyle(termEl).display === 'none') {
          const prevDisplay = termEl.style.display;
          termEl.style.display = 'block';
          restoreTermEl = () => { try { termEl.style.display = prevDisplay; } catch {} };
          if (targetInst.term) {
            try { targetInst.term.refresh(0, targetInst.term.rows - 1); } catch {}
          }
          await new Promise<void>((r) => {
            let done = false;
            const finish = () => { if (!done) { done = true; r(); } };
            requestAnimationFrame(() => requestAnimationFrame(finish));
            setTimeout(finish, 200);
          });
        }
        const finishCaptureWithRestore = (payload: Record<string, unknown>) => {
          if (restoreTermEl) { try { restoreTermEl(); } catch {} restoreTermEl = null; }
          finishCapture(payload);
        };
        const fullWindow = !!(msg as { fullWindow?: boolean }).fullWindow;
        if (fullWindow) {
          _stage('fullWindow mode — invoking captureTerminal directly');
          const api2 = (
            window as unknown as {
              crewDeckAPI?: { captureTerminal?: (args: { fullWindow: boolean }) => Promise<string> };
            }
          ).crewDeckAPI;
          const captureFn2 = api2?.captureTerminal;
          if (captureFn2) {
            if (restoreContainer) { try { restoreContainer(); } catch {} restoreContainer = null; }
            captureFn2({ fullWindow: true })
              .then((dataURL: string) => {
                finishCaptureWithRestore({ role, id, dataURL: dataURL || '' });
              })
              .catch((err: any) => {
                finishCaptureWithRestore({ role, id, error: err?.message || 'capture failed' });
              });
            return;
          }
          finishCaptureWithRestore({ role, id, error: 'captureTerminal API not available' });
          return;
        }
        const viewport = termEl.querySelector('.xterm-viewport') || termEl;
        const rect = viewport.getBoundingClientRect();
        if (rect.width < 10 || rect.height < 10) {
          finishCaptureWithRestore({ role, id, error: `xterm viewport not laid out (${Math.round(rect.width)}x${Math.round(rect.height)}) for role ${role}` });
          return;
        }
        const api = (
          window as unknown as {
            crewDeckAPI?: { captureTerminal?: (rect: { x: number; y: number; width: number; height: number }) => Promise<string> };
          }
        ).crewDeckAPI;
        const captureFn = api?.captureTerminal;
        if (captureFn) {
          captureFn({
            x: Math.round(rect.x),
            y: Math.round(rect.y),
            width: Math.round(rect.width),
            height: Math.round(rect.height),
          }).then((dataURL: string) => {
            finishCaptureWithRestore({ role, id, dataURL: dataURL || '' });
          }).catch((err: any) => {
            finishCaptureWithRestore({ role, id, error: err?.message || 'capture failed' });
          });
        } else {
          finishCaptureWithRestore({ role, id, error: 'captureTerminal API not available' });
        }
      } catch (e: any) {
        finishCapture({ error: e?.message || 'capture failed' });
      }
      return;
    }
    // Serialize terminal text via xterm SerializeAddon — no canvas needed.
    if (
      typeof data === "string" &&
      data.startsWith('{"type":"serialize_terminal"')
    ) {
      try {
        const msg = JSON.parse(data);
        const role = msg.role as string;
        const id = msg.id as string;
        const targetInst = Array.from(terminals.values()).find(
          (t) => t.role === role,
        );
        if (!targetInst?.serializeAddon || !targetInst.term) {
          try { inst.ws.send(JSON.stringify({ type: 'serialize_terminal_result', id, error: 'no serialize addon' })); } catch {}
          return;
        }
        const text = targetInst.serializeAddon.serialize();
        try { inst.ws.send(JSON.stringify({ type: 'serialize_terminal_result', id, text })); } catch {}
      } catch (e: any) {
        try { inst.ws.send(JSON.stringify({ type: 'serialize_terminal_result', id: '', error: e?.message || 'serialize failed' })); } catch {}
      }
      return;
    }
    // Response to a user-initiated + New Plan form submission. Routed
    // by requestId to the waiting promise inside new-plan.ts. Stays on
    // the legacy path because it's a per-request correlation, not a
    // broadcast — turning it into a subscriber would just add a layer.
    if (
      typeof data === "string" &&
      data.startsWith('{"type":"plan_from_user_result"')
    ) {
      try {
        const msg = JSON.parse(data);
        deliverPlanFromUserResult(msg);
      } catch {}
      return;
    }
    // Role conflict warning from pty-server (two terminals claimed the same role).
    if (
      typeof data === "string" &&
      data.startsWith('{"type":"role_conflict"')
    ) {
      try {
        const msg = JSON.parse(data);
        // Flash our own card — we're either the winner (takenOverFrom) or loser (lostTo).
        const card = document.querySelector(
          `.agent-card[data-term-id="${inst.id}"]`,
        ) as HTMLElement | null;
        if (card) {
          card.classList.add("role-conflict");
          setTimeout(() => card.classList.remove("role-conflict"), 2600);
        }
        const verb = msg.lostTo
          ? "was taken over by another terminal"
          : "was reassigned from another terminal";
        console.warn(`[role-conflict] role='${msg.role}' ${verb}`);
      } catch {}
      return;
    }
    // Error pattern detection on raw PTY output — flags the sidebar card
    // so the user can spot a failing agent without focusing each pane.
    // Cleared when the user focuses this terminal (clearUnreadBadge path).
    detectErrorInChunk(inst, typeof data === "string" ? data : "");
    // Readiness detection for spawn_worker / spawn_adhoc_worker callers
    // who are waiting for Claude CLI to finish booting before they
    // dispatch. No-op when no waiter is registered.
    feedReadinessWaiter(inst, typeof data === "string" ? data : "");
    // Gossip detection — if this agent's output mentions another peer's
    // role name, flag that peer's card so the user sees the cross-talk.
    // Zero-LLM, regex over stripped ANSI. Self-mentions ignored.
    scanForGossip(inst, typeof data === "string" ? data : "");
    scheduleWrite(data);
  };

  ws.onclose = () => {
    inst.wsConnected = false;
    bumpTerminals();
    renderTerminalTabs();
    _onConnectionChange?.();
    if (!terminals.has(inst.id)) return;
    // Exponential backoff: 2s → 4s → 8s → 16s → 30s cap. Without this,
    // a crashed pty-server caused every terminal to fire a fresh
    // WebSocket every 2s indefinitely; with N=7 terminals × forever,
    // each failed handshake allocated ws buffers + logged to console,
    // and the unbounded console-message + WS-buffer size ballooned
    // the Electron renderer + the iTerm2 tab running `npm run dev`
    // until the OS ran out of application memory.
    const attempts = (inst._wsReconnectAttempts = (inst._wsReconnectAttempts || 0) + 1);
    const delay = Math.min(2000 * Math.pow(2, Math.min(attempts - 1, 4)), 30000);
    setTimeout(() => connectTerminalWs(inst), delay);
  };

  ws.onerror = () => {
    ws.close();
  };
}

export function removeTerminal(id: number) {
  if (terminals.size <= 1) return;
  const inst = terminals.get(id);
  if (!inst) return;
  if (inst.ws) inst.ws.close();
  if (inst.term) inst.term.dispose();
  if (inst.termEl) inst.termEl.remove();
  terminals.delete(id);
  termOrder = termOrder.filter((x) => x !== id);
  window.dispatchEvent(new CustomEvent("agents-changed"));

  for (const s of sessions.values()) {
    if (s.linkedTerminalId === id) s.linkedTerminalId = undefined;
  }

  if (activeTermId === id) {
    const first = terminals.values().next().value as TerminalInstance;
    switchTerminal(first.id);
  } else {
    renderTerminalTabs();
  }
  saveTerminalState();
  if (termLayoutMode === "grid") applyTermGridLayout();
}

export function getActiveTerminal(): TerminalInstance | undefined {
  return terminals.get(activeTermId);
}

export function isAnyTerminalConnected(): boolean {
  for (const inst of terminals.values()) {
    if (inst.wsConnected) return true;
  }
  return false;
}

/**
 * Send a non-MCP control message to pty-server via any live terminal WebSocket.
 * Used by mcp.ts for watch_tab / unwatch_tab registration messages.
 */
export function sendToPtyServer(msg: object): boolean {
  for (const inst of terminals.values()) {
    if (inst.ws?.readyState === WebSocket.OPEN) {
      inst.ws.send(JSON.stringify(msg));
      return true;
    }
  }
  return false;
}

export function initTerminalUI(inst: TerminalInstance) {
  if (inst.term) return;

  inst.term = new Terminal({
    scrollback: 10000,
    cursorBlink: true,
    fontSize: 13,
    fontFamily:
      "'MesloLGS NF', 'Hack Nerd Font', 'FiraCode Nerd Font', 'SF Mono', 'Menlo', 'Monaco', 'Courier New', monospace",
    allowProposedApi: true,
    // xterm 6.x reserves a 14px gutter for the vertical scrollbar even
    // when the scrollbar is visually hidden, which eats terminal columns.
    // Hide it outright so the pane fills edge-to-edge. Wheel + keyboard
    // (Shift+PageUp/PageDown) still scroll the scrollback.
    scrollbar: { showScrollbar: false },
    theme: {
      background: "#1e1e1e",
      foreground: "#d4d4d4",
      cursor: "#d4d4d4",
      selectionBackground: "#264f78",
    },
    // Intercept link clicks so we can force them through shell.openExternal
    // via our IPC bridge. Without this, xterm falls back to window.open()
    // which in Electron routes via setWindowOpenHandler; when xterm's URL
    // extraction yields an empty string (happens on OSC-8 links whose
    // display text ≠ href, or when the link range spans a wrapped row),
    // shell.openExternal('') triggers macOS's "Open With…" chooser and
    // Chrome lands on about:blank. Doing it ourselves lets us drop empty
    // URLs on the floor and add a visible log for the bad ones.
    linkHandler: {
      activate: (_event, text) => {
        const api = (
          window as unknown as {
            crewDeckAPI?: {
              openExternal?: (
                url: string,
              ) => Promise<{ ok: boolean; error?: string }>;
            };
          }
        ).crewDeckAPI;
        const url = (text || "").trim();
        if (!url) {
          console.warn("[link] click ignored — empty URL");
          return;
        }
        if (api?.openExternal) {
          api
            .openExternal(url)
            .then((r) => {
              if (!r?.ok)
                console.warn(
                  "[link] openExternal failed:",
                  r?.error,
                  "url:",
                  url,
                );
            })
            .catch((e) => console.warn("[link] openExternal threw:", e));
        } else {
          window.open(url, "_blank", "noopener,noreferrer");
        }
      },
      hover: () => {},
      leave: () => {},
    },
  });

  inst.fitAddon = new FitAddon();
  inst.term.loadAddon(inst.fitAddon);
  const unicode11 = new Unicode11Addon();
  inst.term.loadAddon(unicode11);
  inst.searchAddon = new SearchAddon();
  inst.term.loadAddon(inst.searchAddon);
  inst.serializeAddon = new SerializeAddon();
  inst.term.loadAddon(inst.serializeAddon);
  inst.term.unicode.activeVersion = "11";
  // Canvas renderer is loaded AFTER term.open() — it reads internal
  // services (linkifier2, core browser service) that only exist post-open,
  // so loading pre-open throws "Cannot read properties of undefined
  // (reading 'onShowLinkUnderline')" from its LinkRenderLayer ctor.

  inst.termEl = document.createElement("div");
  inst.termEl.className = "term-instance";
  inst.termEl.dataset.termId = String(inst.id);
  // Role badge — small pill in the top-right corner so the user can
  // tell panes apart in grid mode (and in single-pane mode it's a
  // gentle reminder which role this terminal is bound to). Text is
  // refreshed by refreshRoleLabel() whenever inst.role changes.
  const roleLabel = document.createElement("div");
  roleLabel.className = "term-role-label";
  inst.termEl.appendChild(roleLabel);
  refreshRoleLabel(inst);
  // Grid zoom button — below the role label, top-right. Click equals
  // Shift+Cmd+Enter: focuses this pane then toggles grid zoom (show only
  // this pane, hide the rest; click again restores the grid). Hidden in
  // tab mode (CSS .grid-mode gate). Active state mirrors .grid-zoomed.
  const zoomBtn = document.createElement("button");
  zoomBtn.className = "term-zoom-btn";
  zoomBtn.type = "button";
  zoomBtn.title = "Zoom this pane (Shift+Cmd+Enter)";
  zoomBtn.setAttribute("aria-label", "Zoom pane");
  zoomBtn.innerHTML = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2 6V2h4M14 6V2h-4M2 10v4h4M14 10v4h-4"/></svg>';
  zoomBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    if (activeTermId !== inst.id) focusGridTerminal(inst.id);
    toggleGridZoom();
  });
  zoomBtn.addEventListener("mousedown", (e) => e.stopPropagation());
  inst.termEl.appendChild(zoomBtn);
  // Floating Launch button — top-right of the pane, visible only while
  // hasLaunchedCli is false and the role has a startCommand configured.
  // Click auto-sends the role's command (no user input required).
  const launchBtn = document.createElement("button");
  launchBtn.className = "term-launch-btn";
  launchBtn.title = "Launch this role's configured command";
  launchBtn.textContent = "Launch";
  launchBtn.addEventListener("click", async (e) => {
    e.stopPropagation();
    if (!inst.ws || inst.ws.readyState !== WebSocket.OPEN) return;
    const cfg = inst.role
      ? availableRoles.find((r) => r.role === inst.role)
      : null;
    let cmd = (cfg?.startCommand || "").trim();
    if (!cmd) {
      // Fall back to the global Terminal Command from Settings.
      const stored = await new Promise<{ terminalCmd?: string }>((resolve) => {
        chrome.storage.local.get("terminalCmd", (r) => resolve(r as any));
      });
      cmd = (stored.terminalCmd || "").trim();
    }
    if (!cmd) {
      launchBtn.textContent = "Set Launch Command in Settings";
      setTimeout(() => refreshLaunchButton(inst), 2000);
      return;
    }
    cmd = await applyCodexResume(inst.role, cmd);
    cmd = await applyOpencodeResume(inst.role, cmd);
    cmd = withOpencodeModel(cmd, cfg?.model);
    cmd = withOpencodePersonaPrompt(cmd);
    recordLaunchCommand(inst, cmd);
    inst.ws.send(cmd + "\r");
    inst.hasLaunchedCli = true;
    refreshLaunchButton(inst);
  });
  inst.termEl.appendChild(launchBtn);
  terminalContainer.appendChild(inst.termEl);
  inst.term.open(inst.termEl);

  // Override copy handler: use BufferLine.isWrapped (the soft-wrap
  // continuation flag set at render time) to decide where to insert
  // newlines. The previous "fullLine.length >= buf.cols" heuristic
  // broke for CJK / wide chars: a 100-col line of Chinese has JS
  // string length 50 (each char is 1 JS char but 2 cells), so the
  // check always failed and inserted spurious \n into copied text.
  // BufferLine.isWrapped is true iff that line is a soft-wrap
  // continuation of the previous line — exactly the question we want
  // to answer, with no width math.
  inst.termEl.addEventListener('copy', (e) => {
    const sel = inst.term!.getSelectionPosition();
    if (!sel) return;
    const buf = (inst.term! as any)._core._bufferService.buffer || (inst.term! as any)._core.buffer;
    let out = '';
    for (let y = sel.start.y; y <= sel.end.y; y++) {
      const line = buf.lines.get(y);
      if (!line) continue;
      const startCol = y === sel.start.y ? sel.start.x : 0;
      const endCol = y === sel.end.y ? sel.end.x + 1 : buf.cols;
      // trimRight=true on non-final selection rows so trailing spaces
      // (terminal padding to clear the line) don't pollute the join.
      // For the final row, preserve user-selected trailing spaces.
      const trim = y !== sel.end.y;
      const text = line.translateToString(trim, startCol, endCol);
      // Join with previous row when this row is a soft-wrap continuation
      // (no \n). Otherwise the previous row was a hard line ending.
      if (y > sel.start.y && !line.isWrapped) out += '\n';
      out += text;
    }
    e.clipboardData!.setData('text/plain', out);
    e.preventDefault();
  });

  const isFileDrag = (e: DragEvent): boolean => {
    const data = e.dataTransfer;
    if (!data) return false;
    const types = new Set(Array.from(data.types));
    return types.has("Files")
      || types.has("public.file-url")
      || types.has("text/uri-list")
      || Array.from(data.items).some((item) => item.kind === "file");
  };
  const shellQuotePath = (path: string): string =>
    `'${path.replace(/'/g, "'\\''")}'`;
  const getDroppedFilePath = (file: File): string | undefined => {
    const api = (
      window as unknown as {
        crewDeckAPI?: { getPathForFile?: (file: File) => string };
      }
    ).crewDeckAPI;
    const path = api?.getPathForFile?.(file);
    if (path) return path;
    return (file as File & { path?: string }).path;
  };
  const clearFileDropState = (): void => {
    inst.termEl?.classList.remove("file-drop-active");
  };

  inst.termEl.addEventListener("dragover", (e) => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer!.dropEffect = "copy";
    inst.termEl!.classList.add("file-drop-active");
  });
  inst.termEl.addEventListener("dragleave", (e) => {
    if (!isFileDrag(e)) return;
    const relatedTarget = e.relatedTarget;
    if (!(relatedTarget instanceof Node) || !inst.termEl!.contains(relatedTarget)) {
      clearFileDropState();
    }
  });
  inst.termEl.addEventListener("drop", async (e) => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    e.stopPropagation();
    clearFileDropState();

    if (!inst.ws || inst.ws.readyState !== WebSocket.OPEN) return;
    const launchCommand = availableRoles.find((role) => role.role === inst.role)?.startCommand || "";
    if (inst.term?.buffer.active.type !== "normal" && !isOpenCodeCommand(launchCommand)) return;

    // Try HTML5 File.path first (Electron). In Tauri WKWebView this is
    // always undefined — fall back to Tauri command reading NSDragPboard.
    const html5Paths = Array.from(e.dataTransfer?.files ?? [])
      .map(getDroppedFilePath)
      .filter((path): path is string => Boolean(path));
    const uriPaths = html5Paths.length > 0
      ? []
      : (e.dataTransfer?.getData("text/uri-list") || "")
          .split(/\r?\n/)
          .filter((uri) => uri.startsWith("file://"))
          .map((uri) => decodeURIComponent(uri.slice("file://".length)));
    let paths = [...html5Paths, ...uriPaths];

    // Tauri fallback: File.path is undefined in WKWebView, so query
    // NSDragPboard via Tauri command to recover real file paths.
    if (paths.length === 0 && (window as any).__crewDeckIsTauri) {
      try {
        const api = (window as unknown as { crewDeckAPI?: { resolve_drop_file_paths?: () => Promise<string[]> } }).crewDeckAPI;
        const tauriPaths = await api?.resolve_drop_file_paths?.();
        if (tauriPaths && tauriPaths.length > 0) {
          paths = tauriPaths;
        }
      } catch (err) {
        console.warn('[file-drop] Tauri resolve_drop_file_paths failed:', err);
      }
    }

    if (paths.length === 0) return;
    const quoted = paths.map(shellQuotePath);
    inst.ws.send(`\x1b[200~${quoted.join(" ")}\x1b[201~`);
    inst.term.focus();
  });

  // Renderer: GPU-accelerated WebGL (addon-webgl) via xterm 6.1 beta, with
  // graceful DOM fallback. DOM renderer was ~10× slower on TUI bursts and
  // was the main cause of typing lag + Electron loading cursor under
  // Claude's streaming output. Two failure modes we handle:
  //   * load-time throw — try/catch falls through, xterm reverts to DOM
  //   * runtime context loss — Chromium enforces ~16 WebGL contexts per
  //     page; when exceeded (many terminals) the 17th loses its context.
  //     onContextLoss disposes the addon so xterm reverts to DOM for that
  //     instance without tearing down the terminal.
  try {
    const webgl = new WebglAddon();
    webgl.onContextLoss(() => {
      console.warn(
        "[xterm] WebGL context lost — reverting to DOM renderer for this terminal",
      );
      try {
        webgl.dispose();
      } catch {}
    });
    inst.term.loadAddon(webgl);
  } catch (e) {
    console.warn(
      "[xterm] WebGL addon failed, staying on DOM renderer:",
      (e as Error).message,
    );
  }
  inst.fitAddon.fit();
  refreshLaunchButton(inst);

  // Mouse-tracking scroll override: when a TUI app (OpenCode/Bubble Tea,
  // vim, etc.) enables mouse tracking, xterm.js forwards wheel events to
  // the PTY instead of scrolling the scrollback buffer. For apps that
  // render in the normal buffer (Claude default mode), we intercept the
  // wheel and manually scrollLines() the scrollback. Alt-screen apps
  // (OpenCode default, vim, less) manage their own viewport via the mouse
  // events they receive, and the alt buffer has no scrollback — so we let
  // the wheel pass through to the PTY for them to handle.
  inst.termEl.addEventListener('wheel', (e: WheelEvent) => {
    const t = inst.term;
    if (!t) return;
    if (t.modes.mouseTrackingMode !== 'none') return;
    e.preventDefault();
    e.stopPropagation();
    const lines = Math.max(1, Math.round(Math.abs(e.deltaY) / 40));
    t.scrollLines(e.deltaY > 0 ? lines : -lines);
  }, { capture: true, passive: false });

  // Hover-preview for `[Image #N]` placeholders. Claude's image-cache
  // folder is keyed by Claude's own session UUID (not our sessionId),
  // which pty-server pushes via agent_update after binding a transcript.
  // We pass a late-binding getter so the first paste on a fresh terminal
  // still resolves once the binding lands.
  registerImageHover(inst.term, () => inst.claudeSessionId || inst.sessionId);

  // Track IME composition to avoid duplicate input
  let composing = false;
  inst.term.textarea?.addEventListener("compositionstart", () => {
    composing = true;
  });
  inst.term.textarea?.addEventListener("compositionend", () => {
    composing = false;
  });

  // Shift+Enter → newline without submit.
  //
  // xterm.js by default sends \r for both Enter and Shift+Enter, so Claude
  // Code (and any readline-based CLI) can't tell them apart — Shift+Enter
  // submits the prompt just like plain Enter. Intercept the keydown and
  // send the Meta+Enter byte sequence (ESC + CR = "\x1b\r"), which Claude
  // Code / Codex / readline-based prompts treat as "insert newline, keep
  // editing" — the same convention Option+Enter uses in macOS Terminal /
  // iTerm2 / VSCode. A plain \n (0x0a) used to work but newer Claude Code
  // releases submit on \n just like \r, so the ESC-prefixed form is what
  // we ship now.
  //
  // We return false from attachCustomKeyEventHandler to stop xterm's default
  // processing, then write the replacement sequence ourselves via the same
  // ws channel so auto-snapshot / interceptor logic still sees it as input.
  inst.term.attachCustomKeyEventHandler((e) => {
    // During IME composition (typing Chinese/Japanese/Korean via an input
    // method, candidate list still showing), let the browser / IME handle
    // every key. Intercepting Shift+Enter here sends `\x1b\r` into the PTY
    // mid-composition, which reaches Claude's readline as "ESC then Enter"
    // — ESC cancels the partial input, Enter submits an empty line, and
    // the user sees their half-typed Chinese "jump two lines" before they
    // even finished selecting characters.
    if (composing) return true;
    if (
      e.type === "keydown" &&
      e.key === "Enter" &&
      e.shiftKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey
    ) {
      console.log("[crew] Shift+Enter intercepted → \\x1b\\r");
      e.preventDefault();
      e.stopPropagation();
      if (inst.ws?.readyState === WebSocket.OPEN) {
        inst.ws.send("\x1b\r");
      }
      return false;
    }
    // Cmd+Shift+V → write clipboard image to disk in main, type `@<path>`
    // into the PTY. Exists because the embedded CLI's own clipboard reader
    // has been observed to serve stale PNGs after successive screenshots;
    // going through Electron main (reliable NSPasteboard access) + the
    // `@path` attachment syntax bypasses that pipeline entirely.
    //
    // Chose Cmd+Shift+V because it's the macOS "paste and match style"
    // convention — users already read it as "alternative paste". On failure
    // (empty clipboard etc.) we emit nothing rather than fall through to
    // the default behaviour; the user explicitly asked for image paste.
    // Shift forces `e.key === 'V'`, but we also accept 'v' as a safety net
    // in case a layout or IME flips the case.
    if (
      e.type === "keydown" &&
      (e.key === "V" || e.key === "v") &&
      e.metaKey &&
      e.shiftKey &&
      !e.ctrlKey &&
      !e.altKey
    ) {
      e.preventDefault();
      e.stopPropagation();
      (async () => {
        const api = (
          window as unknown as {
            crewDeckAPI?: {
              pasteImageAsPath?: () => Promise<
                { ok: true; path: string } | { ok: false; reason: string }
              >;
            };
          }
        ).crewDeckAPI;
        if (!api?.pasteImageAsPath) return;
        try {
          const res = await api.pasteImageAsPath();
          if (!res.ok) {
            console.log("[crew] Cmd+Shift+V skipped:", res.reason);
            return;
          }
          if (inst.ws?.readyState === WebSocket.OPEN) {
            // Trailing space so Claude Code treats the path as a complete
            // @-attachment token rather than waiting for more input.
            inst.ws.send(`@${res.path} `);
          }
        } catch (err) {
          console.warn("[crew] Cmd+Shift+V failed:", (err as Error).message);
        }
      })();
      return false;
    }
    // Cmd+V (plain paste): intercept and bracket-paste wrap so multi-line
    // clipboard text lands as one block even if the inner app hasn't enabled
    // bracketedPasteMode (race on reconnect, shell prompt without it, etc.).
    // In Tauri: use read_clipboard Rust command (pbpaste) instead of
    // navigator.clipboard.readText() — WKWebView requires a permission
    // prompt for clipboard API, forcing the user to press Cmd+V twice.
    if (
      e.type === "keydown" &&
      (e.key === "v" || e.key === "V") &&
      e.metaKey &&
      !e.shiftKey &&
      !e.ctrlKey &&
      !e.altKey
    ) {
      e.preventDefault();
      e.stopPropagation();
      (async () => {
        try {
          let text: string;
          if ((window as any).__crewDeckIsTauri) {
            const api = (
              window as unknown as { crewDeckAPI?: { readClipboard?: () => Promise<string> } }
            ).crewDeckAPI;
            if (api?.readClipboard) {
              text = await api.readClipboard();
            } else {
              const tauri = (window as any).__TAURI__;
              const internals = (window as any).__TAURI_INTERNALS__;
              if (tauri?.core?.invoke) {
                text = await tauri.core.invoke('read_clipboard');
              } else if (internals?.invoke) {
                text = await internals.invoke('read_clipboard');
              } else {
                text = await navigator.clipboard.readText();
              }
            }
          } else {
            text = await navigator.clipboard.readText();
          }
          if (!text) return;
          if (inst.ws?.readyState === WebSocket.OPEN) {
            inst.ws.send('\x1b[200~' + text + '\x1b[201~');
          }
        } catch (err) {
          console.warn('[crew] Cmd+V paste failed:', (err as Error).message);
        }
      })();
      return false;
    }
    return true;
  });

  inst.term.onData((data) => {
    if (composing) return;
    // Any typed input means the user's actively driving this terminal —
    // don't prompt to launch a CLI on the next switchTerminal.
    if (!inst.hasLaunchedCli && data && data !== "\x1b" && data !== "\x1b[") {
      inst.hasLaunchedCli = true;
      refreshLaunchButton(inst);
    }
    // First user keystroke in this session = the contextPercent displayed
    // from now on is trustworthy. Before this we dim the bar because the
    // value could be left over from a resumed session + a marker/poller
    // race before Claude emits a fresh turn. Repaint the sidebar once so
    // the dim style is removed.
    if (
      inst.contextPercentStale &&
      data &&
      data !== "\x1b" &&
      data !== "\x1b["
    ) {
      inst.contextPercentStale = false;
      bumpTerminals();
    }
    // Auto-snapshot active tab when user submits a message (Enter key = '\r').
    // This is a side-channel control message — Claude never sees it.
    if (
      data === "\r" &&
      inst.ws?.readyState === WebSocket.OPEN &&
      activeTabId
    ) {
      inst.ws.send(
        JSON.stringify({
          type: "set_auto_working_tab",
          sessionId: inst.sessionId,
          tabId: activeTabId,
        }),
      );
    }
    if (inst.ws?.readyState === WebSocket.OPEN) {
      if (inst.id === activeTermId && _onTermData) {
        _onTermData(inst, data);
        return;
      }
      inst.ws.send(data);
    }
  });

  inst.term.onResize(({ cols, rows }) => {
    if (inst.ws?.readyState === WebSocket.OPEN) {
      inst.ws.send(JSON.stringify({ type: "resize", cols, rows }));
    }
  });

  // Click-to-position-cursor for the shell / Claude input box.
  //
  // xterm by itself treats clicks as selection, so editing the start of
  // a long line meant hammering ← for dozens of presses. This intercepts
  // a plain click on the SAME ROW as the shell's input cursor, computes
  // the column delta, and sends that many left/right arrow escape codes
  // down the PTY. Readline / Claude / Codex interpret those as intra-
  // line navigation, so the caret jumps to where you clicked.
  //
  // Guarded against the cases where sending arrow keys would surprise
  // the user or corrupt their program:
  //   - left button, no modifier (modifiers = selection / context menu)
  //   - no active text selection (user is actually selecting)
  //   - viewport is at the bottom (not scrolled up into scrollback)
  //   - normal buffer (not alt-screen — vim/less interpret arrows)
  //   - only when this terminal is the active one (avoids stray arrows
  //     hitting a background PTY when the user clicks to focus)
  //   - delta cap so a mis-positioned cursor-row read can't spray 500
  //     left-arrows at the PTY
  //   - same row as the cursor (cross-row click falls through to let
  //     xterm do its normal thing — selection, scrollback read, etc.)
  inst.termEl.addEventListener("mouseup", (e) => {
    if (e.button !== 0) return;
    if (e.shiftKey || e.metaKey || e.ctrlKey || e.altKey) return;
    if (inst.id !== activeTermId) return;
    if (!inst.term || !inst.termEl) return;
    const sel = inst.term.getSelection();
    if (sel && sel.length > 0) return;

    const screen = inst.termEl.querySelector(
      ".xterm-screen",
    ) as HTMLElement | null;
    if (!screen) return;
    const rect = screen.getBoundingClientRect();
    if (!rect.width || !rect.height) return;

    const cellW = rect.width / inst.term.cols;
    const cellH = rect.height / inst.term.rows;
    const clickCol = Math.floor((e.clientX - rect.left) / cellW);
    const clickRow = Math.floor((e.clientY - rect.top) / cellH);

    const buffer = inst.term.buffer.active;
    if (buffer.type !== "normal") return; // vim / less etc.
    if (buffer.viewportY !== buffer.baseY) return; // scrolled up
    if (clickRow !== buffer.cursorY) return; // different row

    // Wide-char (CJK / emoji) correction: a `你` takes 2 cells but is
    // one readline character. Counting cells and firing that many
    // arrows would overshoot. We count cells with `getWidth() > 0` in
    // the range between cursor and click, then send exactly that many
    // arrow presses — one per visible character.
    //
    // If the click landed on the continuation half of a wide char
    // (getWidth() === 0), snap backwards to the start cell so the
    // caret lands on the character the user visually aimed at.
    const line = buffer.getLine(buffer.cursorY + buffer.viewportY);
    if (!line) return;
    let target = Math.max(0, Math.min(clickCol, inst.term.cols - 1));
    {
      const cellAtTarget = line.getCell(target);
      if (cellAtTarget && cellAtTarget.getWidth() === 0 && target > 0)
        target -= 1;
    }
    if (target === buffer.cursorX) return;
    const lo = Math.min(buffer.cursorX, target);
    const hi = Math.max(buffer.cursorX, target);
    let chars = 0;
    for (let c = lo; c < hi; c++) {
      const cell = line.getCell(c);
      if (cell && cell.getWidth() > 0) chars += 1;
    }
    if (chars === 0 || chars > 500) return;
    const key = target > buffer.cursorX ? "\x1b[C" : "\x1b[D";
    if (inst.ws?.readyState === WebSocket.OPEN) {
      inst.ws.send(key.repeat(chars));
    }
  });

  let resizeTimer = 0;
  new ResizeObserver(() => {
    clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(() => {
      if (inst.termEl && inst.termEl.offsetWidth > 0) inst.fitAddon?.fit();
    }, 60);
  }).observe(inst.termEl);

  if (inst.ws?.readyState === WebSocket.OPEN && inst.term.cols > 1) {
    inst.ws.send(
      JSON.stringify({
        type: "resize",
        cols: inst.term.cols,
        rows: inst.term.rows,
      }),
    );
  }
}

// Bring a role's terminal to the foreground. Used by the external focus
// endpoint (main's HTTP server → preload onFocusRole) for voice/Hammerspoon
// routing. When `message` is given, inject it into the role's PTY and press
// Enter — i.e. speak straight to that agent. Returns false if no live terminal
// owns that role.
export function focusRoleTerminal(role: string, message?: string): boolean {
  if (!role) return false;
  for (const inst of terminals.values()) {
    if (inst.role !== role) continue;
    switchTerminal(inst.id);
    const text = (message || '').trim();
    if (text && inst.ws && inst.ws.readyState === WebSocket.OPEN) {
      // Bracket-paste wrap so multi-word / special chars land as one input
      // token in the agent CLI, then submit with Enter. Small delay lets the
      // paste settle before the CR so the TUI doesn't swallow it.
      inst.ws.send('\x1b[200~' + text + '\x1b[201~');
      setTimeout(() => { try { inst.ws?.send('\r'); } catch {} }, 60);
    }
    return true;
  }
  return false;
}

export function switchTerminal(id: number) {
  activeTermId = id;
  const inst = terminals.get(id);
  if (!inst) return;
  bumpRecency(id);
  clearUnreadBadge(inst);
  clearErrorFlag(inst);
  clearGossip(inst);
  // Terminal never had a CLI launched in it → let sidepanel show the
  // launch overlay pre-filled with this role's startCommand.
  // The per-pane Launch button (refreshLaunchButton) handles showing
  // the role's startCommand — no callback needed here.
  // Tell pty-server which role is now active so companion-panel
  // annotations with no explicit targetRole land on the right terminal.
  if (inst.ws && inst.ws.readyState === WebSocket.OPEN) {
    try {
      inst.ws.send(
        JSON.stringify({ type: "set_active_role", role: inst.role || "" }),
      );
    } catch {}
  }

  initTerminalUI(inst);

  if (termLayoutMode === "grid") {
    focusGridTerminal(id);
    return;
  }

  terminalContainer.querySelectorAll(".term-instance").forEach((el) => {
    (el as HTMLElement).style.display = "none";
  });
  if (inst.termEl) {
    inst.termEl.style.display = "";
    inst.fitAddon?.fit();
    // Force a full WebGL redraw after the display:none → '' transition.
    // Without this, rows that received output while hidden can render with
    // stale atlas glyphs (xterm.js 6.1 beta WebGL renderer bug) until the
    // user resizes. Refresh repaints all visible rows from the buffer.
    if (inst.term) {
      try { inst.term.refresh(0, inst.term.rows - 1); } catch {}
    }
    inst.term?.focus();

    // Auto-heal: if xterm was opened with 0×0 dimensions (e.g. the container
    // was display:none when initTerminalUI ran) the canvas stays blank even
    // after fit(). Detect the bad state a beat after paint and reload.
    setTimeout(() => {
      const cols = inst.term?.cols ?? 0;
      const rows = inst.term?.rows ?? 0;
      if (cols < 10 || rows < 5) {
        console.warn(
          `[terminal] auto-heal: ${inst.label} came up at ${cols}×${rows}, reloading`,
        );
        reloadTerminal(inst);
      }
    }, 200);
  }

  renderTerminalTabs();
  _onConnectionChange?.();
}

/**
 * Tear down the xterm instance + its DOM, then re-init from scratch. The
 * underlying WebSocket stays connected so pty-server's output buffer keeps
 * growing; what the user lost in the terminal pane will stream back in.
 *
 * Used by the auto-heal detector above when xterm comes up at 0×0.
 */
export function reloadTerminal(inst: TerminalInstance): void {
  if (!inst) return;

  // Force-close the WS and disable its auto-reconnect. Without this, a
  // stuck PTY (e.g. Claude flooding output) keeps piping data through
  // the same WS even after xterm is disposed — the new xterm inherits
  // the flood from connectTerminalWs's closure and freezes again. By
  // closing + nulling, we also invalidate the rAF flushWriteBuffer
  // closure that points at the old term (it just no-ops when inst.term
  // is null).
  if (inst.ws) {
    inst.ws.onclose = null;
    inst.ws.onmessage = null;
    try {
      inst.ws.close();
    } catch {}
    inst.ws = null;
    inst.wsConnected = false;
    bumpTerminals();
  }

  try {
    inst.term?.dispose();
  } catch {}
  inst.term = null;
  inst.fitAddon = null;
  if (inst.termEl) {
    inst.termEl.remove();
    inst.termEl = null;
  }
  initTerminalUI(inst);
  // Capture after initTerminalUI reassigns; TS narrows inst.termEl to null
  // after the earlier cleanup block, and function-call re-widening doesn't
  // kick in across the call boundary.
  const termEl = inst.termEl as HTMLDivElement | null;
  if (inst.id === activeTermId && termEl) {
    terminalContainer.querySelectorAll(".term-instance").forEach((el) => {
      (el as HTMLElement).style.display = "none";
    });
    termEl.style.display = "";
    // Give layout a tick, then fit + focus.
    setTimeout(() => {
      inst.fitAddon?.fit();
      inst.term?.focus();
    }, 50);
  }

  // Fresh WebSocket — new writeBuffer closure, server replays hot buffer
  // through the new pipe. If PTY was still flooding on the server side,
  // the user will see the flood again (that's what Kill-CLI is for);
  // for client-side-only freezes, this is the full client reset.
  connectTerminalWs(inst);
}

// Refresh the .term-role-label DOM element from the current inst.role.
// Hidden when the terminal has no role bound (raw shell). Called on
// initial termEl construction and from setTerminalRole.
export function refreshRoleLabel(inst: TerminalInstance): void {
  if (!inst.termEl) return;
  const label = inst.termEl.querySelector<HTMLDivElement>(".term-role-label");
  if (!label) return;
  if (inst.role) {
    label.textContent = inst.role;
    label.style.display = "";
  } else {
    label.textContent = "";
    label.style.display = "none";
  }
}

export function setTerminalRole(inst: TerminalInstance, role: string) {
  inst.role = role;
  refreshRoleLabel(inst);
  const config = mergeRoleContext(
    availableRoles.find((r) => r.role === role) || null,
  );
  // Seed currentModel from startCommand
  const cmd = config?.startCommand || '';
  const m = cmd.match(/(?:--model|-m)\s+(?:"([^"]+)"|'([^']+)'|(\S+))/);
  inst.currentModel = m ? (m[1] || m[2] || m[3] || '').replace(/\[.*$/, '') : undefined;
  if (inst.ws?.readyState === WebSocket.OPEN) {
    inst.ws.send(
      JSON.stringify({
        type: "set_terminal_role",
        sessionId: inst.sessionId,
        role,
        explicitAssignment: true,
        config,
      }),
    );
  }
  refreshLaunchButton(inst);
  saveTerminalState();
  renderTerminalTabs();
}

export function renderTerminalTabs() {
  bumpTerminals();
} // backward compat alias

// ============================================================================
// Find-in-scrollback (xterm search addon)
// ============================================================================
//
// A single overlay search bar (#term-find-bar in sidepanel.html) drives the
// active terminal's SearchAddon. Cmd+F from sidepanel.ts opens it; Enter /
// Shift+Enter navigate; Esc closes.

/** Toggle a terminal's participation in the tile grid. Auto-enters grid
 *  mode on first check so the user sees the checked pane immediately;
 *  auto-exits to tab mode when the last checkbox is unchecked. */
// rAF-batched wrapper: many agent_update events arrive close together after a
// dispatch burst. Each one currently calls renderAgentSidebar synchronously,
// which rebuilds the whole list (~10 cards × DOM build + drag wiring). Collapse
// to at most one render per animation frame.
let _sidebarRafScheduled = false;

// ========== Layout Mode (Tab / Grid) ==========
/** Read the rendered screen text from a terminal's xterm buffer.
 *  Returns the last `lines` visible lines as clean text (no ANSI). */
export function getScreenText(role: string, lines = 10): string | null {
  let inst: TerminalInstance | undefined;
  for (const t of terminals.values()) {
    if (t.role === role) { inst = t; break; }
  }
  if (!inst?.term) return null;
  const buf = inst.term.buffer.active;
  const totalRows = buf.length;
  const startRow = Math.max(0, totalRows - lines);
  const result: string[] = [];
  for (let i = startRow; i < totalRows; i++) {
    const line = buf.getLine(i);
    if (line) result.push(line.translateToString(true).trimEnd());
  }
  // Remove trailing empty lines
  while (result.length > 0 && result[result.length - 1] === '') result.pop();
  return result.join('\n');
}

// Expose to devtools for quick verification
(window as any).__getScreenText = getScreenText;

export function showTerminal() {
  if (terminals.size === 0) {
    const inst = createTerminal();
    activeTermId = inst.id;
  }
  switchTerminal(activeTermId);
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      const fitAll = () => {
        if (termLayoutMode === "grid") {
          for (const inst of terminals.values()) inst.fitAddon?.fit();
        } else {
          getActiveTerminal()?.fitAddon?.fit();
        }
        for (const inst of terminals.values()) {
          if (
            inst.term &&
            inst.term.cols > 1 &&
            inst.ws?.readyState === WebSocket.OPEN
          ) {
            inst.ws.send(
              JSON.stringify({
                type: "resize",
                cols: inst.term.cols,
                rows: inst.term.rows,
              }),
            );
          }
        }
      };
      fitAll();
      setTimeout(fitAll, 50);
    });
  });
}
