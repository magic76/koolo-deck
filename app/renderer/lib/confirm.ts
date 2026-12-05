// Native confirm dialog — Tauri WKWebView blocks `window.confirm()` (returns
// false without showing a dialog), so any code that relied on the synchronous
// browser confirm silently fails. This helper routes through the Rust
// `confirm_dialog` command (rfd native macOS dialog). Async; callers must
// await. Falls back to `window.confirm()` on non-Tauri environments
// (Electron renderer / browser dev).

export async function nativeConfirm(message: string): Promise<boolean> {
  const tauri = (window as unknown as {
    __TAURI__?: { core?: { invoke: (c: string, a?: unknown) => Promise<unknown> } };
  }).__TAURI__;
  if (tauri?.core?.invoke) {
    try {
      const r = await tauri.core.invoke('confirm_dialog', { args: { message } });
      return r === true;
    } catch {
      return false;
    }
  }
  // Non-Tauri fallback (Electron renderer / browser dev).
  return window.confirm(message);
}
