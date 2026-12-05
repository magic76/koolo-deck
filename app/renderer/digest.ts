// Daily Digest panel — zero-LLM aggregation of today's agent activity.
// Backs onto `crewDeckAPI.digestGenerate()`; pure render + format.
//
// Block layout (MVP, today-only):
//   1. Overview strip: totals (msgs, active roles, tokens, USD, span)
//   2. Per-role table:  sent/received/tokens/USD/first→last
//   3. Flow list:       top from→to pairs by count
//   4. Urgent list:     🚨 msgs, chronological
//   5. Keywords:        PR#s + JIRA keys w/ mention counts
//   6. Memories:        today-appended lines from ~/.claude/crew/* + local

interface PerRole {
  role: string;
  msgsSent: number;
  msgsReceived: number;
  firstActivityMs: number | null;
  lastActivityMs: number | null;
}

interface Flow { from: string; to: string; count: number; }
interface Urgent { from: string; to: string; content: string; ts: number; }
interface KeywordHit { key: string; count: number; }
interface Memory { file: string; date: string; time: string; category: string; summary: string; }

interface DigestPayload {
  date: string;
  dayStart: number;
  dayEnd: number;
  overview: {
    totalMessages: number;
    activeRoles: string[];
    urgentCount: number;
    spanMinutes: number;
    firstActivityMs: number | null;
    lastActivityMs: number | null;
  };
  perRole: PerRole[];
  flow: Flow[];
  urgent: Urgent[];
  keywords: { prs: KeywordHit[]; jiras: KeywordHit[] };
  memories: Memory[];
}

interface Api {
  digestGenerate: (args?: { date?: string }) => Promise<DigestPayload | { error: string }>;
}

function fmtTime(ts: number | null): string {
  if (!ts) return '—';
  const d = new Date(ts);
  return d.toTimeString().slice(0, 5); // HH:MM local
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c] as string));
}

async function loadAndRender() {
  const api = (window as unknown as { crewDeckAPI?: Api }).crewDeckAPI;
  const body = document.getElementById('digest-body');
  const dateInput = document.getElementById('digest-date') as HTMLInputElement | null;
  if (!api?.digestGenerate || !body) return;

  body.innerHTML = '<div class="digest-loading">Loading…</div>';
  const date = dateInput?.value || undefined;
  const r = await api.digestGenerate({ date });
  if ('error' in r) {
    body.innerHTML = `<div class="digest-error">Failed: ${esc(r.error)}</div>`;
    return;
  }

  // Populate the date input (once, if empty) so user can override
  if (dateInput && !dateInput.value) dateInput.value = r.date;

  body.innerHTML = renderBody(r);
}

function renderBody(d: DigestPayload): string {
  const parts: string[] = [];

  // 1. Overview -----------------------------------------------------------
  const span = d.overview.spanMinutes;
  const spanHrs = span >= 60 ? `${(span / 60).toFixed(1)}h` : `${span}m`;
  parts.push(`
    <div class="digest-section">
      <div class="digest-overview">
        <div class="digest-stat"><div class="digest-stat-num">${d.overview.totalMessages}</div><div class="digest-stat-label">messages</div></div>
        <div class="digest-stat"><div class="digest-stat-num">${d.overview.activeRoles.length}</div><div class="digest-stat-label">active roles</div></div>
        <div class="digest-stat"><div class="digest-stat-num">${spanHrs}</div><div class="digest-stat-label">activity span</div></div>
        ${d.overview.urgentCount > 0 ? `<div class="digest-stat digest-stat-urgent"><div class="digest-stat-num">${d.overview.urgentCount}</div><div class="digest-stat-label">🚨 urgent</div></div>` : ''}
      </div>
      ${d.overview.firstActivityMs ? `<div class="digest-subtle">First: ${fmtTime(d.overview.firstActivityMs)} · Last: ${fmtTime(d.overview.lastActivityMs)}</div>` : ''}
    </div>
  `);

  // 2. Per-role -----------------------------------------------------------
  if (d.perRole.length) {
    const rows = d.perRole.map((r) => `
      <tr>
        <td class="digest-role">${esc(r.role)}</td>
        <td class="digest-num">${r.msgsSent}</td>
        <td class="digest-num">${r.msgsReceived}</td>
        <td class="digest-subtle">${fmtTime(r.firstActivityMs)} → ${fmtTime(r.lastActivityMs)}</td>
      </tr>
    `).join('');
    parts.push(`
      <div class="digest-section">
        <h4>Per role</h4>
        <table class="digest-table">
          <thead><tr><th>Role</th><th>Sent</th><th>Received</th><th>Window</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    `);
  }

  // 3. Flow top-N ---------------------------------------------------------
  if (d.flow.length) {
    const top = d.flow.slice(0, 12);
    const maxCount = top[0]?.count || 1;
    const rows = top.map((f) => {
      const pct = Math.round((f.count / maxCount) * 100);
      return `
        <div class="digest-flow-row">
          <span class="digest-flow-pair">${esc(f.from)} → ${esc(f.to)}</span>
          <div class="digest-flow-bar"><div class="digest-flow-bar-fill" style="width:${pct}%"></div></div>
          <span class="digest-flow-count">${f.count}</span>
        </div>
      `;
    }).join('');
    parts.push(`
      <div class="digest-section">
        <h4>Message flow</h4>
        ${rows}
      </div>
    `);
  }

  // 4. Urgent -------------------------------------------------------------
  if (d.urgent.length) {
    const rows = d.urgent.map((u) => `
      <div class="digest-urgent-row">
        <span class="digest-subtle">${fmtTime(u.ts)}</span>
        <span class="digest-role">${esc(u.from)} → ${esc(u.to)}</span>
        <span class="digest-urgent-content">${esc(u.content)}</span>
      </div>
    `).join('');
    parts.push(`
      <div class="digest-section">
        <h4>🚨 Urgent messages</h4>
        ${rows}
      </div>
    `);
  }

  // 5. Keywords -----------------------------------------------------------
  if (d.keywords.prs.length || d.keywords.jiras.length) {
    const chip = (k: KeywordHit) => `<span class="digest-chip">${esc(k.key)} <span class="digest-chip-count">×${k.count}</span></span>`;
    parts.push(`
      <div class="digest-section">
        <h4>Mentioned</h4>
        ${d.keywords.prs.length ? `<div class="digest-chip-row"><span class="digest-chip-label">PRs:</span>${d.keywords.prs.map(chip).join('')}</div>` : ''}
        ${d.keywords.jiras.length ? `<div class="digest-chip-row"><span class="digest-chip-label">JIRA:</span>${d.keywords.jiras.map(chip).join('')}</div>` : ''}
      </div>
    `);
  }

  // 6. Memories -----------------------------------------------------------
  if (d.memories.length) {
    const rows = d.memories.map((m) => `
      <div class="digest-memory-row">
        <span class="digest-subtle">${esc(m.time)}</span>
        ${m.category ? `<span class="digest-chip digest-chip-cat">${esc(m.category)}</span>` : ''}
        <span class="digest-memory-summary">${esc(m.summary)}</span>
        <span class="digest-subtle digest-memory-file">${esc(m.file)}</span>
      </div>
    `).join('');
    parts.push(`
      <div class="digest-section">
        <h4>Memories saved today</h4>
        ${rows}
      </div>
    `);
  }

  if (parts.length === 1) {
    // Only overview (with zeros) — pad with explicit empty state
    parts.push('<div class="digest-empty">No activity recorded for this date.</div>');
  }

  return parts.join('');
}

function openPanel() {
  const modal = document.getElementById('digest-modal');
  if (!modal) return;
  modal.classList.remove('hidden');
  loadAndRender();
}

function closePanel() {
  document.getElementById('digest-modal')?.classList.add('hidden');
}

export function initDigest() {
  document.getElementById('btn-digest')?.addEventListener('click', openPanel);
  document.getElementById('btn-digest-close')?.addEventListener('click', closePanel);
  document.getElementById('btn-digest-refresh')?.addEventListener('click', loadAndRender);
  document.getElementById('digest-date')?.addEventListener('change', loadAndRender);

  const modal = document.getElementById('digest-modal');
  modal?.addEventListener('keydown', (e) => {
    if ((e as KeyboardEvent).key === 'Escape') closePanel();
  });
  modal?.addEventListener('click', (e) => {
    if ((e.target as HTMLElement).id === 'digest-modal') closePanel();
  });
}
