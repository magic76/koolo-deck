/**
 * Helper agent first-run bootstrap.
 *
 * Seeds a single "helper" role into chrome.storage.local['agentRoles']
 * the first time Crew Deck boots. Idempotent: a `helperBootstrapped`
 * flag in chrome.storage prevents re-seeding, so the user's later
 * decisions (rename / kill / re-config) stick.
 *
 * Decision space (from product spec):
 *   - Model: Sonnet 4.6 1m by default. The user can switch to Opus 4.7
 *     via the in-terminal `/model` picker — no need to lock the choice
 *     into role config.
 *   - Spawn policy: this module SEEDS the role config; it does NOT
 *     auto-launch a terminal. Auto-launch lives in the boot path that
 *     consumes agentRoles (terminal grid). Closing the helper terminal
 *     should not respawn — same default behavior as any other role.
 *   - cwd: the Crew Deck repo itself. Resolved at runtime (see below)
 *     so the seed picks up wherever the user installed crew-deck.
 *   - System context: HELPER-SYSTEM.md, imported as a raw string via
 *     Vite's `?raw` query so edits propagate at build time.
 */

import helperSystemPrompt from '../../docs/HELPER-SYSTEM.md?raw';

interface RoleSeed {
  role: string;
  cwd: string;
  systemContext: string;
  model: string;
  claudeFlags: string;
  startCommand: string;
  avatar: string;
  tag?: string;
  title?: string;
}

const HELPER_BOOTSTRAP_FLAG = 'helperBootstrapped';
const HELPER_ROLE_NAME = 'helper';

/** Resolve the helper cwd. Default is `~/.koolo-deck` — the app's own
 *  data dir. The helper bootstrap IPC writes a CLAUDE.md (carrying the
 *  load_my_persona() rule) and the helper.md memory file under that
 *  directory the first time we seed, so a fresh install works without
 *  the user having to clone the crew-deck repo.
 *
 *  Resolution order:
 *    1. settings.crewDeckRepoPath if present (explicit override)
 *    2. ~/.koolo-deck (default; pty-server expandTilde's ~)
 */
async function resolveHelperCwd(): Promise<string> {
  const pick = await chrome.storage.local.get(['crewDeckRepoPath']);
  const explicit = typeof pick.crewDeckRepoPath === 'string' ? pick.crewDeckRepoPath.trim() : '';
  if (explicit) return explicit;
  return '~/.koolo-deck';
}

function buildHelperRole(cwd: string): RoleSeed {
  return {
    role: HELPER_ROLE_NAME,
    cwd,
    systemContext: helperSystemPrompt,
    // Sonnet 4.6 1m default per product decision: cheap, fast enough for
    // 85% of onboarding queries. User can /model to Opus when stuck.
    model: 'bedrock-claude-4-6-sonnet',
    claudeFlags: '',
    // Persona is now delivered via the `load_my_persona()` MCP tool +
    // crew-deck/CLAUDE.md bootstrap rule. The agent reads CLAUDE.md on
    // session start, sees the "MUST first call load_my_persona()" rule,
    // calls it, and recall reads <cwd>/.claude/memory/helper.md.
    //
    // This means startCommand stays plain (no `--append-system-prompt`,
    // no flag conflicts) and the same trick works for other
    // roles in shared-cwd setups (be/fe in mono share cwd but each
    // gets their own per-role memory file).
    startCommand: 'claude',
    avatar: '🆘',
    tag: 'helper',
    title: 'Koolo Deck Helper',
  };
}

/**
 * Run once on app boot. Returns true if the helper was just seeded
 * (caller can decide to focus / launch it), false if already seeded
 * or skipped.
 */
export async function ensureHelperRoleSeeded(): Promise<boolean> {
  // Memory + CLAUDE.md seeding runs on every boot, independent of the
  // role-config flag. Existing installs (where the role was seeded
  // before this code shipped) need the .md files now too. The IPC
  // handler skips files that already exist, so re-runs are cheap and
  // never clobber user edits.
  const api = (window as any).crewDeckAPI;
  if (api?.helperBootstrap) {
    try {
      const r = await api.helperBootstrap({ systemContext: helperSystemPrompt });
      if (r?.ok && Array.isArray(r.wrote) && r.wrote.length) {
        console.log('[helper-bootstrap] seeded files:', r.wrote.join(', '));
      }
    } catch (e) {
      console.warn('[helper-bootstrap] memory seed IPC failed:', (e as Error).message);
    }
  }

  const flagStore = await chrome.storage.local.get(HELPER_BOOTSTRAP_FLAG);
  if (flagStore[HELPER_BOOTSTRAP_FLAG] === true) return false;

  const roleStore = await chrome.storage.local.get('agentRoles');
  const existing: RoleSeed[] = Array.isArray(roleStore.agentRoles)
    ? roleStore.agentRoles
    : [];

  // Defensive: if the user already has a `helper` role (perhaps imported
  // from another machine, or hand-created before the bootstrap shipped),
  // do not clobber. Just mark the flag and move on.
  const conflict = existing.find((r) => (r.role || '').trim().toLowerCase() === HELPER_ROLE_NAME);
  if (conflict) {
    await chrome.storage.local.set({ [HELPER_BOOTSTRAP_FLAG]: true });
    return false;
  }

  const cwd = await resolveHelperCwd();
  const helper = buildHelperRole(cwd);
  const next = [helper, ...existing];

  await chrome.storage.local.set({
    agentRoles: next,
    [HELPER_BOOTSTRAP_FLAG]: true,
  });

  // Notify the rest of the app — terminal.ts subscribes to
  // 'agent-roles-changed' and re-renders the role list / sidebar.
  window.dispatchEvent(new CustomEvent('agent-roles-changed', { detail: next }));

  console.log('[helper-bootstrap] seeded helper role with', helperSystemPrompt.length, 'chars of system context');
  return true;
}

// Force-(re)install crew-statusline + Claude hooks on every boot. Both
// install IPCs are idempotent (overwrite the user's `~/.claude/settings.json`
// with the current bundled paths). Why re-install instead of skipping
// when already installed: a new app version may bundle a different
// statusline script path or hook script content, and a settings.json
// pointing at the OLD path keeps quietly working but runs stale code.
// Re-running install on every boot guarantees the latest bundled files
// are what `~/.claude/settings.json` actually points at.
//
// The install IPC backs up any non-crew statusline command before
// overwriting (see app/ipc/statusline.ts), so a user's pre-existing
// custom statusline isn't lost across the first install.
//
// Best-effort — failures log but don't block boot.
export async function ensureClaudeIntegrationsInstalled(): Promise<void> {
  const api = (window as unknown as {
    crewDeckAPI?: {
      statuslineInstall?: () => Promise<{ ok: boolean; error?: string }>;
      claudeHooksInstall?: () => Promise<{ ok: boolean; error?: string }>;
      codexHooksUninstall?: () => Promise<{ ok: boolean; error?: string }>;
    };
  }).crewDeckAPI;
  if (!api) return;

  try {
    const r = await api.statuslineInstall?.();
    if (r?.ok) console.log('[claude-integrations] crew-statusline installed/refreshed');
    else if (r) console.warn('[claude-integrations] crew-statusline install failed:', r.error);
  } catch (e) {
    console.warn('[claude-integrations] statusline ensure threw:', (e as Error).message);
  }

  try {
    const r = await api.claudeHooksInstall?.();
    if (r?.ok) console.log('[claude-integrations] Claude hooks installed/refreshed');
    else if (r) console.warn('[claude-integrations] Claude hooks install failed:', r.error);
  } catch (e) {
    console.warn('[claude-integrations] hooks ensure threw:', (e as Error).message);
  }

  try {
    const r = await api.codexHooksUninstall?.();
    if (r?.ok) console.log('[claude-integrations] Codex hooks removed/kept disabled');
    else if (r) console.warn('[claude-integrations] Codex hooks uninstall failed:', r.error);
  } catch (e) {
    console.warn('[claude-integrations] Codex hooks uninstall threw:', (e as Error).message);
  }
}
