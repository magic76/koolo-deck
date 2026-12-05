#!/usr/bin/env node
// Raft Deck statusline hook. Replaces (and optionally chains to) the user's
// existing Claude Code statusline so that every turn emits a parseable
// marker pty-server can scrape out of terminal output:
//
//   <user statusline output> ⟨CONTEXT:NN%⟩
//
// The marker uses Unicode angle brackets so the regex can't false-match
// percents that happen to appear in e.g. `df`, `top`, or progress bars.
//
// Install/uninstall is managed from the Electron main process (app/main.ts).
// When installing, the previous statusLine.command (if any) is backed up to
// ~/.claude/crew-deck/previous-statusline.json; this script reads it and
// invokes it via `sh -c` so the user's familiar statusline keeps working.

const fs = require('fs');
const { homedir } = require('os');
const { join } = require('path');
const { spawnSync } = require('child_process');

const BACKUP_PATH = join(homedir(), '.claude', 'crew-deck', 'previous-statusline.json');

function readStdin() {
  try { return fs.readFileSync(0, 'utf-8'); } catch { return ''; }
}

function readTail(path, maxBytes = 128 * 1024) {
  try {
    const st = fs.statSync(path);
    if (st.size <= maxBytes) return fs.readFileSync(path, 'utf-8');
    const fd = fs.openSync(path, 'r');
    try {
      const buf = Buffer.alloc(maxBytes);
      fs.readSync(fd, buf, 0, maxBytes, st.size - maxBytes);
      return buf.toString('utf-8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

// GLM-PROXY-FALLBACK: full-file read for the broken-proxy estimate. The
// estimate sums every turn, so a 128KB tail undercounts a long session by
// 5-7x. Pure-Claude path keeps readTail (only needs last usage). Delete
// with the rest of the GLM-PROXY-FALLBACK block.
function readFull(path) {
  try { return fs.readFileSync(path, 'utf-8'); } catch { return ''; }
}

// Auto-compact buffer — kept identical to context-tracker.ts's
// CLAUDE_AUTO_COMPACT_BUFFER_PCT. See comment there: the two code
// paths (statusline marker + pty-server ad-hoc sampleClaudeFromPath)
// feed the SAME sidebar field; formula drift between them flickers the
// displayed % as the user toggles active terminals.
const AUTO_COMPACT_BUFFER_PCT = 16.5;

function normalizeRawUsage(rawPct) {
  const clamped = Math.max(0, Math.min(100, rawPct));
  const remaining = 100 - clamped;
  const usableRemaining = Math.max(
    0,
    ((remaining - AUTO_COMPACT_BUFFER_PCT) / (100 - AUTO_COMPACT_BUFFER_PCT)) * 100,
  );
  return Math.max(0, Math.min(100, Math.round(100 - usableRemaining)));
}

// GLM-PROXY-FALLBACK — mirror of context-tracker.ts estimate logic. cjs can't
// import the TS file, so the formula is duplicated here. KEEP IN SYNC with
// estimateProxyInputTokens / brokenProxyUsage / claudeContextWindow in
// pty-server/context-tracker.ts. Delete this entire block when upstream
// proxies report real input_tokens — the call site below is gated on the
// broken-proxy symptom so removing it is safe.
const GLM_TOKEN_CHARS = 6.65;
const GLM_SYSTEM_PROMPT_BASE = 8000;
const GLM_MODEL_WINDOWS = {
  'GLM-5.2': 1_000_000,
  'GLM-4.7': 131_072,
  'glm-4.7-flash': 131_072,
  'claude-sonnet-4-6': 200_000,
  'claude-sonnet-4-5-20250929': 200_000,
  'claude-opus-4-6': 200_000,
  'claude-opus-4-7': 200_000,
  'gpt-5.5': 272_000,
};
function glmBrokenProxyUsage(usage) {
  return (
    !!usage &&
    (usage.input_tokens || 0) === 0 &&
    (usage.cache_creation_input_tokens || 0) === 0 &&
    (usage.cache_read_input_tokens || 0) === 0 &&
    (usage.output_tokens || 0) > 0
  );
}
function glmModelWindow(model) {
  const m = (model || '').toLowerCase();
  if (m.includes('1m')) return 1_000_000;
  if (GLM_MODEL_WINDOWS[model]) return GLM_MODEL_WINDOWS[model];
  const lower = (model || '').toLowerCase();
  for (const [key, ctx] of Object.entries(GLM_MODEL_WINDOWS)) {
    if (lower.includes(key.toLowerCase())) return ctx;
  }
  return 200_000;
}
function glmSystemPromptChars(cwd) {
  if (!cwd) return 0;
  let chars = 0;
  const tryRead = (p) => { try { chars += fs.readFileSync(p, 'utf-8').length; } catch {} };
  tryRead(join(cwd, 'CLAUDE.md'));
  tryRead(join(homedir(), '.claude', 'CLAUDE.md'));
  // ~/.claude/projects/<slug>/memory/*.md — slug mirrors context-tracker cwdSlug
  const slug = cwd.replace(/[^a-zA-Z0-9]/g, '-');
  const memDir = join(homedir(), '.claude', 'projects', slug, 'memory');
  try {
    for (const name of fs.readdirSync(memDir)) {
      if (name.endsWith('.md')) tryRead(join(memDir, name));
    }
  } catch {}
  return chars;
}
function glmUserContentChars(lines) {
  let chars = 0;
  for (const line of lines) {
    if (!line || line[0] !== '{') continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    const msg = obj && obj.message;
    if (!msg || msg.role !== 'user') continue;
    const content = msg.content;
    if (typeof content === 'string') { chars += content.length; continue; }
    if (!Array.isArray(content)) continue;
    for (const b of content) {
      if (!b || typeof b !== 'object') continue;
      const t = b.type;
      if (t === 'text') chars += (b.text || '').length;
      else if (t === 'tool_result') {
        const c = b.content;
        if (typeof c === 'string') chars += c.length;
        else if (Array.isArray(c)) for (const cc of c) {
          if (cc && typeof cc === 'object') chars += (cc.text || '').length;
        }
      }
    }
  }
  return chars;
}
function glmEstimateProxyInput(lines, cwd) {
  let outputSum = 0;
  let lastCwd = cwd;
  for (const line of lines) {
    if (!line || line[0] !== '{') continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    if (!lastCwd && typeof obj?.cwd === 'string') lastCwd = obj.cwd;
    const msg = obj && obj.message;
    if (!msg || msg.role !== 'assistant') continue;
    outputSum += ((msg.usage && msg.usage.output_tokens) || 0);
  }
  const userTokens = Math.round(glmUserContentChars(lines) / GLM_TOKEN_CHARS);
  const sysTokens = Math.round(glmSystemPromptChars(lastCwd) / GLM_TOKEN_CHARS) + GLM_SYSTEM_PROMPT_BASE;
  return outputSum + userTokens + sysTokens;
}

// GLM-PROXY-FALLBACK: lightweight symptom check — does the last assistant
// turn in the transcript have broken usage (output>0, input/cache all 0)?
// Used by the payload path to decide whether `remaining_percentage: 100` is
// a real "empty session" or a proxy that never tracks context. Does NOT
// compute a percent; just a boolean. Delete with the rest of the block.
function computePercentBrokenCheck(transcriptPath) {
  const tail = readTail(transcriptPath);
  if (!tail) return false;
  const lines = tail.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line || line[0] !== '{') continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    const msg = obj && obj.message;
    const usage = msg && msg.usage;
    if (!usage || (msg && msg.role) !== 'assistant') continue;
    // Skip Claude-CLI synthetic markers (model="<synthetic>", usage all 0).
    // Without this skip the synthetic entry wins and broken-proxy detection
    // returns false → payload path keeps the pinned remaining_percentage:100.
    if (msg.model === '<synthetic>') continue;
    return glmBrokenProxyUsage(usage);
  }
  return false;
}

// Derive context % from the last assistant usage in the transcript. The 1M
// context Opus variants strip the [1m] suffix from message.model, so infer
// from total — anything > 180K must be on a 1M window.
function computePercent(transcriptPath) {
  const tail = readTail(transcriptPath);
  if (!tail) return null;
  const lines = tail.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line || line[0] !== '{') continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    const msg = obj && obj.message;
    const usage = msg && msg.usage;
    if (!usage || (msg && msg.role) !== 'assistant') continue;
    // Skip Claude-CLI synthetic markers (model="<synthetic>", usage all 0).
    // Tail-first walk — without this skip the synthetic entry wins and the
    // broken-proxy fallback (gates on output>0) never fires.
    if (msg.model === '<synthetic>') continue;
    let total =
      (usage.input_tokens || 0) +
      (usage.cache_creation_input_tokens || 0) +
      (usage.cache_read_input_tokens || 0) +
      (usage.output_tokens || 0);
    // GLM-PROXY-FALLBACK: re-estimate when the proxy reports broken usage.
    // GLM-5.2 proxy never reports input/cache tokens. Strategy:
    //   - Find compact marker (model="<synthetic>").
    //   - base = first non-broken assistant usage after compact
    //     (input + cc + cr) — its cache_creation holds the real compact-
    //     summary size (token count is content-based, ~same across models).
    //     If no non-broken baseline, fall back to 15% of window.
    //   - + content chars of all messages after the baseline turn / 6.65
    //     (6.65 chars/token calibrated against Sonnet real usage).
    if (glmBrokenProxyUsage(usage)) {
      // Pure-GLM estimate — no Sonnet/Opus baseline (the proxy reports broken
      // usage for GLM only; Sonnet/Opus turns are reliable and go through the
      // primary remaining_percentage path, not this fallback).
      //
      // Strategy: over-estimate is acceptable, under-estimate is not. GLM
      // reports output_tokens truthfully but input/cache_read as 0, so we
      // can't read cumulative context from usage. Instead, estimate context =
      // (post-compact transcript bytes / calibrated bytes-per-token) +
      // measured system overhead (cwd CLAUDE.md + memory + fixed Claude
      // prompt/tool/skill defs). The transcript bytes include the compact
      // summary + all post-compact dialogue; system overhead is NOT in the
      // transcript so we add it separately. bytes-per-token (9.24) was
      // calibrated against a live Opus session (crew-dev: 9.1MB post-compact
      // bytes / 986k real tokens) and is the SMALLEST ratio observed, so
      // dividing by it over-counts tokens for sessions with byte-heavy content
      // (base64 images) — i.e. over-estimates, never under.
      const GLM_FILE_BYTES_PER_TOKEN = 9.24;
      const FIXED_SYS_OVERHEAD_TOK = 100_000; // Claude built-in prompt + tool defs + skills listing
      const cwd = (payload && payload.cwd) || '';
      let sysOverheadTok = FIXED_SYS_OVERHEAD_TOK;
      {
        const tryChars = (p) => { try { return fs.readFileSync(p, 'utf-8').length; } catch { return 0; } };
        const dirChars = (d) => { let t = 0; try { for (const n of fs.readdirSync(d)) if (n.endsWith('.md')) t += tryChars(join(d, n)); } catch {} return t; };
        let chars = 0;
        chars += tryChars(join(cwd, 'CLAUDE.md'));
        chars += tryChars(join(homedir(), '.claude', 'CLAUDE.md'));
        chars += tryChars(join(homedir(), '.claude', 'RTK.md'));
        const slug = (cwd || '').replace(/[^a-zA-Z0-9]/g, '-');
        chars += dirChars(join(homedir(), '.claude', 'projects', slug, 'memory'));
        chars += dirChars(join(homedir(), '.claude', 'crew', 'shared'));
        sysOverheadTok += Math.round(chars / GLM_TOKEN_CHARS);
      }

      const fullBuf = readFull(transcriptPath);
      const fullLines = fullBuf.split('\n');

      // Find the most recent compact boundary (two-pass — see comment above).
      // Returns the boundary line index and, if the real compact-summary user
      // string was found, that same index (content-after starts after it).
      // NOTE: <synthetic> model "Continue from where you left off" is NOT a
      // compact boundary — it's the auto-resume after compact (or after a CLI
      // restart). Treating it as the boundary drops everything before it and
      // badly under-counts (admin-expert: 15% instead of 55%). Only real
      // compact markers count: the summary string, the compact_boundary
      // system marker, or the "Compacted (ctrl+o" stdout.
      let compactIdx = -1, summaryIdx = -1;
      for (let j = fullLines.length - 1; j >= 0; j--) {
        const fl = fullLines[j];
        if (!fl || fl[0] !== '{') continue;
        let fobj;
        try { fobj = JSON.parse(fl); } catch { continue; }
        const fm = fobj && fobj.message;
        if (!fm || fm.role !== 'user') continue;
        const c = fm.content;
        if (typeof c === 'string' && (
          c.includes('This session is being continued') ||
          c.includes('Summary:\n')
        )) { compactIdx = j; summaryIdx = j; break; }
      }
      if (compactIdx < 0) {
        for (let j = fullLines.length - 1; j >= 0; j--) {
          const fl = fullLines[j];
          if (!fl || fl[0] !== '{') continue;
          let fobj;
          try { fobj = JSON.parse(fl); } catch { continue; }
          if (fobj && fobj.type === 'system' && fobj.subtype === 'compact_boundary') { compactIdx = j; break; }
          const fm = fobj && fobj.message;
          if (fm && fm.role === 'user') {
            let cs = '';
            const c = fm.content;
            if (typeof c === 'string') cs = c;
            else if (Array.isArray(c)) cs = c.map(b => b && typeof b === 'object' ? (b.text || '') : '').join(' ');
            if (cs.includes('Compacted (ctrl+o')) { compactIdx = j; break; }
          }
        }
      }

      let contentBytes;
      if (compactIdx >= 0) {
        // Content after the summary (skip the summary line to avoid double-count
        // with the system-overhead add — the summary's tokens are part of context
        // but small; the overhead add covers system prompt + memory + CLAUDE.md).
        const contentStart = summaryIdx >= 0 ? summaryIdx + 1 : compactIdx + 1;
        contentBytes = Buffer.byteLength(fullLines.slice(contentStart).join('\n'), 'utf-8');
      } else {
        // Never compacted — whole transcript is the content.
        contentBytes = Buffer.byteLength(fullBuf, 'utf-8');
      }
      total = sysOverheadTok + Math.round(contentBytes / GLM_FILE_BYTES_PER_TOKEN);
    }
    const model = (msg && msg.model) || '';
    const window = model.toLowerCase().includes('1m') || total > 180_000
      ? 1_000_000
      : glmModelWindow(model);
    // Normalise the raw `used / window` % to the usable portion so this
    // fallback matches the primary `context_window.remaining_percentage`
    // path below. Without this, older Claude CLI versions (no
    // context_window in payload) emit raw pct while newer ones emit
    // normalised — same role could flicker depending on which Claude
    // CLI version is running in that terminal.
    const rawPct = (total / window) * 100;
    return normalizeRawUsage(rawPct);
  }
  return null;
}

function chainToPreviousStatusLine(rawStdin) {
  let backup;
  try {
    backup = JSON.parse(fs.readFileSync(BACKUP_PATH, 'utf-8'));
  } catch {
    return '';
  }
  const cmd = backup && backup.command;
  if (typeof cmd !== 'string' || !cmd.trim()) return '';
  try {
    const r = spawnSync('sh', ['-c', cmd], {
      input: rawStdin,
      timeout: 2500,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    // Claude only renders the first line of statusline stdout.
    return (r.stdout || '').split('\n')[0];
  } catch {
    return '';
  }
}

function defaultStatusLine(payload) {
  const cwd = (payload && payload.cwd) || '';
  const base = cwd.split('/').filter(Boolean).pop() || '';
  const model =
    (payload && payload.model && (payload.model.display_name || payload.model.id)) || '';
  return [base, model].filter(Boolean).join(' · ');
}

const raw = readStdin();
let payload = {};
try { payload = JSON.parse(raw); } catch { /* stdin might be empty during health checks */ }

const userLine = chainToPreviousStatusLine(raw) || defaultStatusLine(payload);

// Context % — prefer Claude's own `context_window.remaining_percentage`
// from the statusline hook payload (the same number Claude CLI uses
// internally; already accounts for system prompt + tool definition
// overhead that per-message usage summation misses).
//
// Normalise to the USABLE range. Claude Code reserves ~16.5% of every
// context window for its auto-compact buffer — once remaining drops
// below 16.5% the CLI auto-compacts. Scaling the displayed % to
// `(100 - used_of_usable)` means the bar reads 100% exactly when the
// agent is about to auto-compact, which is the signal the user actually
// cares about ("is this agent about to get squeezed?") instead of a
// raw ratio that shows 67% but is secretly one message away from
// compaction.
//
// Universal — any Claude Code install respects the same buffer, so the
// formula works without requiring gsd-statusline / any third-party
// statusline to be installed. AUTO_COMPACT_BUFFER_PCT / normalizeRawUsage
// declared once at the top of this file so the fallback path below and
// this primary path both use the same formula.
const remaining = payload.context_window?.remaining_percentage;
let pct;
let source;
// GLM-PROXY-FALLBACK: some upstream proxies fronting non-Claude models (e.g.
// GLM via the claude CLI) fill `context_window.remaining_percentage` with a
// constant 100 — the proxy doesn't track context, so it reports "empty"
// forever and the marker reads 🧠0% no matter how full the session is.
// Detect that: if remaining is pinned at 100 AND the transcript shows a
// broken-proxy usage (output>0 but input/cache all 0 — the same symptom
// context-tracker.ts checks), throw away the payload value and fall through
// to the transcript estimate. Pure-Claude sessions never hit this: their
// usage always has non-zero input or cache_read once a turn has run, so
// broken-proxy detection fails and we keep using Claude's authoritative
// remaining_percentage. Delete this branch when upstream reports real
// numbers — broken-proxy detection then never succeeds.
const brokenPayload = remaining === 100 && payload.transcript_path
  && computePercentBrokenCheck(payload.transcript_path);
if (typeof remaining === 'number' && Number.isFinite(remaining) && !brokenPayload) {
  // remaining is already 0-100 of the RAW window — converting to
  // rawUsed then normalising mirrors the fallback path exactly.
  const rawUsed = 100 - remaining;
  pct = normalizeRawUsage(rawUsed);
  source = 'payload';
} else {
  // Fallback: older Claude Code payloads without context_window, OR the
  // broken-proxy case above. Uses per-message usage summation from the
  // transcript (GLM-PROXY-FALLBACK estimate when usage is broken) — misses
  // prompt overhead so undercounts by ~15%, but at least gives a signal.
  pct = payload.transcript_path ? computePercent(payload.transcript_path) : null;
  source = brokenPayload ? 'transcript-proxy-fallback' : 'transcript';
}
// Marker goes FIRST, not last. Claude CLI truncates the statusline to
// terminal width and when a user has a long upstream statusline (e.g.
// gsd-statusline's full model+cwd+progress-bar line) plus our marker,
// the tail gets cut with `...` and the marker is lost — pty-server
// never sees the value and silently falls back to the jsonl sampler,
// which can't detect 1M windows reliably and stomps the sidebar with
// the wrong %. Prepending keeps the marker safe at any terminal width.
// The small price: users see `⟨CONTEXT:NN%⟩ ` at the start of their
// statusline rather than their custom content first. The marker is
// the load-bearing byte sequence here, everything else is decoration.
const marker = pct !== null ? `🧠${pct}% ` : '';

// Sidecar — write transcript_path keyed by CREW_DECK_SESSION_ID so
// pty-server can bind `rec.claudeTranscriptPath` by direct file read
// instead of scanning birthtimes / mtimes inside ~/.claude/projects/.
// One file per terminal, overwritten every statusline call so the
// `ts` stays fresh. pty-server treats anything older than 5min as
// stale (covers dead sessions). Best-effort — IO failures
// don't block statusline rendering.
try {
  const crewSid = process.env.CREW_DECK_SESSION_ID || '';
  const tp = payload.transcript_path;
  if (crewSid && typeof tp === 'string' && tp) {
    const sessionsDir = '/tmp/crew-deck/sessions';
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.writeFileSync(
      `${sessionsDir}/${crewSid}.json`,
      JSON.stringify({ transcript_path: tp, ts: Date.now(), contextPercent: pct }) + '\n',
    );
  }
} catch { /* best-effort, never block render */ }

// Debug log — every invocation records what the hook saw so we can
// diagnose sidebar vs CLI mismatches without guessing. Tail with:
//   tail -f /tmp/crew-deck/crew-statusline.log
try {
  const logDir = '/tmp/crew-deck';
  try { fs.mkdirSync(logDir, { recursive: true }); } catch {}
  const line = JSON.stringify({
    t: new Date().toISOString(),
    sid: (payload.session_id || '').slice(0, 8),
    cwd: payload.workspace?.current_dir || '',
    has_context_window: !!payload.context_window,
    remaining_raw: remaining,
    used_normalised: pct,
    source,
    transcript_path: payload.transcript_path || null,
  }) + '\n';
  fs.appendFileSync(`${logDir}/crew-statusline.log`, line);
} catch { /* logging is best-effort */ }

process.stdout.write(marker + userLine);
