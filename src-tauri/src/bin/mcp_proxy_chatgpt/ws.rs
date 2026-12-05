// WS RPC client — replaces mcp-bridge/ws-client.ts.
//
// Protocol (mirrors the TS bridge so pty-server needs no changes):
//   connect → send {"type":"mcp_init","sessionId":"..."}
//   request: {"__mcp":true,"id":"<uuid>","type":"<type>", ...params}   (params merged to top level)
//   response: {"__mcp":true,"id":"<uuid>","data":...} | {"__mcp":true,"id":"<uuid>","error":"..."}
//   codex_thread (fire-and-forget): {"type":"codex_thread","sessionId":"...","threadId":"..."}
//
// Auto-reconnect: a supervisor task connects, sends mcp_init, runs the read
// pump, and on disconnect drains pending requests, sleeps 2s, and reconnects.
// Requests made while disconnected fail fast with "ws disconnected,
// reconnecting...". The supervisor re-sends mcp_init on every successful
// (re)connect so ws_hub always knows this is an MCP client.
//
// Env: CREW_DECK_WS_URL overrides host; else ws://127.0.0.1:${CREW_DECK_PORT||18316}.

use std::collections::HashMap;
use std::env;
use std::sync::Arc;
use std::time::Duration;

use futures_util::stream::SplitSink;
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio::sync::{oneshot, Mutex};
use tokio::time::timeout;
use tokio_tungstenite::tungstenite::Message;
use uuid::Uuid;

type WsStream =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;
type WsSink = SplitSink<WsStream, Message>;

// 605s — allows wait_for_marker (max 600s) plus small margin. Matches TS bridge.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(605);
const RECONNECT_DELAY: Duration = Duration::from_secs(2);

enum WsResp {
    Data(Value),
    Err(String),
}

pub struct WsClient {
    write: Arc<Mutex<Option<WsSink>>>,
    pending: Arc<Mutex<HashMap<String, oneshot::Sender<WsResp>>>>,
    session_id: String,
    // Fired every time the supervisor (re)connects and re-sends mcp_init.
    // request() waits on this so the first call after startup doesn't fail
    // with "ws disconnected" before the WS handshake completes.
    ready: Arc<tokio::sync::Notify>,
}

fn ws_url() -> String {
    if let Ok(u) = env::var("CREW_DECK_WS_URL") {
        return u;
    }
    let port = env::var("CREW_DECK_PORT").unwrap_or_else(|_| "18316".into());
    format!("ws://127.0.0.1:{}", port)
}

fn now_ts() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format!("{secs}")
}

impl WsClient {
    // Creates the client and spawns a supervisor task that connects +
    // reconnects every 2s on disconnect. Returns immediately; requests made
    // before the first successful connect fail fast with a "reconnecting"
    // error. The supervisor runs for the lifetime of the WsClient.
    pub fn spawn(session_id: String) -> Self {
        let write: Arc<Mutex<Option<WsSink>>> = Arc::new(Mutex::new(None));
        let pending: Arc<Mutex<HashMap<String, oneshot::Sender<WsResp>>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let ready: Arc<tokio::sync::Notify> = Arc::new(tokio::sync::Notify::new());

        let client = WsClient {
            write: write.clone(),
            pending: pending.clone(),
            session_id: session_id.clone(),
            ready: ready.clone(),
        };

        tokio::spawn(supervisor_loop(write, pending, session_id, ready));

        client
    }

    /// Block until the supervisor has connected + sent mcp_init (or up to
    /// ~10s). Safe to call repeatedly; returns immediately if already
    /// connected on a prior call's notify (best-effort — a disconnect in
    /// between will cause the next request to fail and retry on reconnect).
    pub async fn wait_ready(&self, timeout: Duration) {
        let _ = tokio::time::timeout(timeout, self.ready.notified()).await;
    }

    pub async fn request(&self, type_: &str, params: Value) -> Result<Value, String> {
        let id = Uuid::new_v4().to_string();
        let (tx, rx) = oneshot::channel();
        self.pending.lock().await.insert(id.clone(), tx);

        let mut env = json!({ "__mcp": true, "id": id, "type": type_ });
        if let Value::Object(map) = params {
            if let Some(obj) = env.as_object_mut() {
                for (k, v) in map {
                    if k == "__mcp" || k == "id" || k == "type" {
                        continue;
                    }
                    obj.insert(k, v);
                }
            }
        }

        {
            let mut w_guard = self.write.lock().await;
            // First request after startup often arrives before the supervisor
            // finishes connect_async. Wait briefly for the ready signal rather
            // than failing instantly — eliminates the "ws disconnected" race
            // for MCP clients (ChatGPT desktop) that fire tools/call right
            // after initialize.
            if w_guard.is_none() {
                drop(w_guard);
                self.wait_ready(Duration::from_secs(10)).await;
                w_guard = self.write.lock().await;
            }
            match w_guard.as_mut() {
                Some(w) => {
                    w.send(Message::Text(env.to_string()))
                        .await
                        .map_err(|e| format!("ws send: {e}"))?;
                }
                None => {
                    drop(w_guard);
                    self.pending.lock().await.remove(&id);
                    return Err("ws disconnected, reconnecting...".into());
                }
            }
        }

        match timeout(REQUEST_TIMEOUT, rx).await {
            Ok(Ok(WsResp::Data(d))) => Ok(d),
            Ok(Ok(WsResp::Err(e))) => Err(e),
            Ok(Err(_)) => Err("ws response channel dropped".into()),
            Err(_) => {
                self.pending.lock().await.remove(&id);
                Err("Request timed out.".into())
            }
        }
    }

    // Fire-and-forget codex rollout-thread binding. Dedup is the caller's job
    // (matches TS reportCodexThread — lastReportedThreadId guard is stateful
    // per-process; we keep it in dispatch).
    pub async fn report_codex_thread(&self, thread_id: &str) {
        let msg =
            json!({ "type": "codex_thread", "sessionId": self.session_id, "threadId": thread_id });
        let mut w = self.write.lock().await;
        if let Some(w) = w.as_mut() {
            let _ = w.send(Message::Text(msg.to_string())).await;
        }
    }
}

// Supervisor: connect → mcp_init → read pump → drain on disconnect →
// sleep 2s → retry. Runs for the lifetime of the WsClient.
async fn supervisor_loop(
    write: Arc<Mutex<Option<WsSink>>>,
    pending: Arc<Mutex<HashMap<String, oneshot::Sender<WsResp>>>>,
    session_id: String,
    ready: Arc<tokio::sync::Notify>,
) {
    let url = ws_url();
    loop {
        match tokio_tungstenite::connect_async(&url).await {
            Ok((ws, _)) => {
                let (split_write, mut split_read) = ws.split();

                // Install the new writer + send mcp_init handshake so ws_hub
                // knows this is an MCP client (re-sent on every reconnect).
                {
                    let mut w_guard = write.lock().await;
                    *w_guard = Some(split_write);
                    if let Some(w) = w_guard.as_mut() {
                        let init = json!({ "type": "mcp_init", "sessionId": session_id });
                        let _ = w.send(Message::Text(init.to_string())).await;
                    }
                }
                eprintln!(
                    "[mcp_proxy] [{}] WS connected to {url} (session={session_id})",
                    now_ts()
                );
                // Wake any request() waiters blocked on wait_ready().
                ready.notify_waiters();

                // Read pump — runs until the peer closes or errors.
                while let Some(msg) = split_read.next().await {
                    let text = match msg {
                        Ok(Message::Text(t)) => t,
                        Ok(Message::Binary(b)) => String::from_utf8_lossy(&b).into_owned(),
                        Ok(Message::Close(_)) => break,
                        Ok(_) => continue,
                        Err(_) => break,
                    };
                    let parsed: Value = match serde_json::from_str(&text) {
                        Ok(v) => v,
                        Err(_) => continue,
                    };
                    if parsed.get("__mcp").and_then(|v| v.as_bool()) != Some(true) {
                        continue;
                    }
                    let id = match parsed.get("id").and_then(|v| v.as_str()) {
                        Some(s) => s.to_string(),
                        None => continue,
                    };
                    let resp = if let Some(err) = parsed.get("error") {
                        WsResp::Err(
                            err.as_str()
                                .map(String::from)
                                .unwrap_or_else(|| err.to_string()),
                        )
                    } else {
                        WsResp::Data(parsed.get("data").cloned().unwrap_or(Value::Null))
                    };
                    let mut map = pending.lock().await;
                    if let Some(tx) = map.remove(&id) {
                        let _ = tx.send(resp);
                    }
                }

                // Disconnected — drop the writer and fail all pending waiters
                // so they don't hang until the 605s timeout.
                eprintln!(
                    "[mcp_proxy] [{}] WS disconnected; reconnecting in 2s",
                    now_ts()
                );
                {
                    let mut w_guard = write.lock().await;
                    *w_guard = None;
                }
                let mut map = pending.lock().await;
                for (_, tx) in map.drain() {
                    let _ = tx.send(WsResp::Err("ws disconnected".into()));
                }
            }
            Err(e) => {
                eprintln!(
                    "[mcp_proxy] [{}] WS connect failed ({e}); retrying in 2s",
                    now_ts()
                );
            }
        }
        tokio::time::sleep(RECONNECT_DELAY).await;
    }
}
