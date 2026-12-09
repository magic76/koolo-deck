//! Opt-in private Slack Socket Mode remote control and outbound notifications.
//! Uses outbound WebSocket (`apps.connections.open` + `tokio-tungstenite`) so no
//! public HTTPS webhook or tunnel is required.

use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio_tungstenite::tungstenite::Message as WsMessage;

use crate::ws_hub::{
    agent_detection,
    handlers::messaging,
    session::SessionStore,
};

const MAX_SLACK_CHUNK_BYTES: usize = 3600;

#[derive(Clone, PartialEq, Eq)]
pub(in crate::ws_hub) struct Config {
    pub(super) bot_token: String,
    pub(super) app_token: String,
    pub(super) channel_id: String,
    pub(super) allowed_user_id: String,
}

impl Config {
    pub(in crate::ws_hub) fn is_current(&self) -> bool {
        remote_config().as_ref() == Some(self)
    }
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
    let channel_id = v["channelId"].as_str()?.trim().to_string();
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
    let channel_id = v["channelId"].as_str()?.trim().to_string();
    let allowed_user_id = v["allowedUserId"].as_str()?.trim().to_string();
    if !bot_token.starts_with("xoxb-")
        || !app_token.starts_with("xapp-")
        || channel_id.is_empty()
        || allowed_user_id.is_empty()
    {
        return None;
    }
    Some(Config {
        bot_token,
        app_token,
        channel_id,
        allowed_user_id,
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
fn authorized_event<'a>(
    envelope: &'a Value,
    cfg: &Config,
    since_secs: f64,
    current_secs: f64,
) -> Option<&'a str> {
    if envelope.get("type").and_then(Value::as_str) != Some("events_api") {
        return None;
    }
    let event = envelope.get("payload")?.get("event")?;
    let ev_type = event.get("type").and_then(Value::as_str)?;
    if ev_type != "message" && ev_type != "app_mention" {
        return None;
    }
    // Reject bot messages and message subtypes (edits, joins, deletes, etc.)
    if event.get("bot_id").is_some()
        || event
            .get("subtype")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.is_empty())
    {
        return None;
    }
    if event.get("channel").and_then(Value::as_str) != Some(cfg.channel_id.as_str()) {
        return None;
    }
    if event.get("user").and_then(Value::as_str) != Some(cfg.allowed_user_id.as_str()) {
        return None;
    }
    let ts: f64 = event
        .get("ts")
        .and_then(Value::as_str)?
        .parse()
        .ok()?;
    if ts < since_secs - 2.0 || (current_secs - ts) > 120.0 || ts > current_secs + 15.0 {
        return None;
    }
    event.get("text").and_then(Value::as_str)
}

#[derive(Debug, PartialEq, Eq)]
enum Command<'a> {
    Help,
    Status,
    Send(&'a str, &'a str),
    Press(&'a str, &'a str),
    Cancel(&'a str),
    Check(&'a str),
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
        "help" | "h" => Command::Help,
        "status" | "peers" | "list" => Command::Status,
        "send" => {
            if let Some((role, body)) = split_first_token(rest) {
                let body = body.trim();
                if is_valid_role(role) && !body.is_empty() {
                    return Command::Send(role, body);
                }
            }
            Command::Help
        }
        "press" => {
            if let Some((role, keys)) = split_first_token(rest) {
                let keys = keys.trim();
                if is_valid_role(role) && !keys.is_empty() {
                    return Command::Press(role, keys);
                }
            }
            Command::Help
        }
        "cancel" => {
            let role = rest.split_whitespace().next().unwrap_or("");
            if is_valid_role(role) {
                Command::Cancel(role)
            } else {
                Command::Help
            }
        }
        "check" => {
            let role = rest.split_whitespace().next().unwrap_or("");
            if is_valid_role(role) {
                Command::Check(role)
            } else {
                Command::Help
            }
        }
        _ => Command::Ignore,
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

fn strip_ansi_simple(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\x1b' {
            match chars.peek().copied() {
                Some('[') => {
                    chars.next();
                    while let Some(n) = chars.next() {
                        if ('@'..='~').contains(&n) {
                            break;
                        }
                    }
                }
                Some(']') => {
                    chars.next();
                    while let Some(n) = chars.next() {
                        if n == '\x07' {
                            break;
                        }
                        if n == '\x1b' && chars.peek() == Some(&'\\') {
                            chars.next();
                            break;
                        }
                    }
                }
                Some(_) => {
                    chars.next();
                }
                None => {}
            }
        } else if !c.is_control() || c == '\n' || c == '\t' {
            out.push(c);
        }
    }
    out
}

fn help_text() -> &'static str {
    concat!(
        "*Koolo Deck Slack Commands*\n",
        "• `status` / `peers` — list live roles and screen state\n",
        "• `send <role> <message>` (or `@<role> <message>`) — send guarded prompt to a role\n",
        "• `check <role>` — inspect screen state & recent terminal lines\n",
        "• `press <role> <keys>` — send explicit keys (e.g. `press koolo 1 enter`, `up`, `down`, `esc`, `y enter`)\n",
        "• `cancel <role>` — send Esc to cancel current modal/action\n",
        "• `help` — show this help"
    )
}

async fn handle_command(cmd: Command<'_>, store: &SessionStore, cfg: &Config) -> Option<String> {
    match cmd {
        Command::Ignore => None,
        Command::Help => Some(help_text().to_string()),
        Command::Status => {
            let records: Vec<_> = store.live.lock().await.values().cloned().collect();
            let mut lines = Vec::new();
            for rec in records {
                let role = rec.role.lock().await.clone();
                if role.is_empty() {
                    continue;
                }
                let explain = rec.explain_agent(None).await;
                let state = format!("{:?}", explain.state).to_ascii_lowercase();
                let rule = explain
                    .rule_id
                    .map(|r| format!(" ({r})"))
                    .unwrap_or_default();
                let fg = if rec.pty.has_foreground_agent().await {
                    explain.agent
                } else {
                    "shell".into()
                };
                lines.push(format!("• `{role}` [{fg}] — *{state}*{rule}"));
            }
            lines.sort();
            if lines.is_empty() {
                Some("No live roles found in Koolo Deck.".into())
            } else {
                Some(format!("*Live Roles*\n{}", lines.join("\n")))
            }
        }
        Command::Send(role, body) => {
            match messaging::send_from_slack(role, body, store, cfg).await {
                Ok(v) if v["delivered"].as_u64() == Some(1) => {
                    Some(format!("✓ Sent to `{role}`."))
                }
                Ok(_) => Some(format!("Message not delivered to `{role}`.")),
                Err(e) if agent_detection::is_after_paste(&e) => Some(format!(
                    "⚠️ Text was pasted into `{role}`, but Enter was blocked. Residual text may remain — run `check {role}` and clear or deliberately submit it before retrying."
                )),
                Err(e) if messaging::is_agent_blocked(&e) => Some(format!(
                    "⛔ Not delivered: `{role}` is waiting for approval/input. Run `check {role}`, then use `press {role} ...` or `cancel {role}` deliberately and resend."
                )),
                Err(e) => Some(format!("✗ Not delivered to `{role}`: {e}")),
            }
        }
        Command::Check(role) => {
            let Some(rec) = store.find_by_role(role).await else {
                return Some(format!("No terminal with role `{role}`."));
            };
            let exp = rec.explain_agent(None).await;
            let raw = {
                let buf = rec.output_buffer.lock().await;
                buf.iter().cloned().collect::<String>()
            };
            let cleaned = strip_ansi_simple(&raw);
            let lines: Vec<&str> = cleaned
                .lines()
                .map(str::trim_end)
                .filter(|l| !l.trim().is_empty())
                .collect();
            let tail = if lines.is_empty() {
                exp.snippet.unwrap_or_else(|| "(empty screen)".into())
            } else {
                let start = lines.len().saturating_sub(15);
                lines[start..].join("\n")
            };
            let rule = exp.rule_id.unwrap_or_else(|| "none".into());
            let state = format!("{:?}", exp.state).to_ascii_lowercase();
            Some(format!(
                "*`{role}`* — agent: `{}` | state: *{}* | done: `{}` | rule: `{}`\n```\n{}\n```",
                exp.agent,
                state,
                exp.done,
                rule,
                tail.trim()
            ))
        }
        Command::Press(role, keys) => {
            if !cfg.is_current() {
                return Some("✗ Remote control was disabled or changed.".into());
            }
            let Some(rec) = store.find_by_role(role).await else {
                return Some(format!("No terminal with role `{role}`."));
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
        Command::Cancel(role) => {
            if !cfg.is_current() {
                return Some("✗ Remote control was disabled or changed.".into());
            }
            let Some(rec) = store.find_by_role(role).await else {
                return Some(format!("No terminal with role `{role}`."));
            };
            rec.pty.mark_seen();
            if rec.pty.write("\x1b").await.is_err() {
                return Some(format!("✗ Failed to send Esc to `{role}`."));
            }
            Some(format!("✓ Sent Esc to `{role}`."))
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
                            if let Some(raw_text) = authorized_event(&envelope, &cfg, since_secs, now_secs()) {
                                let cmd = parse_command(raw_text);
                                if let Some(reply) = handle_command(cmd, &store, &cfg).await {
                                    if let Err(e) = post_text(&client, &cfg.bot_token, &cfg.channel_id, &reply).await {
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
            allowed_user_id: "U0123456789".into(),
        }
    }

    #[test]
    fn parses_commands_and_strips_bot_mentions() {
        assert_eq!(parse_command("help"), Command::Help);
        assert_eq!(parse_command("/status"), Command::Status);
        assert_eq!(parse_command("<@U999BOT> peers"), Command::Status);
        assert_eq!(
            parse_command("<@U999BOT> /send koolo fix the bug"),
            Command::Send("koolo", "fix the bug")
        );
        assert_eq!(
            parse_command("@koolo check build"),
            Command::Send("koolo", "check build")
        );
        assert_eq!(
            parse_command("press koolo 1 enter"),
            Command::Press("koolo", "1 enter")
        );
        assert_eq!(parse_command("/cancel koolo"), Command::Cancel("koolo"));
        assert_eq!(parse_command("check koolo"), Command::Check("koolo"));
        // Reject wildcards, control chars, plain chatter
        assert_eq!(parse_command("@* hello"), Command::Ignore);
        assert_eq!(parse_command("send koolo hi\x07"), Command::Ignore);
        assert_eq!(parse_command("just chatting"), Command::Ignore);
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
                    "text": "status",
                    "ts": "1700000100.000100"
                }
            }
        });
        assert_eq!(
            authorized_event(&valid, &cfg, 1700000090.0, 1700000105.0),
            Some("status")
        );

        // Reject stale message
        assert_eq!(
            authorized_event(&valid, &cfg, 1700000200.0, 1700000205.0),
            None
        );

        // Reject wrong user
        let mut wrong_user = valid.clone();
        wrong_user["payload"]["event"]["user"] = json!("U_OTHER");
        assert_eq!(
            authorized_event(&wrong_user, &cfg, 1700000090.0, 1700000105.0),
            None
        );

        // Reject wrong channel
        let mut wrong_chan = valid.clone();
        wrong_chan["payload"]["event"]["channel"] = json!("C_OTHER");
        assert_eq!(
            authorized_event(&wrong_chan, &cfg, 1700000090.0, 1700000105.0),
            None
        );

        // Reject bot messages & subtypes
        let mut bot_msg = valid.clone();
        bot_msg["payload"]["event"]["bot_id"] = json!("B123");
        assert_eq!(
            authorized_event(&bot_msg, &cfg, 1700000090.0, 1700000105.0),
            None
        );
        let mut edited = valid.clone();
        edited["payload"]["event"]["subtype"] = json!("message_changed");
        assert_eq!(
            authorized_event(&edited, &cfg, 1700000090.0, 1700000105.0),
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
