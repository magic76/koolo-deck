// show_card — replaces pty-server/handlers/meta.ts show_card arm.
//
// Broadcasts a `card:show` event to all WS clients so the renderer can
// display the card in-app.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::ws_hub::session::SessionStore;
use crate::ws_hub::slack::{self, Config as SlackConfig};
use crate::ws_hub::telegram::{self, Config as TelegramConfig};

/// How long a `/explain` waits for the role's card before it stops counting.
const EXPLAIN_TTL: Duration = Duration::from_secs(600);
/// A phone's width in CSS px: the image opens fit to the screen, so this is
/// what keeps the text at the size the phone would show a web page.
const IMAGE_WIDTH: f64 = 430.0;
/// The first request also loads the renderer's chunk, so more than introspect's 2s.
const RENDERER_TIMEOUT: Duration = Duration::from_secs(10);

pub async fn handle_show_card(
    params: &Value,
    caller_session: &str,
    store: &SessionStore,
) -> Result<Value, String> {
    if let Some(markdown) = params.get("markdown").and_then(Value::as_str).filter(|m| !m.trim().is_empty()) {
        return show_markdown_card(params, markdown, caller_session, store).await;
    }

    let component = params
        .get("component")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let html = params
        .get("html")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let props = params.get("props").cloned().unwrap_or(Value::Null);
    let title = params
        .get("title")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());

    let payload = json!({
        "type": "card:show",
        "component": component,
        "html": html,
        "props": props,
        "title": title,
    });
    store.broadcast_json(&payload).await;
    Ok(json!({ "ok": true }))
}

/// A Markdown card: kept on the caller's role like a report_done card, and
/// opened straight away — the user asked for this one, so it should not wait
/// for them to notice the 📄.
async fn show_markdown_card(
    params: &Value,
    markdown: &str,
    caller_session: &str,
    store: &SessionStore,
) -> Result<Value, String> {
    let role = match store.find(caller_session).await {
        Some(rec) => rec.role.lock().await.clone(),
        None => String::new(),
    };
    if role.is_empty() {
        return Err("show_card markdown: the calling terminal has no role to keep the card on".into());
    }
    let title = params
        .get("title")
        .and_then(Value::as_str)
        .filter(|t| !t.trim().is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| draft_title(markdown));
    let card = crate::cards::save(&role, &title, "show_card", markdown)?;
    store
        .broadcast_json(&json!({ "type": "card_new", "card": card }))
        .await;
    store
        .broadcast_json(&json!({ "type": "card_open", "role": role, "id": card.id }))
        .await;
    let mut result = json!({ "ok": true, "role": role, "id": card.id });
    if let Some(target) = take_explain(&role) {
        let sent = send_card_image(&role, &card.title, markdown, &target, store).await;
        if let Err(e) = &sent {
            log::warn!("[explain] {role}: {e}");
            let fallback = format!("{role}: card image failed ({e}); open the card in Koolo Deck.");
            match &target.channel {
                ExplainChannel::Telegram(cfg) => {
                    let _ = telegram::send_text_direct(cfg, &fallback).await;
                }
                ExplainChannel::Slack(cfg) => {
                    let _ = slack::send_text_direct(cfg, &fallback).await;
                }
            }
        }
        let key = match &target.channel {
            ExplainChannel::Telegram(_) => "telegram",
            ExplainChannel::Slack(_) => "slack",
        };
        result[key] = json!(sent.map(|()| "sent".to_string()).unwrap_or_else(|e| format!("error: {e}")));
    }
    Ok(result)
}

enum ExplainChannel {
    Telegram(TelegramConfig),
    Slack(SlackConfig),
}

struct ExplainTarget {
    at: Instant,
    channel: ExplainChannel,
}

fn explain_targets() -> &'static Mutex<HashMap<String, ExplainTarget>> {
    static TARGETS: OnceLock<Mutex<HashMap<String, ExplainTarget>>> = OnceLock::new();
    TARGETS.get_or_init(Default::default)
}

/// `/explain` from Telegram: the next Markdown card `role` makes goes back to
/// this private Telegram chat as an image.
pub(in crate::ws_hub) fn arm_explain(role: &str, cfg: &TelegramConfig) {
    let target = ExplainTarget {
        at: Instant::now(),
        channel: ExplainChannel::Telegram(cfg.clone()),
    };
    explain_targets()
        .lock()
        .unwrap()
        .insert(role.to_string(), target);
}

/// `/explain` from Slack: the next Markdown card `role` makes goes back to
/// this Slack channel as an uploaded image.
pub(in crate::ws_hub) fn arm_explain_slack(role: &str, cfg: &SlackConfig) {
    let target = ExplainTarget {
        at: Instant::now(),
        channel: ExplainChannel::Slack(cfg.clone()),
    };
    explain_targets()
        .lock()
        .unwrap()
        .insert(role.to_string(), target);
}

fn take_explain(role: &str) -> Option<ExplainTarget> {
    explain_targets()
        .lock()
        .unwrap()
        .remove(role)
        .filter(|t| t.at.elapsed() < EXPLAIN_TTL)
}

async fn send_card_image(
    role: &str,
    title: &str,
    markdown: &str,
    target: &ExplainTarget,
    store: &SessionStore,
) -> Result<(), String> {
    match &target.channel {
        ExplainChannel::Telegram(cfg) => {
            if !cfg.is_current() {
                return Err("Telegram remote control was disabled or changed".into());
            }
        }
        ExplainChannel::Slack(cfg) => {
            if !cfg.is_current() {
                return Err("Slack remote control was disabled or changed".into());
            }
        }
    }
    let html = card_html(markdown, title, store).await?;
    #[cfg(target_os = "macos")]
    let jpeg = tokio::task::spawn_blocking(move || {
        crate::native_term::render_html_jpeg_base64(&html, IMAGE_WIDTH)
    })
    .await
    .map_err(|e| e.to_string())?
    .ok_or("the page could not be photographed")?;
    #[cfg(not(target_os = "macos"))]
    let jpeg: String = {
        let _ = (html, IMAGE_WIDTH);
        return Err("HTML card image rendering is only supported on macOS".into());
    };
    let caption = format!("{role}: {title}");
    match &target.channel {
        ExplainChannel::Telegram(cfg) => telegram::send_photo_base64(cfg, &jpeg, &caption).await,
        ExplainChannel::Slack(cfg) => slack::send_photo_base64(cfg, &jpeg, &caption).await,
    }
}

/// The card renderer lives in the webview, so the HTML comes from there.
/// Every terminal WS gets the broadcast; the renderer answers once by id.
async fn card_html(markdown: &str, title: &str, store: &SessionStore) -> Result<String, String> {
    let id = format!(
        "card-html-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    );
    let (tx, rx) = tokio::sync::oneshot::channel();
    store.pending_mcp_requests.lock().await.insert(id.clone(), tx);
    store
        .broadcast_json(&json!({ "type": "card_html_request", "id": id, "markdown": markdown, "title": title }))
        .await;
    let reply = match tokio::time::timeout(RENDERER_TIMEOUT, rx).await {
        Ok(Ok(reply)) => reply,
        _ => {
            store.pending_mcp_requests.lock().await.remove(&id);
            return Err("the renderer did not answer".into());
        }
    };
    let data = reply.get("data").cloned().unwrap_or(Value::Null);
    match data.get("html").and_then(Value::as_str) {
        Some(html) => Ok(html.to_string()),
        None => Err(data
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("no HTML in the reply")
            .to_string()),
    }
}

/// `title:` from the frontmatter, else the first `#` heading, else the first line.
fn draft_title(markdown: &str) -> String {
    let lines: Vec<&str> = markdown.lines().map(str::trim).collect();
    if lines.first() == Some(&"---") {
        for l in lines.iter().skip(1).take_while(|l| **l != "---") {
            if let Some(t) = l.strip_prefix("title:") {
                return t.trim().to_string();
            }
        }
    }
    lines
        .iter()
        .find_map(|l| l.strip_prefix("# "))
        .or_else(|| lines.iter().find(|l| !l.is_empty() && **l != "---").copied())
        .unwrap_or("card")
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::draft_title;

    #[test]
    fn draft_title_prefers_frontmatter_then_heading_then_first_line() {
        assert_eq!(draft_title("---\ntitle: 為什麼會閃\ntheme: x\n---\n# 別的\n"), "為什麼會閃");
        assert_eq!(draft_title("intro\n# Heading\nbody"), "Heading");
        assert_eq!(draft_title("\n just text \nmore"), "just text");
        assert_eq!(draft_title(""), "card");
    }
}
