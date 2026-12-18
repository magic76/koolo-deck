//! Opt-in private Slack Socket Mode remote control and outbound notifications.
//! Uses outbound WebSocket (`apps.connections.open` + `tokio-tungstenite`) so no
//! public HTTPS webhook or tunnel is required. Shares command semantics and A3
//! Blocked Guard with `telegram.rs`.

use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::Engine;
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio_tungstenite::tungstenite::Message as WsMessage;

use crate::ws_hub::{
    agent_detection,
    handlers::messaging,
    session::SessionStore,
    telegram,
};

const MAX_SLACK_CHUNK_BYTES: usize = 3600;

#[derive(Clone, PartialEq, Eq)]
pub(in crate::ws_hub) struct Config {
    pub(super) bot_token: String,
    pub(super) app_token: String,
    pub(super) channel_id: String,
    pub(super) channel_ids: Vec<String>,
    pub(super) allowed_user_ids: Vec<String>,
}

impl Config {
    pub(in crate::ws_hub) fn is_current(&self) -> bool {
        remote_config().as_ref().is_some_and(|cur| {
            cur.bot_token == self.bot_token
                && cur.app_token == self.app_token
                && cur.channel_ids == self.channel_ids
                && cur.allowed_user_ids == self.allowed_user_ids
        })
    }

    fn for_channel(&self, channel_id: &str) -> Self {
        let mut copy = self.clone();
        copy.channel_id = channel_id.to_string();
        copy
    }
}

fn parse_id_list(raw: &str) -> Vec<String> {
    raw.split(|c: char| c == ',' || c == ';' || c.is_whitespace())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .collect()
}

#[derive(Clone)]
struct OutboundConfig {
    bot_token: String,
    channel_id: String,
}

fn outbound_config() -> Option<OutboundConfig> {
    let v = crate::commands_net::slack_get_full().ok()?;
    if v["enabled"].as_bool() != Some(true) {
        return None;
    }
    let bot_token = v["botToken"].as_str()?.trim().to_string();
    let channel_id = parse_id_list(v["channelId"].as_str()?).into_iter().next()?;
    if !bot_token.starts_with("xoxb-") || channel_id.is_empty() {
        return None;
    }
    Some(OutboundConfig {
        bot_token,
        channel_id,
    })
}

fn remote_config() -> Option<Config> {
    let v = crate::commands_net::slack_get_full().ok()?;
    if v["enabled"].as_bool() != Some(true) || v["receiveCommands"].as_bool() != Some(true) {
        return None;
    }
    let bot_token = v["botToken"].as_str()?.trim().to_string();
    let app_token = v["appToken"].as_str()?.trim().to_string();
    let channel_ids = parse_id_list(v["channelId"].as_str()?);
    let allowed_user_ids = parse_id_list(v["allowedUserId"].as_str()?);
    let primary_channel = channel_ids.first()?.clone();
    if !bot_token.starts_with("xoxb-")
        || !app_token.starts_with("xapp-")
        || allowed_user_ids.is_empty()
    {
        return None;
    }
    Some(Config {
        bot_token,
        app_token,
        channel_id: primary_channel,
        channel_ids,
        allowed_user_ids,
    })
}

fn now_secs() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs_f64()
}

/// Fire-and-forget outbound notification when an agent calls `send_message(to: "user", ...)`.
pub(in crate::ws_hub) fn notify_user_message(from_role: &str, content: &str, priority: &str) {
    let Some(cfg) = outbound_config() else {
        return;
    };
    let prefix = if priority == "urgent" {
        format!("🚨 *[{from_role}]* ")
    } else {
        format!("*[{from_role}]* ")
    };
    let text = format!("{prefix}{content}");
    tokio::spawn(async move {
        let client = reqwest::Client::new();
        let _ = post_text(&client, &cfg.bot_token, &cfg.channel_id, &text).await;
    });
}

pub(in crate::ws_hub) async fn send_text_direct(cfg: &Config, text: &str) -> Result<(), String> {
    let client = reqwest::Client::new();
    post_text(&client, &cfg.bot_token, &cfg.channel_id, text).await
}

/// Upload a base64-encoded JPEG image to Slack via the 3-step External Upload API.
/// Requires `files:write` Bot Token scope in the Slack App.
pub(in crate::ws_hub) async fn send_photo_base64(
    cfg: &Config,
    jpeg_b64: &str,
    caption: &str,
) -> Result<(), String> {
    let raw_b64 = jpeg_b64
        .strip_prefix("data:image/jpeg;base64,")
        .or_else(|| jpeg_b64.strip_prefix("data:image/png;base64,"))
        .unwrap_or(jpeg_b64);
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(raw_b64)
        .map_err(|e| format!("invalid image base64: {e}"))?;
    let client = reqwest::Client::new();
    let filename = "koolo-deck.jpg";

    // Step 1: get upload URL
    let step1: Value = client
        .post("https://slack.com/api/files.getUploadURLExternal")
        .bearer_auth(&cfg.bot_token)
        .form(&[
            ("filename", filename),
            ("length", &bytes.len().to_string()),
        ])
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .map_err(|e| format!("slack getUploadURLExternal failed: {e}"))?
        .json()
        .await
        .map_err(|e| format!("slack getUploadURLExternal parse failed: {e}"))?;
    if step1.get("ok").and_then(Value::as_bool) != Some(true) {
        let err = step1
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("unknown_error");
        return Err(format!("files.getUploadURLExternal error: {err} (check files:write scope)"));
    }
    let upload_url = step1
        .get("upload_url")
        .and_then(Value::as_str)
        .ok_or("missing upload_url")?;
    let file_id = step1
        .get("file_id")
        .and_then(Value::as_str)
        .ok_or("missing file_id")?;

    // Step 2: upload raw JPEG bytes
    let up_res = client
        .post(upload_url)
        .header("Content-Type", "image/jpeg")
        .body(bytes)
        .timeout(Duration::from_secs(30))
        .send()
        .await
        .map_err(|e| format!("slack file upload failed: {e}"))?;
    if !up_res.status().is_success() {
        return Err(format!("slack file upload HTTP {}", up_res.status()));
    }

    // Step 3: complete upload & share in channel
    let step3: Value = client
        .post("https://slack.com/api/files.completeUploadExternal")
        .bearer_auth(&cfg.bot_token)
        .json(&json!({
            "files": [{ "id": file_id, "title": caption }],
            "channel_id": cfg.channel_id,
            "initial_comment": caption,
        }))
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .map_err(|e| format!("slack completeUploadExternal failed: {e}"))?
        .json()
        .await
        .map_err(|e| format!("slack completeUploadExternal parse failed: {e}"))?;
    if step3.get("ok").and_then(Value::as_bool) != Some(true) {
        let err = step3
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("unknown_error");
        return Err(format!("files.completeUploadExternal error: {err}"));
    }
    Ok(())
}

fn split_slack_text(text: &str, max_bytes: usize) -> Vec<String> {
    if text.len() <= max_bytes {
        return vec![text.to_string()];
    }
    let mut chunks = Vec::new();
    let mut rest = text;
    while !rest.is_empty() {
        if rest.len() <= max_bytes {
            chunks.push(rest.to_string());
            break;
        }
        let mut cut = max_bytes;
        while cut > 0 && !rest.is_char_boundary(cut) {
            cut -= 1;
        }
        if cut == 0 {
            break;
        }
        if let Some(nl) = rest[..cut].rfind('\n') {
            if nl > max_bytes / 2 {
                cut = nl + 1;
            }
        }
        chunks.push(rest[..cut].to_string());
        rest = &rest[cut..];
    }
    chunks
}

async fn post_text(
    client: &reqwest::Client,
    bot_token: &str,
    channel_id: &str,
    text: &str,
) -> Result<(), String> {
    for chunk in split_slack_text(text, MAX_SLACK_CHUNK_BYTES) {
        let res = client
            .post("https://slack.com/api/chat.postMessage")
            .bearer_auth(bot_token)
            .json(&json!({
                "channel": channel_id,
                "text": chunk,
            }))
            .timeout(Duration::from_secs(15))
            .send()
            .await
            .map_err(|e| format!("slack chat.postMessage error: {e}"))?;
        let body: Value = res
            .json()
            .await
            .map_err(|e| format!("slack chat.postMessage parse error: {e}"))?;
        if body.get("ok").and_then(Value::as_bool) != Some(true) {
            let err = body
                .get("error")
                .and_then(Value::as_str)
                .unwrap_or("unknown_error");
            return Err(format!("slack chat.postMessage failed: {err}"));
        }
    }
    Ok(())
}

async fn open_socket_url(client: &reqwest::Client, app_token: &str) -> Result<String, String> {
    let res = client
        .post("https://slack.com/api/apps.connections.open")
        .bearer_auth(app_token)
        .timeout(Duration::from_secs(15))
        .send()
        .await
        .map_err(|e| format!("apps.connections.open failed: {e}"))?;
    let body: Value = res
        .json()
        .await
        .map_err(|e| format!("apps.connections.open parse failed: {e}"))?;
    if body.get("ok").and_then(Value::as_bool) != Some(true) {
        let err = body
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("unknown_error");
        return Err(format!("apps.connections.open error: {err}"));
    }
    body.get("url")
        .and_then(Value::as_str)
        .filter(|u| u.starts_with("wss://"))
        .map(String::from)
        .ok_or_else(|| "apps.connections.open missing wss url".into())
}

/// Authorize an inbound Slack Events API envelope against strict owner/channel/freshness rules.
/// Returns `(channel_id, text)` on success.
fn authorized_event<'a>(
    envelope: &'a Value,
    cfg: &Config,
    since_secs: f64,
    current_secs: f64,
) -> Option<(&'a str, &'a str)> {
    if envelope.get("type").and_then(Value::as_str) != Some("events_api") {
        return None;
    }
    let event = envelope.get("payload")?.get("event")?;
    let ev_type = event.get("type").and_then(Value::as_str)?;
    if ev_type != "message" && ev_type != "app_mention" {
        return None;
    }
    if event.get("bot_id").is_some()
        || event
            .get("subtype")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.is_empty())
    {
        return None;
    }
    let channel = event.get("channel").and_then(Value::as_str)?;
    if !cfg.channel_ids.iter().any(|c| c == channel) {
        return None;
    }
    let user = event.get("user").and_then(Value::as_str)?;
    if !cfg.allowed_user_ids.iter().any(|u| u == user) {
        return None;
    }
    let ts: f64 = event.get("ts").and_then(Value::as_str)?.parse().ok()?;
    if ts < since_secs - 2.0 || (current_secs - ts) > 120.0 || ts > current_secs + 15.0 {
        return None;
    }
    let text = event.get("text").and_then(Value::as_str)?;
    Some((channel, text))
}

#[derive(Debug, PartialEq, Eq)]
enum Command<'a> {
    Help,
    Peers,
    List,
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
    Screenshot(Option<&'a str>),
    Plain(&'a str),
    Ignore,
}

fn strip_leading_bot_mention(mut text: &str) -> &str {
    loop {
        let trimmed = text.trim_start();
        if let Some(rest) = trimmed.strip_prefix("<@") {
            if let Some(close) = rest.find('>') {
                let id = &rest[..close];
                if !id.is_empty() && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') {
                    text = &rest[close + 1..];
                    continue;
                }
            }
        }
        return trimmed;
    }
}

fn strip_optional_do_prefix(text: &str) -> &str {
    let t = text.trim_start();
    if t.len() >= 3
        && t[..2].eq_ignore_ascii_case("do")
        && t.as_bytes()[2].is_ascii_whitespace()
    {
        t[3..].trim_start()
    } else {
        t
    }
}

fn is_valid_role(role: &str) -> bool {
    !role.is_empty()
        && role != "*"
        && role != "user"
        && !role.starts_with("tag:")
        && role
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_' || b == b'.')
}

fn parse_command(raw: &str) -> Command<'_> {
    let text = strip_leading_bot_mention(raw).trim();
    if text.is_empty()
        || text.len() > 2000
        || text
            .chars()
            .any(|c| c.is_control() && c != '\n' && c != '\r' && c != '\t')
    {
        return Command::Ignore;
    }

    let text = strip_optional_do_prefix(text);
    if text.is_empty() {
        return Command::Ignore;
    }

    // Shorthand: @role message
    if let Some(rest) = text.strip_prefix('@') {
        if let Some((role, body)) = split_first_token(rest) {
            let body = body.trim();
            if is_valid_role(role) && !body.is_empty() {
                return Command::Send(role, body);
            }
        }
        return Command::Ignore;
    }

    let (verb_raw, rest) = match split_first_token(text) {
        Some(pair) => pair,
        None => (text, ""),
    };
    let verb = verb_raw.trim_start_matches('/').to_ascii_lowercase();
    let rest = rest.trim();

    match verb.as_str() {
        "help" | "h" | "?" | "start" if rest.is_empty() => Command::Help,
        "peers" | "p" | "agents" | "status" if rest.is_empty() => Command::Peers,
        "list" | "l" if rest.is_empty() => Command::List,
        "to" if !rest.is_empty() => Command::To(rest),
        "send" => {
            if let Some((role, body)) = split_first_token(rest) {
                let body = body.trim();
                if is_valid_role(role) && !body.is_empty() {
                    return Command::Send(role, body);
                }
            }
            Command::Help
        }
        "sticky" => Command::Sticky((!rest.is_empty()).then_some(rest)),
        "check" | "tail" => Command::Check(rest),
        "press" => Command::Press(rest),
        "explain" => Command::Explain(rest),
        "cancel" | "k" => Command::Cancel((!rest.is_empty()).then_some(rest)),
        "restart" => Command::Restart((!rest.is_empty()).then_some(rest)),
        "model" | "m" => Command::Model(rest),
        "retro" => Command::Retro((!rest.is_empty()).then_some(rest)),
        "screenshot" | "screen" | "s" => Command::Screenshot((!rest.is_empty()).then_some(rest)),
        _ => Command::Plain(text),
    }
}

fn split_first_token(s: &str) -> Option<(&str, &str)> {
    let s = s.trim_start();
    if s.is_empty() {
        return None;
    }
    match s.find(char::is_whitespace) {
        Some(idx) => Some((&s[..idx], s[idx..].trim_start())),
        None => Some((s, "")),
    }
}

fn parse_press_keys(keys: &str) -> Result<String, String> {
    let mut out = String::new();
    for tok in keys.split_whitespace() {
        match tok.to_ascii_lowercase().as_str() {
            "enter" | "return" | "cr" => out.push('\r'),
            "esc" | "escape" => out.push('\x1b'),
            "tab" => out.push('\t'),
            "space" => out.push(' '),
            "up" => out.push_str("\x1b[A"),
            "down" => out.push_str("\x1b[B"),
            "right" => out.push_str("\x1b[C"),
            "left" => out.push_str("\x1b[D"),
            "ctrl+c" | "ctrl-c" => out.push('\x03'),
            _ if tok.len() <= 8
                && tok
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'y' | b'n' | b'-' | b'_')) =>
            {
                out.push_str(tok);
            }
            _ => return Err(format!("unsupported key token: {tok}")),
        }
    }
    if out.is_empty() {
        return Err("no keys provided".into());
    }
    Ok(out)
}

fn help_text() -> &'static str {
    concat!(
        "*Koolo Deck Slack Commands* (支援省略 `/` 或加 `do ` 前綴，例如 `do h`、`do p`、`do s`)\n",
        "• `h` / `help` — 顯示說明\n",
        "• `p` / `peers` / `status` — 列出線上角色與編號\n",
        "• `l` / `list` — 精簡角色清單\n",
        "• `send <role> <msg>` / `@<role> <msg>` / `to <role|編號> <msg>` — 傳送訊息（受 A3 Blocked Guard 保護）\n",
        "• `sticky [role|off]` — 鎖定預設角色（鎖定後直接打字就會送到該角色，指令也可省角色名）\n",
        "• `check [role] [lines]` / `tail` — 看終端機輸出\n",
        "• `s [role]` / `screenshot` — 截取角色終端機畫面並傳圖（需 `files:write` scope）\n",
        "• `explain [role] <問題>` — 請角色產出 Markdown 圖卡並傳回 Slack（需 `files:write` scope）\n",
        "• `press [role] <keys>` — 直接送按鍵回應核准框（例：`press koolo 1 enter`、`down enter`、`esc`）\n",
        "• `cancel [role]` / `k [role]` — 送出 Esc 取消\n",
        "• `restart [role]` — 重啟角色\n",
        "• `model <role> <model>` / `m` — 切換模型\n",
        "• `retro [days]` — 產生回顧摘要"
    )
}

async fn send_to_role(role: &str, body: &str, store: &SessionStore, cfg: &Config) -> String {
    match messaging::send_from_slack(role, body, store, cfg).await {
        Ok(v) if v["delivered"].as_u64() == Some(1) => format!("✓ Sent to `{role}`."),
        Ok(_) => format!("Message not delivered to `{role}`."),
        Err(e) if agent_detection::is_after_paste(&e) => format!(
            "⚠️ Text was pasted into `{role}`, but Enter was blocked. Residual text may remain — run `check {role}` and clear or deliberately submit it before retrying."
        ),
        Err(e) if messaging::is_agent_blocked(&e) => format!(
            "⛔ Not delivered: `{role}` is waiting for approval/input. Run `check {role}`, then use `press {role} ...` or `cancel {role}` deliberately and resend."
        ),
        Err(e) => format!("✗ Not delivered to `{role}`: {e}"),
    }
}

async fn cmd_explain_slack(
    rest: &str,
    default_role: Option<&str>,
    store: &SessionStore,
    cfg: &Config,
) -> String {
    let mut parts = rest.splitn(2, char::is_whitespace);
    let first = parts.next().unwrap_or("");
    let second = parts.next().unwrap_or("").trim();

    let (role, what) = if !first.is_empty() && store.find_by_role(&telegram::resolve_role_or_number(first)).await.is_some() {
        let r = telegram::resolve_role_or_number(first);
        let w = if second.is_empty() {
            "Explain the current state and plan"
        } else {
            second
        };
        (r, w)
    } else if let Some(def) = default_role {
        let w = if rest.trim().is_empty() {
            "Explain the current state and plan"
        } else {
            rest.trim()
        };
        (def.to_string(), w)
    } else {
        return "Usage: explain <role> [what] (or set `sticky <role>` first)".into();
    };

    let Some(rec) = store.find_by_role(&role).await else {
        return format!("❌ no agent with role `{role}` is online");
    };
    if !rec.pty.has_foreground_agent().await {
        return format!("❌ `{role}` has no active foreground CLI");
    }
    let prompt = format!(
        "{what} clearly as a Markdown card using mcp__crew__show_card: lead with the conclusion, then reasoning and details, with a vertical flowchart or concise (<=3 columns) comparison table if helpful. The card will be rendered and sent back to Slack automatically; no extra send_message needed."
    );
    let result: Result<(), String> = async {
        rec.agent_guard().await?;
        rec.agent_write(&format!("\x1b[200~{prompt}\x1b[201~")).await?;
        tokio::time::sleep(Duration::from_millis(150)).await;
        if !cfg.is_current() || !rec.pty.has_foreground_agent().await {
            return Err(agent_detection::after_paste(
                "Remote control changed or agent left foreground".into(),
                false,
            ));
        }
        rec.agent_write("\r")
            .await
            .map_err(|e| agent_detection::after_paste(e, false))?;
        crate::ws_hub::handlers::cards::arm_explain_slack(&role, cfg);
        Ok(())
    }
    .await;

    match result {
        Ok(()) => format!("✓ `{role}` is preparing an explanation card; it will arrive in Slack when ready."),
        Err(e) if agent_detection::is_after_paste(&e) => format!(
            "❌ Text was pasted into `{role}`, but Enter was blocked. Run `check {role}` and clear/submit residual input before retrying."
        ),
        Err(e) if messaging::is_agent_blocked(&e) => format!(
            "⛔ `{role}` is waiting for approval/input. Use `press {role} ...` or `cancel {role}` deliberately, then retry."
        ),
        Err(e) => format!("❌ explain failed for `{role}`: {e}"),
    }
}

async fn handle_command(cmd: Command<'_>, store: &SessionStore, cfg: &Config) -> Option<String> {
    let sticky = telegram::load_sticky_role();
    let default_role = sticky.as_deref();

    match cmd {
        Command::Ignore => None,
        Command::Help => Some(help_text().to_string()),
        Command::Peers => Some(telegram::cmd_peers(store).await),
        Command::List => Some(telegram::cmd_list(store).await),
        Command::Sticky(arg) => Some(telegram::cmd_sticky(arg, store).await),
        Command::Check(rest) => Some(telegram::cmd_check(rest, default_role, store).await),
        Command::Restart(arg) => Some(telegram::cmd_restart(arg, default_role, store).await),
        Command::Model(rest) => Some(telegram::cmd_model(rest, store).await),
        Command::Retro(arg) => Some(telegram::cmd_retro(arg, store).await),
        Command::Explain(rest) => Some(cmd_explain_slack(rest, default_role, store, cfg).await),
        Command::Send(role, body) => {
            let resolved = telegram::resolve_role_or_number(role);
            Some(send_to_role(&resolved, body, store, cfg).await)
        }
        Command::To(rest) => {
            let Some((raw_role, body)) = split_first_token(rest) else {
                return Some("Usage: to <role|number> <message>".into());
            };
            let body = body.trim();
            if body.is_empty() {
                return Some("Usage: to <role|number> <message>".into());
            }
            let resolved = telegram::resolve_role_or_number(raw_role);
            Some(send_to_role(&resolved, body, store, cfg).await)
        }
        Command::Plain(text) => {
            let role = default_role?;
            Some(send_to_role(role, text, store, cfg).await)
        }
        Command::Press(rest) => {
            if !cfg.is_current() {
                return Some("✗ Remote control was disabled or changed.".into());
            }
            let (role, keys) = match split_first_token(rest) {
                Some((first, tail)) if !tail.trim().is_empty() => {
                    let cand = telegram::resolve_role_or_number(first);
                    if store.find_by_role(&cand).await.is_some() {
                        (cand, tail.trim())
                    } else if let Some(def) = default_role {
                        (def.to_string(), rest)
                    } else {
                        return Some(format!("❌ no agent with role `{cand}` is online"));
                    }
                }
                _ => match default_role {
                    Some(def) if !rest.is_empty() => (def.to_string(), rest),
                    _ => return Some("Usage: press [role] <keys> (e.g. `press koolo 1 enter`)".into()),
                },
            };
            let Some(rec) = store.find_by_role(&role).await else {
                return Some(format!("❌ no terminal with role `{role}`."));
            };
            let bytes = match parse_press_keys(keys) {
                Ok(b) => b,
                Err(e) => return Some(format!("✗ {e}")),
            };
            rec.pty.mark_seen();
            if rec.pty.write(&bytes).await.is_err() {
                return Some(format!("✗ Failed to write keys to `{role}`."));
            }
            Some(format!("✓ Sent keys `{keys}` to `{role}`."))
        }
        Command::Cancel(arg) => {
            if !cfg.is_current() {
                return Some("✗ Remote control was disabled or changed.".into());
            }
            let role = arg
                .map(telegram::resolve_role_or_number)
                .or_else(|| default_role.map(ToOwned::to_owned));
            let Some(role) = role else {
                return Some("Usage: cancel [role] (or set `sticky <role>`)".into());
            };
            let Some(rec) = store.find_by_role(&role).await else {
                return Some(format!("❌ no terminal with role `{role}`."));
            };
            rec.pty.mark_seen();
            if rec.pty.write("\x1b").await.is_err() {
                return Some(format!("✗ Failed to send Esc to `{role}`."));
            }
            Some(format!("✓ Sent Esc to `{role}`."))
        }
        Command::Screenshot(arg) => {
            let role = arg
                .map(telegram::resolve_role_or_number)
                .or_else(|| default_role.map(ToOwned::to_owned));
            let Some(role) = role else {
                return Some("Usage: s [role] / screenshot [role] (or set `sticky <role>`)".into());
            };
            match telegram::capture_role_screenshot_base64(&role, store).await {
                Ok(b64) => match send_photo_base64(cfg, &b64, &format!("Screenshot: {role}")).await {
                    Ok(()) => None,
                    Err(e) => Some(format!("❌ Slack image upload failed: {e}")),
                },
                Err(e) => Some(format!("❌ screenshot failed: {e}")),
            }
        }
    }
}

pub(in crate::ws_hub) async fn run(store: Arc<SessionStore>) {
    let client = reqwest::Client::new();
    let mut backoff_secs = 2u64;

    loop {
        let Some(cfg) = remote_config() else {
            backoff_secs = 2;
            tokio::time::sleep(Duration::from_secs(5)).await;
            continue;
        };

        let wss_url = match open_socket_url(&client, &cfg.app_token).await {
            Ok(u) => u,
            Err(e) => {
                log::warn!("[slack] {e}");
                tokio::time::sleep(Duration::from_secs(backoff_secs)).await;
                backoff_secs = (backoff_secs * 2).min(60);
                continue;
            }
        };

        let ws_stream = match tokio_tungstenite::connect_async(&wss_url).await {
            Ok((stream, _)) => stream,
            Err(e) => {
                log::warn!("[slack] websocket connect failed: {e}");
                tokio::time::sleep(Duration::from_secs(backoff_secs)).await;
                backoff_secs = (backoff_secs * 2).min(60);
                continue;
            }
        };

        log::info!("[slack] Socket Mode connected");
        backoff_secs = 2;
        let since_secs = now_secs();
        let (mut ws_sink, mut ws_read) = ws_stream.split();
        let mut cfg_tick = tokio::time::interval(Duration::from_secs(5));

        loop {
            tokio::select! {
                _ = cfg_tick.tick() => {
                    if !cfg.is_current() {
                        log::info!("[slack] config changed or disabled; closing Socket Mode connection");
                        let _ = ws_sink.close().await;
                        break;
                    }
                }
                msg = ws_read.next() => {
                    let Some(Ok(frame)) = msg else {
                        log::info!("[slack] Socket Mode disconnected; reconnecting");
                        break;
                    };
                    match frame {
                        WsMessage::Ping(payload) => {
                            let _ = ws_sink.send(WsMessage::Pong(payload)).await;
                        }
                        WsMessage::Close(_) => break,
                        WsMessage::Text(text) => {
                            let Ok(envelope) = serde_json::from_str::<Value>(&text) else {
                                continue;
                            };
                            if let Some(eid) = envelope.get("envelope_id").and_then(Value::as_str) {
                                let ack = json!({ "envelope_id": eid }).to_string();
                                let _ = ws_sink.send(WsMessage::Text(ack.into())).await;
                            }
                            if envelope.get("type").and_then(Value::as_str) == Some("disconnect") {
                                log::info!("[slack] server requested reconnect");
                                break;
                            }
                            if !cfg.is_current() {
                                break;
                            }
                            if let Some((ev_channel, raw_text)) = authorized_event(&envelope, &cfg, since_secs, now_secs()) {
                                let reply_cfg = cfg.for_channel(ev_channel);
                                let cmd = parse_command(raw_text);
                                if let Some(reply) = handle_command(cmd, &store, &reply_cfg).await {
                                    if let Err(e) = post_text(&client, &reply_cfg.bot_token, &reply_cfg.channel_id, &reply).await {
                                        log::warn!("[slack] reply failed: {e}");
                                    }
                                }
                            }
                        }
                        _ => {}
                    }
                }
            }
        }

        tokio::time::sleep(Duration::from_secs(2)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_cfg() -> Config {
        Config {
            bot_token: "xoxb-test-token".into(),
            app_token: "xapp-1-test-token".into(),
            channel_id: "D0123456789".into(),
            channel_ids: vec!["D0123456789".into(), "C0987654321".into()],
            allowed_user_ids: vec!["U0123456789".into(), "U0987654321".into()],
        }
    }

    #[test]
    fn parses_full_telegram_parity_and_do_prefix() {
        assert_eq!(parse_command("help"), Command::Help);
        assert_eq!(parse_command("do h"), Command::Help);
        assert_eq!(parse_command("DO ?"), Command::Help);
        assert_eq!(parse_command("/status"), Command::Peers);
        assert_eq!(parse_command("do p"), Command::Peers);
        assert_eq!(parse_command("<@U999BOT> peers"), Command::Peers);
        assert_eq!(parse_command("l"), Command::List);
        assert_eq!(
            parse_command("<@U999BOT> /send koolo fix the bug"),
            Command::Send("koolo", "fix the bug")
        );
        assert_eq!(
            parse_command("@koolo check build"),
            Command::Send("koolo", "check build")
        );
        assert_eq!(
            parse_command("to 1 run tests"),
            Command::To("1 run tests")
        );
        assert_eq!(parse_command("sticky koolo"), Command::Sticky(Some("koolo")));
        assert_eq!(parse_command("sticky"), Command::Sticky(None));
        assert_eq!(
            parse_command("do press koolo 1 enter"),
            Command::Press("koolo 1 enter")
        );
        assert_eq!(parse_command("/cancel koolo"), Command::Cancel(Some("koolo")));
        assert_eq!(parse_command("k"), Command::Cancel(None));
        assert_eq!(parse_command("check koolo"), Command::Check("koolo"));
        assert_eq!(parse_command("do tail koolo 30"), Command::Check("koolo 30"));
        assert_eq!(parse_command("do s koolo"), Command::Screenshot(Some("koolo")));
        assert_eq!(parse_command("s"), Command::Screenshot(None));
        assert_eq!(parse_command("explain koolo auth flow"), Command::Explain("koolo auth flow"));
        assert_eq!(parse_command("restart koolo"), Command::Restart(Some("koolo")));
        assert_eq!(parse_command("m koolo gemini-2.5-pro"), Command::Model("koolo gemini-2.5-pro"));
        assert_eq!(parse_command("retro 7"), Command::Retro(Some("7")));
        // Reject wildcards & control chars; plain chatter routes only if sticky is set
        assert_eq!(parse_command("@* hello"), Command::Ignore);
        assert_eq!(parse_command("send koolo hi\x07"), Command::Ignore);
        assert_eq!(parse_command("just chatting"), Command::Plain("just chatting"));
    }

    #[test]
    fn authorizes_only_configured_owner_channel_and_fresh_events() {
        let cfg = test_cfg();
        let valid = json!({
            "type": "events_api",
            "payload": {
                "event": {
                    "type": "message",
                    "channel": "D0123456789",
                    "user": "U0123456789",
                    "text": "do h",
                    "ts": "1700000100.000100"
                }
            }
        });
        assert_eq!(
            authorized_event(&valid, &cfg, 1700000090.0, 1700000105.0),
            Some(("D0123456789", "do h"))
        );
        // Second allowed user & second allowed channel both pass
        let mut second = valid.clone();
        second["payload"]["event"]["user"] = json!("U0987654321");
        second["payload"]["event"]["channel"] = json!("C0987654321");
        assert_eq!(
            authorized_event(&second, &cfg, 1700000090.0, 1700000105.0),
            Some(("C0987654321", "do h"))
        );
        assert_eq!(
            parse_id_list("U111, U222 ; U333\nU444"),
            vec!["U111", "U222", "U333", "U444"]
        );
        assert_eq!(
            authorized_event(&valid, &cfg, 1700000200.0, 1700000205.0),
            None
        );
        let mut wrong_user = valid.clone();
        wrong_user["payload"]["event"]["user"] = json!("U_OTHER");
        assert_eq!(
            authorized_event(&wrong_user, &cfg, 1700000090.0, 1700000105.0),
            None
        );
        let mut wrong_chan = valid.clone();
        wrong_chan["payload"]["event"]["channel"] = json!("C_OTHER");
        assert_eq!(
            authorized_event(&wrong_chan, &cfg, 1700000090.0, 1700000105.0),
            None
        );
        let mut bot_msg = valid.clone();
        bot_msg["payload"]["event"]["bot_id"] = json!("B123");
        assert_eq!(
            authorized_event(&bot_msg, &cfg, 1700000090.0, 1700000105.0),
            None
        );
    }

    #[test]
    fn parses_press_keys_safely() {
        assert_eq!(parse_press_keys("1 enter").unwrap(), "1\r");
        assert_eq!(parse_press_keys("down enter").unwrap(), "\x1b[B\r");
        assert_eq!(parse_press_keys("esc").unwrap(), "\x1b");
        assert!(parse_press_keys("rm -rf /").is_err());
    }

    #[test]
    fn splits_utf8_text_cleanly() {
        let s = "繁體中文測試\n".repeat(40);
        let parts = split_slack_text(&s, 100);
        assert!(parts.len() > 1);
        assert_eq!(parts.concat(), s);
        assert!(parts.iter().all(|p| p.len() <= 100));
    }
}
