//! Live terminal dashboard in Telegram using `sendMessage` + `editMessageText`.

use std::collections::HashMap;
use std::hash::{Hash, Hasher};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::Value;

use super::{edit_message_text, send_message_get_id, Config};
use crate::ws_hub::session::{SessionStore, TerminalRecord};

const REFRESH_MS: u64 = 2000;
const MAX_SAME_TICKS: u32 = 50;
const MAX_AGE_MS: u64 = 24 * 3_600_000;
const TERM_COLS: u16 = 120;
const TERM_ROWS: u16 = 50;
const TERM_SCROLLBACK: usize = 1000;
const SEED_BYTES: usize = 64 * 1024;
const TAIL_LINES: usize = 35;

struct DashboardSession {
    role: String,
    message_id: i64,
    last_hash: u64,
    same_counter: u32,
    started_at: u64,
    cfg: Config,
    line_width: Option<usize>,
    parser: vt100::Parser,
    next_chunk_index: usize,
}

struct TerminalSnapshot {
    output_start_chunk: usize,
    output_buffer: Vec<String>,
    context_percent: u8,
    dispatch_status: String,
    last_activity_at: u64,
    model: String,
}

enum DashboardAction {
    Update {
        cfg: Config,
        message_id: i64,
        content: String,
    },
    Finalize {
        cfg: Config,
        message_id: i64,
        content: String,
    },
}

static DASHBOARDS: OnceLock<Mutex<HashMap<i64, DashboardSession>>> = OnceLock::new();

fn dashboards() -> &'static Mutex<HashMap<i64, DashboardSession>> {
    DASHBOARDS.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(super) async fn start_dashboard(
    client: &reqwest::Client,
    cfg: &Config,
    role: &str,
    line_width: Option<usize>,
    store: &SessionStore,
) -> Result<(), String> {
    stop_dashboard(client, cfg.chat, true).await;

    let rec = store
        .find_by_role(role)
        .await
        .ok_or_else(|| format!("role '{role}' not found in roster"))?;
    let snapshot = snapshot_terminal(&rec).await;
    let mut parser = new_parser();
    let seed = seed_chunks(&snapshot.output_buffer).join("");
    parser.process(seed.as_bytes());

    let initial_content = build_dashboard_text(&parser, &snapshot, role, line_width);
    let message_id = send_message_get_id(client, cfg, &initial_content)
        .await
        .map_err(|()| "failed to send initial dashboard message".to_string())?;

    let session = DashboardSession {
        role: role.to_string(),
        message_id,
        last_hash: hash_content(&initial_content),
        same_counter: 0,
        started_at: now_ms(),
        cfg: cfg.clone(),
        line_width,
        parser,
        next_chunk_index: snapshot.output_start_chunk + snapshot.output_buffer.len(),
    };
    if let Ok(mut guard) = dashboards().lock() {
        guard.insert(cfg.chat, session);
    }
    spawn_ticker(client.clone(), cfg.chat);
    Ok(())
}

pub(super) async fn stop_dashboard(client: &reqwest::Client, chat_id: i64, finalise: bool) -> bool {
    let session = remove_session(chat_id);
    let Some(session) = session else { return false };
    if finalise && session.cfg.is_current() {
        let _ = edit_message_text(
            client,
            &session.cfg,
            session.message_id,
            &format!("⏹ {} — dashboard stopped", session.role),
        )
        .await;
    }
    true
}

fn spawn_ticker(client: reqwest::Client, chat_id: i64) {
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(std::time::Duration::from_millis(REFRESH_MS)).await;
            let Some(store) = crate::ws_hub::global_store() else {
                return;
            };
            if !tick(&client, chat_id, &store).await {
                return;
            }
        }
    });
}

async fn tick(client: &reqwest::Client, chat_id: i64, store: &SessionStore) -> bool {
    let (role, started_at, cfg) = match session_meta(chat_id) {
        Some(meta) => meta,
        None => return false,
    };
    if !cfg.is_current() {
        let _ = remove_session(chat_id);
        return false;
    }
    let now = now_ms();
    if now.saturating_sub(started_at) > MAX_AGE_MS {
        finalize_removed(client, chat_id, |s| {
            format!("{} — 24h limit, dashboard auto-closed", s.role)
        })
        .await;
        return false;
    }
    let Some(rec) = store.find_by_role(&role).await else {
        finalize_removed(client, chat_id, |s| {
            format!("{} — role offline, dashboard stopped", s.role)
        })
        .await;
        return false;
    };
    let snapshot = snapshot_terminal(&rec).await;
    let action = prepare_tick_action(chat_id, &snapshot);
    run_action(client, action).await;
    dashboards()
        .lock()
        .map(|guard| guard.contains_key(&chat_id))
        .unwrap_or(false)
}

fn prepare_tick_action(chat_id: i64, snapshot: &TerminalSnapshot) -> Option<DashboardAction> {
    let mut guard = dashboards().lock().ok()?;
    let session = guard.get_mut(&chat_id)?;
    feed_new_chunks(session, snapshot);
    let content = build_dashboard_text(&session.parser, snapshot, &session.role, session.line_width);
    let hash = hash_content(&content);
    if hash == session.last_hash {
        session.same_counter += 1;
        if session.same_counter >= MAX_SAME_TICKS {
            let stopped = format!(
                "{content}\n\n(no change for {}s — refresh stopped. /d {} to restart.)",
                (MAX_SAME_TICKS as u64 * REFRESH_MS) / 1000,
                session.role
            );
            let removed = guard.remove(&chat_id)?;
            return Some(DashboardAction::Finalize {
                cfg: removed.cfg,
                message_id: removed.message_id,
                content: stopped,
            });
        }
        return None;
    }
    session.same_counter = 0;
    session.last_hash = hash;
    Some(DashboardAction::Update {
        cfg: session.cfg.clone(),
        message_id: session.message_id,
        content,
    })
}

async fn run_action(client: &reqwest::Client, action: Option<DashboardAction>) {
    let Some(action) = action else { return };
    match action {
        DashboardAction::Update { cfg, message_id, content }
        | DashboardAction::Finalize { cfg, message_id, content } => {
            if cfg.is_current() {
                let _ = edit_message_text(client, &cfg, message_id, &content).await;
            }
        }
    }
}

async fn finalize_removed<F>(client: &reqwest::Client, chat_id: i64, content: F)
where
    F: FnOnce(&DashboardSession) -> String,
{
    let Some(session) = remove_session(chat_id) else { return };
    if session.cfg.is_current() {
        let final_content = content(&session);
        let _ = edit_message_text(client, &session.cfg, session.message_id, &final_content).await;
    }
}

fn remove_session(chat_id: i64) -> Option<DashboardSession> {
    dashboards().lock().ok()?.remove(&chat_id)
}

fn session_meta(chat_id: i64) -> Option<(String, u64, Config)> {
    dashboards()
        .lock()
        .ok()?
        .get(&chat_id)
        .map(|s| (s.role.clone(), s.started_at, s.cfg.clone()))
}

async fn snapshot_terminal(rec: &TerminalRecord) -> TerminalSnapshot {
    let (output_start_chunk, output_buffer) = {
        let buf = rec
            .output_buffer
            .lock()
            .await
            .iter()
            .cloned()
            .collect::<Vec<_>>();
        let start = *rec.output_start_chunk.lock().await;
        (start, buf)
    };
    let role = rec.role.lock().await.clone();
    TerminalSnapshot {
        output_start_chunk,
        output_buffer,
        context_percent: *rec.context_percent.lock().await,
        dispatch_status: rec.dispatch_status.lock().await.clone(),
        last_activity_at: *rec.last_activity_at.lock().await,
        model: model_for_role(&role).unwrap_or_else(|| "?".to_string()),
    }
}

fn feed_new_chunks(session: &mut DashboardSession, snapshot: &TerminalSnapshot) {
    let start_chunk = snapshot.output_start_chunk;
    let total_chunks = start_chunk + snapshot.output_buffer.len();
    if session.next_chunk_index >= total_chunks {
        return;
    }
    if session.next_chunk_index < start_chunk {
        session.parser = new_parser();
        session
            .parser
            .process(snapshot.output_buffer.join("").as_bytes());
        session.next_chunk_index = total_chunks;
        return;
    }
    let start_in_buf = session.next_chunk_index - start_chunk;
    session
        .parser
        .process(snapshot.output_buffer[start_in_buf..].join("").as_bytes());
    session.next_chunk_index = total_chunks;
}

fn seed_chunks(chunks: &[String]) -> &[String] {
    let mut seed_from = chunks.len();
    let mut seed_bytes = 0usize;
    while seed_from > 0 && seed_bytes < SEED_BYTES {
        seed_from -= 1;
        seed_bytes += chunks[seed_from].len();
    }
    &chunks[seed_from..]
}

fn new_parser() -> vt100::Parser {
    vt100::Parser::new(TERM_ROWS, TERM_COLS, TERM_SCROLLBACK)
}

fn hash_content(content: &str) -> u64 {
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    content.hash(&mut hasher);
    hasher.finish()
}

fn build_dashboard_text(
    parser: &vt100::Parser,
    snapshot: &TerminalSnapshot,
    role: &str,
    line_width: Option<usize>,
) -> String {
    let mut filtered = filter_noise(&read_terminal_tail(parser));
    if let Some(width) = line_width {
        filtered = filtered
            .into_iter()
            .map(|line| truncate_line(&line, width))
            .collect();
    }
    if filtered.len() > TAIL_LINES {
        filtered = filtered.split_off(filtered.len() - TAIL_LINES);
    }
    let code = if filtered.is_empty() {
        "(no recent meaningful output)".to_string()
    } else {
        filtered.join("\n").trim().to_string()
    };
    let idle_ms = if snapshot.last_activity_at > 0 {
        now_ms().saturating_sub(snapshot.last_activity_at)
    } else {
        u64::MAX
    };
    let idle = if idle_ms == u64::MAX {
        "never".to_string()
    } else {
        format_duration(idle_ms)
    };
    let chip = if idle_ms < 5_000 {
        "🟢 active"
    } else if snapshot.dispatch_status == "running" || snapshot.dispatch_status == "dispatched" {
        "🟡 working"
    } else {
        "○ idle"
    };
    let mut lines = vec![
        format!("🔄 {role}  {chip}"),
        format!(
            "Context: {}% · Idle: {} · Model: {}",
            snapshot.context_percent, idle, snapshot.model
        ),
        String::new(),
        code,
        String::new(),
        format!("updated {} UTC · /d stop to stop", utc_hms(now_ms())),
    ];
    let mut out = lines.join("\n");
    while out.len() > 3800 && filtered.len() > 5 {
        filtered.remove(0);
        lines[3] = filtered.join("\n");
        out = lines.join("\n");
    }
    out
}

/// Extract clean terminal tail lines using vt100 (shared by `/check` as well).
pub(super) fn clean_terminal_tail(chunks: &[String], max_lines: usize) -> Vec<String> {
    let mut parser = new_parser();
    let seed = seed_chunks(chunks).join("");
    parser.process(seed.as_bytes());
    let (_, cols) = parser.screen().size();
    let mut lines: Vec<String> = parser
        .screen()
        .rows(0, cols)
        .map(|l| l.trim_end().to_string())
        .collect();
    while lines.last().map(|l| l.trim().is_empty()).unwrap_or(false) {
        lines.pop();
    }
    if lines.len() > max_lines {
        lines.split_off(lines.len() - max_lines)
    } else {
        lines
    }
}

fn truncate_line(line: &str, width: usize) -> String {
    let chars: Vec<char> = line.chars().collect();
    if chars.len() <= width {
        return line.to_string();
    }
    let keep = width.saturating_sub(3);
    format!("{}...", chars.into_iter().take(keep).collect::<String>())
}

fn read_terminal_tail(parser: &vt100::Parser) -> Vec<String> {
    let (_, cols) = parser.screen().size();
    let mut lines: Vec<String> = parser.screen().rows(0, cols).collect();
    while lines.last().map(|l| l.trim().is_empty()).unwrap_or(false) {
        lines.pop();
    }
    let want = TAIL_LINES * 4;
    if lines.len() > want {
        lines.split_off(lines.len() - want)
    } else {
        lines
    }
}

fn filter_noise(lines: &[String]) -> Vec<String> {
    lines
        .iter()
        .filter_map(|line| {
            let trimmed = line.trim();
            if is_noise_line(trimmed) {
                None
            } else {
                Some(trimmed.to_string())
            }
        })
        .collect()
}

fn is_noise_line(line: &str) -> bool {
    line.is_empty()
        || contains_spinner_word(line)
        || starts_with_any(line, "🧠⏵●✶✻✽◯◉○✺")
        || is_pure_box_drawing(line)
        || is_short_ellipsis(line)
        || line.to_ascii_lowercase().starts_with("esc to interrupt")
        || line.starts_with("Tip:")
        || line.contains("Hit shift+tab")
        || line.to_ascii_lowercase().contains("bypasspermissions")
        || line
            .chars()
            .all(|c| c.is_ascii_digit() || c.is_whitespace())
        || line.contains("totalLines:")
}

fn is_pure_box_drawing(line: &str) -> bool {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return false;
    }
    const BOX: &str = "╭╮╰╯│─━┃┏┓┛┗║═╔╗╝╚╬╫┄┅┆┇┈┉┊┋";
    trimmed.chars().all(|c| BOX.contains(c) || c.is_whitespace())
}

fn contains_spinner_word(line: &str) -> bool {
    let lower = line.to_ascii_lowercase();
    [
        "thinking",
        "recombobulat",
        "sautéed",
        "sauteed",
        "reticulat",
        "scamper",
        "whisk",
        "glisten",
        "skipping",
        "churned",
        "sashay",
        "effervesc",
        "marinat",
        "confabulat",
        "cogitat",
        "pontificat",
        "befuddl",
        "galumph",
        "brainstorm",
        "ponder",
        "concoct",
        "ruminat",
        "synthesiz",
        "stewing",
        "mulling",
        "distilling",
        "almost done",
        "still thinking",
    ]
    .iter()
    .any(|word| lower.contains(word))
}

fn starts_with_any(line: &str, chars: &str) -> bool {
    line.chars()
        .next()
        .map(|c| chars.contains(c))
        .unwrap_or(false)
}

fn is_short_ellipsis(line: &str) -> bool {
    let len = line.chars().count();
    len <= 30 && (line.ends_with('…') || line.ends_with("..."))
}

fn format_duration(ms: u64) -> String {
    let seconds = ms / 1000;
    if seconds < 60 {
        return format!("{seconds}s");
    }
    let minutes = seconds / 60;
    if minutes < 60 {
        return format!("{}m {}s", minutes, seconds % 60);
    }
    format!("{}h {}m", minutes / 60, minutes % 60)
}

fn utc_hms(ms: u64) -> String {
    let seconds = (ms / 1000) % 86_400;
    format!(
        "{:02}:{:02}:{:02}",
        seconds / 3600,
        (seconds % 3600) / 60,
        seconds % 60
    )
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn model_for_role(role: &str) -> Option<String> {
    let path = dirs::home_dir()?.join(".koolo-deck/state.json");
    let raw = std::fs::read_to_string(path).ok()?;
    let state: Value = serde_json::from_str(&raw).ok()?;
    let roles = state.get("agentRoles")?.as_array()?;
    roles.iter().find_map(|entry| {
        let matches = entry.get("name").and_then(Value::as_str) == Some(role)
            || entry.get("role").and_then(Value::as_str) == Some(role);
        if !matches {
            return None;
        }
        entry
            .get("model")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|model| !model.is_empty())
            .map(ToOwned::to_owned)
            .or_else(|| {
                entry
                    .get("startCommand")
                    .and_then(Value::as_str)
                    .and_then(model_from_start_command)
            })
    })
}

fn model_from_start_command(command: &str) -> Option<String> {
    let mut parts = command.split_whitespace();
    while let Some(part) = parts.next() {
        if part == "--model" {
            return parts.next().map(|s| s.trim_matches(|c| c == '\'' || c == '"').to_string());
        }
        if let Some(model) = part.strip_prefix("--model=") {
            let trimmed = model.trim_matches(|c| c == '\'' || c == '"');
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}
