//! One-shot WS RPC against ws_hub.
//!
//! Same envelope the MCP bridge uses (`mcp_init` handshake, then
//! `{__mcp:true, id, type, ...params}` / `{__mcp:true, id, data|error}`) — the
//! hub needs no new message types for this CLI, which is the whole point of
//! porting it.
//!
//! Deliberately *not* mcp_proxy's client: that one is a long-lived session with
//! a reconnect supervisor. A CLI makes exactly one request and exits, so this is
//! connect → handshake → request → answer, with a deadline over the lot.

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::time::{Duration, Instant};
use tokio_tungstenite::tungstenite::Message;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);

pub fn ws_url() -> String {
    if let Ok(url) = std::env::var("CREW_DECK_WS_URL") {
        if !url.is_empty() {
            return url;
        }
    }
    let port = std::env::var("CREW_DECK_PORT").unwrap_or_else(|_| "18316".to_string());
    format!("ws://127.0.0.1:{port}")
}

/// Set by ws_hub when it spawns a role's shell, so the hub can resolve "me" for
/// `recall` / `output` without being told.
fn session_id() -> String {
    std::env::var("CREW_DECK_SESSION_ID")
        .or_else(|_| std::env::var("CLAUDE_SESSION_ID"))
        .unwrap_or_default()
}

pub async fn request(kind: &str, params: Value) -> Result<Value, String> {
    let url = ws_url();
    let (mut ws, _) = tokio::time::timeout(CONNECT_TIMEOUT, tokio_tungstenite::connect_async(&url))
        .await
        .map_err(|_| format!("timeout connecting to {url}"))?
        .map_err(|e| format!("cannot reach Koolo Deck at {url} (is the app running?): {e}"))?;

    ws.send(Message::Text(
        json!({ "type": "mcp_init", "sessionId": session_id() })
            .to_string()
            .into(),
    ))
    .await
    .map_err(|e| e.to_string())?;

    let id = uuid::Uuid::new_v4().to_string();
    let mut envelope = json!({ "__mcp": true, "id": id, "type": kind });
    if let (Some(dst), Value::Object(src)) = (envelope.as_object_mut(), &params) {
        for (k, v) in src {
            dst.insert(k.clone(), v.clone());
        }
    }
    ws.send(Message::Text(envelope.to_string().into()))
        .await
        .map_err(|e| e.to_string())?;

    let deadline = Instant::now() + REQUEST_TIMEOUT;
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(format!("request '{kind}' timed out"));
        }
        let frame = tokio::time::timeout(remaining, ws.next())
            .await
            .map_err(|_| format!("request '{kind}' timed out"))?;
        let text = match frame {
            Some(Ok(Message::Text(t))) => t.to_string(),
            Some(Ok(Message::Binary(b))) => String::from_utf8_lossy(&b).into_owned(),
            Some(Ok(Message::Close(_))) | None => {
                return Err(format!("connection closed before '{kind}' answered"))
            }
            // Ping/Pong and anything unparsable: not ours, keep reading.
            Some(Ok(_)) => continue,
            Some(Err(e)) => return Err(e.to_string()),
        };
        let Ok(msg) = serde_json::from_str::<Value>(&text) else {
            continue;
        };
        // The hub also broadcasts session/agent events down this socket; only
        // the reply carrying our id is ours.
        if msg.get("__mcp").and_then(Value::as_bool) != Some(true)
            || msg.get("id").and_then(Value::as_str) != Some(id.as_str())
        {
            continue;
        }
        if let Some(err) = msg.get("error").filter(|e| !e.is_null()) {
            return Err(match err {
                Value::String(s) => s.clone(),
                other => other.to_string(),
            });
        }
        return Ok(msg.get("data").cloned().unwrap_or(Value::Null));
    }
}
