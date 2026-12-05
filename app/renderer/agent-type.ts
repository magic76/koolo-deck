// Recognize the actual executable, never an argument containing an agent name.
// Unknown wrappers are shells until their launch command explicitly names a CLI.
export type AgentType = 'claude' | 'codex' | 'opencode' | 'shell';

export function inferAgentType(command: string | undefined): AgentType {
  let cmd = (command || '').trim();
  // Prefixes emitted by the Deck's own spawn paths.
  cmd = cmd.replace(/^hash -r 2>\/dev\/null;\s*/, '');
  if (cmd.startsWith('cd ')) {
    const prefix = /^cd [^;\r\n]+? (?:\|\| cd;|&&)\s*/.exec(cmd);
    if (!prefix) return 'shell';
    cmd = cmd.slice(prefix[0].length);
  }
  const first = /^(?:"([^"]+)"|'([^']+)'|([^\s;|&]+))(?=\s|$)/.exec(cmd);
  const name = (first?.[1] || first?.[2] || first?.[3] || '').split('/').pop();
  return name === 'claude' || name === 'codex' || name === 'opencode' ? name : 'shell';
}

export function withAgentType<T extends { startCommand?: string }>(role: T): T & { agentType: AgentType } {
  return { ...role, agentType: inferAgentType(role.startCommand) };
}
