// Small formatting helpers — no DOM, no Svelte. Extracted from the
// vanilla token-stats.ts so future islands with numeric tables or model
// labels can reuse.

export function fmtNumber(n: number): string {
  if (n === 0) return '0';
  if (n < 1000) return String(n);
  if (n < 1_000_000) return (n / 1000).toFixed(1) + 'K';
  return (n / 1_000_000).toFixed(2) + 'M';
}

export function fmtPercent(ratio: number): string {
  return (ratio * 100).toFixed(1) + '%';
}

export function fmtTime(ts: number | null): string {
  if (!ts) return '—';
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`;
}

// Trim verbose model IDs: `claude-opus-4-7` → `Opus 4.7`. Falls through
// to the raw id for anything unrecognised so we don't accidentally hide
// models we didn't anticipate (future variants, custom aliases).
export function fmtModel(m: string): string {
  if (!m) return '—';
  const lower = m.toLowerCase();
  if (lower.includes('opus')) return m.replace(/^claude-opus-(\d+)-?(\d*)$/i, (_all, a, b) => `Opus ${a}${b ? '.' + b : ''}`);
  if (lower.includes('sonnet')) return m.replace(/^claude-sonnet-(\d+)-?(\d*)$/i, (_all, a, b) => `Sonnet ${a}${b ? '.' + b : ''}`);
  if (lower.includes('haiku')) return m.replace(/^claude-haiku-(\d+)-?(\d*)$/i, (_all, a, b) => `Haiku ${a}${b ? '.' + b : ''}`);
  return m;
}

// Format an ISO timestamp into HH:MM local time. Null/empty → empty
// string (caller decides how to render a missing value).
export function fmtResetTime(iso: string): string {
  if (!iso) return '';
  try {
    const d = new Date(iso);
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return iso;
  }
}
