// Resolve the user's login-shell PATH and apply it to process.env so every
// subsequent child_process spawn (PTY shells, MCP stdio bridges, helpers)
// inherits it.
//
// Why: on macOS, when an Electron app launches via Finder / Dock / Spotlight,
// Launch Services gives it a minimal PATH (typically `/usr/bin:/bin:/usr/sbin:
// /sbin`). Anything the user installed to `~/.local/bin`, `~/bin`, or Homebrew
// is invisible until the user's rc files run — and even then, only if those
// files set PATH in a location the spawned shell actually sources (e.g. bash
// login shells don't read `.bashrc`, zsh non-login shells don't read
// `.zprofile`). The result on fresh installs: the PTY spawns zsh, the auto-
// launch writes a CLI command that is missing from the spawned shell's PATH.
//
// Fix: one-shot run of the user's own login shell with an interactive+login
// flag and a `-c` payload that prints the resolved PATH. Whatever the user's
// rc files decide is the right PATH flows back to us; we merge it into
// process.env.PATH so spawned children start with a correct PATH before any
// rc sourcing even begins.
//
// Shell compatibility: zsh / bash / dash / ksh all accept `-ilc`. Fish uses
// space-separated $PATH internally so we route through `string join :`.
// Exotic shells (nushell, xonsh) are skipped and we fall back to adding
// well-known prefixes that exist on disk.

import { spawnSync } from 'child_process';
import { existsSync } from 'fs';
import { homedir } from 'os';
import { basename } from 'path';

const MARKER_START = '__RD_PATH_BEGIN__';
const MARKER_END = '__RD_PATH_END__';

// Extra dirs that are *usually* in a full user PATH but routinely missing
// from Launch Services. Included only if the dir actually exists, so we
// don't pollute PATH with ghosts.
const COMMON_FALLBACK_DIRS = [
  `${homedir()}/.local/bin`,
  `${homedir()}/bin`,
  '/opt/homebrew/bin',
  '/opt/homebrew/sbin',
  '/usr/local/bin',
  '/usr/local/sbin',
];

function detectShell(): string {
  return process.env.SHELL || '/bin/zsh';
}

// Returns the spawn args for asking a given shell to print its PATH, or
// null when we don't know how to talk to this shell.
function probeCommandFor(shell: string): { cmd: string; args: string[] } | null {
  const name = basename(shell).toLowerCase();

  if (name.includes('fish')) {
    // Fish: $PATH is a list; interpolate inside a double-quoted string and
    // pipe through `string join` to get colon-separated output.
    return {
      cmd: shell,
      args: ['-ilc', `printf '%s%s%s' '${MARKER_START}' (string join : $PATH) '${MARKER_END}'`],
    };
  }

  if (name.includes('nu') || name.includes('xonsh') || name.includes('elvish')) {
    // Exotic shells — cost of wiring each one isn't worth it. Fall back to
    // the common-dir list instead.
    return null;
  }

  // Everything POSIX-ish: sh, bash, zsh, dash, ksh, mksh.
  // `-i` so interactive rc (.zshrc / .bashrc) runs; `-l` so login rc
  // (.zprofile / .bash_profile / .profile) runs; `-c` runs the payload.
  // Bash's login quirk (login reads .bash_profile but NOT .bashrc) is
  // neutralised by also having `-i`, which forces .bashrc sourcing.
  return {
    cmd: shell,
    args: ['-ilc', `printf '%s%s%s' '${MARKER_START}' "$PATH" '${MARKER_END}'`],
  };
}

function extractPath(output: string): string | null {
  const s = output.indexOf(MARKER_START);
  const e = output.indexOf(MARKER_END);
  if (s === -1 || e === -1 || e <= s) return null;
  const raw = output.slice(s + MARKER_START.length, e).trim();
  return raw || null;
}

function dedupJoin(segments: string[]): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const seg of segments) {
    const t = seg.trim();
    if (!t || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
  }
  return out.join(':');
}

// One-shot enrichment of process.env.PATH. Idempotent: running twice is
// harmless; dedupJoin collapses repeats. Silent on failure.
export function applyLoginShellPath(): { source: 'shell' | 'fallback' | 'unchanged'; before: string; after: string } {
  const before = process.env.PATH || '';

  if (process.platform === 'win32') {
    // Windows PATH inheritance works fine via the OS; the spawn-env gap
    // this module addresses is macOS/Linux-specific.
    return { source: 'unchanged', before, after: before };
  }

  const shell = detectShell();
  const spec = probeCommandFor(shell);
  let discovered: string | null = null;

  if (spec) {
    try {
      const result = spawnSync(spec.cmd, spec.args, {
        timeout: 3000,
        encoding: 'utf8',
        // Discard stderr so MOTD / oh-my-zsh update prompts / plugin
        // warnings don't clog the marker stream.
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      if (result.status === 0 && result.stdout) {
        discovered = extractPath(result.stdout);
      }
    } catch { /* timeout or ENOENT — handled by fallback path below */ }
  }

  const parts: string[] = [];
  // 1. Discovered entries go first — if the user's rc says /foo is ahead
  //    of /bar, preserve that ordering.
  if (discovered) {
    for (const p of discovered.split(':')) parts.push(p);
  }
  // 2. Whatever Launch Services gave us — keep it so we don't accidentally
  //    drop system paths the shell didn't mention.
  for (const p of before.split(':')) parts.push(p);
  // 3. Well-known dirs, included only if present on disk. Safety net for
  //    the exotic-shell / shell-probe-failed case.
  for (const p of COMMON_FALLBACK_DIRS) {
    if (existsSync(p)) parts.push(p);
  }

  const after = dedupJoin(parts);
  process.env.PATH = after;

  return {
    source: discovered ? 'shell' : (after !== before ? 'fallback' : 'unchanged'),
    before,
    after,
  };
}
