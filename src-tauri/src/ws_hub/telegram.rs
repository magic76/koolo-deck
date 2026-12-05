//! Opt-in private Telegram control. One poller per desktop hub.
use std::{sync::Arc, time::{Duration, SystemTime, UNIX_EPOCH}};
use serde_json::{json, Value};
use crate::ws_hub::{handlers::messaging, session::SessionStore};

const HELP: &str = "Koolo Deck\n/help — commands\n/agents or /status — agent status\n/send ROLE MESSAGE — message a running agent\nUse explicit commands in this private chat.";

#[derive(Clone, PartialEq, Eq)]
pub(super) struct Config { token: String, chat: i64 }

impl Config {
    pub(super) fn is_current(&self) -> bool { config().as_ref() == Some(self) }
}

fn config() -> Option<Config> {
    let v = crate::commands_net::telegram_get_full().ok()?;
    if v["enabled"].as_bool() != Some(true) || v["receiveCommands"].as_bool() != Some(true) { return None; }
    let chat = v["chatId"].as_str()?.parse::<i64>().ok()?;
    let token = v["botToken"].as_str()?;
    let (id, secret) = token.split_once(':')?;
    if chat <= 0 || id.is_empty() || !id.bytes().all(|b| b.is_ascii_digit()) || secret.is_empty()
        || !secret.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-') { return None; }
    Some(Config { token: token.into(), chat })
}

fn now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs() as i64
}

fn authorized_text(update: &Value, chat: i64, since: i64, current: i64) -> Option<&str> {
    let msg = update.get("message")?;
    if msg["chat"]["type"].as_str() != Some("private") || msg["chat"]["id"].as_i64() != Some(chat)
        || msg["from"]["id"].as_i64() != Some(chat) || msg["from"]["is_bot"].as_bool() != Some(false) { return None; }
    let date = msg["date"].as_i64()?;
    if date < since || current.saturating_sub(date) > 120 || date > current.saturating_add(10) { return None; }
    if msg.get("forward_origin").is_some() || msg.get("forward_date").is_some() { return None; }
    msg["text"].as_str()
}

#[derive(Debug, PartialEq, Eq)]
enum Command<'a> { Help, Agents, Send(&'a str, &'a str), Invalid }

fn parse(text: &str) -> Command<'_> {
    let text = text.trim();
    if text.len() > 2000 || text.chars().any(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t')) { return Command::Invalid; }
    let (verb, rest) = text.split_once(char::is_whitespace).unwrap_or((text, ""));
    match verb {
        "/help" | "/start" if rest.trim().is_empty() => Command::Help,
        "/agents" | "/status" if rest.trim().is_empty() => Command::Agents,
        "/send" => {
            let Some((role, body)) = rest.trim().split_once(char::is_whitespace) else { return Command::Invalid; };
            let body = body.trim();
            if role.is_empty() || role == "*" || role == "user" || role.starts_with("tag:") || body.is_empty() { Command::Invalid }
            else { Command::Send(role, body) }
        }
        _ => Command::Invalid,
    }
}

async fn request(client: &reqwest::Client, cfg: &Config, method: &str, payload: Value) -> Result<Value, ()> {
    // Never log the URL or token, including reqwest error strings.
    let response: Value = client.post(format!("https://api.telegram.org/bot{}/{method}", cfg.token))
        .json(&payload).send().await.map_err(|_| ())?.json().await.map_err(|_| ())?;
    if response["ok"].as_bool() == Some(true) { Ok(response["result"].clone()) } else { Err(()) }
}

async fn execute(command: Command<'_>, store: &SessionStore, authorization: &Config) -> String {
    match command {
        Command::Help => HELP.into(),
        Command::Invalid => "Unknown or invalid command. Use /help.".into(),
        Command::Agents => {
            let records: Vec<_> = store.live.lock().await.values().cloned().collect();
            let mut lines = Vec::new();
            for record in records {
                let role = record.role.lock().await.clone();
                if role.is_empty() { continue; }
                let state = if record.pty.has_foreground_agent().await { "agent available" } else { "no supported foreground agent" };
                lines.push(format!("{role}: {state}"));
            }
            lines.sort();
            if lines.is_empty() { "No agent terminals. Start an agent in Deck first.".into() }
            else { lines.join("\n").chars().take(3800).collect() }
        }
        Command::Send(role, body) => match messaging::send_from_telegram(role, body, store, authorization).await {
            Ok(v) if v["deduplicated"].as_bool() == Some(true) => "Duplicate message skipped.".into(),
            Ok(v) if v["delivered"].as_u64() == Some(1) => format!("Delivered to {role}. Agent completion is not yet confirmed."),
            Ok(_) => "Message not delivered.".into(),
            Err(e) => format!("Not delivered: {e}").chars().take(3800).collect(),
        },
    }
}

pub async fn run(store: Arc<SessionStore>) {
    let Ok(client) = reqwest::Client::builder().timeout(Duration::from_secs(16)).build() else { return; };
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
            let Ok(last) = request(&client, &cfg, "getUpdates", json!({"offset":-1,"limit":1,"timeout":0,"allowed_updates":["message"]})).await else {
                log::warn!("[telegram] unable to initialize command polling; check bot/webhook/other poller");
                tokio::time::sleep(Duration::from_secs(10)).await;
                continue;
            };
            offset = last.as_array().and_then(|a| a.last()).and_then(|u| u["update_id"].as_i64()).map(|id| id.saturating_add(1)).unwrap_or(0);
            since = now();
            active = Some(cfg.clone());
        }
        let Ok(updates) = request(&client, &cfg, "getUpdates", json!({"offset":offset,"limit":20,"timeout":10,"allowed_updates":["message"]})).await else {
            log::warn!("[telegram] command polling failed; check bot/webhook/other poller");
            tokio::time::sleep(Duration::from_secs(10)).await;
            continue;
        };
        let Some(updates) = updates.as_array() else { tokio::time::sleep(Duration::from_secs(3)).await; continue; };
        for update in updates {
            if config().as_ref() != Some(&cfg) { active = None; break; }
            let Some(id) = update["update_id"].as_i64() else { continue; };
            if id < offset { continue; }
            offset = id.saturating_add(1);
            let Some(text) = authorized_text(update, cfg.chat, since, now()) else { continue; };
            if !text.starts_with('/') { continue; }
            let response = execute(parse(text), &store, &cfg).await;
            if config().as_ref() == Some(&cfg) && request(&client, &cfg, "sendMessage", json!({"chat_id":cfg.chat,"text":response})).await.is_err() {
                log::warn!("[telegram] command acknowledgement failed (not retried)");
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
        assert_eq!(authorized_text(&update(42,42,"private",100),42,90,110),Some("/agents"));
        assert!(authorized_text(&update(42,43,"private",100),42,90,110).is_none());
        assert!(authorized_text(&update(42,42,"group",100),42,90,110).is_none());
        assert!(authorized_text(&update(43,43,"private",100),42,90,110).is_none());
        assert!(authorized_text(&update(42,42,"private",89),42,90,110).is_none());
        assert!(authorized_text(&update(42,42,"private",100),42,90,300).is_none());
        let mut forwarded = update(42,42,"private",100);
        forwarded["message"]["forward_origin"] = json!({});
        assert!(authorized_text(&forwarded,42,90,110).is_none());
    }
    #[test]
    fn commands_are_explicit_unicast_and_no_control_sequences() {
        assert_eq!(parse("/send dev 修正這個問題"),Command::Send("dev","修正這個問題"));
        assert_eq!(parse("/status"),Command::Agents);
        for bad in ["/send", "/send * x", "/send tag:dev x", "/send user x", "/exec ls", "/send dev \x1b[201~"] {
            assert_eq!(parse(bad),Command::Invalid);
        }
    }
}
