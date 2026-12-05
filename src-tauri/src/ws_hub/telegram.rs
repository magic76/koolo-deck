//! Opt-in private Telegram remote control. One poller per desktop hub.

mod dashboard;
mod split;

use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::Engine;
use serde_json::{json, Value};

use crate::ws_hub::{handlers::messaging, session::SessionStore};

static LAST_PEER_INDEX: OnceLock<StdMutex<HashMap<usize, String>>> = OnceLock::new();

#[derive(Clone, PartialEq, Eq)]
pub(in crate::ws_hub) struct Config {
    token: String,
    pub(super) chat: i64,
}

impl Config {
    pub(in crate::ws_hub) fn is_current(&self) -> bool {
        config().as_ref() == Some(self)
    }
}

fn config() -> Option<Config> {
    let v = crate::commands_net::telegram_get_full().ok()?;
    if v["enabled"].as_bool() != Some(true) || v["receiveCommands"].as_bool() != Some(true) {
        return None;
    }
    let chat = v["chatId"].as_str()?.parse::<i64>().ok()?;
    let token = v["botToken"].as_str()?;
    let (id, secret) = token.split_once(':')?;
    if chat <= 0
        || id.is_empty()
        || !id.bytes().all(|b| b.is_ascii_digit())
        || secret.is_empty()
        || !secret
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return None;
    }
    Some(Config {
        token: token.into(),
        chat,
    })
}

fn now_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn home_dir() -> Option<PathBuf> {
    dirs::home_dir()
}

fn authorized_text(update: &Value, chat: i64, since: i64, current: i64) -> Option<&str> {
    let msg = update.get("message")?;
    if msg["chat"]["type"].as_str() != Some("private")
        || msg["chat"]["id"].as_i64() != Some(chat)
        || msg["from"]["id"].as_i64() != Some(chat)
        || msg["from"]["is_bot"].as_bool() != Some(false)
    {
        return None;
    }
    let date = msg["date"].as_i64()?;
    if date < since || current.saturating_sub(date) > 120 || date > current.saturating_add(10) {
        return None;
    }
    if msg.get("forward_origin").is_some() || msg.get("forward_date").is_some() {
        return None;
    }
    msg["text"].as_str()
}

fn is_valid_role_target(role: &str) -> bool {
    !role.is_empty() && role != "*" && role != "user" && !role.starts_with("tag:")
}

fn normalize_slash_verb(verb: &str) -> String {
    let base = verb.split('@').next().unwrap_or(verb);
    base.to_ascii_lowercase()
}

#[derive(Debug, PartialEq, Eq)]
enum Command<'a> {
    Help,
    Peers,
    List,
    Plans,
    Send(&'a str, &'a str),
    To(&'a str),
    Sticky(Option<&'a str>),
    Check(&'a str),
    Press(&'a str),
    Explain(&'a str),
    Cancel(Option<&'a str>),
    Restart(Option<&'a str>),
    Model(&'a str),
    Retro(Option<&'a str>),
    Dashboard(&'a str),
    Screenshot(Option<&'a str>),
    Invalid,
}

fn is_routable_input(text: &str) -> bool {
    let t = text.trim_start();
    t.starts_with('/') || t.starts_with('@') || starts_with_ci(t, "to ")
}

fn parse(text: &str) -> Command<'_> {
    let text = text.trim();
    if text.len() > 2000
        || text
            .chars()
            .any(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t'))
    {
        return Command::Invalid;
    }

    // `@role message` shorthand
    if let Some(after_at) = text.strip_prefix('@') {
        let Some((role, body)) = after_at.split_once(char::is_whitespace) else {
            return Command::Invalid;
        };
        let body = body.trim();
        return if is_valid_role_target(role) && !body.is_empty() {
            Command::Send(role, body)
        } else {
            Command::Invalid
        };
    }

    // `to <role|num> <message>` shorthand
    if starts_with_ci(text, "to ") {
        let rest = text[3..].trim();
        return if rest.is_empty() {
            Command::Invalid
        } else {
            Command::To(rest)
        };
    }

    let (raw_verb, raw_rest) = text.split_once(char::is_whitespace).unwrap_or((text, ""));
    let verb = normalize_slash_verb(raw_verb);
    let rest = raw_rest.trim();

    match verb.as_str() {
        "/help" | "/h" | "/?" | "/start" if rest.is_empty() => Command::Help,
        "/peers" | "/p" | "/agents" | "/status" if rest.is_empty() => Command::Peers,
        "/list" | "/l" if rest.is_empty() => Command::List,
        "/plans" if rest.is_empty() => Command::Plans,
        "/send" => {
            let Some((role, body)) = rest.split_once(char::is_whitespace) else {
                return Command::Invalid;
            };
            let body = body.trim();
            if is_valid_role_target(role) && !body.is_empty() {
                Command::Send(role, body)
            } else {
                Command::Invalid
            }
        }
        "/sticky" => {
            if rest.is_empty() {
                Command::Sticky(None)
            } else {
                Command::Sticky(Some(rest))
            }
        }
        "/check" | "/tail" => Command::Check(rest),
        "/press" => Command::Press(raw_rest.trim_start_matches(' ')),
        "/explain" => Command::Explain(rest),
        "/cancel" | "/k" => {
            if rest.is_empty() {
                Command::Cancel(None)
            } else {
                Command::Cancel(Some(rest))
            }
        }
        "/restart" => {
            if rest.is_empty() {
                Command::Restart(None)
            } else {
                Command::Restart(Some(rest))
            }
        }
        "/model" | "/m" => Command::Model(rest),
        "/retro" => {
            if rest.is_empty() {
                Command::Retro(None)
            } else {
                Command::Retro(Some(rest))
            }
        }
        "/dashboard" | "/d" => Command::Dashboard(rest),
        "/screenshot" | "/screen" | "/s" => {
            if rest.is_empty() {
                Command::Screenshot(None)
            } else {
                Command::Screenshot(Some(rest))
            }
        }
        _ => Command::Invalid,
    }
}

enum CmdReply {
    Text(String),
    Silent,
}

async fn request(
    client: &reqwest::Client,
    cfg: &Config,
    method: &str,
    payload: Value,
) -> Result<Value, ()> {
    // Never log the URL or token, including reqwest error strings.
    let response: Value = client
        .post(format!("https://api.telegram.org/bot{}/{method}", cfg.token))
        .json(&payload)
        .send()
        .await
        .map_err(|_| ())?
        .json()
        .await
        .map_err(|_| ())?;
    if response["ok"].as_bool() == Some(true) {
        Ok(response["result"].clone())
    } else {
        Err(())
    }
}

pub(super) async fn send_message_get_id(
    client: &reqwest::Client,
    cfg: &Config,
    text: &str,
) -> Result<i64, ()> {
    let result = request(
        client,
        cfg,
        "sendMessage",
        json!({ "chat_id": cfg.chat, "text": text }),
    )
    .await?;
    result["message_id"].as_i64().ok_or(())
}

pub(super) async fn edit_message_text(
    client: &reqwest::Client,
    cfg: &Config,
    message_id: i64,
    text: &str,
) -> Result<(), ()> {
    request(
        client,
        cfg,
        "editMessageText",
        json!({ "chat_id": cfg.chat, "message_id": message_id, "text": text }),
    )
    .await
    .map(|_| ())
}

async fn send_text_chunked(client: &reqwest::Client, cfg: &Config, text: &str) -> Result<(), ()> {
    let chunks = split::split_for_telegram(text);
    for (idx, chunk) in chunks.iter().enumerate() {
        if !cfg.is_current() {
            return Err(());
        }
        request(
            client,
            cfg,
            "sendMessage",
            json!({ "chat_id": cfg.chat, "text": chunk }),
        )
        .await?;
        if idx + 1 < chunks.len() {
            tokio::time::sleep(Duration::from_millis(split::TELEGRAM_CHUNK_DELAY_MS)).await;
        }
    }
    Ok(())
}

pub(in crate::ws_hub) async fn send_text_direct(cfg: &Config, text: &str) -> Result<(), String> {
    if !cfg.is_current() {
        return Err("Telegram remote control disabled".into());
    }
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(16))
        .build()
        .map_err(|_| "http client build failed".to_string())?;
    send_text_chunked(&client, cfg, text)
        .await
        .map_err(|()| "telegram sendMessage failed".to_string())
}

fn build_multipart_photo(
    chat_id: i64,
    caption: &str,
    photo_bytes: &[u8],
    boundary: &str,
) -> Vec<u8> {
    let mut body = Vec::with_capacity(photo_bytes.len() + 512);
    body.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"chat_id\"\r\n\r\n{chat_id}\r\n"
        )
        .as_bytes(),
    );
    let trimmed_caption: String = caption.chars().take(1024).collect();
    if !trimmed_caption.is_empty() {
        body.extend_from_slice(
            format!(
                "--{boundary}\r\nContent-Disposition: form-data; name=\"caption\"\r\n\r\n{trimmed_caption}\r\n"
            )
            .as_bytes(),
        );
    }
    body.extend_from_slice(
        format!(
            "--{boundary}\r\nContent-Disposition: form-data; name=\"photo\"; filename=\"image.jpg\"\r\nContent-Type: image/jpeg\r\n\r\n"
        )
        .as_bytes(),
    );
    body.extend_from_slice(photo_bytes);
    body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
    body
}

async fn send_photo_bytes(
    client: &reqwest::Client,
    cfg: &Config,
    photo_bytes: &[u8],
    caption: &str,
) -> Result<(), String> {
    if !cfg.is_current() {
        return Err("Telegram remote control disabled".into());
    }
    let boundary = format!("----KooloDeckTg{}", now_ms());
    let body = build_multipart_photo(cfg.chat, caption, photo_bytes, &boundary);
    // Never log the URL or token, including reqwest error strings.
    let resp: Value = client
        .post(format!("https://api.telegram.org/bot{}/sendPhoto", cfg.token))
        .header(
            "content-type",
            format!("multipart/form-data; boundary={boundary}"),
        )
        .body(body)
        .send()
        .await
        .map_err(|_| "telegram sendPhoto request failed".to_string())?
        .json()
        .await
        .map_err(|_| "telegram sendPhoto response parse failed".to_string())?;
    if resp["ok"].as_bool() == Some(true) {
        Ok(())
    } else {
        let desc = resp["description"]
            .as_str()
            .unwrap_or("telegram sendPhoto rejected");
        Err(desc.to_string())
    }
}

pub(in crate::ws_hub) async fn send_photo_base64(
    cfg: &Config,
    b64: &str,
    caption: &str,
) -> Result<(), String> {
    let raw_b64 = b64
        .strip_prefix("data:image/jpeg;base64,")
        .or_else(|| b64.strip_prefix("data:image/png;base64,"))
        .unwrap_or(b64)
        .trim();
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(raw_b64)
        .map_err(|_| "invalid base64 image data".to_string())?;
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(|_| "http client build failed".to_string())?;
    send_photo_bytes(&client, cfg, &bytes, caption).await
}

async fn execute(
    command: Command<'_>,
    store: &SessionStore,
    client: &reqwest::Client,
    cfg: &Config,
) -> CmdReply {
    let sticky = load_sticky_role();
    let default_role = sticky.as_deref();
    match command {
        Command::Help => CmdReply::Text(cmd_help()),
        Command::Invalid => CmdReply::Text("Unknown or invalid command. Use /help.".into()),
        Command::Peers => CmdReply::Text(cmd_peers(store).await),
        Command::List => CmdReply::Text(cmd_list(store).await),
        Command::Plans => CmdReply::Text(cmd_plans(store).await),
        Command::Send(target, body) => {
            let resolved = resolve_role_or_number(target);
            cmd_send(&resolved, body, store, cfg).await
        }
        Command::To(rest) => cmd_to(rest, store, cfg).await,
        Command::Sticky(arg) => CmdReply::Text(cmd_sticky(arg, store).await),
        Command::Check(rest) => CmdReply::Text(cmd_check(rest, default_role, store).await),
        Command::Press(rest) => CmdReply::Text(cmd_press(rest, default_role, store, cfg).await),
        Command::Explain(rest) => CmdReply::Text(cmd_explain(rest, default_role, store, cfg).await),
        Command::Cancel(role_arg) => {
            CmdReply::Text(cmd_cancel(role_arg, default_role, store, cfg).await)
        }
        Command::Restart(role_arg) => {
            CmdReply::Text(cmd_restart(role_arg, default_role, store).await)
        }
        Command::Model(rest) => CmdReply::Text(cmd_model(rest, store).await),
        Command::Retro(days_arg) => CmdReply::Text(cmd_retro(days_arg, store).await),
        Command::Dashboard(rest) => cmd_dashboard(rest, default_role, client, cfg, store).await,
        Command::Screenshot(role_arg) => {
            cmd_screenshot(role_arg, default_role, client, cfg, store).await
        }
    }
}

async fn cmd_send(role: &str, body: &str, store: &SessionStore, cfg: &Config) -> CmdReply {
    if !is_valid_role_target(role) {
        return CmdReply::Text("Choose one running agent role.".into());
    }
    match messaging::send_from_telegram(role, body, store, cfg).await {
        Ok(v) if v["deduplicated"].as_bool() == Some(true) => {
            CmdReply::Text("Duplicate message skipped.".into())
        }
        // Successful delivery is silent; the agent replies via crew MCP.
        Ok(v) if v["delivered"].as_u64() == Some(1) => CmdReply::Silent,
        Ok(_) => CmdReply::Text("Message not delivered.".into()),
        Err(e) => CmdReply::Text(format!("Not delivered: {e}").chars().take(3800).collect()),
    }
}

async fn cmd_to(rest: &str, store: &SessionStore, cfg: &Config) -> CmdReply {
    let roles = live_roles(store).await;
    match resolve_to_routing(rest, &roles) {
        Some((role, body)) => cmd_send(&role, &body, store, cfg).await,
        None => CmdReply::Text("Usage: to <role|number> <message>".into()),
    }
}

fn resolve_to_routing(rest: &str, live_roles: &[String]) -> Option<(String, String)> {
    let mut normalized = rest.trim().to_string();
    if normalized.is_empty() {
        return None;
    }
    let mut parts = normalized.splitn(2, char::is_whitespace);
    if let Some(num) = parts.next().and_then(|s| s.parse::<usize>().ok()) {
        if let Some(role) = resolve_peer_number(num) {
            let tail = parts.next().unwrap_or("").trim();
            if tail.is_empty() {
                return None;
            }
            normalized = format!("{role} {tail}");
        }
    }
    let mut sorted = live_roles.to_vec();
    sorted.sort_by_key(|r| std::cmp::Reverse(r.len()));
    for role in &sorted {
        if let Some(body) = route_tail_for_role(&normalized, role) {
            return Some((role.clone(), body));
        }
    }
    let mut fallback = normalized.splitn(2, char::is_whitespace);
    let role = fallback.next().unwrap_or("");
    let body = fallback.next().unwrap_or("").trim();
    if is_valid_role_target(role) && !body.is_empty() {
        Some((role.to_string(), body.to_string()))
    } else {
        None
    }
}

fn resolve_role_or_number(token: &str) -> String {
    if let Ok(num) = token.parse::<usize>() {
        if let Some(role) = resolve_peer_number(num) {
            return role;
        }
    }
    token.to_string()
}

async fn live_roles(store: &SessionStore) -> Vec<String> {
    let by_role = store.by_role.lock().await;
    let mut roles: Vec<String> = by_role
        .keys()
        .filter(|r| !r.is_empty() && r.as_str() != "user")
        .cloned()
        .collect();
    roles.sort();
    roles
}

struct PeerRow {
    role: String,
    state: PeerState,
    detail: String,
    context_percent: u8,
    task: String,
    has_agent: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PeerState {
    Working,
    Stuck,
    Idle,
    Dead,
}

impl PeerState {
    const fn icon(self) -> &'static str {
        match self {
            PeerState::Working => "🟡",
            PeerState::Stuck => "🔴",
            PeerState::Idle => "⚪",
            PeerState::Dead => "💀",
        }
    }

    const fn label(self) -> &'static str {
        match self {
            PeerState::Working => "working",
            PeerState::Stuck => "STUCK",
            PeerState::Idle => "idle",
            PeerState::Dead => "DEAD",
        }
    }
}

fn classify_peer(dispatch_status: &str, last_progress_at: u64) -> PeerState {
    if dispatch_status == "dead" {
        return PeerState::Dead;
    }
    let is_open = dispatch_status == "dispatched" || dispatch_status == "running";
    if !is_open {
        return PeerState::Idle;
    }
    let now = now_ms();
    if last_progress_at > 0 && now.saturating_sub(last_progress_at) < 3 * 60_000 {
        PeerState::Working
    } else {
        PeerState::Stuck
    }
}

fn state_detail(dispatch_status: &str, last_progress_at: u64) -> String {
    if last_progress_at == 0 {
        return dispatch_status.to_string();
    }
    let age = now_ms().saturating_sub(last_progress_at);
    format!("last tick {} ago", fmt_age(age))
}

async fn peer_rows(store: &SessionStore) -> Vec<PeerRow> {
    let roles = live_roles(store).await;
    let mut rows = Vec::new();
    for role in roles {
        let Some(rec) = store.find_by_role(&role).await else {
            continue;
        };
        let dispatch_status = rec.dispatch_status.lock().await.clone();
        let last_progress_at = *rec.last_progress_at.lock().await;
        let context_percent = *rec.context_percent.lock().await;
        let task = rec.last_task.lock().await.clone();
        let has_agent = rec.pty.has_foreground_agent().await;
        let state = classify_peer(&dispatch_status, last_progress_at);
        rows.push(PeerRow {
            role,
            detail: state_detail(&dispatch_status, last_progress_at),
            state,
            context_percent,
            task,
            has_agent,
        });
    }
    rows
}

fn rebuild_peer_index(rows: &[PeerRow]) {
    let map = LAST_PEER_INDEX.get_or_init(|| StdMutex::new(HashMap::new()));
    if let Ok(mut guard) = map.lock() {
        guard.clear();
        for (idx, row) in rows.iter().enumerate() {
            guard.insert(idx + 1, row.role.clone());
        }
    }
}

fn resolve_peer_number(num: usize) -> Option<String> {
    LAST_PEER_INDEX
        .get_or_init(|| StdMutex::new(HashMap::new()))
        .lock()
        .ok()?
        .get(&num)
        .cloned()
}

async fn cmd_peers(store: &SessionStore) -> String {
    let mut rows = peer_rows(store).await;
    if rows.is_empty() {
        return "No agent terminals. Start an agent in Deck first.".into();
    }
    rows.sort_by(|a, b| a.role.cmp(&b.role));
    rebuild_peer_index(&rows);
    let stuck = rows
        .iter()
        .filter(|row| matches!(row.state, PeerState::Stuck | PeerState::Dead))
        .count();
    let header = if stuck > 0 {
        format!("Peers ({}) — ⚠️ {stuck} stuck/dead:", rows.len())
    } else {
        format!("Peers ({}):", rows.len())
    };
    let lines: Vec<String> = rows
        .iter()
        .enumerate()
        .map(|(idx, row)| {
            let num = idx + 1;
            let agent = if row.has_agent { "" } else { " · no agent" };
            let ctx = if row.context_percent > 0 {
                format!(" · ctx {}%", row.context_percent)
            } else {
                String::new()
            };
            let task = if row.task.is_empty() {
                String::new()
            } else {
                format!(" · \"{}\"", trunc_task(&row.task))
            };
            format!(
                "{} [{num}] {} · {} ({}){agent}{ctx}{task}",
                row.state.icon(),
                row.role,
                row.state.label(),
                row.detail
            )
        })
        .collect();
    format!("{header}\n{}", lines.join("\n"))
}

async fn cmd_list(store: &SessionStore) -> String {
    let mut rows = peer_rows(store).await;
    if rows.is_empty() {
        return "(no peers online)".into();
    }
    rows.sort_by(|a, b| a.role.cmp(&b.role));
    rebuild_peer_index(&rows);
    let lines: Vec<String> = rows
        .iter()
        .enumerate()
        .map(|(idx, row)| {
            let num = idx + 1;
            let suffix = if row.has_agent { "" } else { " (shell)" };
            format!("{} [{num}] {}{suffix}", row.state.icon(), row.role)
        })
        .collect();
    format!("Peers by role ({}):\n{}", rows.len(), lines.join("\n"))
}

async fn cmd_plans(store: &SessionStore) -> String {
    let mut plans: Vec<Value> = store
        .plans
        .lock()
        .await
        .values()
        .filter(|plan| plan.get("status").and_then(Value::as_str) != Some("deleted"))
        .cloned()
        .collect();
    if plans.is_empty() {
        return "(no plans — call plan() from an agent to create one)".into();
    }
    plans.sort_by_key(|plan| {
        std::cmp::Reverse(plan.get("createdAt").and_then(Value::as_u64).unwrap_or(0))
    });
    let blocks: Vec<String> = plans.iter().map(format_plan_block).collect();
    let mut kept = Vec::new();
    let mut bytes = 0usize;
    for block in &blocks {
        let next = block.len() + 2;
        if bytes + next > 3200 {
            break;
        }
        kept.push(block.clone());
        bytes += next;
    }
    let hidden = plans.len().saturating_sub(kept.len());
    let stuck = plans
        .iter()
        .filter(|p| {
            matches!(
                p.get("status").and_then(Value::as_str),
                Some("failed" | "aborted")
            )
        })
        .count();
    let hidden_suffix = if hidden > 0 {
        format!(", newest first, {hidden} older hidden")
    } else {
        String::new()
    };
    let stuck_suffix = if stuck > 0 {
        format!(" — ⚠️ {stuck} failed/aborted")
    } else {
        String::new()
    };
    format!(
        "Plans ({}{}{})\n\n{}",
        plans.len(),
        hidden_suffix,
        stuck_suffix,
        kept.join("\n\n")
    )
}

fn format_plan_block(plan: &Value) -> String {
    let status = plan
        .get("status")
        .and_then(Value::as_str)
        .unwrap_or("pending");
    let badge = match status {
        "approved" => "🟦",
        "executing" => "🟡",
        "completed" => "🟢",
        "failed" => "🔴",
        "aborted" => "⚪",
        _ => "⬛",
    };
    let goal = plan
        .get("goal")
        .and_then(Value::as_str)
        .unwrap_or("(untitled plan)");
    let mut lines = vec![format!("{badge} {goal} · {status}")];
    if let Some(steps) = plan.get("steps").and_then(Value::as_array) {
        for step in steps {
            let step_status = step
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("pending");
            let glyph = match step_status {
                "dispatched" => "➤",
                "running" => "◉",
                "done" => "✓",
                "failed" => "✗",
                "skipped" => "—",
                _ => "·",
            };
            let id = step.get("id").and_then(Value::as_str).unwrap_or("?");
            let assignee = step.get("assignee").and_then(Value::as_str).unwrap_or("?");
            let summary = step.get("summary").and_then(Value::as_str).unwrap_or("");
            lines.push(format!(
                "  {glyph} {id} → {assignee} · {}",
                trunc_for_reply(summary, 50)
            ));
        }
    }
    lines.join("\n")
}

async fn cmd_sticky(arg: Option<&str>, store: &SessionStore) -> String {
    let Some(raw) = arg else {
        let current = load_sticky_role();
        return match current {
            Some(role) => format!(
                "📍 Sticky role: {role}\nUsed as default for /s, /d, /check, /press, /explain, /cancel, /restart.\nUse `/sticky <role>` or `/sticky off`."
            ),
            None => "📍 No sticky role set.\nUsage: /sticky <role> or /sticky off".into(),
        };
    };
    let token = raw.split_whitespace().next().unwrap_or("");
    if token.eq_ignore_ascii_case("off") || token.eq_ignore_ascii_case("clear") {
        return match save_sticky_role(None) {
            Ok(()) => "📍 Sticky role cleared.".into(),
            Err(e) => format!("❌ sticky clear failed: {e}"),
        };
    }
    let resolved = resolve_role_or_number(token);
    if !is_valid_role_target(&resolved) {
        return "❌ Invalid role name.".into();
    }
    if store.find_by_role(&resolved).await.is_none() {
        return format!("❌ no agent with role `{resolved}` is online");
    }
    match save_sticky_role(Some(&resolved)) {
        Ok(()) => format!(
            "📍 Sticky role set to `{resolved}`.\nCommands without a role (/s, /d, /check, /press, /explain, /cancel, /restart) now default to `{resolved}`. Use `/sticky off` to clear."
        ),
        Err(e) => format!("❌ sticky save failed: {e}"),
    }
}

fn load_sticky_role() -> Option<String> {
    let v = crate::commands_net::telegram_get_full().ok()?;
    v.get("stickyRole")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
}

fn save_sticky_role(role: Option<&str>) -> Result<(), String> {
    let path = home_dir()
        .ok_or_else(|| "home directory unavailable".to_string())?
        .join(".koolo-deck/state.json");
    let raw = fs::read_to_string(&path).map_err(|e| format!("read state: {e}"))?;
    let mut state: Value = serde_json::from_str(&raw).map_err(|e| format!("parse state: {e}"))?;
    let root = state
        .as_object_mut()
        .ok_or_else(|| "state.json root is not an object".to_string())?;
    let tg = root.entry("telegram").or_insert_with(|| json!({}));
    let tg_obj = tg
        .as_object_mut()
        .ok_or_else(|| "state.telegram is not an object".to_string())?;
    match role {
        Some(r) => {
            tg_obj.insert("stickyRole".to_string(), json!(r));
        }
        None => {
            tg_obj.remove("stickyRole");
        }
    }
    let next = serde_json::to_string_pretty(&state).map_err(|e| format!("serialize: {e}"))?;
    fs::write(path, next).map_err(|e| format!("write state: {e}"))?;
    Ok(())
}

async fn cmd_check(rest: &str, default_role: Option<&str>, store: &SessionStore) -> String {
    let mut parts = rest.split_whitespace();
    let first = parts.next();
    let second = parts.next();

    if first.is_none() {
        if let Some(consensus) = format_consensus_state() {
            return consensus;
        }
    }

    let (role_opt, line_count) = match (first, second) {
        (Some(a), Some(b)) => {
            let n = b.parse::<usize>().ok().unwrap_or(40).clamp(5, 120);
            (Some(resolve_role_or_number(a)), n)
        }
        (Some(a), None) => {
            if let Ok(n) = a.parse::<usize>() {
                // Could be a line count if sticky is set, or a peer number if not.
                if let Some(sticky) = default_role {
                    (Some(sticky.to_string()), n.clamp(5, 120))
                } else {
                    (Some(resolve_role_or_number(a)), 40)
                }
            } else {
                (Some(a.to_string()), 40)
            }
        }
        (None, _) => (default_role.map(ToOwned::to_owned), 40),
    };

    let Some(role) = role_opt else {
        return "❌ no pending consensus decisions and no role specified. Usage: /check [role] [lines]".into();
    };
    let Some(rec) = store.find_by_role(&role).await else {
        return format!("❌ no agent with role `{role}` is online");
    };
    let chunks: Vec<String> = rec.output_buffer.lock().await.iter().cloned().collect();
    let lines = dashboard::clean_terminal_tail(&chunks, line_count);
    if lines.is_empty() {
        return format!("`{role}` terminal has no output yet");
    }
    format!("`{role}` (last {} lines):\n\n{}", lines.len(), lines.join("\n"))
}

fn format_consensus_state() -> Option<String> {
    let path = home_dir()?.join(".koolo-deck/consensus-state.json");
    let raw = fs::read_to_string(path).ok()?;
    let value: Value = serde_json::from_str(&raw).ok()?;
    let pending = value
        .get("pending")
        .or_else(|| value.get("pendingDecisions"))
        .and_then(Value::as_array)?;
    if pending.is_empty() {
        return None;
    }
    let mut lines = vec![format!("Consensus pending decisions ({}):", pending.len())];
    for item in pending.iter().take(12) {
        let title = item
            .get("title")
            .or_else(|| item.get("question"))
            .or_else(|| item.get("summary"))
            .and_then(Value::as_str)
            .unwrap_or("(untitled decision)");
        let id = item.get("id").and_then(Value::as_str).unwrap_or("?");
        lines.push(format!("- `{id}` {title}"));
    }
    Some(lines.join("\n"))
}

async fn cmd_press(
    rest: &str,
    default_role: Option<&str>,
    store: &SessionStore,
    cfg: &Config,
) -> String {
    let online = live_roles(store).await;
    let first_token = rest.split_whitespace().next().unwrap_or("");
    let resolved_first = resolve_role_or_number(first_token);
    let (role, text) = if !first_token.is_empty()
        && online
            .iter()
            .any(|r| r.eq_ignore_ascii_case(&resolved_first))
    {
        let matched = online
            .iter()
            .find(|r| r.eq_ignore_ascii_case(&resolved_first))
            .cloned()
            .unwrap_or(resolved_first);
        let after = rest
            .splitn(2, char::is_whitespace)
            .nth(1)
            .unwrap_or("")
            .trim();
        (matched, after.to_string())
    } else {
        (
            default_role.map(ToOwned::to_owned).unwrap_or_default(),
            rest.trim().to_string(),
        )
    };
    if role.is_empty() {
        return "❌ no role specified and no sticky role active. Usage: /press [role] [text]".into();
    }
    let Some(rec) = store.find_by_role(&role).await else {
        return format!("❌ no agent with role `{role}` is online");
    };
    if !rec.pty.has_foreground_agent().await {
        return format!("❌ `{role}` has no supported foreground agent");
    }
    if !cfg.is_current() {
        return "❌ Remote control was disabled or changed".into();
    }
    if !text.is_empty() && rec.pty.write(&text).await.is_err() {
        return format!("❌ pty.write failed for `{role}`");
    }
    if rec.pty.write("\r").await.is_err() {
        return format!("❌ pty.write failed for `{role}`");
    }
    if text.is_empty() {
        format!("✓ pressed Enter on `{role}`")
    } else {
        format!("✓ pressed `{role}` with: {}", trunc_for_reply(&text, 60))
    }
}

async fn cmd_explain(
    rest: &str,
    default_role: Option<&str>,
    store: &SessionStore,
    cfg: &Config,
) -> String {
    let online = live_roles(store).await;
    let first_token = rest.split_whitespace().next().unwrap_or("");
    let resolved_first = resolve_role_or_number(first_token);
    let (role, question) = match online
        .iter()
        .find(|r| r.eq_ignore_ascii_case(&resolved_first))
    {
        Some(r) if !first_token.is_empty() => (
            r.clone(),
            rest.splitn(2, char::is_whitespace)
                .nth(1)
                .unwrap_or("")
                .trim()
                .to_string(),
        ),
        _ => (default_role.unwrap_or("").to_string(), rest.to_string()),
    };
    if role.is_empty() {
        return "❌ no role specified and no sticky role active. Usage: /explain [role] [question]"
            .into();
    }
    let Some(rec) = store.find_by_role(&role).await else {
        return format!("❌ no agent with role `{role}` is online");
    };
    if !rec.pty.has_foreground_agent().await {
        return format!("❌ `{role}` has no supported foreground agent");
    }
    if !cfg.is_current() {
        return "❌ Remote control was disabled or changed".into();
    }
    let what = if question.is_empty() {
        "Explain your previous answer".to_string()
    } else {
        format!("Regarding \"{question}\", explain")
    };
    let prompt = format!(
        "{what} clearly as a Markdown card using mcp__crew__show_card: lead with the conclusion, then reasoning and details, with a vertical flowchart or concise (<=3 columns) comparison table if helpful. The card will be rendered and sent back to Telegram automatically; no extra send_message needed."
    );
    crate::ws_hub::handlers::cards::arm_explain(&role, cfg);
    if rec
        .pty
        .write(&format!("\x1b[200~{prompt}\x1b[201~"))
        .await
        .is_err()
    {
        return format!("❌ pty.write failed for `{role}`");
    }
    tokio::time::sleep(Duration::from_millis(150)).await;
    let _ = rec.pty.write("\r").await;
    format!("✓ `{role}` is preparing an explanation card; the image will arrive here when ready.")
}

async fn cmd_cancel(
    role_arg: Option<&str>,
    default_role: Option<&str>,
    store: &SessionStore,
    cfg: &Config,
) -> String {
    let role = role_arg
        .map(resolve_role_or_number)
        .or_else(|| default_role.map(ToOwned::to_owned));
    let Some(role) = role else {
        return "❌ no role specified and no sticky role active. Usage: /cancel [role]".into();
    };
    let Some(rec) = store.find_by_role(&role).await else {
        return format!("❌ no agent with role `{role}` is online");
    };
    if !rec.pty.has_foreground_agent().await {
        return format!("❌ `{role}` has no supported foreground agent");
    }
    if !cfg.is_current() {
        return "❌ Remote control was disabled or changed".into();
    }
    if rec.pty.write("\x1b").await.is_err() {
        return format!("❌ pty.write failed for `{role}`");
    }
    format!("✓ ESC sent to `{role}` — current generation interrupted")
}

async fn cmd_restart(
    role_arg: Option<&str>,
    default_role: Option<&str>,
    store: &SessionStore,
) -> String {
    let role = role_arg
        .map(resolve_role_or_number)
        .or_else(|| default_role.map(ToOwned::to_owned));
    let Some(role) = role else {
        return "❌ no role specified and no sticky role active. Usage: /restart [role]".into();
    };
    if store.find_by_role(&role).await.is_none() {
        return format!("❌ no agent with role `{role}` is online");
    }
    store
        .broadcast_json(&json!({ "type": "kill_worker_request", "role": role }))
        .await;
    store
        .broadcast_json(&json!({ "type": "spawn_worker_request", "role": role, "cwd": "" }))
        .await;
    format!("✓ restart requested for `{role}`")
}

async fn cmd_model(rest: &str, store: &SessionStore) -> String {
    if rest.is_empty() || rest.eq_ignore_ascii_case("list") {
        return "Usage: /model <role> <model>".into();
    }
    let mut parts = rest.splitn(2, char::is_whitespace);
    let raw_role = parts.next().unwrap_or("");
    let model = parts.next().unwrap_or("").trim();
    if raw_role.is_empty() || model.is_empty() {
        return "Usage: /model <role> <model>".into();
    }
    let role = resolve_role_or_number(raw_role);
    let Some(rec) = store.find_by_role(&role).await else {
        return format!("❌ no terminal with role `{role}` is online");
    };
    let payload = json!({ "type": "switch_model", "model": model });
    let text = serde_json::to_string(&payload).unwrap_or_default();
    let mut guard = rec.ws_sink.lock().await;
    if let Some(sink) = guard.as_mut() {
        use futures_util::SinkExt;
        let _ = sink
            .send(tokio_tungstenite::tungstenite::Message::Text(text))
            .await;
        format!("✓ Model switch requested for `{role}` → `{model}`")
    } else {
        format!("❌ terminal `{role}` ws not connected")
    }
}

async fn cmd_retro(days_arg: Option<&str>, store: &SessionStore) -> String {
    let days = match days_arg {
        Some(arg) => match arg.split_whitespace().next().unwrap_or("").parse::<u64>() {
            Ok(n) if (1..=90).contains(&n) => n,
            _ => return "Usage: /retro [days] — days must be 1–90 (default 7)".into(),
        },
        None => 7,
    };
    match crate::ws_hub::handlers::retro::handle_retro_generate(&json!({ "days": days }), store)
        .await
    {
        Ok(v) => v
            .pointer("/data/summary")
            .and_then(Value::as_str)
            .or_else(|| v.get("summary").and_then(Value::as_str))
            .unwrap_or("Retro generated.")
            .to_string(),
        Err(e) => format!("❌ retro failed: {e}"),
    }
}

async fn cmd_dashboard(
    rest: &str,
    default_role: Option<&str>,
    client: &reqwest::Client,
    cfg: &Config,
    store: &SessionStore,
) -> CmdReply {
    let arg = rest.split_whitespace().next().unwrap_or("");
    let parsed_width = rest
        .split_whitespace()
        .nth(1)
        .and_then(|v| v.parse::<usize>().ok())
        .filter(|v| *v > 0);
    let arg_width = arg.parse::<usize>().ok().filter(|v| *v > 0);
    let line_width = parsed_width.or(arg_width);

    if arg.eq_ignore_ascii_case("help") {
        return CmdReply::Text(
            "Usage: /dashboard [role] [line_width] (alias /d)\n/dashboard stop — stop the active dashboard"
                .into(),
        );
    }
    if arg.eq_ignore_ascii_case("stop") {
        let stopped = dashboard::stop_dashboard(client, cfg.chat, true).await;
        return CmdReply::Text(if stopped {
            "Dashboard stopped.".into()
        } else {
            "No active dashboard to stop.".into()
        });
    }
    let role = if arg.is_empty() || arg_width.is_some() {
        default_role.unwrap_or("").to_string()
    } else {
        resolve_role_or_number(arg)
    };
    if role.is_empty() {
        return CmdReply::Text(
            "❌ no role specified and no sticky role active. Usage: /dashboard [role]".into(),
        );
    }
    match dashboard::start_dashboard(client, cfg, &role, line_width, store).await {
        Ok(()) => CmdReply::Silent,
        Err(reason) => CmdReply::Text(format!("❌ dashboard failed: {reason}")),
    }
}

async fn cmd_screenshot(
    role_arg: Option<&str>,
    default_role: Option<&str>,
    client: &reqwest::Client,
    cfg: &Config,
    store: &SessionStore,
) -> CmdReply {
    let role = role_arg
        .map(resolve_role_or_number)
        .or_else(|| default_role.map(ToOwned::to_owned));
    let Some(role) = role else {
        return CmdReply::Text(
            "❌ no role specified and no sticky role active. Usage: /screenshot [role]".into(),
        );
    };
    let Some(rec) = store.find_by_role(&role).await else {
        return CmdReply::Text(format!("❌ no agent with role `{role}` is online"));
    };

    #[cfg(target_os = "macos")]
    let mut native = crate::native_term::capture_session_jpeg_base64(&rec.session_id);
    #[cfg(not(target_os = "macos"))]
    let native: Option<String> = None;

    #[cfg(target_os = "macos")]
    if native.is_none() {
        log::info!("[telegram/screenshot] {role} is not on screen, bringing it forward");
        crate::native_term::activate_app();
        crate::ws_hub::emit_to_renderers(store, "focus_role", json!({ "role": role })).await;
        for _ in 0..80 {
            tokio::time::sleep(Duration::from_millis(100)).await;
            if crate::native_term::session_has_view(&rec.session_id) {
                for _ in 1..=10 {
                    tokio::time::sleep(Duration::from_millis(300)).await;
                    native = crate::native_term::capture_session_jpeg_base64(&rec.session_id);
                    if native.is_some() {
                        break;
                    }
                }
                break;
            }
        }
    }

    let shot = match native {
        Some(b64) => Ok(b64),
        None => {
            crate::ws_hub::handlers::screenshot::capture_full_window_viewport(&role, store).await
        }
    };

    match shot {
        Ok(b64) => {
            let raw_b64 = b64
                .strip_prefix("data:image/jpeg;base64,")
                .or_else(|| b64.strip_prefix("data:image/png;base64,"))
                .unwrap_or(&b64)
                .trim();
            match base64::engine::general_purpose::STANDARD.decode(raw_b64) {
                Ok(bytes) => {
                    let caption = format!("{role} terminal");
                    match send_photo_bytes(client, cfg, &bytes, &caption).await {
                        Ok(()) => CmdReply::Silent,
                        Err(e) => CmdReply::Text(format!("❌ screenshot send failed: {e}")),
                    }
                }
                Err(_) => CmdReply::Text("❌ screenshot decode failed".into()),
            }
        }
        Err(e) => CmdReply::Text(format!("❌ screenshot failed: {e}")),
    }
}

fn route_tail_for_role(rest: &str, role: &str) -> Option<String> {
    if rest.len() <= role.len() || !starts_with_ci(rest, role) {
        return None;
    }
    let after = rest.get(role.len()..)?;
    if !after.starts_with(char::is_whitespace) {
        return None;
    }
    let tail = after.trim_start();
    if tail.is_empty() {
        None
    } else {
        Some(tail.to_string())
    }
}

fn starts_with_ci(value: &str, prefix: &str) -> bool {
    value
        .get(..prefix.len())
        .map(|head| head.eq_ignore_ascii_case(prefix))
        .unwrap_or(false)
}

fn trunc_task(s: &str) -> String {
    trunc_for_reply(&s.split_whitespace().collect::<Vec<_>>().join(" "), 40)
}

fn trunc_for_reply(s: &str, max_chars: usize) -> String {
    if s.chars().count() <= max_chars {
        return s.to_string();
    }
    let keep = max_chars.saturating_sub(1);
    format!("{}…", s.chars().take(keep).collect::<String>())
}

fn fmt_age(ms: u64) -> String {
    if ms < 60_000 {
        format!("{}s", ms / 1000)
    } else if ms < 3_600_000 {
        format!("{}m", ms / 60_000)
    } else {
        format!("{}h", ms / 3_600_000)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Locale {
    En,
    ZhTw,
    ZhCn,
    Vn,
}

fn resolve_locale() -> Locale {
    if let Some(lang) = read_app_lang() {
        match lang.as_str() {
            "en" => return Locale::En,
            "zh-TW" => return Locale::ZhTw,
            "zh-CN" => return Locale::ZhCn,
            "vn" => return Locale::Vn,
            _ => {}
        }
    }
    let env_lang = std::env::var("LANG").unwrap_or_default().to_lowercase();
    if env_lang.starts_with("zh-tw") || env_lang.contains("zh_hant") || env_lang == "zh-hant" {
        Locale::ZhTw
    } else if env_lang.starts_with("zh") {
        Locale::ZhCn
    } else if env_lang.starts_with("vi") {
        Locale::Vn
    } else {
        Locale::En
    }
}

fn read_app_lang() -> Option<String> {
    let raw = fs::read_to_string(home_dir()?.join(".koolo-deck/state.json")).ok()?;
    serde_json::from_str::<Value>(&raw)
        .ok()?
        .get("appLang")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned)
}

fn cmd_help() -> String {
    let lines = match resolve_locale() {
        Locale::En => HELP_EN,
        Locale::ZhTw => HELP_ZH_TW,
        Locale::ZhCn => HELP_ZH_CN,
        Locale::Vn => HELP_VN,
    };
    lines.join("\n")
}

const HELP_EN: &[&str] = &[
    "Koolo Deck — Telegram remote control (private chat only)",
    "",
    "/peers (/p, /agents, /status) — online agents, status & context %",
    "/list (/l) — numbered list of online roles",
    "/send <role|#> <msg> — message a running agent (or `to <role|#> <msg>`, `@role <msg>`)",
    "/s [role] — screenshot agent terminal (alias /screenshot, /screen)",
    "/d [role] [width] — live terminal dashboard (/d stop to stop)",
    "/check [role] [lines] — pending consensus or terminal tail (alias /tail)",
    "/press [role] [text] — send text + Enter to a running agent",
    "/explain [role] [question] — explain as a card, sent back as an image",
    "/cancel [role] — send ESC to interrupt generation (alias /k)",
    "/model <role> <model> — switch model (alias /m)",
    "/restart [role] — restart agent terminal",
    "/sticky [role|off] — set/view/clear default role for commands",
    "/plans — list active and recent plans",
    "/retro [days] — local retrospective report (1–90, default 7)",
    "/help — this message",
];

const HELP_ZH_TW: &[&str] = &[
    "Koolo Deck — Telegram 遠端遙控（僅限私人聊天）",
    "",
    "/peers（/p、/agents、/status）— 查看在線 agent、狀態與 context %",
    "/list（/l）— 編號列出在線角色",
    "/send <角色|編號> <訊息> — 傳訊給執行中的 agent（也可用 `to <角色> <訊息>` 或 `@角色 <訊息>`）",
    "/s [角色] — 截圖 agent 終端（同 /screenshot、/screen）",
    "/d [角色] [寬度] — 即時終端監控（/d stop 停止）",
    "/check [角色] [行數] — 查看待決共識或終端尾端輸出（同 /tail）",
    "/press [角色] [文字] — 輸入文字 + Enter 給執行中的 agent",
    "/explain [角色] [問題] — 用卡片說明並以圖片傳回",
    "/cancel [角色] — 送出 ESC 中斷生成（同 /k）",
    "/model <角色> <模型> — 切換模型（同 /m）",
    "/restart [角色] — 重啟 agent 終端",
    "/sticky [角色|off] — 設定/檢視/清除預設角色",
    "/plans — 查看目前與最近的計畫",
    "/retro [天數] — 本機回顧報告（1–90，預設 7）",
    "/help — 顯示此說明",
];

const HELP_ZH_CN: &[&str] = &[
    "Koolo Deck — Telegram 远程遥控（仅限私人聊天）",
    "",
    "/peers（/p、/agents、/status）— 查看在线 agent、状态与 context %",
    "/list（/l）— 编号列出在线角色",
    "/send <角色|编号> <消息> — 发消息给运行中的 agent（也可用 `to <角色> <消息>` 或 `@角色 <消息>`）",
    "/s [角色] — 截图 agent 终端（同 /screenshot、/screen）",
    "/d [角色] [宽度] — 实时终端监控（/d stop 停止）",
    "/check [角色] [行数] — 查看待决共识或终端尾端输出（同 /tail）",
    "/press [角色] [文字] — 输入文字 + Enter 给运行中的 agent",
    "/explain [角色] [问题] — 用卡片说明并以图片传回",
    "/cancel [角色] — 发送 ESC 中断生成（同 /k）",
    "/model <角色> <模型> — 切换模型（同 /m）",
    "/restart [角色] — 重启 agent 终端",
    "/sticky [角色|off] — 设置/查看/清除默认角色",
    "/plans — 查看当前与最近的计划",
    "/retro [天数] — 本地回顾报告（1–90，默认 7）",
    "/help — 显示此说明",
];

const HELP_VN: &[&str] = &[
    "Koolo Deck — điều khiển từ xa qua Telegram (chỉ chat riêng)",
    "",
    "/peers (/p, /agents, /status) — agent đang online, trạng thái & context %",
    "/list (/l) — danh sách role đánh số",
    "/send <role|#> <msg> — gửi tin tới agent đang chạy (hoặc `to <role> <msg>`, `@role <msg>`)",
    "/s [role] — chụp màn hình terminal agent (/screenshot, /screen)",
    "/d [role] [width] — theo dõi terminal trực tiếp (/d stop để dừng)",
    "/check [role] [lines] — xem consensus hoặc cuối terminal (/tail)",
    "/press [role] [text] — gửi text + Enter tới agent đang chạy",
    "/explain [role] [question] — giải thích bằng thẻ, gửi lại dạng ảnh",
    "/cancel [role] — gửi ESC dừng sinh phản hồi (/k)",
    "/model <role> <model> — đổi model (/m)",
    "/restart [role] — khởi động lại terminal agent",
    "/sticky [role|off] — đặt/xem/xóa role mặc định",
    "/plans — xem các kế hoạch",
    "/retro [days] — báo cáo tổng kết cục bộ (1–90, mặc định 7)",
    "/help — tin nhắn này",
];

pub async fn run(store: Arc<SessionStore>) {
    let Ok(client) = reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .build()
    else {
        return;
    };
    let mut active: Option<Config> = None;
    let mut offset = 0i64;
    let mut since = 0i64;
    loop {
        let Some(cfg) = config() else {
            active = None;
            tokio::time::sleep(Duration::from_secs(3)).await;
            continue;
        };
        if active.as_ref() != Some(&cfg) {
            // Drop backlog at startup/re-enable instead of replaying stale work.
            let Ok(last) = request(
                &client,
                &cfg,
                "getUpdates",
                json!({"offset": -1, "limit": 1, "timeout": 0, "allowed_updates": ["message"]}),
            )
            .await
            else {
                log::warn!("[telegram] unable to initialize command polling; check bot/webhook/other poller");
                tokio::time::sleep(Duration::from_secs(10)).await;
                continue;
            };
            offset = last
                .as_array()
                .and_then(|a| a.last())
                .and_then(|u| u["update_id"].as_i64())
                .map(|id| id.saturating_add(1))
                .unwrap_or(0);
            since = now_secs();
            active = Some(cfg.clone());
        }
        let Ok(updates) = request(
            &client,
            &cfg,
            "getUpdates",
            json!({"offset": offset, "limit": 20, "timeout": 10, "allowed_updates": ["message"]}),
        )
        .await
        else {
            log::warn!("[telegram] command polling failed; check bot/webhook/other poller");
            tokio::time::sleep(Duration::from_secs(10)).await;
            continue;
        };
        let Some(updates) = updates.as_array() else {
            tokio::time::sleep(Duration::from_secs(3)).await;
            continue;
        };
        for update in updates {
            if config().as_ref() != Some(&cfg) {
                active = None;
                break;
            }
            let Some(id) = update["update_id"].as_i64() else {
                continue;
            };
            if id < offset {
                continue;
            }
            offset = id.saturating_add(1);
            let Some(text) = authorized_text(update, cfg.chat, since, now_secs()) else {
                continue;
            };
            if !is_routable_input(text) {
                continue;
            }
            match execute(parse(text), &store, &client, &cfg).await {
                CmdReply::Text(response) => {
                    if config().as_ref() == Some(&cfg)
                        && send_text_chunked(&client, &cfg, &response).await.is_err()
                    {
                        log::warn!("[telegram] command acknowledgement failed (not retried)");
                    }
                }
                CmdReply::Silent => {}
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn update(chat: i64, sender: i64, kind: &str, date: i64) -> Value {
        json!({"message":{"chat":{"type":kind,"id":chat},"from":{"id":sender,"is_bot":false},"date":date,"text":"/agents"}})
    }

    #[test]
    fn private_sender_only_and_fresh() {
        assert_eq!(
            authorized_text(&update(42, 42, "private", 100), 42, 90, 110),
            Some("/agents")
        );
        assert!(authorized_text(&update(42, 43, "private", 100), 42, 90, 110).is_none());
        assert!(authorized_text(&update(42, 42, "group", 100), 42, 90, 110).is_none());
        assert!(authorized_text(&update(43, 43, "private", 100), 42, 90, 110).is_none());
        assert!(authorized_text(&update(42, 42, "private", 89), 42, 90, 110).is_none());
        assert!(authorized_text(&update(42, 42, "private", 100), 42, 90, 300).is_none());
        let mut forwarded = update(42, 42, "private", 100);
        forwarded["message"]["forward_origin"] = json!({});
        assert!(authorized_text(&forwarded, 42, 90, 110).is_none());
    }

    #[test]
    fn commands_are_explicit_unicast_and_no_control_sequences() {
        assert_eq!(
            parse("/send dev 修正這個問題"),
            Command::Send("dev", "修正這個問題")
        );
        assert_eq!(parse("@dev fix this"), Command::Send("dev", "fix this"));
        assert_eq!(parse("to dev fix this"), Command::To("dev fix this"));
        assert_eq!(parse("TO 1 hello"), Command::To("1 hello"));
        assert_eq!(parse("/status"), Command::Peers);
        assert_eq!(parse("/peers"), Command::Peers);
        assert_eq!(parse("/p"), Command::Peers);
        assert_eq!(parse("/peers@my_crew_bot"), Command::Peers);
        assert_eq!(parse("/list"), Command::List);
        assert_eq!(parse("/l"), Command::List);
        assert_eq!(parse("/plans"), Command::Plans);
        assert_eq!(parse("/help"), Command::Help);
        assert_eq!(parse("/h"), Command::Help);
        assert_eq!(parse("/?"), Command::Help);
        assert_eq!(parse("/start"), Command::Help);
        for bad in [
            "/send",
            "/send * x",
            "/send tag:dev x",
            "/send user x",
            "@* x",
            "@tag:dev x",
            "@user x",
            "/exec ls",
            "/cost",
            "/groups",
            "/sticky-group dev",
            "/send dev \x1b[201~",
        ] {
            assert_eq!(parse(bad), Command::Invalid, "expected Invalid for {bad:?}");
        }
    }

    #[test]
    fn parses_ported_control_commands() {
        assert_eq!(parse("/s"), Command::Screenshot(None));
        assert_eq!(parse("/s dev"), Command::Screenshot(Some("dev")));
        assert_eq!(parse("/screenshot dev"), Command::Screenshot(Some("dev")));
        assert_eq!(parse("/screen dev"), Command::Screenshot(Some("dev")));
        assert_eq!(parse("/d"), Command::Dashboard(""));
        assert_eq!(parse("/d dev 60"), Command::Dashboard("dev 60"));
        assert_eq!(parse("/dashboard stop"), Command::Dashboard("stop"));
        assert_eq!(parse("/check"), Command::Check(""));
        assert_eq!(parse("/check dev 80"), Command::Check("dev 80"));
        assert_eq!(parse("/tail dev"), Command::Check("dev"));
        assert_eq!(parse("/press dev yes"), Command::Press("dev yes"));
        assert_eq!(parse("/press"), Command::Press(""));
        assert_eq!(parse("/explain dev why"), Command::Explain("dev why"));
        assert_eq!(parse("/cancel dev"), Command::Cancel(Some("dev")));
        assert_eq!(parse("/k"), Command::Cancel(None));
        assert_eq!(parse("/restart dev"), Command::Restart(Some("dev")));
        assert_eq!(parse("/m dev opus"), Command::Model("dev opus"));
        assert_eq!(parse("/model dev sonnet"), Command::Model("dev sonnet"));
        assert_eq!(parse("/retro"), Command::Retro(None));
        assert_eq!(parse("/retro 14"), Command::Retro(Some("14")));
        assert_eq!(parse("/sticky"), Command::Sticky(None));
        assert_eq!(parse("/sticky dev"), Command::Sticky(Some("dev")));
        assert_eq!(parse("/sticky off"), Command::Sticky(Some("off")));
    }

    #[test]
    fn routable_input_ignores_plain_text() {
        assert!(is_routable_input("/help"));
        assert!(is_routable_input("@dev hi"));
        assert!(is_routable_input("to dev hi"));
        assert!(is_routable_input("To 1 hi"));
        assert!(!is_routable_input("hello there"));
        assert!(!is_routable_input("tomorrow is fine"));
    }

    #[test]
    fn resolve_to_routing_prefers_longest_live_role() {
        let roles = vec!["crew".to_string(), "crew maintainer".to_string()];
        assert_eq!(
            resolve_to_routing("crew maintainer fix it", &roles),
            Some(("crew maintainer".to_string(), "fix it".to_string()))
        );
        assert_eq!(
            resolve_to_routing("crew fix it", &roles),
            Some(("crew".to_string(), "fix it".to_string()))
        );
        assert_eq!(resolve_to_routing("* broadcast", &roles), None);
        assert_eq!(resolve_to_routing("tag:dev hi", &roles), None);
        assert_eq!(resolve_to_routing("user hi", &roles), None);
    }

    #[test]
    fn multipart_photo_contains_chat_caption_and_jpeg() {
        let body = build_multipart_photo(12345, "dev terminal", b"\xFF\xD8\xFF", "BOUND");
        let text = String::from_utf8_lossy(&body);
        assert!(text.contains("--BOUND\r\nContent-Disposition: form-data; name=\"chat_id\"\r\n\r\n12345\r\n"));
        assert!(text.contains("name=\"caption\"\r\n\r\ndev terminal\r\n"));
        assert!(text.contains("name=\"photo\"; filename=\"image.jpg\"\r\nContent-Type: image/jpeg\r\n\r\n"));
        assert!(text.ends_with("--BOUND--\r\n"));
    }
}
