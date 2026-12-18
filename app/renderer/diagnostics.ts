// Diagnostics panel: shows app-level health info gathered via the
// crewDeckAPI.diagCollect IPC (defined in app/preload.ts). Lets the user:
//   * see if pty-server is reachable + port ownership
//   * verify MCP is registered in ~/.claude.json and ~/.codex/config.toml
//   * re-register MCP on demand
//   * copy a JSON report for bug triage

import { terminals } from './terminal.js';

interface DiagResult {
  timestamp: string;
  hookWarnings?: string[];
  agentDetection?: Array<{ agent: string; source: string; warning: string | null }>;
  app: { version: string; packaged: boolean; platform: string; electron: string };
  paths: { userData: string; logs: string; bridgePath: string };
  ptyServer: { port: number; hostedInProcess: boolean; portOwner: string | null };
  mcp: {
    bridgePath: string;
    bridgeExists: boolean;
    claude: { files: Array<{ path: string; exists: boolean; hasEntry: boolean; parseError?: boolean }>; registered: boolean };
    codex: {
      installed: boolean;
      registered: boolean;
      path: string;
      projectPath: string;
      source: 'project' | 'user' | 'none';
      command: string;
      args: string[];
      envVars: string[];
      hasCrewSessionEnvVar: boolean;
      launchable: boolean;
      launchError: string | null;
      warnings: string[];
    };
  };
}

interface CrewDeckAPI {
  diagCollect?(): Promise<DiagResult>;
  diagReregisterMcp?(): Promise<{ ok: boolean; error?: string }>;
}

function api(): CrewDeckAPI | undefined {
  return (window as unknown as { crewDeckAPI?: CrewDeckAPI }).crewDeckAPI;
}

/** Render summary badges — green/red/amber dots next to each subsystem. */
function renderSummary(d: DiagResult): string {
  const row = (label: string, ok: boolean, detail: string) => {
    const color = ok ? '#4caf50' : '#f44336';
    return `<div class="diag-row">
      <span class="diag-dot" style="background:${color}"></span>
      <span class="diag-label">${label}</span>
      <span class="diag-detail">${detail}</span>
    </div>`;
  };

  const wsActive = Array.from(terminals.values()).filter((t) => t.wsConnected).length;
  const wsTotal = terminals.size;

  const rows: string[] = [];
  rows.push(row('pty-server', !!d.ptyServer.portOwner || d.ptyServer.hostedInProcess,
    d.ptyServer.portOwner ? `listening on :${d.ptyServer.port} — ${d.ptyServer.portOwner}` : 'embedded in app'));
  rows.push(row('MCP bridge file', d.mcp.bridgeExists, d.mcp.bridgePath));
  rows.push(row('Claude Code MCP', d.mcp.claude.registered,
    d.mcp.claude.registered
      ? `registered (${d.mcp.claude.files.filter((f) => f.hasEntry).length} of ${d.mcp.claude.files.length} files)`
      : 'not registered — click Re-register MCP'));
  const codex = d.mcp.codex;
  const codexOk = !codex.installed || (codex.registered && codex.launchable);
  let codexDetail = 'Codex not installed (skipped)';
  if (codex.installed && !codex.registered) {
    codexDetail = 'Codex installed but MCP not registered';
  } else if (codex.installed && codex.registered) {
    const sourceLabel = codex.source === 'project' ? `project (${codex.projectPath})` : `user (${codex.path})`;
    codexDetail = codex.launchable
      ? `registered via ${sourceLabel}`
      : `registered via ${sourceLabel}, but startup check failed: ${codex.launchError || 'unknown error'}`;
    if (codex.warnings?.length) codexDetail += ` · ${codex.warnings.join(' · ')}`;
  }
  rows.push(row('Codex MCP', codexOk, codexDetail));
  const hookWarnings = d.hookWarnings || [];
  const escape = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  rows.push(row('Legacy hook references', hookWarnings.length === 0,
    hookWarnings.length ? hookWarnings.map(escape).join(' · ') : 'No known legacy references'));
  const detection = d.agentDetection || [];
  rows.push(row('Agent screen detection', detection.length > 0 && detection.every((r) => !r.warning),
    detection.length ? detection.map((r) => escape(r.agent + ': ' + r.source + (r.warning ? ' (' + r.warning + ')' : ''))).join(' · ') : 'Unavailable'));
  rows.push(row('Terminals connected', wsTotal === 0 || wsActive === wsTotal,
    `${wsActive} / ${wsTotal} have live WebSocket`));

  return `
    <div class="diag-app-line">
      ${d.app.version} · ${d.app.platform} · Electron ${d.app.electron} · ${d.app.packaged ? 'packaged' : 'dev'}
    </div>
    ${rows.join('')}
  `;
}

async function refresh() {
  const summary = document.getElementById('diag-summary');
  const raw = document.getElementById('diag-raw');
  const a = api();
  if (!a?.diagCollect) {
    if (summary) summary.innerHTML = '<div class="diag-row"><span class="diag-dot" style="background:#f44336"></span>Diagnostics API not available — run inside the Electron app.</div>';
    if (raw) raw.textContent = '';
    return;
  }
  if (summary) summary.innerHTML = '<div class="diag-row">Collecting…</div>';
  try {
    const d = await a.diagCollect();
    if (summary) summary.innerHTML = renderSummary(d);
    if (raw) raw.textContent = JSON.stringify(d, null, 2);
  } catch (e) {
    if (summary) summary.innerHTML = `<div class="diag-row"><span class="diag-dot" style="background:#f44336"></span>Failed: ${(e as Error).message}</div>`;
  }
}

function setActionStatus(msg: string, ok = true) {
  const el = document.getElementById('diag-action-status');
  if (!el) return;
  el.textContent = msg;
  el.style.color = ok ? '#4caf50' : '#f44336';
  if (msg) setTimeout(() => { el.textContent = ''; }, 4000);
}

// Show (and expand) the inline drawer that lives inside Settings'
// Diagnostics section. Previously this opened a floating modal; now we
// just unhide the drawer, flip the ▾/▸ affordance on the trigger button,
// and re-fetch the data so the panel always reflects live state.
export function openDiagnostics(): void {
  const drawer = document.getElementById('diag-inline');
  const trigger = document.getElementById('btn-open-diagnostics');
  if (!drawer) return;
  drawer.hidden = false;
  if (trigger) trigger.innerHTML = 'Close &#9652;';
  refresh();
}

function closeDiagnostics(): void {
  const drawer = document.getElementById('diag-inline');
  const trigger = document.getElementById('btn-open-diagnostics');
  if (!drawer) return;
  drawer.hidden = true;
  if (trigger) trigger.innerHTML = 'Open &#9662;';
}

export function initDiagnostics(): void {
  document.getElementById('btn-diag-refresh')?.addEventListener('click', () => refresh());
  document.getElementById('btn-diag-copy')?.addEventListener('click', async () => {
    const raw = document.getElementById('diag-raw')?.textContent || '';
    try {
      await navigator.clipboard.writeText(raw);
      setActionStatus('Copied to clipboard');
    } catch (e) {
      setActionStatus(`Copy failed: ${(e as Error).message}`, false);
    }
  });
  document.getElementById('btn-diag-rereg')?.addEventListener('click', async () => {
    const a = api();
    if (!a?.diagReregisterMcp) { setActionStatus('Not available', false); return; }
    const res = await a.diagReregisterMcp();
    if (res.ok) { setActionStatus('Re-registered'); refresh(); }
    else setActionStatus(res.error || 'Failed', false);
  });

  // Single trigger toggles the inline drawer on / off. No modal wrapper
  // any more, so no close button either — click the trigger again.
  document.getElementById('btn-open-diagnostics')?.addEventListener('click', () => {
    const drawer = document.getElementById('diag-inline');
    if (drawer?.hidden) openDiagnostics();
    else closeDiagnostics();
  });
}
