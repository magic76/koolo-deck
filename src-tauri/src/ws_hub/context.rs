// P3 — context-tracker. Two layers:
//   Layer 1 (hot path): scan PTY output for `🧠 NN%` / `⟨CONTEXT:NN%⟩` /
//     `⟨CREW:NN%⟩` statusline markers. Hooked into spawn_pump (session.rs).
//   Layer 2 (fallback, 10s poll): for terminals without a crew statusline,
//     read the Claude transcript JSONL tail and compute context % from
//     the last `message.usage` block.
//
// `has_crew_statusline` is set permanently on the first Layer 1 hit; Layer 2
// then skips that terminal forever. No regex dep — the pattern search is
// hand-rolled with str::find + manual digit parsing.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use std::time::{Duration, Instant};

use rusqlite::{params, Connection};
use serde_json::json;

use crate::ws_hub::session::{SessionStore, TerminalRecord};

/// Claude default context window (tokens). Used by Layer 2 to convert the
/// raw token sum into a percentage.
const CLAUDE_CONTEXT_WINDOW: u64 = 200_000;
const DEFAULT_CONTEXT_WINDOW: u64 = 200_000;
const CODEX_SESSIONS_DIR: &[&str] = &[".codex", "sessions"];
const OPENCODE_DB_PATH: &[&str] = &[".local", "share", "opencode", "opencode.db"];

struct ContextSnapshot {
    percent: u8,
    size_bytes: u64,
}

struct OpenCodeBinding {
    session_id: String,
    snapshot: Option<ContextSnapshot>,
}

struct CodexCandidate {
    path: PathBuf,
    mtime: std::time::SystemTime,
    cwd_matches: bool,
}

/// Strip ANSI escape sequences from `input`. Handles CSI (`ESC [` … final)
/// and OSC (`ESC ]` … `BEL` / `ST`) sequences. Hand-rolled byte scan — no
/// regex dep.
pub fn strip_ansi(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] != 0x1b {
            out.push(bytes[i]);
            i += 1;
            continue;
        }
        // ESC — need at least one more byte to classify.
        if i + 1 >= bytes.len() {
            out.push(bytes[i]);
            i += 1;
            continue;
        }
        match bytes[i + 1] {
            b'[' => {
                // CSI: ESC [ (0x20-0x3F)* (0x40-0x7E)
                i += 2;
                while i < bytes.len() && (0x20..=0x3f).contains(&bytes[i]) {
                    i += 1;
                }
                if i < bytes.len() && (0x40..=0x7e).contains(&bytes[i]) {
                    i += 1;
                }
            }
            b']' => {
                // OSC: ESC ] … BEL (0x07) or ST (ESC \)
                i += 2;
                while i < bytes.len() {
                    if bytes[i] == 0x07 {
                        i += 1;
                        break;
                    }
                    if bytes[i] == 0x1b && i + 1 < bytes.len() && bytes[i + 1] == b'\\' {
                        i += 2;
                        break;
                    }
                    i += 1;
                }
            }
            _ => {
                // Other escape (e.g. ESC c reset): skip ESC + one byte.
                i += 2;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Scan a PTY output chunk for context-percentage markers.
///
/// Appends `chunk` to `carry`, strips ANSI, then searches for the last
/// occurrence of any of:
///   - `🧠` + optional spaces + digits + `%`
///   - `⟨CONTEXT:` + digits + `%`
///   - `⟨CREW:` + digits + `%`
///
/// On a hit, sets `*percent` to the last matched number (clamped 0..=100)
/// and returns `true`. `carry` is trimmed to its last 64 chars after the
/// scan so patterns spanning chunk boundaries still match.
pub fn scan_chunk_for_context(chunk: &str, carry: &mut String, percent: &mut u8) -> bool {
    carry.push_str(chunk);

    let stripped = strip_ansi(carry);
    let s = stripped.as_str();

    let mut found = false;
    let mut last_percent = *percent;

    // Pattern 1: 🧠 + optional spaces + digits + %
    let brain = '🧠';
    let brain_len = brain.len_utf8();
    let mut search_from = 0;
    while let Some(rel) = s[search_from..].find(brain) {
        let abs = search_from + rel;
        let after = &s[abs + brain_len..];
        let mut p = after;
        while let Some(rest) = p.strip_prefix(char::is_whitespace) {
            p = rest;
        }
        let bytes = p.as_bytes();
        let mut num = 0u32;
        let mut nlen = 0;
        while nlen < bytes.len() && bytes[nlen].is_ascii_digit() {
            num = num.saturating_mul(10) + (bytes[nlen] - b'0') as u32;
            nlen += 1;
        }
        if nlen > 0 && nlen < bytes.len() && bytes[nlen] == b'%' && num <= 100 {
            last_percent = num as u8;
            found = true;
            search_from = abs + brain_len + nlen + 1;
        } else {
            search_from = abs + brain_len;
        }
    }

    // Pattern 2 & 3: ⟨CONTEXT:NN%⟩ / ⟨CREW:NN%⟩
    for prefix in ["⟨CONTEXT:", "⟨CREW:"] {
        let plen = prefix.len();
        let mut search_from = 0;
        while let Some(rel) = s[search_from..].find(prefix) {
            let abs = search_from + rel;
            let after = &s[abs + plen..];
            let bytes = after.as_bytes();
            let mut num = 0u32;
            let mut nlen = 0;
            while nlen < bytes.len() && bytes[nlen].is_ascii_digit() {
                num = num.saturating_mul(10) + (bytes[nlen] - b'0') as u32;
                nlen += 1;
            }
            if nlen > 0 && nlen < bytes.len() && bytes[nlen] == b'%' && num <= 100 {
                last_percent = num as u8;
                found = true;
                search_from = abs + plen + nlen + 1;
            } else {
                search_from = abs + plen;
            }
        }
    }

    if found {
        *percent = last_percent;
    }

    // Trim carry to last 64 chars (char boundary) for the next call.
    let char_count = carry.chars().count();
    if char_count > 64 {
        let skip = char_count - 64;
        let start_byte = carry
            .char_indices()
            .nth(skip)
            .map(|(i, _)| i)
            .unwrap_or(carry.len());
        *carry = carry[start_byte..].to_string();
    }

    found
}

/// Broadcast an `agent_update` with the context percentage. Called from
/// both Layer 1 (hot path) and Layer 2 (poller).
async fn send_context_update(store: &SessionStore, session_id: &str, role: &str, percent: u8) {
    crate::ws_hub::emit_to_renderers(
        store,
        "agent_update",
        json!({
            "role": role,
            "sessionId": session_id,
            "contextPercent": percent,
        }),
    )
    .await;
}

async fn send_token_count_update(
    store: &SessionStore,
    session_id: &str,
    role: &str,
    snapshot: &ContextSnapshot,
) {
    crate::ws_hub::emit_to_renderers(
        store,
        "agent_update",
        json!({
            "role": role,
            "sessionId": session_id,
            "contextPercent": snapshot.percent,
            "transcriptSizeBytes": snapshot.size_bytes,
        }),
    )
    .await;
}

/// Layer 2: read the Claude transcript JSONL tail and compute context %
/// from the last `message.usage` block. Returns `None` on any failure —
/// this is a best-effort fallback.
///
async fn poll_transcript(rec: &Arc<TerminalRecord>, store: &SessionStore) -> Option<u8> {
    let pid = rec.pty.pid?;

    let transcript_path = {
        let cached = rec.claude_transcript_path.lock().await;
        cached.clone()
    };
    let transcript_path = if let Some(p) = transcript_path {
        p
    } else {
        let discovered = discover_transcript_path(pid).await?;
        {
            let mut cached = rec.claude_transcript_path.lock().await;
            *cached = Some(discovered.clone());
        }
        if let Some(stem) = std::path::Path::new(&discovered)
            .file_stem()
            .and_then(|s| s.to_str())
        {
            let role = rec.role.lock().await.clone();
            crate::ws_hub::emit_to_renderers(
                store,
                "agent_update",
                json!({
                    "role": role,
                    "sessionId": &rec.session_id,
                    "claudeSessionId": stem,
                }),
            )
            .await;
        }
        discovered
    };

    // Read the tail 128 KB of the transcript.
    let meta = tokio::fs::metadata(&transcript_path).await.ok()?;
    let file_size = meta.len();
    let start = file_size.saturating_sub(128 * 1024);

    use tokio::io::{AsyncReadExt, AsyncSeekExt};
    let mut file = tokio::fs::File::open(&transcript_path).await.ok()?;
    file.seek(std::io::SeekFrom::Start(start)).await.ok()?;
    let mut buf = Vec::new();
    file.read_to_end(&mut buf).await.ok()?;
    let content = String::from_utf8_lossy(&buf);

    // Parse JSON lines backwards; find the last line with `message.usage`.
    for line in content.lines().rev() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let v = match serde_json::from_str::<serde_json::Value>(line) {
            Ok(v) => v,
            Err(_) => continue,
        };
        let usage = match v.get("message").and_then(|m| m.get("usage")) {
            Some(u) => u,
            None => continue,
        };
        // Read the model name so we can use the correct context window.
        // GLM-5.2 has a 1M window; using the old hardcoded 200k made the
        // sidebar context bar read 5x too high for GLM sessions. Falls back
        // to CLAUDE_CONTEXT_WINDOW if the model is missing or unknown.
        let model = v
            .get("message")
            .and_then(|m| m.get("model"))
            .and_then(|m| m.as_str())
            .unwrap_or("");
        let window = if model.is_empty() {
            CLAUDE_CONTEXT_WINDOW
        } else {
            model_context_window(model)
        };
        let input = usage
            .get("input_tokens")
            .and_then(|x| x.as_u64())
            .unwrap_or(0);
        let cache_creation = usage
            .get("cache_creation_input_tokens")
            .and_then(|x| x.as_u64())
            .unwrap_or(0);
        let cache_read = usage
            .get("cache_read_input_tokens")
            .and_then(|x| x.as_u64())
            .unwrap_or(0);
        let output = usage
            .get("output_tokens")
            .and_then(|x| x.as_u64())
            .unwrap_or(0);
        let total = input + cache_creation + cache_read + output;
        if total == 0 {
            continue;
        }
        let percent = usage_percent(total, window);
        return Some(percent);
    }
    None
}

async fn poll_codex_context(rec: &Arc<TerminalRecord>) -> Option<ContextSnapshot> {
    let pid = rec.pty.pid;
    let cwd = rec.cwd.lock().await.clone();

    if let Some(pid) = pid {
        if let Some(path) = discover_codex_rollout_path(pid).await {
            bind_codex_session_id(rec, &path).await;
            if let Some(snapshot) = sample_codex_rollout(&path).await {
                return Some(snapshot);
            }
        }
    }

    let path = find_codex_rollout_for_cwd(&cwd).await?;
    bind_codex_session_id(rec, &path).await;
    sample_codex_rollout(&path).await
}

async fn bind_codex_session_id(rec: &Arc<TerminalRecord>, path: &Path) {
    let Some(session_id) = codex_session_id_from_rollout_path(path) else {
        return;
    };
    let mut current = rec.codex_session_id.lock().await;
    if current.as_deref() != Some(session_id.as_str()) {
        *current = Some(session_id);
    }
}

fn codex_session_id_from_rollout_path(path: &Path) -> Option<String> {
    let name = path.file_name()?.to_str()?;
    let stem = name.strip_prefix("rollout-")?.strip_suffix(".jsonl")?;
    let session_id = if stem.len() >= 36 {
        &stem[stem.len() - 36..]
    } else {
        stem
    };
    if is_uuid_like_session_id(session_id) {
        Some(session_id.to_string())
    } else {
        None
    }
}

fn is_uuid_like_session_id(value: &str) -> bool {
    value.len() == 36
        && value.chars().enumerate().all(|(index, ch)| match index {
            8 | 13 | 18 | 23 => ch == '-',
            _ => ch.is_ascii_hexdigit(),
        })
}

async fn discover_codex_rollout_path(pid: u32) -> Option<PathBuf> {
    let output = tokio::process::Command::new("lsof")
        .arg("-p")
        .arg(pid.to_string())
        .output()
        .await
        .ok()?;
    if !output.status.success() {
        return None;
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let mut best: Option<(PathBuf, std::time::SystemTime)> = None;
    for line in stdout.lines() {
        let fields: Vec<&str> = line.split_whitespace().collect();
        if fields.len() < 9 || fields[4] != "reg" {
            continue;
        }
        let name = fields[fields.len() - 1];
        if !is_codex_rollout_path(name) {
            continue;
        }
        let mtime = match std::fs::metadata(name).and_then(|m| m.modified()) {
            Ok(t) => t,
            Err(_) => continue,
        };
        if best.as_ref().map_or(true, |(_, t)| mtime > *t) {
            best = Some((PathBuf::from(name), mtime));
        }
    }
    best.map(|(p, _)| p)
}

fn is_codex_rollout_path(path: &str) -> bool {
    path.contains("/.codex/sessions/")
        && path.ends_with(".jsonl")
        && Path::new(path)
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| name.starts_with("rollout-"))
}

async fn find_codex_rollout_for_cwd(cwd: &str) -> Option<PathBuf> {
    let cwd = cwd.to_string();
    tokio::task::spawn_blocking(move || find_codex_rollout_for_cwd_blocking(&cwd))
        .await
        .ok()
        .flatten()
}

fn find_codex_rollout_for_cwd_blocking(cwd: &str) -> Option<PathBuf> {
    let sessions_root = home_join(CODEX_SESSIONS_DIR)?;
    if !sessions_root.exists() {
        return None;
    }

    let mut best: Option<CodexCandidate> = None;
    for year in std::fs::read_dir(sessions_root).ok()?.flatten() {
        if !year.file_type().ok().is_some_and(|kind| kind.is_dir()) {
            continue;
        }
        let Ok(months) = std::fs::read_dir(year.path()) else {
            continue;
        };
        for month in months.flatten() {
            if !month.file_type().ok().is_some_and(|kind| kind.is_dir()) {
                continue;
            }
            let Ok(days) = std::fs::read_dir(month.path()) else {
                continue;
            };
            for day in days.flatten() {
                if !day.file_type().ok().is_some_and(|kind| kind.is_dir()) {
                    continue;
                }
                scan_codex_day_dir(&day.path(), cwd, &mut best);
            }
        }
    }
    best.map(|candidate| candidate.path)
}

fn scan_codex_day_dir(dir: &Path, cwd: &str, best: &mut Option<CodexCandidate>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if !name.starts_with("rollout-") || !name.ends_with(".jsonl") {
            continue;
        }
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        let Ok(mtime) = meta.modified() else {
            continue;
        };
        let cwd_matches =
            read_codex_session_cwd(&path).is_some_and(|session_cwd| session_cwd == cwd);
        if !should_replace_codex_candidate(best.as_ref(), cwd_matches, mtime) {
            continue;
        }
        *best = Some(CodexCandidate {
            path,
            mtime,
            cwd_matches,
        });
    }
}

fn should_replace_codex_candidate(
    current: Option<&CodexCandidate>,
    cwd_matches: bool,
    mtime: std::time::SystemTime,
) -> bool {
    let Some(current) = current else {
        return true;
    };
    if cwd_matches != current.cwd_matches {
        return cwd_matches;
    }
    mtime > current.mtime
}

fn read_codex_session_cwd(path: &Path) -> Option<String> {
    let first_line = std::fs::read_to_string(path)
        .ok()?
        .lines()
        .next()?
        .to_string();
    let value = serde_json::from_str::<serde_json::Value>(&first_line).ok()?;
    if value.get("type").and_then(|v| v.as_str()) != Some("session_meta") {
        return None;
    }
    value
        .get("payload")
        .and_then(|p| p.get("cwd"))
        .and_then(|v| v.as_str())
        .map(str::to_string)
}

async fn sample_codex_rollout(path: &Path) -> Option<ContextSnapshot> {
    let meta = tokio::fs::metadata(path).await.ok()?;
    if !meta.is_file() {
        return None;
    }
    let size_bytes = meta.len();
    for max_bytes in [128 * 1024, 512 * 1024, 2 * 1024 * 1024, 8 * 1024 * 1024] {
        let tail = read_tail(path, max_bytes).await?;
        if let Some(snapshot) = parse_last_codex_token_count(&tail, size_bytes) {
            return Some(snapshot);
        }
        if size_bytes <= max_bytes {
            return None;
        }
    }
    None
}

async fn read_tail(path: &Path, max_bytes: u64) -> Option<String> {
    let meta = tokio::fs::metadata(path).await.ok()?;
    let file_size = meta.len();
    let start = file_size.saturating_sub(max_bytes);

    use tokio::io::{AsyncReadExt, AsyncSeekExt};
    let mut file = tokio::fs::File::open(path).await.ok()?;
    file.seek(std::io::SeekFrom::Start(start)).await.ok()?;
    let mut buf = Vec::new();
    file.read_to_end(&mut buf).await.ok()?;
    Some(String::from_utf8_lossy(&buf).into_owned())
}

fn parse_last_codex_token_count(text: &str, size_bytes: u64) -> Option<ContextSnapshot> {
    for line in text.lines().rev() {
        let line = line.trim();
        if line.is_empty() || !line.starts_with('{') {
            continue;
        }
        let value = match serde_json::from_str::<serde_json::Value>(line) {
            Ok(value) => value,
            Err(_) => continue,
        };
        if value.get("type").and_then(|v| v.as_str()) != Some("event_msg") {
            continue;
        }
        let payload = match value.get("payload") {
            Some(payload) => payload,
            None => continue,
        };
        if payload.get("type").and_then(|v| v.as_str()) != Some("token_count") {
            continue;
        }
        let info = payload.get("info")?;
        let total_tokens = info
            .get("last_token_usage")
            .and_then(|u| u.get("total_tokens"))
            .and_then(|v| v.as_u64())
            .or_else(|| {
                info.get("total_token_usage")
                    .and_then(|u| u.get("total_tokens"))
                    .and_then(|v| v.as_u64())
            })?;
        let model_window = info.get("model_context_window").and_then(|v| v.as_u64())?;
        if model_window == 0 {
            continue;
        }
        return Some(ContextSnapshot {
            percent: usage_percent(total_tokens, model_window),
            size_bytes,
        });
    }
    None
}

async fn poll_opencode_context(
    rec: &Arc<TerminalRecord>,
    exclude: Vec<String>,
    store: &SessionStore,
) -> Option<ContextSnapshot> {
    let cwd = rec.cwd.lock().await.clone();
    let binding =
        tokio::task::spawn_blocking(move || sample_opencode_context_blocking(&cwd, &exclude))
            .await
            .ok()
            .flatten()?;
    let changed = {
        let mut current = rec.open_code_session_id.lock().await;
        let prev = current.clone();
        if prev.as_deref() != Some(binding.session_id.as_str()) {
            *current = Some(binding.session_id.clone());
        }
        prev.as_deref() != Some(binding.session_id.as_str())
    };
    if changed {
        let role = rec.role.lock().await.clone();
        crate::ws_hub::emit_to_renderers(
            store,
            "agent_update",
            json!({
                "role": role,
                "sessionId": &rec.session_id,
                "openCodeSessionId": binding.session_id,
            }),
        )
        .await;
    }
    binding.snapshot
}

fn opencode_rebind_throttle() -> &'static StdMutex<HashMap<String, Instant>> {
    static THROTTLE: OnceLock<StdMutex<HashMap<String, Instant>>> = OnceLock::new();
    THROTTLE.get_or_init(|| StdMutex::new(HashMap::new()))
}

fn should_try_opencode_rebind(role: &str) -> bool {
    const REBIND_THROTTLE: Duration = Duration::from_secs(2);
    let Ok(mut throttle) = opencode_rebind_throttle().lock() else {
        return false;
    };
    let now = Instant::now();
    if throttle
        .get(role)
        .map(|last| now.duration_since(*last) < REBIND_THROTTLE)
        .unwrap_or(false)
    {
        return false;
    }
    throttle.insert(role.to_string(), now);
    true
}

pub async fn try_rebind_opencode_session(rec: &Arc<TerminalRecord>, store: &SessionStore) {
    let start_command = rec.start_command.lock().await.to_ascii_lowercase();
    if !start_command.contains("opencode") {
        return;
    }

    let role = rec.role.lock().await.clone();
    let throttle_key = if role.is_empty() {
        rec.session_id.clone()
    } else {
        role.clone()
    };
    if !should_try_opencode_rebind(&throttle_key) {
        return;
    }

    let cwd = rec.cwd.lock().await.clone();
    let exclude = collect_opencode_excludes(store, &rec.session_id).await;
    let binding =
        tokio::task::spawn_blocking(move || sample_opencode_context_blocking(&cwd, &exclude))
            .await
            .ok()
            .flatten();
    let Some(binding) = binding else { return };

    let changed = {
        let mut current = rec.open_code_session_id.lock().await;
        if current.as_deref() == Some(binding.session_id.as_str()) {
            false
        } else {
            *current = Some(binding.session_id.clone());
            true
        }
    };
    if changed {
        crate::ws_hub::emit_to_renderers(
            store,
            "agent_update",
            json!({
                "role": role,
                "sessionId": &rec.session_id,
                "openCodeSessionId": binding.session_id,
            }),
        )
        .await;
    }
}

fn sample_opencode_context_blocking(cwd: &str, exclude: &[String]) -> Option<OpenCodeBinding> {
    let db_path = home_join(OPENCODE_DB_PATH)?;
    if !db_path.exists() {
        return None;
    }

    let conn = Connection::open(db_path).ok()?;
    let session_id: String = if exclude.is_empty() {
        conn.query_row(
            "SELECT id FROM session WHERE directory = ?1 ORDER BY time_updated DESC LIMIT 1",
            params![cwd],
            |row| row.get(0),
        )
        .ok()?
    } else {
        let placeholders = (0..exclude.len())
            .map(|_| "?")
            .collect::<Vec<_>>()
            .join(",");
        let sql = format!(
            "SELECT id FROM session WHERE directory = ?1 AND id NOT IN ({}) ORDER BY time_updated DESC LIMIT 1",
            placeholders
        );
        let mut params_vec: Vec<Box<dyn rusqlite::ToSql>> = Vec::with_capacity(1 + exclude.len());
        params_vec.push(Box::new(cwd.to_string()));
        for e in exclude {
            params_vec.push(Box::new(e.clone()));
        }
        let params_ref: Vec<&dyn rusqlite::ToSql> = params_vec.iter().map(|b| b.as_ref()).collect();
        conn.query_row(&sql, params_ref.as_slice(), |row| row.get(0))
            .ok()?
    };

    let mut stmt = conn
        .prepare(
            "SELECT data FROM message WHERE session_id = ?1 AND data LIKE '%\"role\":\"assistant\"%' ORDER BY time_created DESC LIMIT 20",
        )
        .ok()?;
    let rows = stmt
        .query_map(params![session_id.as_str()], |row| row.get::<_, String>(0))
        .ok()?;

    let mut snapshot = None;
    for row in rows {
        let data = match row {
            Ok(data) => data,
            Err(_) => continue,
        };
        let Some((total_tokens, model_id)) = parse_opencode_message_tokens(&data) else {
            continue;
        };
        let model_window = model_context_window(&model_id);
        snapshot = Some(ContextSnapshot {
            percent: usage_percent(total_tokens, model_window),
            size_bytes: 0,
        });
        break;
    }
    Some(OpenCodeBinding {
        session_id,
        snapshot,
    })
}

fn parse_opencode_message_tokens(data: &str) -> Option<(u64, String)> {
    let value = serde_json::from_str::<serde_json::Value>(data).ok()?;
    if value.get("role").and_then(|v| v.as_str()) != Some("assistant") {
        return None;
    }
    let tokens = value.get("tokens")?;
    let input = tokens.get("input").and_then(|v| v.as_u64()).unwrap_or(0);
    let output = tokens.get("output").and_then(|v| v.as_u64()).unwrap_or(0);
    let reasoning = tokens
        .get("reasoning")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let cache_read = tokens
        .get("cache")
        .and_then(|c| c.get("read"))
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let cache_write = tokens
        .get("cache")
        .and_then(|c| c.get("write"))
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    let summed = input + output + reasoning + cache_read + cache_write;
    let total = if summed > 0 {
        summed
    } else {
        tokens.get("total").and_then(|v| v.as_u64())?
    };
    if total == 0 {
        return None;
    }
    let model_id = value
        .get("modelID")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    Some((total, model_id))
}

fn model_context_window(model_id: &str) -> u64 {
    const WINDOWS: [(&str, u64); 6] = [
        ("GLM-5.2", 1_000_000),
        ("GLM-4.7", 131_072),
        ("glm-4.7-flash", 131_072),
        ("claude-sonnet-4-6", 200_000),
        ("claude-opus-4-6", 200_000),
        ("gpt-5.5", 272_000),
    ];
    if let Some((_, window)) = WINDOWS.iter().find(|(name, _)| *name == model_id) {
        return *window;
    }
    let lower = model_id.to_ascii_lowercase();
    WINDOWS
        .iter()
        .find(|(name, _)| lower.contains(&name.to_ascii_lowercase()))
        .map(|(_, window)| *window)
        .unwrap_or(DEFAULT_CONTEXT_WINDOW)
}

fn usage_percent(total_tokens: u64, model_window: u64) -> u8 {
    if model_window == 0 {
        return 0;
    }
    let rounded = ((total_tokens.saturating_mul(100)) + (model_window / 2)) / model_window;
    rounded.min(100) as u8
}

fn home_join(parts: &[&str]) -> Option<PathBuf> {
    let mut path = dirs::home_dir()?;
    for part in parts {
        path.push(part);
    }
    Some(path)
}

/// Collect open_code_session_id values claimed by other live terminals, so
/// the OpenCode poller can pick a session not owned by another role. Two
/// opencode roles sharing the same cwd would otherwise both bind to the
/// newest session row (a subagent task spawn creates a fresh row in the
/// same cwd, hijacking the binding). Mirrors TS opencodeExcludeIds.
async fn collect_opencode_excludes(store: &SessionStore, skip_session: &str) -> Vec<String> {
    let live = store.live.lock().await;
    let mut out = Vec::new();
    for (sid, rec) in live.iter() {
        if sid == skip_session {
            continue;
        }
        if let Some(id) = rec.open_code_session_id.lock().await.clone() {
            out.push(id);
        }
    }
    out
}

/// Sidecar binding — port of the old TS pty-server `readSidecarBinding`.
/// `crew-statusline.cjs` (Claude statusline hook) writes
/// `/tmp/koolo-deck/sessions/<CREW_DECK_SESSION_ID>.json` on every statusline
/// render with `{ transcript_path, ts, contextPercent }`. Reading this is
/// the authoritative way to bind a terminal's Claude transcript path:
/// keyed by PTY session id (one file per terminal), no lsof, no directory
/// scan, no mtime guessing. The TS→Rust migration dropped this and replaced
/// it with `discover_transcript_path` (lsof), which fails on Claude 2.1.x
/// (claude no longer keeps the transcript fd open) — restoring the sidecar
/// path fixes resume for every statusline-emitting role (crew-dev et al).
///
/// `stale_ms` (default 5min) filters dead sessions that left a sidecar behind.
pub fn read_sidecar_binding(crew_session_id: &str, stale_ms: u64) -> Option<SidecarBinding> {
    if crew_session_id.is_empty() {
        return None;
    }
    let filename = format!("{crew_session_id}.json");
    let primary = std::path::Path::new("/tmp/koolo-deck/sessions").join(&filename);
    let legacy = std::path::Path::new("/tmp/crew-deck/sessions").join(&filename);
    let raw = std::fs::read_to_string(&primary)
        .or_else(|_| std::fs::read_to_string(&legacy))
        .ok()?;
    let obj: serde_json::Value = serde_json::from_str(&raw).ok()?;
    let transcript_path = obj.get("transcript_path").and_then(|v| v.as_str())?.to_string();
    if transcript_path.is_empty() {
        return None;
    }
    let ts = obj.get("ts").and_then(|v| v.as_u64()).unwrap_or(0);
    let context_percent = obj.get("contextPercent").and_then(|v| v.as_i64());
    // Stale filter (5min default) — matches the TS poller's STALE_SIDECAR_MS.
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    if ts > 0 && now > ts && now - ts > stale_ms {
        return None;
    }
    Some(SidecarBinding {
        transcript_path,
        ts,
        context_percent,
    })
}

pub struct SidecarBinding {
    pub transcript_path: String,
    pub ts: u64,
    pub context_percent: Option<i64>,
}

/// Run `lsof -p <pid>` and return the most recently modified `.jsonl`/// file path from the output. Returns `None` on any failure.
pub async fn discover_transcript_path(pid: u32) -> Option<String> {
    let output = tokio::process::Command::new("lsof")
        .arg("-p")
        .arg(pid.to_string())
        .output()
        .await
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    let mut best: Option<(String, std::time::SystemTime)> = None;
    for line in stdout.lines() {
        let fields: Vec<&str> = line.split_whitespace().collect();
        // lsof columns: COMMAND PID USER FD TYPE DEVICE SIZE/OFF NODE NAME
        // NAME is the last field; TYPE is field index 4.
        if fields.len() < 9 || fields[4] != "reg" {
            continue;
        }
        let name = fields[fields.len() - 1];
        if !name.ends_with(".jsonl") {
            continue;
        }
        let mtime = match std::fs::metadata(name).and_then(|m| m.modified()) {
            Ok(t) => t,
            Err(_) => continue,
        };
        if best.as_ref().map_or(true, |(_, t)| mtime > *t) {
            best = Some((name.to_string(), mtime));
        }
    }
    best.map(|(p, _)| p)
}

/// Layer 2 poller: every 30 s, iterate all live terminals and run
/// `poll_transcript` for those without a crew statusline. On a new
/// percentage, update `context_percent` and broadcast `agent_update`.
pub async fn start_context_poller(store: Arc<SessionStore>) {
    loop {
        tokio::time::sleep(Duration::from_secs(30)).await;

        let records: Vec<Arc<TerminalRecord>> = {
            let live = store.live.lock().await;
            live.values().cloned().collect()
        };

        for rec in records {
            // Bind + refresh the Claude transcript path via the statusline
            // sidecar for EVERY terminal, regardless of has_crew_statusline.
            // The sidecar is written by crew-statusline.cjs keyed by PTY
            // session id and is the authoritative source of the active
            // transcript — including when the user /resume's into a
            // different Claude session mid-flight (the sidecar then points
            // at the new transcript). Layer 1 (session.rs) only binds on
            // first hit; this poller keeps roleClaudeSessions in sync when
            // the path changes. Mirrors the TS poller (server.ts:1996)
            // which read sidecars for all recs without skipping.
            if let Some(bind) = read_sidecar_binding(&rec.session_id, 5 * 60_000) {
                let new_path = bind.transcript_path;
                let cur = rec.claude_transcript_path.lock().await.clone();
                // Update if never bound, or if the sidecar now points at a
                // different transcript (user /resume'd into another session).
                let changed = match &cur {
                    None => true,
                    Some(p) => p != &new_path,
                };
                if changed {
                    *rec.claude_transcript_path.lock().await = Some(new_path.clone());
                    // Invalidate the cached percent — a new transcript has a
                    // different context usage; Layer 1 will repopulate on the
                    // next statusline marker, or Layer 2 recomputes below.
                    {
                        let mut ctx = rec.context_percent.lock().await;
                        *ctx = 0;
                    }
                    let stem = std::path::Path::new(&new_path)
                        .file_stem()
                        .and_then(|s| s.to_str())
                        .map(|s| s.to_string());
                    let role = rec.role.lock().await.clone();
                    let mut msg = json!({
                        "role": role,
                        "sessionId": &rec.session_id,
                        "claudeTranscriptPath": new_path,
                    });
                    if let Some(stem) = stem {
                        msg["claudeSessionId"] = json!(stem);
                    }
                    crate::ws_hub::emit_to_renderers(&store, "agent_update", msg).await;
                }
            }

            // Skip percent computation for terminals that already have a
            // crew statusline (Layer 1 owns their % via markers). Sidecar
            // binding above still ran for them.
            let skip = *rec.has_crew_statusline.lock().await;
            if skip {
                continue;
            }

            let mut token_snapshot = None;
            let new_percent = if let Some(p) = poll_transcript(&rec, &store).await {
                p
            } else if let Some(snapshot) = poll_codex_context(&rec).await {
                let percent = snapshot.percent;
                token_snapshot = Some(snapshot);
                percent
            } else if let Some(snapshot) = {
                let exclude = collect_opencode_excludes(&store, &rec.session_id).await;
                poll_opencode_context(&rec, exclude, &store).await
            } {
                let percent = snapshot.percent;
                token_snapshot = Some(snapshot);
                percent
            } else {
                continue;
            };

            // Only broadcast if the percentage actually changed.
            let changed = {
                let mut ctx = rec.context_percent.lock().await;
                if *ctx != new_percent {
                    *ctx = new_percent;
                    true
                } else {
                    false
                }
            };
            if changed {
                let role = rec.role.lock().await.clone();
                send_context_update(&store, &rec.session_id, &role, new_percent).await;
            }
            if let Some(snapshot) = token_snapshot {
                let role = rec.role.lock().await.clone();
                send_token_count_update(&store, &rec.session_id, &role, &snapshot).await;
            }
        }
    }
}
