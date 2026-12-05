// Pass-through for terminal data: forward keystrokes from xterm to the
// PTY WebSocket. Used to also branch through annotator-aware logic in
// the Chrome extension companion build; that path is gone now.

import type { TerminalInstance } from './terminal.js';

export function handleTermData(inst: TerminalInstance, data: string): void {
  inst.ws?.send(data);
}
