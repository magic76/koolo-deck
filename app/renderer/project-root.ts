// Project root setting — the cwd default new terminals fall back to
// when their role doesn't pin a specific cwd. Stored locally and
// pushed to pty-server over a one-shot WS so subsequent
// shell_spawned terminals get the right working directory without
// needing to re-roll role configs.
//
// Lifted out of file-picker.ts (which housed the @-trigger picker UI
// before we removed it). The file-picker module had only two surviving
// callers — this setter and getProjectRootSetting — so collapsing
// them here lets the picker file go entirely.

let localProjectRoot = '';

export function getProjectRootSetting(): string {
  return localProjectRoot;
}

export function setProjectRoot(root: string): void {
  localProjectRoot = root;
  if (!root) return;
  try {
    const port = (window as any).__crewDeckPort || 18316;
    const host = (window as any).__crewDeckBrowserTest ? "127.0.0.1" : "localhost";
    const ws = new WebSocket(`ws://${host}:${port}`);
    ws.onopen = () => {
      ws.send(JSON.stringify({ type: 'set_project_root', root }));
      ws.close();
    };
  } catch {
    /* ignore — next launch will reuse the renderer-side value */
  }
}
