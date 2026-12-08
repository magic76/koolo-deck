// A1: conservative parsing of managed interactive shell commands. Keep original
// spelling/quoting and insert only at a token boundary. Complex shell syntax
// is intentionally left untouched rather than risking a second user prompt.
export type PersonaCli = 'claude' | 'codex' | 'opencode' | 'agy';
type Token = { value: string; start: number; end: number };
type Launch = { cli: PersonaCli; executable: Token; args: Token[] };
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
  const executable = words[i++];
  const cli = executable?.value.split('/').pop();
  if (!executable || !cli || !cliNames.has(cli)) return undefined;
  const args = words.slice(i);
  // Redirections or substitutions in the CLI segment are not managed.
  if (args.some(w => /^[0-9]*[<>]/.test(w.value))) return undefined;
  return { cli: cli as PersonaCli, executable, args };
}
function flagOf(value: string): string { return value.split('=', 1)[0]; }
function resumeFlag(cli: PersonaCli, flag: string): boolean {
  if (cli === 'claude') return ['--resume', '-r', '--continue', '-c'].includes(flag);
  if (cli === 'codex') return flag === '--resume' || flag === 'resume';
  if (cli === 'opencode') return flag === '-s' || flag === '--session';
  return ['-c', '--continue', '--conversation'].includes(flag);
}
function takesValue(cli: PersonaCli, flag: string): boolean {
  if (cli === 'claude' && flag === '-p') return false; // print mode, not a profile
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
      if (!value.includes('=') && optionalId && args[i+1] && !args[i+1].value.startsWith('-')) result.push(args[++i]);
    } else if (value.startsWith('-') && !value.includes('=') && takesValue(cli, flag)) {
      i++;
    } else if (cli === 'codex' && !value.startsWith('-')) {
      // A positional user prompt is not a resume subcommand later in argv.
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
    while (start > launch.executable.end && /[ \t]/.test(command[start-1])) start--;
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
// Build-time A1 rollback only; no persisted user preference. Vite inlines
// this flag, while isolated Node tests can supply the mode explicitly.
const legacyBuild = (import.meta as ImportMeta & { env?: { VITE_DECK_PERSONA_LEGACY?: string } }).env?.VITE_DECK_PERSONA_LEGACY === '1';
export function withPersonaPrompt(command: string, mode: 'initial' | 'legacy' = legacyBuild ? 'legacy' : 'initial'): string {
  const launch = parsePersonaLaunch(command);
  if (!launch || resumeTokens(launch).length) return command;
  if (mode === 'legacy' && (launch.cli === 'claude' || launch.cli === 'codex')) return command;
  const { cli, args } = launch;
  let positional = false;
  for (let i = 0; i < args.length; i++) {
    const value = args[i].value, flag = flagOf(value);
    if (value === '--') {
      if (cli === 'opencode' || cli === 'agy') return command;
      positional ||= i + 1 < args.length; break;
    }
    if (cli === 'opencode' && (flag === '--prompt' || ['run', 'serve', 'attach', 'web', 'session', 'auth', 'models', 'mcp'].includes(value))) return command;
    if (cli === 'agy' && ['-i', '--prompt-interactive', '-p', '--prompt'].includes(flag)) return command;
    if (cli === 'claude' && ['-p', '--print'].includes(flag)) return command;
    if (cli === 'codex' && ['exec', 'e', 'review', 'login', 'logout', 'mcp', 'mcp-server', 'app-server', 'completion', 'sandbox', 'apply', 'fork', 'cloud', 'features'].includes(value)) return command;
    if (['--help', '-h', '--version', '-V'].includes(flag)) return command;
    if (value.startsWith('-')) {
      if (!value.includes('=') && takesValue(cli, flag)) i++;
    } else {
      positional = true;
    }
  }
  if (positional && (cli === 'claude' || cli === 'codex' || cli === 'agy')) return command;
  const flag = cli === 'opencode' ? '--prompt ' : cli === 'agy' ? '-i ' : '';
  const at = command.trimEnd().length;
  return command.slice(0, at) + ' ' + flag + '"load_my_persona()"' + command.slice(at);
}

/** Display only after a fresh managed launch, not on resume or shell boot. */
export function showPersonaWarning(state: { personaLaunched?: boolean; personaResumed?: boolean; personaConfirmed?: boolean }): boolean {
  return state.personaLaunched === true && state.personaResumed !== true && state.personaConfirmed !== true;
}
