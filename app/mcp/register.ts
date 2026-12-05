// DEPRECATED: legacy Electron-only MCP registration; Tauri uses Rust MCP registration. Do not import into the active runtime.
// MCP registration — deploys mcp-bridge.cjs into userData on first launch and
// writes the CLI-side configs (~/.claude.json + ~/.claude/.mcp.json for Claude,
// ~/.codex/config.toml for Codex) so installed CLIs pick up the bridge.

import { app } from 'electron';
import { join } from 'path';
import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, chmodSync } from 'fs';
import { homedir } from 'os';
import { execFileSync } from 'child_process';

// Bundled mcp-bridge sits next to the built main.js in app/dist/. After
// esbuild bundling, every module's __dirname resolves to the same dist
// directory, so this constant is safe to compute here.
const BUNDLED_MCP_BRIDGE = join(__dirname, 'mcp-bridge.cjs');
const BUNDLED_CREW_CLI   = join(__dirname, 'crew-cli.cjs');

// Resolve an absolute node binary at registration time. Claude Code (and
// Codex) spawn MCP child processes with a MINIMAL PATH — when Claude Code is
// launched from Finder/Spotlight instead of a login shell, /opt/homebrew/bin
// isn't in the inherited PATH, so a bare "command: node" in ~/.claude.json
// fails with 'Executable not found in $PATH: "node"'. Writing an absolute
// path is the robust fix.
//
// Resolution order:
//   1. `which node` — picks up whatever Electron's main-process PATH has,
//      which includes the user's login-shell PATH when the app was launched
//      from Terminal (dev path) and the system default otherwise.
//   2. Common Homebrew / system locations — covers Finder launches where
//      PATH is trimmed to Apple defaults.
//   3. Bare "node" — last resort. env.PATH below gives the child a chance.
function resolveNodePath(): string {
  try {
    const p = execFileSync('which', ['node'], { encoding: 'utf8' }).trim();
    if (p && existsSync(p)) return p;
  } catch { /* fall through */ }
  const candidates = [
    '/opt/homebrew/bin/node',   // Apple-Silicon Homebrew
    '/usr/local/bin/node',       // Intel Homebrew / legacy
    '/usr/bin/node',             // System
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return 'node';
}

// A conservative PATH belt for the spawned child — covers homebrew on both
// arches plus the Apple default. Written alongside the absolute command so
// even if the resolved binary is later removed, the child has a fallback.
const CHILD_PATH = '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin';

export function deployMcpBridge(): string {
  const destDir = join(app.getPath('userData'), 'mcp');
  mkdirSync(destDir, { recursive: true });
  const dest = join(destDir, 'mcp-bridge.cjs');
  if (existsSync(BUNDLED_MCP_BRIDGE)) {
    copyFileSync(BUNDLED_MCP_BRIDGE, dest);
  }
  return dest;
}

// Crew CLI — the `crew` binary that replaces a subset of MCP tools with a
// shell-pipeable CLI. Deploys two files:
//   1. `<userData>/mcp/crew-cli.cjs`  — the bundled JS (no shebang dep; we
//      invoke it explicitly with `node` from the shell wrapper).
//   2. `~/.crew-deck/bin/crew`        — a tiny shell wrapper that resolves
//      the node binary and calls the .cjs. Sits on the stable home path so
//      spawned PTYs can put it on PATH without pointing into the app
//      bundle (which moves on reinstall).
// pty-server prepends `~/.crew-deck/bin` to PATH when spawning role shells,
// so `crew peers` just works. Outside a role shell, the user can add that
// dir to their own PATH manually (README notes this).
export function deployCrewCli(): string {
  const destDir = join(app.getPath('userData'), 'mcp');
  mkdirSync(destDir, { recursive: true });
  const cjsDest = join(destDir, 'crew-cli.cjs');
  if (existsSync(BUNDLED_CREW_CLI)) {
    copyFileSync(BUNDLED_CREW_CLI, cjsDest);
  }

  // Shell wrapper at a stable location so spawned shells can call `crew`
  // without knowing where the app bundle lives.
  const binDir = join(homedir(), '.crew-deck', 'bin');
  mkdirSync(binDir, { recursive: true });
  const wrapper = join(binDir, 'crew');
  const nodePath = resolveNodePath();
  const script = [
    '#!/bin/sh',
    '# Crew Deck CLI wrapper — regenerated on each app launch.',
    `exec "${nodePath}" "${cjsDest}" "$@"`,
    '',
  ].join('\n');
  writeFileSync(wrapper, script);
  try { chmodSync(wrapper, 0o755); } catch { /* ignore chmod failures on exotic FS */ }
  return wrapper;
}

export function registerClaudeMcp(bridgePath: string) {
  const nodePath = resolveNodePath();
  const targets = [
    join(homedir(), '.claude.json'),
    join(homedir(), '.claude', '.mcp.json'),
  ];
  for (const target of targets) {
    try {
      mkdirSync(join(target, '..'), { recursive: true });
      const cfg = existsSync(target)
        ? JSON.parse(readFileSync(target, 'utf-8'))
        : {};
      cfg.mcpServers = cfg.mcpServers || {};
      delete cfg.mcpServers.browser; // remove legacy name
      cfg.mcpServers.crew = {
        type: 'stdio',
        command: nodePath,
        args: [bridgePath],
        // env.PATH as a belt on top of the absolute command — if the resolved
        // node path is ever moved (Homebrew upgrade, node version change via
        // nvm), the child still has somewhere to search rather than failing
        // with 'Executable not found'.
        env: { PATH: CHILD_PATH },
      };
      writeFileSync(target, JSON.stringify(cfg, null, 2) + '\n');
      console.log(`[main] Claude MCP registered → ${target} (node=${nodePath})`);
    } catch (e) {
      console.warn('[main] Could not register Claude MCP in', target, e);
    }
  }
}

export function registerCodexMcp(bridgePath: string) {
  const codexDir = join(homedir(), '.codex');
  if (!existsSync(codexDir)) return; // codex not installed
  const target = join(codexDir, 'config.toml');
  try {
    let content = existsSync(target) ? readFileSync(target, 'utf-8') : '';

    // See comment in original main.ts — this regex structure handles legacy
    // `[^\[]*`-stopped section tails and orphan `["…mcp-bridge.cjs"]` headers.
    // Also matches sub-sections like [mcp_servers.crew.env], [mcp_servers.crew.tools.x]
    const SECTION_END = `(?:(?!\\n\\[)[\\s\\S])*`;
    content = content.replace(
      new RegExp(`(?:^|\\n)\\[mcp_servers\\.(?:crew|browser)(?:\\.[^\\]]*)?\\]${SECTION_END}`, 'g'),
      '',
    );
    content = content.replace(
      new RegExp(`(?:^|\\n)\\["[^"]*mcp-bridge\\.cjs"\\]${SECTION_END}`, 'g'),
      '',
    );
    content = content.trimEnd();

    // Absolute node path + escaped PATH env so Finder-launched Codex (minimal
    // PATH) resolves the binary. See resolveNodePath comment.
    const nodePath = resolveNodePath();
    const escapedNode = nodePath.replace(/\\/g, '/');
    const escapedBridge = bridgePath.replace(/\\/g, '/');
    content += `\n\n[mcp_servers.crew]\ncommand = "${escapedNode}"\nargs = ["${escapedBridge}"]\nenv = { PATH = "${CHILD_PATH}" }\nenv_vars = ["CREW_DECK_SESSION_ID"]\n`;
    writeFileSync(target, content);
    console.log(`[main] Codex MCP registered → ${target} (node=${nodePath})`);
  } catch (e) {
    console.warn('[main] Could not register Codex MCP in', target, e);
  }
}

export function detectInstalledCLIs(): string[] {
  const candidates = ['claude', 'codex'];
  return candidates.filter((cmd) => {
    try { execFileSync(process.platform === 'win32' ? 'where' : 'which', [cmd], { stdio: 'ignore' }); return true; }
    catch { return false; }
  });
}

export function registerMcpForInstalledCLIs() {
  try {
    const bridgePath = deployMcpBridge();
    registerClaudeMcp(bridgePath);
    registerCodexMcp(bridgePath);
    console.log('[main] MCP registration complete — bridge at', bridgePath);
  } catch (e) {
    console.error('[main] MCP registration failed:', e);
  }
  try {
    const cliWrapper = deployCrewCli();
    console.log('[main] crew CLI installed →', cliWrapper);
  } catch (e) {
    console.error('[main] crew CLI deploy failed:', e);
  }
}
