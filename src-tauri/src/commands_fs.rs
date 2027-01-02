// allow: SIZE_OK — migration requires these Electron IPC ports in one file for lib.rs wiring.
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::Manager;
use base64::Engine as _;

const MSGLOG_DEFAULT_LIMIT: usize = 500;
const MSGLOG_MAX_LIMIT: usize = 2000;
const MSGLOG_MAX_TOTAL_BYTES: u64 = 10 * 1024 * 1024;
const PREVIEW_LEN: usize = 160;
const CHILD_PATH: &str = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";

#[derive(Deserialize)]
pub struct MemoryScanArgs {
    #[serde(default)]
    cwds: Vec<String>,
}

#[derive(Serialize)]
struct MemoryEntry {
    cwd: String,
    role: String,
    path: String,
    size: u64,
    mtime: f64,
    scope: String,
}

#[derive(Deserialize)]
pub struct PathArg {
    path: String,
}

#[derive(Deserialize)]
pub struct MemoryWriteArgs {
    path: String,
    content: String,
}

#[derive(Deserialize)]
pub struct MsglogLoadArgs {
    limit: Option<usize>,
}

#[derive(Deserialize)]
pub struct ClaudeSessionTailArgs {
    #[serde(rename = "sessionId")]
    session_id: String,
    count: Option<usize>,
}

#[derive(Deserialize)]
pub struct WorkflowIdArg {
    id: String,
}

#[derive(Deserialize)]
pub struct WorkflowWriteArgs {
    id: String,
    content: Value,
}

#[derive(Serialize)]
pub struct Workflow {
    id: String,
    path: String,
    name: String,
    slots: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DefaultWorkflow {
    id: String,
    name: String,
    already_exists: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoleNameArg {
    role_name: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteRoleConfigArgs {
    role_name: String,
    #[serde(default)]
    server_names: Vec<String>,
}

#[derive(Deserialize, Clone)]
pub struct McpServerMutationArgs {
    name: String,
    #[serde(default)]
    targets: Vec<String>,
    config: Option<Value>,
    enabled: Option<bool>,
}

#[derive(Serialize)]
pub struct InstalledEntry {
    name: String,
    config: Value,
    enabled: bool,
    targets: Vec<String>,
}

#[derive(Deserialize)]
pub struct ConversationsListArgs {
    since: Option<f64>,
}

#[derive(Clone, Deserialize)]
struct RawMessage {
    id: i64,
    from: String,
    to: String,
    content: String,
    #[serde(rename = "rawContent")]
    raw_content: Option<String>,
    priority: Option<String>,
    timestamp: f64,
    #[serde(rename = "replyTo")]
    reply_to: Option<i64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ConversationMessage {
    id: i64,
    from: String,
    to: String,
    content: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    raw_content: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    priority: Option<String>,
    timestamp: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    reply_to: Option<i64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ConversationThread {
    root_msg_id: i64,
    participants: Vec<String>,
    message_count: usize,
    first_timestamp: f64,
    last_timestamp: f64,
    first_content: String,
    latest_content: String,
    members: Vec<ConversationMessage>,
}


fn home_dir() -> Result<PathBuf, String> {
    dirs::home_dir().ok_or_else(|| "no $HOME".to_string())
}

fn path_string(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

fn now_ms() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

fn mtime_ms(time: SystemTime) -> f64 {
    time.duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

fn normalize_path(path: &Path) -> PathBuf {
    let base = if path.is_absolute() {
        PathBuf::new()
    } else {
        std::env::current_dir().unwrap_or_else(|_| PathBuf::from("/"))
    };
    let mut out = base;
    for component in path.components() {
        match component {
            Component::Prefix(prefix) => out.push(prefix.as_os_str()),
            Component::RootDir => out.push(Path::new("/")),
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            Component::Normal(part) => out.push(part),
        }
    }
    out
}

fn expand_home(raw: &str) -> Result<PathBuf, String> {
    if raw == "~" {
        return home_dir();
    }
    if let Some(rest) = raw.strip_prefix("~/") {
        return Ok(home_dir()?.join(rest));
    }
    Ok(PathBuf::from(raw))
}

fn project_slug_from_cwd(cwd: &str) -> String {
    let mut out = String::new();
    let mut previous_slash = false;
    for ch in cwd.chars() {
        if ch == '/' {
            if !previous_slash {
                out.push('-');
            }
            previous_slash = true;
        } else {
            out.push(ch);
            previous_slash = false;
        }
    }
    out
}

fn is_safe_memory_path(raw: &str) -> bool {
    let Ok(home) = home_dir() else {
        return false;
    };
    let norm = normalize_path(Path::new(raw));
    let user_claude_dir = normalize_path(&home.join(".claude"));
    let codex_memory_dir = normalize_path(&home.join(".codex/memories"));
    let Some(file_name) = norm.file_name().and_then(|name| name.to_str()) else {
        return false;
    };
    let is_md = norm.extension().and_then(|ext| ext.to_str()) == Some("md");

    if norm.starts_with(&user_claude_dir) && is_md {
        return true;
    }
    if norm.starts_with(&codex_memory_dir) && is_md {
        return true;
    }
    let home_root = normalize_path(&home);
    if (file_name == "AGENTS.md" || file_name == "CLAUDE.md") && norm.starts_with(&home_root) {
        return true;
    }

    let mut components = norm.components().filter_map(|component| match component {
        Component::Normal(part) => part.to_str(),
        Component::RootDir | Component::CurDir | Component::ParentDir | Component::Prefix(_) => {
            None
        }
    });
    let mut prev = "";
    let mut current = components.next();
    while let Some(part) = current {
        if prev == ".claude" && part == "memory" && is_md {
            return true;
        }
        prev = part;
        current = components.next();
    }
    false
}

fn push_memory_entry(
    results: &mut Vec<MemoryEntry>,
    seen: &mut HashSet<PathBuf>,
    path: PathBuf,
    cwd: String,
    role: String,
    scope: &str,
) {
    if seen.contains(&path) {
        return;
    }
    let Ok(meta) = fs::metadata(&path) else {
        return;
    };
    if !meta.is_file() {
        return;
    }
    seen.insert(path.clone());
    results.push(MemoryEntry {
        cwd,
        role,
        path: path_string(&path),
        size: meta.len(),
        mtime: meta.modified().map(mtime_ms).unwrap_or(0.0),
        scope: scope.to_string(),
    });
}

fn push_md_files(
    results: &mut Vec<MemoryEntry>,
    seen: &mut HashSet<PathBuf>,
    dir: &Path,
    cwd: &str,
    scope: &str,
) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
            continue;
        };
        let Some(role) = name.strip_suffix(".md") else {
            continue;
        };
        let role = role.to_string();
        push_memory_entry(results, seen, path, cwd.to_string(), role, scope);
    }
}

#[tauri::command]
pub fn memory_scan(args: MemoryScanArgs) -> Result<Value, String> {
    let home = home_dir()?;
    let user_claude_dir = home.join(".claude");
    let user_mem_dir = user_claude_dir.join("memory");
    let user_shared_dir = user_claude_dir.join("shared");
    let user_projects_dir = user_claude_dir.join("projects");
    let crew_dir = user_claude_dir.join("crew");
    let crew_roles_dir = crew_dir.join("roles");
    let user_codex_mem_dir = home.join(".codex/memories");
    let mut results = Vec::new();
    let mut seen = HashSet::new();

    push_memory_entry(
        &mut results,
        &mut seen,
        user_claude_dir.join("CLAUDE.md"),
        "~/.claude".to_string(),
        "CLAUDE.md".to_string(),
        "global",
    );
    push_memory_entry(
        &mut results,
        &mut seen,
        user_claude_dir.join("MEMORY.md"),
        "~/.claude".to_string(),
        "MEMORY.md".to_string(),
        "global",
    );
    push_md_files(
        &mut results,
        &mut seen,
        &user_mem_dir,
        "~/.claude/memory",
        "global",
    );
    push_md_files(
        &mut results,
        &mut seen,
        &user_shared_dir,
        "~/.claude/shared",
        "global",
    );

    if let Ok(projects) = fs::read_dir(&user_projects_dir) {
        for project in projects.flatten() {
            let slug_path = project.path();
            let Some(slug) = slug_path.file_name().and_then(|name| name.to_str()) else {
                continue;
            };
            let inferred = format!("/{}", slug.trim_start_matches('-').replace('-', "/"));
            push_md_files(
                &mut results,
                &mut seen,
                &slug_path.join("memory"),
                &inferred,
                "cc-project",
            );
        }
    }

    push_md_files(
        &mut results,
        &mut seen,
        &crew_dir.join("shared"),
        "~/.claude/crew/shared",
        "crew-shared",
    );
    push_md_files(
        &mut results,
        &mut seen,
        &crew_roles_dir,
        "~/.claude/crew/roles",
        "crew-role",
    );
    push_md_files(
        &mut results,
        &mut seen,
        &user_codex_mem_dir,
        "~/.codex/memories",
        "global",
    );

    for raw_cwd in args.cwds {
        if raw_cwd.trim().is_empty() {
            continue;
        }
        let cwd_path = expand_home(&raw_cwd)?;
        let cwd = path_string(&cwd_path);
        push_memory_entry(
            &mut results,
            &mut seen,
            cwd_path.join("AGENTS.md"),
            cwd.clone(),
            "(shared)".to_string(),
            "shared",
        );
        push_md_files(
            &mut results,
            &mut seen,
            &cwd_path.join(".claude/memory"),
            &cwd,
            "role",
        );
        push_md_files(
            &mut results,
            &mut seen,
            &user_projects_dir
                .join(project_slug_from_cwd(&cwd))
                .join("memory"),
            &cwd,
            "cc-project",
        );
    }

    Ok(json!({ "entries": results }))
}

#[tauri::command]
pub fn memory_read(args: PathArg) -> Result<Value, String> {
    if !is_safe_memory_path(&args.path) {
        return Ok(json!({ "error": "unsafe path" }));
    }
    if !Path::new(&args.path).exists() {
        return Ok(json!({ "error": "not found" }));
    }
    match fs::read_to_string(&args.path) {
        Ok(content) => Ok(json!({ "content": content })),
        Err(error) => Ok(json!({ "error": error.to_string() })),
    }
}

#[tauri::command]
pub fn memory_write(args: MemoryWriteArgs) -> Result<Value, String> {
    if !is_safe_memory_path(&args.path) {
        return Ok(json!({ "ok": false, "error": "unsafe path" }));
    }
    let path = Path::new(&args.path);
    if let Some(parent) = path.parent() {
        if let Err(error) = fs::create_dir_all(parent) {
            return Ok(json!({ "ok": false, "error": error.to_string() }));
        }
    }
    match fs::write(path, args.content) {
        Ok(()) => Ok(json!({ "ok": true })),
        Err(error) => Ok(json!({ "ok": false, "error": error.to_string() })),
    }
}

#[tauri::command]
pub fn memory_delete(args: PathArg) -> Result<Value, String> {
    if !is_safe_memory_path(&args.path) {
        return Ok(json!({ "ok": false, "error": "unsafe path" }));
    }
    let path = Path::new(&args.path);
    if !path.exists() {
        return Ok(json!({ "ok": true, "alreadyGone": true }));
    }
    match fs::remove_file(path) {
        Ok(()) => Ok(json!({ "ok": true })),
        Err(error) => Ok(json!({ "ok": false, "error": error.to_string() })),
    }
}

// ~/.koolo-deck is the canonical root for message logs in the Tauri port.
// ws_hub/handlers/messaging.rs::append_message_log writes daily shards
// here; this reader must point at the same place. The old /tmp/crew-deck
// path was the Electron-era Node pty-server's ANNOTATION_DIR — writers
// moved during the Tauri migration but the readers here were not updated,
// so msglog_load_history was reading a stale directory (no new files
// after the migration).
fn crew_deck_dir() -> PathBuf {
    dirs::home_dir().unwrap_or_else(|| PathBuf::from("/tmp"))
        .join(".koolo-deck")
}

fn messages_log_dir() -> PathBuf {
    crew_deck_dir().join("messages")
}

fn legacy_messages_log() -> PathBuf {
    crew_deck_dir().join("messages.jsonl")
}

fn current_day_key() -> String {
    day_key_from_unix_days(unix_days_now())
}

fn current_messages_log_path() -> PathBuf {
    let dir = messages_log_dir();
    let _ = fs::create_dir_all(&dir);
    dir.join(format!("{}.jsonl", current_day_key()))
}

fn unix_days_now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| (duration.as_secs() / 86_400) as i64)
        .unwrap_or(0)
}

fn day_key_from_unix_days(days: i64) -> String {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = mp + if mp < 10 { 3 } else { -9 };
    let year = y + if m <= 2 { 1 } else { 0 };
    format!("{year:04}-{m:02}-{d:02}")
}

fn is_daily_jsonl(name: &str) -> bool {
    let bytes = name.as_bytes();
    bytes.len() == 16
        && bytes[4] == b'-'
        && bytes[7] == b'-'
        && name.ends_with(".jsonl")
        && bytes[..4].iter().all(u8::is_ascii_digit)
        && bytes[5..7].iter().all(u8::is_ascii_digit)
        && bytes[8..10].iter().all(u8::is_ascii_digit)
}

fn list_recent_message_log_files(days: i64) -> Vec<PathBuf> {
    let mut files = Vec::new();
    let legacy = legacy_messages_log();
    if legacy.exists() {
        files.push(legacy);
    }
    let dir = messages_log_dir();
    if !dir.exists() {
        return files;
    }
    let cutoff = day_key_from_unix_days(unix_days_now() - (days - 1).max(0));
    let Ok(entries) = fs::read_dir(dir) else {
        return files;
    };
    let mut names: Vec<String> = entries
        .flatten()
        .filter_map(|entry| entry.file_name().to_str().map(str::to_string))
        .filter(|name| is_daily_jsonl(name))
        .collect();
    names.sort();
    for name in names {
        let key = name.trim_end_matches(".jsonl");
        if key >= cutoff.as_str() {
            files.push(messages_log_dir().join(name));
        }
    }
    files
}

fn list_all_message_log_files() -> Vec<PathBuf> {
    let mut files = Vec::new();
    let legacy = legacy_messages_log();
    if legacy.exists() {
        files.push(legacy);
    }
    let dir = messages_log_dir();
    if !dir.exists() {
        return files;
    }
    let Ok(entries) = fs::read_dir(&dir) else {
        return files;
    };
    let mut names: Vec<String> = entries
        .flatten()
        .filter_map(|entry| entry.file_name().to_str().map(str::to_string))
        .filter(|name| is_daily_jsonl(name))
        .collect();
    names.sort();
    files.extend(names.into_iter().map(|name| dir.join(name)));
    files
}

fn read_non_empty_lines(path: &Path) -> Vec<String> {
    fs::read_to_string(path)
        .map(|raw| {
            raw.lines()
                .filter(|line| !line.trim().is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

#[tauri::command]
pub fn msglog_read_spill(args: PathArg) -> Result<Value, String> {
    let norm = normalize_path(Path::new(&args.path));
    // Spill files (large messages overflow to <id>.md) are written by
    // ws_hub/handlers/messaging.rs to ~/.koolo-deck/msgs/. Reader must
    // match the writer — the old /tmp/crew-deck/msgs path is stale.
    let spill_root = crew_deck_dir().join("msgs");
    let tmp_root = spill_root.as_path();
    let safe = norm.starts_with(tmp_root)
        && norm.parent() == Some(tmp_root)
        && norm.extension().and_then(|ext| ext.to_str()) == Some("md");
    if !safe {
        return Ok(json!({ "error": "unsafe path" }));
    }
    if !norm.exists() {
        return Ok(json!({ "error": "not found" }));
    }
    match fs::read_to_string(norm) {
        Ok(content) => Ok(json!({ "content": content })),
        Err(error) => Ok(json!({ "error": error.to_string() })),
    }
}

#[tauri::command]
pub fn msglog_load_history(args: Option<MsglogLoadArgs>) -> Result<Value, String> {
    let requested = args
        .and_then(|arg| arg.limit)
        .unwrap_or(MSGLOG_DEFAULT_LIMIT);
    let limit = requested.clamp(1, MSGLOG_MAX_LIMIT);
    let mut lines = Vec::new();
    for file in &list_recent_message_log_files(3) {
        lines.extend(read_non_empty_lines(file));
    }
    let start = lines.len().saturating_sub(limit);
    let messages: Vec<Value> = lines[start..]
        .iter()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .collect();
    Ok(json!({ "messages": messages }))
}

// Read what a role has actually been doing, from Claude Code's own session
// transcript (~/.claude/projects/<cwd-slug>/<sessionId>.jsonl).
//
// The alternative — scraping the terminal's xterm buffer — is unusable for
// this: Claude Code is a full-screen TUI, so the scrollback is mostly spinner
// frames ("Actioning…" repeated hundreds of times), box-drawing borders, status
// bars and \r overdraw. The transcript has the same conversation as structured
// records, so we take the assistant/user text blocks and skip thinking and
// tool_use noise.
//
// The session id alone locates the file — every project dir is scanned rather
// than deriving the cwd slug, so this works regardless of which directory the
// role runs in.
fn find_claude_session_file(session_id: &str) -> Option<PathBuf> {
    // Guard against a caller-supplied id escaping into a path.
    if session_id.is_empty()
        || !session_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return None;
    }
    let projects = dirs::home_dir()?.join(".claude/projects");
    let entries = fs::read_dir(projects).ok()?;
    for entry in entries.flatten() {
        let candidate = entry.path().join(format!("{session_id}.jsonl"));
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

/// Pull the readable text out of one transcript record. Returns None for
/// records that carry no prose (tool results, thinking-only turns, meta rows).
fn transcript_text(record: &Value) -> Option<(String, String)> {
    let kind = record.get("type").and_then(Value::as_str)?;
    if kind != "assistant" && kind != "user" {
        return None;
    }
    let content = record.get("message")?.get("content")?;
    let mut parts = Vec::new();
    match content {
        // User turns are often a plain string.
        Value::String(text) => parts.push(text.trim().to_string()),
        Value::Array(blocks) => {
            for block in blocks {
                if block.get("type").and_then(Value::as_str) != Some("text") {
                    continue;
                }
                if let Some(text) = block.get("text").and_then(Value::as_str) {
                    parts.push(text.trim().to_string());
                }
            }
        }
        _ => {}
    }
    parts.retain(|p| !p.is_empty());
    if parts.is_empty() {
        return None;
    }
    Some((kind.to_string(), parts.join("\n")))
}

#[tauri::command]
pub fn claude_session_tail(args: Option<ClaudeSessionTailArgs>) -> Result<Value, String> {
    let Some(args) = args else {
        return Ok(json!({ "error": "sessionId required" }));
    };
    let count = args.count.unwrap_or(10).clamp(1, 100);
    let Some(path) = find_claude_session_file(&args.session_id) else {
        return Ok(json!({ "error": "session transcript not found" }));
    };
    let content = fs::read_to_string(&path).map_err(|e| e.to_string())?;
    let mut entries: VecDeque<Value> = VecDeque::with_capacity(count);
    for line in content.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let Ok(record) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        let Some((role, text)) = transcript_text(&record) else {
            continue;
        };
        if entries.len() == count {
            entries.pop_front();
        }
        entries.push_back(json!({
            "role": role,
            "text": text,
            "timestamp": record.get("timestamp").cloned().unwrap_or(Value::Null),
        }));
    }
    Ok(json!({ "entries": entries.into_iter().collect::<Vec<_>>() }))
}

#[derive(Deserialize)]
pub struct ReadRoleConversationArgs {
    cli: String,
    #[serde(rename = "sessionId")]
    session_id: String,
    count: Option<usize>,
}

struct ConvEntry {
    role: String,
    text: String,
}

/// One call to read a role's latest conversation regardless of which CLI backs
/// it — the voice layer used to only understand Claude transcripts, so Codex /
/// OpenCode roles fell back to the messy terminal screen. Dispatches by CLI:
///   * claude   → ~/.claude/projects/**/<session>.jsonl
///   * codex    → ~/.codex/sessions/**/rollout-*-<session>.jsonl
///   * opencode → ~/.local/share/opencode/opencode.db (SQLite: part ⋈ message)
///   * agy      → no reader until its transcript format is verified
/// Returns entries oldest→newest; an empty list means "not found" (the caller
/// then falls back to the screen buffer).
fn role_conversation_entries(
    cli: &str,
    session_id: &str,
    count: usize,
) -> Result<Vec<ConvEntry>, String> {
    match cli {
        "claude" => Ok(claude_conv_entries(session_id, count)),
        "codex" => Ok(codex_conv_entries(session_id, count)),
        "opencode" => Ok(opencode_conv_entries(session_id, count)),
        "agy" => Ok(Vec::new()),
        other => Err(format!("unknown cli: {other}")),
    }
}

#[tauri::command]
pub async fn read_role_conversation(args: ReadRoleConversationArgs) -> Result<Value, String> {
    let cli = args.cli.clone();
    let session_id = args.session_id.clone();
    let count = args.count.unwrap_or(30).clamp(1, 80);
    // File reads + a SQLite query — keep them off the UI thread.
    let entries = tokio::task::spawn_blocking(move || {
        role_conversation_entries(&cli, &session_id, count)
    })
    .await
    .map_err(|e| e.to_string())??;
    let out: Vec<Value> = entries
        .into_iter()
        .map(|e| json!({ "role": e.role, "text": e.text }))
        .collect();
    Ok(json!({ "cli": args.cli, "entries": out }))
}

fn claude_conv_entries(session_id: &str, count: usize) -> Vec<ConvEntry> {
    let Some(path) = find_claude_session_file(session_id) else {
        return Vec::new();
    };
    let Ok(content) = fs::read_to_string(&path) else {
        return Vec::new();
    };
    let mut entries: VecDeque<ConvEntry> = VecDeque::with_capacity(count);
    for line in content.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let Ok(record) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        let Some((role, text)) = transcript_text(&record) else {
            continue;
        };
        if entries.len() == count {
            entries.pop_front();
        }
        entries.push_back(ConvEntry { role, text });
    }
    entries.into_iter().collect()
}

/// Codex rollout: `response_item` with `payload.type == "message"`; the prose
/// lives in `output_text` (assistant) / `input_text` (user) content blocks.
fn codex_conv_entries(session_id: &str, count: usize) -> Vec<ConvEntry> {
    let Some(path) = find_codex_rollout_file(session_id) else {
        return Vec::new();
    };
    let Ok(content) = fs::read_to_string(&path) else {
        return Vec::new();
    };
    let mut entries: VecDeque<ConvEntry> = VecDeque::with_capacity(count);
    for line in content.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        let Ok(record) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if record.get("type").and_then(Value::as_str) != Some("response_item") {
            continue;
        }
        let Some(payload) = record.get("payload") else {
            continue;
        };
        if payload.get("type").and_then(Value::as_str) != Some("message") {
            continue;
        }
        let role = payload.get("role").and_then(Value::as_str).unwrap_or("");
        if role != "assistant" && role != "user" {
            continue;
        }
        let mut parts = Vec::new();
        if let Some(blocks) = payload.get("content").and_then(Value::as_array) {
            for block in blocks {
                let bt = block.get("type").and_then(Value::as_str).unwrap_or("");
                if bt == "output_text" || bt == "input_text" || bt == "text" {
                    if let Some(text) = block.get("text").and_then(Value::as_str) {
                        let text = text.trim();
                        if !text.is_empty() {
                            parts.push(text.to_string());
                        }
                    }
                }
            }
        }
        if parts.is_empty() {
            continue;
        }
        if entries.len() == count {
            entries.pop_front();
        }
        entries.push_back(ConvEntry {
            role: role.to_string(),
            text: parts.join("\n"),
        });
    }
    entries.into_iter().collect()
}

/// Codex rollout filenames embed the session uuid: rollout-<ts>-<uuid>.jsonl.
/// Walk the dated tree and pick the newest file whose name contains the id.
fn find_codex_rollout_file(session_id: &str) -> Option<PathBuf> {
    if session_id.is_empty()
        || !session_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-')
    {
        return None;
    }
    let root = dirs::home_dir()?.join(".codex/sessions");
    fn walk(dir: &Path, needle: &str, depth: u8) -> Option<PathBuf> {
        if depth == 0 {
            return None;
        }
        let entries = fs::read_dir(dir).ok()?;
        let mut best: Option<(SystemTime, PathBuf)> = None;
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                if let Some(found) = walk(&path, needle, depth - 1) {
                    let mtime = fs::metadata(&found)
                        .and_then(|m| m.modified())
                        .unwrap_or(UNIX_EPOCH);
                    if best.as_ref().is_none_or(|(t, _)| mtime > *t) {
                        best = Some((mtime, found));
                    }
                }
            } else if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
                if name.ends_with(".jsonl") && name.contains(needle) {
                    let mtime = fs::metadata(&path)
                        .and_then(|m| m.modified())
                        .unwrap_or(UNIX_EPOCH);
                    if best.as_ref().is_none_or(|(t, _)| mtime > *t) {
                        best = Some((mtime, path));
                    }
                }
            }
        }
        best.map(|(_, p)| p)
    }
    walk(&root, session_id, 5)
}

/// OpenCode stores messages in a SQLite DB: `message` (role) + `part` (typed
/// content). Prose parts have `data.type == "text"`; many are whitespace-only
/// streamed fragments, so fetch a generous window, drop empties, keep the
/// newest `count`, and return them oldest→newest.
fn opencode_conv_entries(session_id: &str, count: usize) -> Vec<ConvEntry> {
    use rusqlite::{params, Connection, OpenFlags};
    let Some(home) = dirs::home_dir() else {
        return Vec::new();
    };
    let db = home.join(".local/share/opencode/opencode.db");
    if !db.exists() {
        return Vec::new();
    }
    let Ok(conn) = Connection::open_with_flags(&db, OpenFlags::SQLITE_OPEN_READ_ONLY) else {
        return Vec::new();
    };
    let sql = "SELECT json_extract(m.data,'$.role'), p.data \
               FROM part p JOIN message m ON m.id = p.message_id \
               WHERE p.session_id = ?1 AND json_extract(p.data,'$.type')='text' \
               ORDER BY m.time_created DESC, p.time_created DESC LIMIT ?2";
    let Ok(mut stmt) = conn.prepare(sql) else {
        return Vec::new();
    };
    let fetch = (count * 8).max(64) as i64;
    let Ok(rows) = stmt.query_map(params![session_id, fetch], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    }) else {
        return Vec::new();
    };
    let mut newest_first: Vec<ConvEntry> = Vec::new();
    for row in rows.flatten() {
        let (role, data) = row;
        let Ok(value) = serde_json::from_str::<Value>(&data) else {
            continue;
        };
        let text = value.get("text").and_then(Value::as_str).unwrap_or("").trim();
        if text.is_empty() {
            continue;
        }
        newest_first.push(ConvEntry {
            role: if role == "user" { "user".into() } else { "assistant".into() },
            text: text.to_string(),
        });
        if newest_first.len() >= count {
            break;
        }
    }
    newest_first.reverse();
    newest_first
}

#[tauri::command]
pub fn msglog_clear_history() -> Result<Value, String> {
    for file in list_all_message_log_files() {
        let _ = fs::write(file, "");
    }
    Ok(json!({ "ok": true }))
}

#[tauri::command]
pub fn msglog_prune() -> Result<Value, String> {
    let files = list_all_message_log_files();
    if files.is_empty() {
        return Ok(json!({ "ok": true, "before": 0, "after": 0 }));
    }
    let total = files
        .iter()
        .filter_map(|file| fs::metadata(file).ok().map(|meta| meta.len()))
        .sum::<u64>();
    if total <= MSGLOG_MAX_TOTAL_BYTES {
        return Ok(json!({ "ok": true, "before": total, "after": total }));
    }

    let mut remaining = total;
    for file in files.iter().take(files.len().saturating_sub(1)) {
        if remaining <= MSGLOG_MAX_TOTAL_BYTES {
            break;
        }
        if let Ok(meta) = fs::metadata(file) {
            if fs::remove_file(file).is_ok() {
                remaining = remaining.saturating_sub(meta.len());
            }
        }
    }
    if remaining > MSGLOG_MAX_TOTAL_BYTES {
        let today = current_messages_log_path();
        if let Ok(raw) = fs::read_to_string(&today) {
            let lines: Vec<&str> = raw.lines().filter(|line| !line.trim().is_empty()).collect();
            let kept = &lines[lines.len() / 2..];
            let next = if kept.is_empty() {
                String::new()
            } else {
                format!("{}\n", kept.join("\n"))
            };
            if fs::write(today, &next).is_ok() {
                remaining = next.len() as u64;
            }
        }
    }
    Ok(json!({ "ok": true, "before": total, "after": remaining }))
}

fn workflows_dir() -> Result<PathBuf, String> {
    Ok(home_dir()?.join(".koolo-deck/workflows"))
}

fn defaults_dir() -> PathBuf {
    let repo_root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("."));
    repo_root.join("app/assets/default-workflows")
}

fn first_h1(content: &str) -> Option<String> {
    content.lines().take(40).find_map(|line| {
        let trimmed = line.trim_end();
        trimmed
            .strip_prefix("# ")
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty())
    })
}

fn extract_slots(content: &str) -> Vec<String> {
    let lines: Vec<&str> = content.lines().collect();
    let Some(mut index) = lines.iter().position(|line| {
        let lower = line.trim().to_ascii_lowercase();
        lower == "## slots" || (lower.starts_with("## slots (") && lower.ends_with(')'))
    }) else {
        return Vec::new();
    };
    index += 1;
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for line in &lines[index..] {
        if line.starts_with('#') {
            break;
        }
        let Some(rest) = line.strip_prefix("- ") else {
            continue;
        };
        let token = rest
            .split_whitespace()
            .next()
            .map(|value| value.trim_end_matches([':', '：']).to_string())
            .unwrap_or_default();
        if !token.is_empty() && seen.insert(token.clone()) {
            out.push(token);
        }
    }
    out
}

fn valid_workflow_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && !id.starts_with('.')
        && id
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-')
}

fn scan_workflows() -> Result<Vec<Workflow>, String> {
    let dir = workflows_dir()?;
    let Ok(entries) = fs::read_dir(&dir) else {
        return Ok(Vec::new());
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
            continue;
        };
        if name.starts_with('.') || !name.ends_with(".md") {
            continue;
        }
        if fs::metadata(&path)
            .map(|meta| !meta.is_file())
            .unwrap_or(true)
        {
            continue;
        }
        let id = name.trim_end_matches(".md").to_string();
        let mut display_name = id.clone();
        let mut slots = Vec::new();
        if let Ok(content) = fs::read_to_string(&path) {
            if let Some(h1) = first_h1(&content) {
                display_name = h1;
            }
            slots = extract_slots(&content);
        }
        out.push(Workflow {
            id,
            path: path_string(&path),
            name: display_name,
            slots,
        });
    }
    out.sort_by(|left, right| left.name.cmp(&right.name));
    Ok(out)
}

#[tauri::command]
pub fn workflows_list() -> Result<Vec<Workflow>, String> {
    scan_workflows()
}

#[tauri::command]
pub fn workflows_read(args: WorkflowIdArg) -> Result<Value, String> {
    if !valid_workflow_id(&args.id) {
        return Ok(json!({ "ok": false, "reason": "invalid id" }));
    }
    let path = workflows_dir()?.join(format!("{}.md", args.id));
    if !path.exists() {
        return Ok(json!({ "ok": false, "reason": "not found" }));
    }
    match fs::read_to_string(path) {
        Ok(content) => Ok(json!({ "ok": true, "content": content })),
        Err(error) => Ok(json!({ "ok": false, "reason": error.to_string() })),
    }
}

#[tauri::command]
pub fn workflows_write(args: WorkflowWriteArgs) -> Result<Value, String> {
    if !valid_workflow_id(&args.id) {
        return Ok(json!({ "ok": false, "reason": "invalid id" }));
    }
    let Some(content) = args.content.as_str() else {
        return Ok(json!({ "ok": false, "reason": "content must be a string" }));
    };
    let dir = workflows_dir()?;
    if let Err(error) = fs::create_dir_all(&dir) {
        return Ok(json!({ "ok": false, "reason": format!("mkdir failed: {error}") }));
    }
    match fs::write(dir.join(format!("{}.md", args.id)), content) {
        Ok(()) => Ok(json!({ "ok": true })),
        Err(error) => Ok(json!({ "ok": false, "reason": error.to_string() })),
    }
}

#[tauri::command]
pub fn workflows_delete(args: WorkflowIdArg) -> Result<Value, String> {
    if !valid_workflow_id(&args.id) {
        return Ok(json!({ "ok": false, "reason": "invalid id" }));
    }
    let path = workflows_dir()?.join(format!("{}.md", args.id));
    if !path.exists() {
        return Ok(json!({ "ok": false, "reason": "not found" }));
    }
    match fs::remove_file(path) {
        Ok(()) => Ok(json!({ "ok": true })),
        Err(error) => Ok(json!({ "ok": false, "reason": error.to_string() })),
    }
}

#[tauri::command]
pub fn workflows_list_defaults() -> Result<Vec<DefaultWorkflow>, String> {
    let existing: HashSet<String> = scan_workflows()?
        .into_iter()
        .map(|workflow| workflow.id)
        .collect();
    let dir = defaults_dir();
    let Ok(entries) = fs::read_dir(dir) else {
        return Ok(Vec::new());
    };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
            continue;
        };
        if name.starts_with('.') || !name.ends_with(".md") {
            continue;
        }
        if fs::metadata(&path)
            .map(|meta| !meta.is_file())
            .unwrap_or(true)
        {
            continue;
        }
        let id = name.trim_end_matches(".md").to_string();
        if !valid_workflow_id(&id) {
            continue;
        }
        let display_name = fs::read_to_string(&path)
            .ok()
            .and_then(|content| first_h1(&content))
            .unwrap_or_else(|| id.clone());
        out.push(DefaultWorkflow {
            id: id.clone(),
            name: display_name,
            already_exists: existing.contains(&id),
        });
    }
    out.sort_by(|left, right| left.name.cmp(&right.name));
    Ok(out)
}

fn claude_json_path() -> Result<PathBuf, String> {
    Ok(home_dir()?.join(".claude.json"))
}

fn role_configs_dir() -> Result<PathBuf, String> {
    Ok(home_dir()?.join(".claude/role-configs"))
}

fn safe_role_filename(name: &str) -> Option<String> {
    let trimmed = name.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('.')
        || trimmed.contains('/')
        || trimmed.contains('\\')
    {
        return None;
    }
    if !trimmed
        .chars()
        .all(|ch| ch.is_ascii_alphanumeric() || ch == '.' || ch == '_' || ch == '-' || ch == ' ')
    {
        return None;
    }
    Some(format!(
        "{}.json",
        trimmed
            .split_whitespace()
            .collect::<Vec<_>>()
            .join("-")
            .to_ascii_lowercase()
    ))
}

fn role_config_path(filename: &str) -> Result<PathBuf, String> {
    Ok(role_configs_dir()?.join(filename))
}

fn read_json_file(path: &Path) -> Option<Value> {
    fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
}

fn read_claude_mcp_servers() -> BTreeMap<String, Value> {
    let Ok(path) = claude_json_path() else {
        return BTreeMap::new();
    };
    read_json_file(&path)
        .and_then(|value| value.get("mcpServers").and_then(Value::as_object).cloned())
        .map(|object| object.into_iter().collect())
        .unwrap_or_default()
}

fn write_claude_mcp_servers(servers: &BTreeMap<String, Value>) -> Result<(), String> {
    let path = claude_json_path()?;
    let mut root = read_json_file(&path).unwrap_or_else(|| json!({}));
    let obj = root
        .as_object_mut()
        .ok_or_else(|| "~/.claude.json is not an object".to_string())?;
    obj.insert(
        "mcpServers".to_string(),
        Value::Object(servers.clone().into_iter().collect()),
    );
    fs::write(
        path,
        serde_json::to_string_pretty(&root).map_err(|error| error.to_string())? + "\n",
    )
    .map_err(|error| error.to_string())
}

#[tauri::command]
pub fn mcp_config_list_user_servers(app: tauri::AppHandle) -> Result<Vec<Value>, String> {
    Ok(claude_servers_with_deck(&app)?
        .into_iter()
        .map(|(name, config)| json!({ "name": name, "config": config }))
        .collect())
}

#[tauri::command]
pub fn mcp_config_read_role_config(args: RoleNameArg) -> Result<Value, String> {
    let Some(filename) = safe_role_filename(&args.role_name) else {
        return Ok(json!({ "error": "invalid-role-name" }));
    };
    let path = role_config_path(&filename)?;
    if !path.exists() {
        return Ok(json!({ "exists": false, "path": path_string(&path) }));
    }
    match read_json_file(&path) {
        Some(parsed) => Ok(json!({
            "exists": true,
            "path": path_string(&path),
            "mcpServers": parsed.get("mcpServers").cloned().unwrap_or_else(|| json!({}))
        })),
        None => Ok(
            json!({ "error": "parse-failed", "path": path_string(&path), "message": "invalid JSON" }),
        ),
    }
}

#[tauri::command]
pub fn mcp_config_write_role_config(app: tauri::AppHandle, args: WriteRoleConfigArgs) -> Result<Value, String> {
    let Some(filename) = safe_role_filename(&args.role_name) else {
        return Ok(json!({ "error": "invalid-role-name" }));
    };
    let user_servers = claude_servers_with_deck(&app)?;
    let mut selected = BTreeMap::new();
    let mut missing = Vec::new();
    for name in args.server_names {
        if let Some(config) = user_servers.get(&name) {
            selected.insert(name, config.clone());
        } else {
            missing.push(name);
        }
    }
    let dir = role_configs_dir()?;
    fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    let path = role_config_path(&filename)?;
    let body = json!({ "mcpServers": selected });
    fs::write(
        &path,
        serde_json::to_string_pretty(&body).map_err(|error| error.to_string())? + "\n",
    )
    .map_err(|error| error.to_string())?;
    let written: Vec<String> = body
        .get("mcpServers")
        .and_then(Value::as_object)
        .map(|object| object.keys().cloned().collect())
        .unwrap_or_default();
    Ok(json!({ "ok": true, "path": path_string(&path), "written": written, "missing": missing }))
}

#[tauri::command]
pub fn mcp_config_list_role_configs() -> Result<Vec<String>, String> {
    let dir = role_configs_dir()?;
    let Ok(entries) = fs::read_dir(dir) else {
        return Ok(Vec::new());
    };
    Ok(entries
        .flatten()
        .filter_map(|entry| entry.file_name().to_str().map(str::to_string))
        .filter(|name| name.ends_with(".json"))
        .collect())
}

fn opencode_config_path() -> Result<PathBuf, String> {
    Ok(home_dir()?.join(".config/opencode/opencode.jsonc"))
}

fn codex_config_path() -> Result<PathBuf, String> {
    Ok(home_dir()?.join(".codex/config.toml"))
}

fn strip_json_comments(raw: &str) -> String {
    let mut out = String::new();
    let mut chars = raw.chars().peekable();
    let mut in_string = false;
    let mut escaped = false;
    while let Some(ch) = chars.next() {
        if in_string {
            escaped = ch == '\\' && !escaped;
            if ch == '"' && !escaped {
                in_string = false;
            }
            if ch != '\\' {
                escaped = false;
            }
            out.push(ch);
            continue;
        }
        if ch == '"' {
            in_string = true;
            out.push(ch);
            continue;
        }
        if ch == '/' && chars.peek() == Some(&'/') {
            for next in chars.by_ref() {
                if next == '\n' {
                    out.push('\n');
                    break;
                }
            }
            continue;
        }
        if ch == '/' && chars.peek() == Some(&'*') {
            let _ = chars.next();
            let mut previous = '\0';
            for next in chars.by_ref() {
                if previous == '*' && next == '/' {
                    break;
                }
                previous = next;
            }
            continue;
        }
        out.push(ch);
    }
    out
}

fn read_opencode_mcp() -> BTreeMap<String, Value> {
    let Ok(path) = opencode_config_path() else {
        return BTreeMap::new();
    };
    let Some(raw) = fs::read_to_string(path).ok() else {
        return BTreeMap::new();
    };
    serde_json::from_str::<Value>(&strip_json_comments(&raw))
        .ok()
        .and_then(|value| value.get("mcp").and_then(Value::as_object).cloned())
        .map(|object| object.into_iter().collect())
        .unwrap_or_default()
}

fn write_opencode_mcp(mcp: &BTreeMap<String, Value>) -> Result<(), String> {
    let path = opencode_config_path()?;
    let mut root = fs::read_to_string(&path)
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&strip_json_comments(&raw)).ok())
        .unwrap_or_else(|| json!({}));
    let obj = root
        .as_object_mut()
        .ok_or_else(|| "opencode config is not an object".to_string())?;
    obj.insert(
        "mcp".to_string(),
        Value::Object(mcp.clone().into_iter().collect()),
    );
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    fs::write(
        path,
        serde_json::to_string_pretty(&root).map_err(|error| error.to_string())?,
    )
    .map_err(|error| error.to_string())
}

fn parse_toml_scalar(raw: &str) -> Value {
    let value = raw.trim();
    if let Some(inner) = value.strip_prefix('"').and_then(|v| v.strip_suffix('"')) {
        return Value::String(inner.replace("\\\"", "\"").replace("\\\\", "\\"));
    }
    if value == "true" {
        return Value::Bool(true);
    }
    if value == "false" {
        return Value::Bool(false);
    }
    if value.starts_with('[') && value.ends_with(']') {
        return serde_json::from_str(value).unwrap_or_else(|_| Value::String(value.to_string()));
    }
    Value::String(value.to_string())
}

fn read_codex_mcp_sections() -> (BTreeMap<String, Value>, String) {
    let Ok(path) = codex_config_path() else {
        return (BTreeMap::new(), String::new());
    };
    let raw = fs::read_to_string(path).unwrap_or_default();
    let mut servers: BTreeMap<String, Value> = BTreeMap::new();
    let mut current_name: Option<String> = None;
    let mut in_env = false;
    for line in raw.lines() {
        let trimmed = line.trim();
        if let Some(section) = trimmed
            .strip_prefix("[mcp_servers.")
            .and_then(|v| v.strip_suffix(']'))
        {
            if let Some(name) = section.strip_suffix(".env") {
                current_name = Some(name.to_string());
                in_env = true;
                ensure_json_object(
                    servers.entry(name.to_string()).or_insert_with(|| json!({})),
                    "env",
                );
            } else if section.contains(".tools") {
                current_name = None;
                in_env = false;
            } else {
                current_name = Some(section.to_string());
                in_env = false;
                servers
                    .entry(section.to_string())
                    .or_insert_with(|| json!({}));
            }
            continue;
        }
        if trimmed.starts_with('[')
            && trimmed.ends_with(']')
            && !trimmed.starts_with("[mcp_servers")
        {
            current_name = None;
            in_env = false;
            continue;
        }
        let Some(name) = current_name.as_deref() else {
            continue;
        };
        let Some((key, raw_value)) = trimmed.split_once('=') else {
            continue;
        };
        let key = key.trim();
        let value = parse_toml_scalar(raw_value);
        if let Some(server) = servers.get_mut(name).and_then(Value::as_object_mut) {
            if in_env {
                if let Ok(env) = ensure_json_object_value(server, "env") {
                    env.insert(key.to_string(), value);
                }
            } else {
                server.insert(key.to_string(), value);
            }
        }
    }
    (servers, raw)
}

fn ensure_json_object(value: &mut Value, key: &str) {
    if let Some(object) = value.as_object_mut() {
        let _ = ensure_json_object_value(object, key);
    }
}

fn ensure_json_object_value<'a>(
    object: &'a mut Map<String, Value>,
    key: &str,
) -> Result<&'a mut Map<String, Value>, String> {
    if !object.get(key).map(Value::is_object).unwrap_or(false) {
        object.insert(key.to_string(), json!({}));
    }
    object
        .get_mut(key)
        .and_then(Value::as_object_mut)
        .ok_or_else(|| format!("{key} is not an object"))
}

fn quote_toml(value: &str) -> String {
    format!("\"{}\"", value.replace('\\', "\\\\").replace('"', "\\\""))
}

fn write_codex_mcp_servers(servers: &BTreeMap<String, Value>) -> Result<(), String> {
    let (_existing, raw) = read_codex_mcp_sections();
    let lines: Vec<&str> = raw.lines().collect();
    let mut first_mcp = None;
    let mut last_mcp = None;
    for (index, line) in lines.iter().enumerate() {
        if line.trim().starts_with("[mcp_servers.") {
            first_mcp.get_or_insert(index);
            last_mcp = Some(index);
        }
    }
    let mut mcp_end = last_mcp.unwrap_or(0);
    if last_mcp.is_some() {
        for (index, line) in lines.iter().enumerate().skip(mcp_end + 1) {
            let trimmed = line.trim();
            if trimmed.starts_with('[')
                && trimmed.ends_with(']')
                && !trimmed.starts_with("[mcp_servers")
            {
                break;
            }
            mcp_end = index;
        }
    }
    let mut sections = Vec::new();
    for (name, config) in servers {
        let object = config.as_object();
        sections.push(format!("[mcp_servers.{name}]"));
        if let Some(url) = object
            .and_then(|obj| obj.get("url"))
            .and_then(Value::as_str)
        {
            sections.push(format!("url = {}", quote_toml(url)));
        }
        if let Some(command) = object
            .and_then(|obj| obj.get("command"))
            .and_then(Value::as_str)
        {
            sections.push(format!("command = {}", quote_toml(command)));
        }
        if let Some(args) = object
            .and_then(|obj| obj.get("args"))
            .and_then(Value::as_array)
        {
            sections.push(format!(
                "args = {}",
                serde_json::to_string(args).map_err(|error| error.to_string())?
            ));
        }
        if object
            .and_then(|obj| obj.get("enabled"))
            .and_then(Value::as_bool)
            == Some(false)
        {
            sections.push("enabled = false".to_string());
        }
        if let Some(env) = object
            .and_then(|obj| obj.get("env"))
            .and_then(Value::as_object)
        {
            if !env.is_empty() {
                sections.push(String::new());
                sections.push(format!("[mcp_servers.{name}.env]"));
                for (key, value) in env {
                    if let Some(text) = value.as_str() {
                        sections.push(format!("{key} = {}", quote_toml(text)));
                    }
                }
            }
        }
        sections.push(String::new());
    }

    let result = if let Some(start) = first_mcp {
        let mut next = Vec::new();
        next.extend(lines[..start].iter().map(|line| (*line).to_string()));
        next.extend(sections);
        next.extend(
            lines[mcp_end.saturating_add(1)..]
                .iter()
                .map(|line| (*line).to_string()),
        );
        next
    } else {
        let mut next: Vec<String> = lines.iter().map(|line| (*line).to_string()).collect();
        if !next.last().map(|line| line.is_empty()).unwrap_or(true) {
            next.push(String::new());
        }
        next.extend(sections);
        next
    };
    let path = codex_config_path()?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    fs::write(path, result.join("\n")).map_err(|error| error.to_string())
}

fn build_codex_config(claude_config: &Value) -> Value {
    let Some(config) = claude_config.as_object() else {
        return json!({});
    };
    let mut out = Map::new();
    if config.get("type").and_then(Value::as_str) == Some("remote") || config.contains_key("url") {
        if let Some(url) = config.get("url") {
            out.insert("url".to_string(), url.clone());
        }
    } else {
        match config.get("command") {
            Some(Value::Array(command)) if !command.is_empty() => {
                out.insert("command".to_string(), command[0].clone());
                out.insert("args".to_string(), Value::Array(command[1..].to_vec()));
            }
            Some(Value::String(command)) => {
                out.insert("command".to_string(), Value::String(command.clone()));
            }
            _ => {}
        }
        if let Some(env) = config.get("env") {
            out.insert("env".to_string(), env.clone());
        }
    }
    Value::Object(out)
}

fn list_installed() -> Vec<InstalledEntry> {
    let claude = read_claude_mcp_servers();
    let opencode = read_opencode_mcp();
    let (codex, _) = read_codex_mcp_sections();
    let mut names = BTreeSet::new();
    names.extend(claude.keys().cloned());
    names.extend(opencode.keys().cloned());
    names.extend(codex.keys().cloned());
    names
        .into_iter()
        .map(|name| {
            let mut targets = Vec::new();
            if claude.contains_key(&name) {
                targets.push("claude".to_string());
            }
            if opencode.contains_key(&name) {
                targets.push("opencode".to_string());
            }
            if codex.contains_key(&name) {
                targets.push("codex".to_string());
            }
            let config = claude
                .get(&name)
                .or_else(|| opencode.get(&name))
                .or_else(|| codex.get(&name))
                .cloned()
                .unwrap_or_else(|| json!({}));
            let enabled = target_enabled(claude.get(&name))
                && target_enabled(opencode.get(&name))
                && target_enabled(codex.get(&name));
            InstalledEntry {
                name,
                config,
                enabled,
                targets,
            }
        })
        .collect()
}

fn target_enabled(value: Option<&Value>) -> bool {
    value
        .and_then(|config| config.get("enabled"))
        .and_then(Value::as_bool)
        != Some(false)
}

fn normalized_targets(targets: Vec<String>) -> Vec<String> {
    targets
        .into_iter()
        .filter(|target| matches!(target.as_str(), "claude" | "opencode" | "codex"))
        .collect()
}

#[tauri::command]
pub fn mcp_servers_list() -> Result<Vec<InstalledEntry>, String> {
    Ok(list_installed())
}

#[tauri::command]
pub fn mcp_servers_remove(args: McpServerMutationArgs) -> Result<Value, String> {
    mutate_mcp_server(args, McpMutation::Remove)
}

#[tauri::command]
pub fn mcp_servers_delete(args: McpServerMutationArgs) -> Result<Value, String> {
    mutate_mcp_server(args, McpMutation::Remove)
}

#[tauri::command]
pub fn mcp_servers_add(args: McpServerMutationArgs) -> Result<Value, String> {
    mutate_mcp_server(args, McpMutation::Edit)
}

#[tauri::command]
pub fn mcp_servers_edit(args: McpServerMutationArgs) -> Result<Value, String> {
    mutate_mcp_server(args, McpMutation::Edit)
}

#[tauri::command]
pub fn mcp_servers_toggle(args: McpServerMutationArgs) -> Result<Value, String> {
    mutate_mcp_server(args, McpMutation::Toggle)
}

enum McpMutation {
    Remove,
    Edit,
    Toggle,
}

fn mutate_mcp_server(args: McpServerMutationArgs, mutation: McpMutation) -> Result<Value, String> {
    let targets = normalized_targets(args.targets);
    match mutation {
        McpMutation::Remove => {
            if targets.iter().any(|target| target == "claude") {
                let mut servers = read_claude_mcp_servers();
                servers.remove(&args.name);
                write_claude_mcp_servers(&servers)?;
            }
            if targets.iter().any(|target| target == "opencode") {
                let mut servers = read_opencode_mcp();
                servers.remove(&args.name);
                write_opencode_mcp(&servers)?;
            }
            if targets.iter().any(|target| target == "codex") {
                let (mut servers, _) = read_codex_mcp_sections();
                servers.remove(&args.name);
                write_codex_mcp_servers(&servers)?;
            }
        }
        McpMutation::Edit => {
            let config = args.config.unwrap_or_else(|| json!({}));
            if targets.iter().any(|target| target == "claude") {
                let mut servers = read_claude_mcp_servers();
                servers.insert(args.name.clone(), config.clone());
                write_claude_mcp_servers(&servers)?;
            }
            if targets.iter().any(|target| target == "opencode") {
                let mut servers = read_opencode_mcp();
                let mut next = config.clone();
                if let Some(object) = next.as_object_mut() {
                    let enabled = servers
                        .get(&args.name)
                        .and_then(|server| server.get("enabled"))
                        .cloned()
                        .unwrap_or(Value::Bool(true));
                    object.entry("enabled".to_string()).or_insert(enabled);
                }
                servers.insert(args.name.clone(), next);
                write_opencode_mcp(&servers)?;
            }
            if targets.iter().any(|target| target == "codex") {
                let (mut servers, _) = read_codex_mcp_sections();
                servers.insert(args.name.clone(), build_codex_config(&config));
                write_codex_mcp_servers(&servers)?;
            }
        }
        McpMutation::Toggle => {
            let enabled = args.enabled.unwrap_or(true);
            if targets.iter().any(|target| target == "claude") {
                let mut servers = read_claude_mcp_servers();
                if let Some(server) = servers.get_mut(&args.name).and_then(Value::as_object_mut) {
                    server.insert("enabled".to_string(), Value::Bool(enabled));
                    write_claude_mcp_servers(&servers)?;
                }
            }
            if targets.iter().any(|target| target == "opencode") {
                let mut servers = read_opencode_mcp();
                if let Some(server) = servers.get_mut(&args.name).and_then(Value::as_object_mut) {
                    server.insert("enabled".to_string(), Value::Bool(enabled));
                    write_opencode_mcp(&servers)?;
                }
            }
            if targets.iter().any(|target| target == "codex") {
                let (mut servers, _) = read_codex_mcp_sections();
                if let Some(server) = servers.get_mut(&args.name).and_then(Value::as_object_mut) {
                    server.insert("enabled".to_string(), Value::Bool(enabled));
                    write_codex_mcp_servers(&servers)?;
                }
            }
        }
    }
    Ok(json!({ "ok": true }))
}

fn msg_key(file_idx: usize, id: i64) -> String {
    format!("{file_idx}:{id}")
}

fn preview(content: &str) -> String {
    content.chars().take(PREVIEW_LEN).collect()
}

fn load_messages_by_file(since_ms: f64) -> Vec<(usize, RawMessage)> {
    let mut out = Vec::new();
    for (file_idx, file) in list_recent_message_log_files(3).iter().enumerate() {
        for line in read_non_empty_lines(file) {
            if let Ok(message) = serde_json::from_str::<RawMessage>(&line) {
                if message.timestamp >= since_ms {
                    out.push((file_idx, message));
                }
            }
        }
    }
    out
}

fn build_threads(entries: &[(usize, RawMessage)]) -> Vec<ConversationThread> {
    let mut by_key: HashMap<String, (usize, RawMessage)> = HashMap::new();
    let mut children_by_parent: HashMap<String, Vec<String>> = HashMap::new();
    for (file_idx, message) in entries {
        let key = msg_key(*file_idx, message.id);
        by_key.insert(key.clone(), (*file_idx, message.clone()));
        if let Some(reply_to) = message.reply_to {
            children_by_parent
                .entry(msg_key(*file_idx, reply_to))
                .or_default()
                .push(key);
        }
    }
    let mut threads = Vec::new();
    let mut seen = HashSet::new();
    for (file_idx, message) in entries {
        let key = msg_key(*file_idx, message.id);
        if seen.contains(&key) {
            continue;
        }
        if message
            .reply_to
            .map(|reply_to| by_key.contains_key(&msg_key(*file_idx, reply_to)))
            .unwrap_or(false)
        {
            continue;
        }
        let mut members = Vec::new();
        let mut participants = BTreeSet::new();
        let mut queue = VecDeque::from([key.clone()]);
        while let Some(current) = queue.pop_front() {
            if !seen.insert(current.clone()) {
                continue;
            }
            let Some((_source_idx, current_message)) = by_key.get(&current) else {
                continue;
            };
            members.push(current_message.clone());
            if !current_message.from.is_empty() {
                participants.insert(current_message.from.clone());
            }
            if !current_message.to.is_empty()
                && !current_message.to.starts_with("tag:")
                && current_message.to != "*"
            {
                participants.insert(current_message.to.clone());
            }
            if let Some(children) = children_by_parent.get(&current) {
                queue.extend(children.iter().cloned());
            }
        }
        members.sort_by(|left, right| left.timestamp.total_cmp(&right.timestamp));
        let Some(first) = members.first() else {
            continue;
        };
        let Some(last) = members.last() else {
            continue;
        };
        threads.push(ConversationThread {
            root_msg_id: message.id,
            participants: participants.into_iter().collect(),
            message_count: members.len(),
            first_timestamp: first.timestamp,
            last_timestamp: last.timestamp,
            first_content: preview(&first.content),
            latest_content: preview(&last.content),
            members: members
                .into_iter()
                .map(|member| ConversationMessage {
                    id: member.id,
                    from: member.from,
                    to: member.to,
                    content: member.content,
                    raw_content: member.raw_content,
                    priority: member.priority,
                    timestamp: member.timestamp,
                    reply_to: member.reply_to,
                })
                .collect(),
        });
    }
    threads.sort_by(|left, right| right.last_timestamp.total_cmp(&left.last_timestamp));
    threads
}

#[tauri::command]
pub fn conversations_list(args: Option<ConversationsListArgs>) -> Result<Value, String> {
    let since_ms = args
        .and_then(|arg| arg.since)
        .unwrap_or_else(|| now_ms() - 7.0 * 24.0 * 60.0 * 60.0 * 1000.0);
    let entries = load_messages_by_file(since_ms);
    let threads = build_threads(&entries);
    let mut participants = BTreeSet::new();
    for thread in &threads {
        participants.extend(thread.participants.iter().cloned());
    }
    Ok(json!({
        "threads": threads,
        "generatedAt": now_ms(),
        "totalMessages": entries.len(),
        "participants": participants.into_iter().collect::<Vec<_>>()
    }))
}

fn lsof_port_owner() -> Option<String> {
    let output = Command::new("lsof")
        .args(["-iTCP:18316", "-sTCP:LISTEN", "-Fcp"])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    let pid = text.lines().find_map(|line| line.strip_prefix('p'))?;
    let cmd = text.lines().find_map(|line| line.strip_prefix('c'))?;
    Some(format!("{cmd} (pid {pid})"))
}

fn iso_timestamp() -> String {
    format!("{}T00:00:00.000Z", current_day_key())
}

#[tauri::command]
pub fn diag_collect(app: tauri::AppHandle) -> Result<Value, String> {
    let app_data = app
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?;
    let bridge_path = resolve_mcp_proxy_path(&app)?;
    let bridge_exists = bridge_path.exists();
    let home = home_dir()?;
    Ok(json!({
        "timestamp": iso_timestamp(),
        "hookWarnings": crate::hook_migration::diagnostics(&home),
        "agentDetection": crate::ws_hub::agent_detection::diagnostics(&home),
        "app": {
            "version": app.package_info().version.to_string(),
            "packaged": !cfg!(debug_assertions),
            "platform": std::env::consts::OS,
            "electron": Value::Null
        },
        "paths": {
            "userData": path_string(&app_data),
            "logs": path_string(&app.path().app_log_dir().unwrap_or_else(|_| app_data.join("logs"))),
            "bridgePath": path_string(&bridge_path)
        },
        "ptyServer": { "port": 18316, "hostedInProcess": true, "portOwner": lsof_port_owner() },
        "mcp": {
            "bridgePath": path_string(&bridge_path),
            "bridgeExists": bridge_exists,
            "mode": "session"
        }
    }))
}

fn resolve_mcp_proxy_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let exe_sibling = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|parent| parent.join("mcp_proxy")))
        .unwrap_or_default();
    let res_sibling = app
        .path()
        .resource_dir()
        .ok()
        .map(|p| p.join("mcp_proxy"))
        .unwrap_or_default();
    let debug_bin = repo_root_path().join("src-tauri/target/debug/mcp_proxy");
    let release_bin = repo_root_path().join("src-tauri/target/release/mcp_proxy");
    let candidates: Vec<PathBuf> = if cfg!(debug_assertions) {
        vec![debug_bin, release_bin, exe_sibling, res_sibling]
    } else {
        vec![exe_sibling, res_sibling, release_bin, debug_bin]
    }
    .into_iter()
    .filter(|p| !p.as_os_str().is_empty())
    .collect();
    for c in &candidates {
        if c.exists() {
            return Ok(c.clone());
        }
    }
    Err(format!(
        "mcp_proxy binary not found in any of: {:?}",
        candidates
            .iter()
            .map(|c| c.display().to_string())
            .collect::<Vec<_>>()
    ))
}

fn repo_root_path() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_else(|| PathBuf::from("."))
}

/// The Deck server is virtual in the Claude role picker; it is not added
/// to the user's Claude configuration. The selected role file is explicit.
fn claude_servers_with_deck(app: &tauri::AppHandle) -> Result<BTreeMap<String, Value>, String> {
    let bridge = resolve_mcp_proxy_path(app)?;
    let mut servers = read_claude_mcp_servers();
    servers.insert("crew".into(), json!({
        "type": "stdio", "command": path_string(&bridge), "args": [],
        "env": { "PATH": CHILD_PATH, "CREW_DECK_WS_URL": "ws://127.0.0.1:18316" }
    }));
    Ok(servers)
}

/// Resolve the shipped binary at the point of a managed CLI launch.
/// agy currently has no documented per-invocation MCP config flag, so only
/// that CLI uses the existing config-file fallback, when actually launched.
#[tauri::command]
pub fn prepare_session_mcp(app: tauri::AppHandle, args: Value) -> Result<Value, String> {
    let cli = args.get("cli").and_then(Value::as_str).unwrap_or("");
    let bridge = resolve_mcp_proxy_path(&app)?;
    match cli {
        "claude" | "codex" | "opencode" => {},
        "agy" => register_gemini_mcp(&bridge)?,
        _ => return Err("Unsupported MCP session CLI".into()),
    }
    Ok(json!({ "bridgePath": path_string(&bridge) }))
}

/// Register the crew MCP in `~/.gemini/config/mcp_config.json` (used by `agy`)
/// when `~/.gemini` exists. Strips any hardcoded `CREW_DECK_SESSION_ID` so
/// each terminal pane inherits its own live `CREW_DECK_SESSION_ID`.
fn register_gemini_mcp_at(gemini_dir: &Path, bridge_path: &Path) -> Result<(), String> {
    let path = gemini_dir.join("config/mcp_config.json");
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let mut cfg = match fs::read_to_string(&path) {
        Ok(raw) => serde_json::from_str(&raw)
            .map_err(|error| format!("Invalid agy MCP configuration: {error}"))?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => json!({}),
        Err(error) => return Err(error.to_string()),
    };
    let object = cfg
        .as_object_mut()
        .ok_or_else(|| format!("{} is not an object", path_string(&path)))?;
    let servers = ensure_json_object_value(object, "mcpServers")?;
    let mut env = servers
        .get("crew")
        .and_then(|c| c.get("env"))
        .and_then(|e| e.as_object())
        .cloned()
        .unwrap_or_default();
    env.remove("CREW_DECK_SESSION_ID");
    env.insert("CREW_DECK_WS_URL".to_string(), json!("ws://127.0.0.1:18316"));
    servers.insert(
        "crew".to_string(),
        json!({
            "command": path_string(bridge_path),
            "env": env,
        }),
    );
    fs::write(
        path,
        serde_json::to_string_pretty(&cfg).map_err(|error| error.to_string())? + "\n",
    )
    .map_err(|error| error.to_string())
}

fn register_gemini_mcp(bridge_path: &Path) -> Result<(), String> {
    let gemini_dir = home_dir()?.join(".gemini");
    register_gemini_mcp_at(&gemini_dir, bridge_path)
}

/// Diagnostics checks the sidecar; it never registers a global server.
#[tauri::command]
pub fn diag_reregister_mcp(app: tauri::AppHandle) -> Result<Value, String> {
    let bridge = resolve_mcp_proxy_path(&app)?;
    Ok(json!({ "ok": true, "bridgePath": path_string(&bridge) }))
}

#[tauri::command]
pub fn save_avatar(args: Value) -> Result<Value, String> {
    let args_obj = args.get("args").unwrap_or(&args)
        .as_object()
        .cloned()
        .unwrap_or_default();
    let role = args_obj.get("role").and_then(Value::as_str).unwrap_or("").to_string();
    let data_url = args_obj.get("dataUrl").and_then(Value::as_str).unwrap_or("").to_string();
    if role.is_empty() || data_url.is_empty() {
        return Err("role and dataUrl are required".into());
    }
    let bytes: Vec<u8> = if let Some(rest) = data_url.strip_prefix("data:image/png;base64,") {
        base64::engine::general_purpose::STANDARD.decode(rest).map_err(|e| format!("decode: {e}"))?
    } else if let Some(rest) = data_url.strip_prefix("data:image/jpeg;base64,") {
        base64::engine::general_purpose::STANDARD.decode(rest).map_err(|e| format!("decode: {e}"))?
    } else if let Some(rest) = data_url.strip_prefix("data:image/jpg;base64,") {
        base64::engine::general_purpose::STANDARD.decode(rest).map_err(|e| format!("decode: {e}"))?
    } else if let Some(rest) = data_url.strip_prefix("data:image/webp;base64,") {
        base64::engine::general_purpose::STANDARD.decode(rest).map_err(|e| format!("decode: {e}"))?
    } else if let Some(rest) = data_url.strip_prefix("data:image/gif;base64,") {
        base64::engine::general_purpose::STANDARD.decode(rest).map_err(|e| format!("decode: {e}"))?
    } else {
        return Err("dataUrl must be a base64 image (png/jpeg/webp/gif)".into());
    };
    let dir = dirs::home_dir()
        .ok_or_else(|| "no $HOME".to_string())?
        .join(".koolo-deck/avatars");
    fs::create_dir_all(&dir).map_err(|e| format!("mkdir: {e}"))?;
    let ext = if data_url.starts_with("data:image/png") { "png" }
        else if data_url.starts_with("data:image/gif") { "gif" }
        else if data_url.starts_with("data:image/webp") { "webp" }
        else { "jpg" };
    // Remove any avatar the role previously had under a different extension —
    // otherwise the reader (which probes png→gif→webp→jpg and takes the first
    // hit) keeps serving the stale file and the update appears to fail.
    for stale in ["png", "gif", "webp", "jpg"] {
        if stale != ext {
            let _ = fs::remove_file(dir.join(format!("{role}.{stale}")));
        }
    }
    let path = dir.join(format!("{role}.{ext}"));
    fs::write(&path, &bytes).map_err(|e| format!("write: {e}"))?;
    Ok(json!({ "ok": true, "path": path.to_string_lossy().to_string() }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn agy_conversation_returns_empty_to_fall_back_to_terminal_screen() {
        let entries = role_conversation_entries("agy", "confirmed-agy-session", 30).unwrap();
        assert!(entries.is_empty());
    }

    #[test]
    fn register_gemini_mcp_creates_config_on_first_agy_launch() {
        let dir = std::env::temp_dir().join(format!(
            "koolo_agy_first_launch_{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let bridge = Path::new("/Applications/Koolo Deck.app/Contents/MacOS/mcp_proxy");
        register_gemini_mcp_at(&dir, bridge).unwrap();
        let config_path = dir.join("config/mcp_config.json");
        let config: Value = serde_json::from_str(&fs::read_to_string(&config_path).unwrap()).unwrap();
        assert_eq!(config["mcpServers"]["crew"]["command"], bridge.to_string_lossy().as_ref());
        fs::write(&config_path, "{invalid").unwrap();
        assert!(register_gemini_mcp_at(&dir, bridge).is_err());
        assert_eq!(fs::read_to_string(&config_path).unwrap(), "{invalid");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn register_gemini_mcp_strips_hardcoded_session_id_and_preserves_other_servers() {
        let dir = std::env::temp_dir().join(format!(
            "koolo_gemini_mcp_test_{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let config_dir = dir.join("config");
        fs::create_dir_all(&config_dir).unwrap();
        let config_path = config_dir.join("mcp_config.json");
        fs::write(
            &config_path,
            r#"{
  "mcpServers": {
    "crew": {
      "command": "/Applications/Crew Deck.app/Contents/MacOS/mcp_proxy",
      "env": {
        "CREW_DECK_SESSION_ID": "stale-dead-id",
        "CREW_DECK_WS_URL": "ws://127.0.0.1:9999",
        "CUSTOM_FLAG": "1"
      }
    },
    "other": {
      "command": "/usr/local/bin/other"
    }
  }
}"#,
        )
        .unwrap();

        let bridge = Path::new("/Applications/Koolo Deck.app/Contents/MacOS/mcp_proxy");
        register_gemini_mcp_at(&dir, bridge).unwrap();

        let written: Value = serde_json::from_str(&fs::read_to_string(&config_path).unwrap()).unwrap();
        let crew = &written["mcpServers"]["crew"];
        assert_eq!(crew["command"], bridge.to_string_lossy().as_ref());
        assert!(crew["env"].get("CREW_DECK_SESSION_ID").is_none());
        assert_eq!(crew["env"]["CREW_DECK_WS_URL"], "ws://127.0.0.1:18316");
        assert_eq!(crew["env"]["CUSTOM_FLAG"], "1");
        assert_eq!(written["mcpServers"]["other"]["command"], "/usr/local/bin/other");

        let _ = fs::remove_dir_all(&dir);
    }

}
