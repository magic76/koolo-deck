// Conservative parsing of managed interactive shell commands for resume and
// persona delivery. Keeps original quoting/prefixes and never alters complex
// shell syntax (pipes, redirections, subshells, comments).
export type PersonaCli = 'claude' | 'codex' | 'opencode' | 'agy';
type Token = { value: string; start: number; end: number };
type Launch = { cli: PersonaCli; executable: Token; args: Token[]; prefix: Token[] };

const cliNames = new Set<string>(['claude', 'codex', 'opencode', 'agy']);
const valued = new Set([
  '-m', '--model', '--permission-mode', '--mcp-config', '--settings',
  '--setting-sources', '--system-prompt', '--append-system-prompt',
  '--system-prompt-file', '--append-system-prompt-file', '--agent', '--agents',
  '--effort', '--max-turns', '--max-budget-usd', '--add-dir', '--output-format',
  '--input-format', '--tools', '--allowedTools', '--disallowedTools',
  '--allowed-tools', '--disallowed-tools', '--session-id', '--betas',
  '--fallback-model', '--plugin-dir', '--name',
  '--profile', '-p', '--sandbox', '-s', '--ask-for-approval', '-a',
  '--cd', '-C', '--config', '-c', '--enable', '--disable', '--image', '-i',
  '--prompt', '--prompt-interactive', '--conversation', '--session',
  '--mode', '--project', '--log-file', '--json-schema', '--print-timeout',
]);

function launchTokens(command: string): Token[] | undefined {
  let words: Token[] = [];
  let i = 0;
  while (i < command.length) {
    if (/\s/.test(command[i])) { i++; continue; }
    if (command[i] === ';' || command.slice(i, i + 2) === '&&' || command.slice(i, i + 2) === '||') {
      words = []; i += command[i] === ';' ? 1 : 2; continue;
    }
    if ('|&#'.includes(command[i])) return undefined;
    const start = i;
    let value = '', quote = '';
    while (i < command.length) {
      const c = command[i];
      if (!quote && (/\s/.test(c) || ';|&'.includes(c))) break;
      if (!quote && (c === "'" || c === '"')) { quote = c; i++; continue; }
      if (quote && c === quote) { quote = ''; i++; continue; }
      if (c === '\\' && quote !== "'") {
        i++; if (i >= command.length) return undefined;
        value += command[i++]; continue;
      }
      if (c === '\x60' || (c === '$' && command[i + 1] === '(')) return undefined;
      value += c; i++;
    }
    if (quote) return undefined;
    words.push({ value, start, end: i });
  }
  return words;
}

export function parsePersonaLaunch(command: string): Launch | undefined {
  const words = launchTokens(command);
  if (!words?.length) return undefined;
  let i = 0;
  if (words[i]?.value === 'env') i++;
  while (words[i] && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i].value)) i++;
  const prefix = words.slice(0, i);
  const executable = words[i++];
  const cli = executable?.value.split('/').pop();
  if (!executable || !cli || !cliNames.has(cli)) return undefined;
  const args = words.slice(i);
  if (args.some(w => /^[0-9]*[<>]/.test(w.value))) return undefined;
  return { cli: cli as PersonaCli, executable, args, prefix };
}

function flagOf(value: string): string { return value.split('=', 1)[0]; }

function resumeFlag(cli: PersonaCli, flag: string): boolean {
  if (cli === 'claude') return ['--resume', '-r', '--continue', '-c'].includes(flag);
  if (cli === 'codex') return flag === '--resume' || flag === 'resume';
  if (cli === 'opencode') return flag === '-s' || flag === '--session';
  return ['-c', '--continue', '--conversation', '-r', '--resume'].includes(flag);
}

function takesValue(cli: PersonaCli, flag: string): boolean {
  if ((cli === 'claude' || cli === 'agy') && flag === '-p') return false;
  if (cli === 'agy' && ['-r', '--resume'].includes(flag)) return true;
  return valued.has(flag);
}

function resumeTokens(launch: Launch): Token[] {
  const { cli, args } = launch;
  const result: Token[] = [];
  for (let i = 0; i < args.length; i++) {
    const token = args[i], value = token.value, flag = flagOf(value);
    if (value === '--') break;
    if (resumeFlag(cli, flag)) {
      result.push(token);
      const optionalId = ['--resume', '-r', 'resume', '-s', '--session', '--conversation'].includes(flag);
      if (!value.includes('=') && optionalId && args[i + 1] && !args[i + 1].value.startsWith('-')) {
        result.push(args[++i]);
      }
    } else if (value.startsWith('-') && !value.includes('=') && takesValue(cli, flag)) {
      i++;
    } else if (cli === 'codex' && !value.startsWith('-')) {
      break;
    }
  }
  return result;
}

export function isPersonaResume(command: string): boolean {
  const launch = parsePersonaLaunch(command);
  return !!launch && resumeTokens(launch).length > 0;
}

export function withoutPersonaResume(command: string): string {
  const launch = parsePersonaLaunch(command);
  if (!launch) return command;
  for (const token of resumeTokens(launch).reverse()) {
    let start = token.start;
    while (start > launch.executable.end && /[ \t]/.test(command[start - 1])) start--;
    command = command.slice(0, start) + command.slice(token.end);
  }
  return command;
}

export function insertAfterPersonaExecutable(command: string, args: string): string {
  const launch = parsePersonaLaunch(command);
  if (!launch) return command;
  const at = launch.executable.end;
  return command.slice(0, at) + ' ' + args + command.slice(at);
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function isInteractiveCliLaunch(launch: Launch, extraNonInteractiveFlags: string[]): boolean {
  const { cli, args } = launch;
  for (let i = 0; i < args.length; i++) {
    const value = args[i].value, flag = flagOf(value);
    if (value === '--') return false;
    if (['--help', '-h', '--version', '-V', ...extraNonInteractiveFlags].includes(flag)) return false;
    if (cli === 'agy' && !value.startsWith('-')) return false;
    if (cli === 'claude' && ['mcp', 'plugin', 'setup-token', 'update', 'doctor', 'config'].includes(value)) return false;
    if (value.startsWith('-')) {
      if (!value.includes('=') && takesValue(cli, flag)) i++;
    }
  }
  return true;
}

/** Attach `--append-system-prompt-file` for interactive Claude sessions unless
 *  the user already supplied an explicit system prompt flag. */
export function withClaudePersonaFile(command: string, personaPath?: string): string {
  const path = (personaPath || '').trim();
  if (!path) return command;
  const launch = parsePersonaLaunch(command);
  if (!launch || launch.cli !== 'claude') return command;
  const explicit = new Set([
    '--append-system-prompt',
    '--append-system-prompt-file',
    '--system-prompt',
    '--system-prompt-file',
  ]);
  for (let i = 0; i < launch.args.length; i++) {
    const value = launch.args[i].value, flag = flagOf(value);
    if (value === '--') break;
    if (explicit.has(flag)) return command;
    if (value.startsWith('-') && !value.includes('=') && takesValue('claude', flag)) i++;
  }
  if (!isInteractiveCliLaunch(launch, ['-p', '--print'])) return command;
  return insertAfterPersonaExecutable(command, `--append-system-prompt-file ${shellQuote(path)}`);
}

/** Resume a specific `agy` conversation by ID (`--conversation <id>`),
 *  allowing independent resume even when multiple roles share the same `cwd`. */
export function withAgyResume(command: string, sessionId?: string): string {
  const id = (sessionId || '').trim();
  if (!id || /[\s"'\\]/.test(id)) return command;
  const launch = parsePersonaLaunch(command);
  if (!launch || launch.cli !== 'agy' || resumeTokens(launch).length > 0) return command;
  if (!isInteractiveCliLaunch(launch, ['-p', '--print', '--prompt'])) return command;
  return insertAfterPersonaExecutable(command, `--conversation ${id}`);
}

/** Select only a Deck-managed custom agent, never put Persona text in the PTY.
 *  An explicit user --agent selection takes precedence. */
export function withAgyAgent(command: string, agent?: string): string {
  if (!agent || !/^koolo-deck-[a-f0-9]{32}$/.test(agent)) return command;
  const launch = parsePersonaLaunch(command);
  if (!launch || launch.cli !== 'agy') return command;
  if (launch.args.some(token => flagOf(token.value) === '--agent')) return command;
  if (!isInteractiveCliLaunch(launch, ['-p', '--print', '--prompt'])) return command;
  return insertAfterPersonaExecutable(command, `--agent ${agent}`);
}


/** Only interactive, recognized CLI launch commands are managed. Arbitrary
 * shell commands and CLI administrative subcommands are left untouched. */
export function sessionMcpCli(command: string): PersonaCli | undefined {
  const launch = parsePersonaLaunch(command);
  if (!launch || !isInteractiveCliLaunch(launch, launch.cli === 'claude' || launch.cli === 'agy' ? ['-p', '--print', '--prompt'] : [])) return undefined;
  let firstPositional: string | undefined;
  for (let i = 0; i < launch.args.length; i++) {
    const value = launch.args[i].value;
    if (!value.startsWith('-')) { firstPositional = value; break; }
    if (!value.includes('=') && takesValue(launch.cli, flagOf(value))) i++;
  }
  if (launch.cli === 'codex' && firstPositional && ['mcp', 'mcp-server', 'login', 'logout', 'completion', 'app-server', 'exec', 'review', 'features'].includes(firstPositional)) return undefined;
  if (launch.cli === 'opencode' && firstPositional && ['mcp', 'auth', 'models', 'serve', 'web', 'run', 'upgrade', 'uninstall', 'export', 'import'].includes(firstPositional)) return undefined;
  return launch.cli;
}

// Compact JSON with embedded spaces encoded as JSON escapes. This also
// keeps Deck's command identity detection able to recognize OpenCode when
// the app bundle path contains spaces.
function compactMcpJson(value: unknown): string {
  return JSON.stringify(value).replaceAll(' ', '\\u0020');
}

/** Add only Deck's MCP server to this invocation, preserving the user's
 * other MCP settings and role-specific Claude selections. No global writes. */
export function withSessionMcp(command: string, bridgePath: string): string {
  const launch = parsePersonaLaunch(command);
  const cli = sessionMcpCli(command);
  if (!launch || !cli || !bridgePath || cli === 'agy') return command;
  if (cli === 'claude') {
    const config = compactMcpJson({ mcpServers: { crew: { type: 'stdio', command: bridgePath, args: [] } } });
    if (launch.args.some(t => t.value === config)) return command;
    // Claude accepts multiple JSON files/strings after --mcp-config.
    // Preserve an explicit role config instead of replacing it.
    const index = launch.args.findIndex(t => t.value === '--mcp-config' || t.value.startsWith('--mcp-config='));
    if (index >= 0) {
      const flag = launch.args[index];
      const last = flag.value.includes('=') ? flag : launch.args[index + 1];
      if (!last || last.value.startsWith('--')) return command;
      return command.slice(0, last.end) + ' ' + shellQuote(config) + command.slice(last.end);
    }
    return command.trimEnd() + ' --mcp-config ' + shellQuote(config);
  }
  if (cli === 'codex') {
    const override = 'mcp_servers.crew={command=' + JSON.stringify(bridgePath) +
      ',args=[],env_vars=["CREW_DECK_SESSION_ID","CREW_DECK_WS_URL"]}';
    if (launch.args.some(t => t.value === override)) return command;
    // Insert before resume/subcommand to preserve global flag parsing.
    return insertAfterPersonaExecutable(command, '-c ' + shellQuote(override));
  }
  const name = 'OPENCODE_CONFIG_CONTENT=';
  const existing = launch.prefix.find(t => t.value.startsWith(name));
  let config: Record<string, unknown> = {};
  if (existing) {
    try {
      const parsed = JSON.parse(existing.value.slice(name.length));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return command;
      config = parsed;
    } catch { return command; } // Never discard an explicit user config.
  }
  const original = config.mcp;
  if (original !== undefined && (!original || typeof original !== 'object' || Array.isArray(original))) return command;
  const mcp = { ...(original as Record<string, unknown> | undefined), crew: { type: 'local', command: [bridgePath], enabled: true } };
  const assignment = name + shellQuote(compactMcpJson({ ...config, mcp }));
  if (existing) return command.slice(0, existing.start) + assignment + command.slice(existing.end);
  return command.slice(0, launch.executable.start) + assignment + ' ' + command.slice(launch.executable.start);
}
