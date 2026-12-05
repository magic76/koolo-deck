import { getActiveTerminal } from './terminal.js';
import { handleTermData } from './bridge.js';
import type { TerminalInstance } from './terminal.js';

let currentMode: 'lite' | 'pro' = 'pro';

// Module-scoped refs — populated by initLiteMode() once the DOM is
// ready. Previously these were captured at module-init time via
// top-level getElementById, which worked while every element lived in
// static sidepanel.html. Post-s8 (Settings migrated to Svelte),
// `#settings-terminal-cmd` only exists after mount(SettingsPanel)
// runs — which happens AFTER module imports. Deferring capture into
// initLiteMode removes the null-deref (initLiteMode is called from
// sidepanel.ts AFTER the Settings mount).
let iconModeLite: HTMLElement | null = null;
let iconModePro: HTMLElement | null = null;
let liteInput: HTMLTextAreaElement | null = null;
let liteSend: HTMLElement | null = null;
let btnStartClaude: HTMLElement | null = null;
let startCmdInput: HTMLInputElement | null = null;

function sendToTerminal(text: string) {
  const inst = getActiveTerminal();
  if (!inst?.ws || inst.ws.readyState !== WebSocket.OPEN) return;
  handleTermData(inst, text);
}

function sendRaw(key: string) {
  const inst = getActiveTerminal();
  if (!inst?.ws || inst.ws.readyState !== WebSocket.OPEN) return;
  inst.ws.send(key);
}

function sendMessage() {
  if (!liteInput) return;
  const text = liteInput.value;
  if (!text.trim()) return;
  liteInput.value = '';
  sendToTerminal(text + '\r');
  liteInput.focus();
}

export function setMode(mode: 'lite' | 'pro') {
  currentMode = mode;
  document.body.classList.toggle('lite-mode', mode === 'lite');
  iconModeLite?.classList.toggle('hidden', mode === 'lite');
  iconModePro?.classList.toggle('hidden', mode === 'pro');
  // Refit terminal after layout change
  setTimeout(() => {
    getActiveTerminal()?.fitAddon?.fit();
  }, 50);
  chrome.storage.local.set({ panelMode: mode });
}

export function getMode(): 'lite' | 'pro' {
  return currentMode;
}

export function initLiteMode() {
  // Populate DOM refs now (post-mount). `#settings-terminal-cmd` is
  // rendered by the Svelte Settings island, so it only exists once
  // mount(SettingsPanel) has run — which happens earlier in
  // sidepanel.ts before this init. The other ids are still static
  // HTML, but capturing them lazily too keeps the pattern uniform.
  iconModeLite = document.getElementById('icon-mode-lite');
  iconModePro = document.getElementById('icon-mode-pro');
  liteInput = document.getElementById('lite-input') as HTMLTextAreaElement | null;
  liteSend = document.getElementById('lite-send');
  btnStartClaude = document.getElementById('btn-start-claude');
  startCmdInput = document.getElementById('settings-terminal-cmd') as HTMLInputElement | null;

  // @ → file picker disabled (Claude TUI handles its own @ refs).

  // Send button
  liteSend?.addEventListener('click', sendMessage);

  // Enter to send, Shift+Enter for newline
  liteInput?.addEventListener('keydown', (e) => {
    e.stopPropagation(); // prevent all keystrokes from reaching xterm
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendMessage();
    }
  });

  // Restore saved start command
  chrome.storage.local.get(['startCmd'], (result) => {
    if (result.startCmd && startCmdInput) startCmdInput.value = result.startCmd;
  });

  // Persist start command on change
  startCmdInput?.addEventListener('input', () => {
    if (!startCmdInput) return;
    chrome.storage.local.set({ startCmd: startCmdInput.value.trim() });
  });

  // Start Claude button
  btnStartClaude?.addEventListener('click', () => {
    const cmd = startCmdInput?.value.trim() || 'claude';
    sendRaw(cmd + '\r');
    liteInput?.focus();
  });

  // Quick action buttons
  document.querySelectorAll<HTMLButtonElement>('.lite-action-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.key;
      if (!key) return;
      switch (key) {
        case 'up': sendRaw('\x1b[A'); break;
        case 'down': sendRaw('\x1b[B'); break;
        case 'enter': sendRaw('\r'); break;
        case 'yes': sendRaw('y\r'); break;
        case 'no': sendRaw('n\r'); break;
      }
    });
  });

  // Mode toggle
  document.getElementById('btn-mode-toggle')?.addEventListener('click', () => {
    setMode(currentMode === 'lite' ? 'pro' : 'lite');
  });

  // Window wiggle — force native window repaint to recover from the
  // occasional black-screen compositor glitch. No confirmation prompt;
  // the 1px resize is invisible to the user and cheap enough to retry.
  const wiggleBtn = document.getElementById('btn-window-wiggle');
  if (wiggleBtn) {
    wiggleBtn.addEventListener('click', async () => {
      const api = (window as unknown as { crewDeckAPI?: { windowWiggle?: () => Promise<{ ok: boolean; error?: string }> } }).crewDeckAPI;
      if (!api?.windowWiggle) return;  // running as Chrome companion, IPC absent
      await api.windowWiggle();
    });
  }
  const reloadBtn = document.getElementById('btn-window-reload');
  reloadBtn?.addEventListener('click', async () => {
    const api = (window as unknown as { crewDeckAPI?: { windowWiggle?: () => Promise<{ ok: boolean }> } }).crewDeckAPI;
    await api?.windowWiggle?.();
  });
}
