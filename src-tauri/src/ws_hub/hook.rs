// P0 — Hook receiver HTTP server on :18317.
//
// Claude Code hooks (UserPromptSubmit, PreToolUse, PostToolUse, Stop,
// Notification) POST here to update agent state in ws_hub. Also handles
// inject-persona (PTY stdin write after 6s delay).
//
// Raw tokio::net::TcpListener + hand-rolled HTTP parsing — no axum/hyper dep.

use std::sync::{Arc, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

use crate::ws_hub::session::SessionStore;

const HOOK_ADDR: &str = "127.0.0.1:18317";
const MAX_HEADER_BYTES: usize = 16 * 1024;
const MAX_BODY_BYTES: usize = 4 * 1024 * 1024;
static STARTUP_MS: OnceLock<std::sync::Mutex<u64>> = OnceLock::new();

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

/// Bind :18317 and accept connections. Each connection is handled in its
/// own task.
pub async fn start_hook_receiver(store: Arc<SessionStore>) {
    STARTUP_MS.get_or_init(|| std::sync::Mutex::new(now_ms()));
    let listener = match TcpListener::bind(HOOK_ADDR).await {
        Ok(l) => {
            log::info!("[hook] listening on {HOOK_ADDR}");
            l
        }
        Err(e) => {
            log::error!("[hook] failed to bind {HOOK_ADDR}: {e}");
            return;
        }
    };
    loop {
        let (stream, peer) = match listener.accept().await {
            Ok(p) => p,
            Err(e) => {
                log::warn!("[hook] accept error: {e}");
                continue;
            }
        };
        let store = store.clone();
        tokio::spawn(async move {
            if let Err(e) = handle_conn(stream, peer, store).await {
                log::debug!("[hook] conn from {peer} ended: {e}");
            }
        });
    }
}

/// Read one HTTP request (method + path + headers + body), route by path,
/// write a JSON response. One request per connection — Claude Code hooks
/// open a fresh connection per hook fire.
async fn handle_conn(
    mut stream: tokio::net::TcpStream,
    _peer: std::net::SocketAddr,
    store: Arc<SessionStore>,
) -> anyhow::Result<()> {
    // 1. Read until \r\n\r\n for headers.
    let mut header_buf: Vec<u8> = Vec::new();
    loop {
        if header_buf.len() > MAX_HEADER_BYTES {
            anyhow::bail!("header section exceeded {MAX_HEADER_BYTES} bytes");
        }
        let mut byte = [0u8; 1];
        let n = stream.read(&mut byte).await?;
        if n == 0 {
            anyhow::bail!("client closed before headers complete");
        }
        header_buf.push(byte[0]);
        if header_buf.len() >= 4 && &header_buf[header_buf.len() - 4..] == b"\r\n\r\n" {
            break;
        }
    }
    let header_str =
        std::str::from_utf8(&header_buf).map_err(|e| anyhow::anyhow!("header not utf8: {e}"))?;
    let mut lines = header_str.split("\r\n");
    let request_line = lines
        .next()
        .ok_or_else(|| anyhow::anyhow!("missing request line"))?;
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let path = parts.next().unwrap_or("/");

    // 2. Parse Content-Length.
    let mut content_length: usize = 0;
    for line in lines {
        if line.is_empty() {
            continue;
        }
        if let Some((k, v)) = line.split_once(':') {
            if k.trim().eq_ignore_ascii_case("content-length") {
                content_length = v.trim().parse().unwrap_or(0);
            }
        }
    }

    // 3. Read body.
    let body: Value = if content_length > 0 && content_length <= MAX_BODY_BYTES {
        let mut body_buf = vec![0u8; content_length];
        stream.read_exact(&mut body_buf).await?;
        serde_json::from_slice(&body_buf).unwrap_or(Value::Null)
    } else if content_length > MAX_BODY_BYTES {
        anyhow::bail!("body exceeded {MAX_BODY_BYTES} bytes");
    } else {
        Value::Null
    };

    // 4. Route by method + path.
    let (status, resp) = match (method, path) {
        ("POST", "/") => handle_hook_event(body, &store).await,
        ("POST", "/inject-persona") => handle_inject_persona(body, &store).await,
        ("POST", "/agy-session") => handle_agy_session(body, &store).await,
        _ => (
            404,
            json!({ "error": format!("unknown route {method} {path}") }),
        ),
    };

    // 5. Write response.
    let resp_text = serde_json::to_string(&resp).unwrap_or_else(|_| "{}".into());
    let resp_bytes = resp_text.as_bytes();
    let out = format!(
        "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        resp_bytes.len()
    );
    stream.write_all(out.as_bytes()).await?;
    stream.write_all(resp_bytes).await?;
    stream.flush().await?;
    Ok(())
}

/// Dispatch by `hook_event_name`. Updates TerminalRecord fields and
/// broadcasts `agent_update` to all WS clients.
async fn handle_hook_event(body: Value, store: &SessionStore) -> (u16, Value) {
    let event = body
        .get("hook_event_name")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let session_id = body
        .get("session_id")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let role = body.get("role").and_then(|v| v.as_str()).unwrap_or("");

    let rec = lookup_session(session_id, role, &body, store).await;
    let rec = match rec {
        Some(r) => r,
        None => {
            log::debug!("[hook] {event}: no terminal for session_id={session_id} role={role}");
            return (200, json!({ "ok": true, "matched": false }));
        }
    };
    let sid = rec.session_id.clone();
    let rec_role = rec.role.lock().await.clone();

    match event {
        "UserPromptSubmit" => {
            let prompt = body.get("prompt").and_then(|v| v.as_str()).unwrap_or("");
            *rec.last_user_prompt.lock().await = prompt.to_string();
            let mut update = json!({
                "sessionId": sid,
            });
            if !rec_role.is_empty() {
                update["role"] = json!(rec_role);
            }
            update["lastUserPrompt"] = json!(prompt);
            crate::ws_hub::emit_to_renderers(store, "agent_update", update).await;
        }
        "PreToolUse" => {
            let tool = body.get("tool_name").and_then(|v| v.as_str()).unwrap_or("");
            let input = body.get("tool_input").cloned().unwrap_or(Value::Null);
            *rec.current_tool.lock().await = tool.to_string();
            *rec.tool_input.lock().await = input.clone();
            let mut update = json!({
                "sessionId": sid,
                "currentTool": tool,
                "toolInput": input,
            });
            if !rec_role.is_empty() {
                update["role"] = json!(rec_role);
            }
            crate::ws_hub::emit_to_renderers(store, "agent_update", update).await;
        }
        "PostToolUse" => {
            *rec.current_tool.lock().await = String::new();
            *rec.tool_input.lock().await = Value::Null;
            let mut update = json!({
                "sessionId": sid,
                "currentTool": "",
            });
            if !rec_role.is_empty() {
                update["role"] = json!(rec_role);
            }
            crate::ws_hub::emit_to_renderers(store, "agent_update", update).await;
        }
        "Stop" => {
            let ts = now_ms();
            *rec.last_stop_at.lock().await = ts;
            // Clear dispatch pendingReplies for this role — mirrors TS
            // server.ts Stop handler. Resolves any send_message_and_wait
            // waiter targeting this role with a null reply so the caller
            // doesn't hang.
            if !rec_role.is_empty() {
                let mut waiters = store.pending_replies.lock().await;
                let mut resolved = 0;
                let mut to_remove: Vec<usize> = Vec::new();
                for (i, w) in waiters.iter().enumerate() {
                    if w.for_role == rec_role {
                        to_remove.push(i);
                    }
                }
                for i in to_remove.into_iter().rev() {
                    let w = waiters.remove(i);
                    let _ = w.tx.send(json!({ "reply": null, "timedOut": false }));
                    resolved += 1;
                }
                if resolved > 0 {
                    log::debug!(
                        "[hook] Stop: resolved {resolved} pending_replies for role={rec_role}"
                    );
                }
            }
            let mut update = json!({
                "sessionId": sid,
                "lastStopAt": ts,
            });
            if !rec_role.is_empty() {
                update["role"] = json!(rec_role);
            }
            crate::ws_hub::emit_to_renderers(store, "agent_update", update).await;

            let snapshot = crate::ws_hub::build_crew_state_snapshot(store).await;
            crate::ws_hub::emit_to_renderers(store, "crew_state", snapshot).await;
        }
        "Notification" => {
            let msg = body.get("message").and_then(|v| v.as_str()).unwrap_or("");
            if msg.to_lowercase().contains("waiting for your input")
                || msg.to_lowercase().contains("is waiting")
            {
                return (
                    200,
                    json!({ "ok": true, "matched": true, "dropped": "waiting" }),
                );
            }
            if !rec_role.is_empty() && !msg.is_empty() {
                log::info!("[hook] Notification role={rec_role} session={sid}: {msg}");
            }
        }
        _ => {
            log::debug!("[hook] unknown hook_event_name={event}");
        }
    }
    (200, json!({ "ok": true, "matched": true }))
}

/// Session lookup priority: session_id → role → (cwd not available on
/// TerminalRecord, skipped). Returns the TerminalRecord Arc.
async fn lookup_session(
    session_id: &str,
    role: &str,
    _body: &Value,
    store: &SessionStore,
) -> Option<Arc<crate::ws_hub::session::TerminalRecord>> {
    use crate::ws_hub::session::TerminalRecord;
    if !session_id.is_empty() {
        if let Some(rec) = store.find(session_id).await {
            return Some(rec);
        }
    }
    if !role.is_empty() {
        if let Some(rec) = store.find_by_role(role).await {
            return Some(rec);
        }
    }
    // Last-resort: iterate live map for a record whose role matches (in
    // case by_role is stale). Avoids holding the live lock across awaits.
    {
        let candidates: Vec<Arc<TerminalRecord>> = {
            let live = store.live.lock().await;
            live.values().cloned().collect()
        };
        for rec in candidates {
            let r = rec.role.lock().await.clone();
            if !role.is_empty() && r == role {
                return Some(rec);
            }
        }
    }
    None
}

/// 6s delay → write `load_my_persona()\r` to PTY stdin. The delay gives
/// the shell time to finish printing its prompt before the command lands
/// (mirrors TS inject_persona).
async fn handle_inject_persona(_body: Value, _store: &SessionStore) -> (u16, Value) {
    // Persona context is delivered pre-launch (--append-system-prompt-file /
    // AGENTS.md / agy SessionStart systemMessage); legacy hooks stay a clean no-op.
    (200, json!({ "ok": true, "skipped": "auto-persona-file" }))
}

fn is_resumed_launch_command(cmd: &str) -> bool {
    cmd.contains("--conversation")
        || cmd.contains("--resume")
        || cmd.contains("--continue")
        || cmd.contains(" -r ")
        || cmd.contains(" -c ")
        || cmd.ends_with(" -c")
}

async fn handle_agy_session(body: Value, store: &SessionStore) -> (u16, Value) {
    let session_id = body
        .get("sessionId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    if session_id.is_empty() {
        return (200, json!({}));
    }
    let Some(rec) = store.find(session_id).await else {
        return (200, json!({}));
    };
    let hook = body.get("hook").unwrap_or(&Value::Null);
    let event = hook
        .get("hookEventName")
        .and_then(Value::as_str)
        .unwrap_or("");
    let conversation_id = hook
        .get("conversationId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let invocation_num = hook
        .get("invocationNum")
        .and_then(Value::as_u64)
        .unwrap_or(1);

    let role = rec.role.lock().await.clone();
    if role.is_empty() {
        return (200, json!({}));
    }

    // Bind conversationId on PreInvocation (real user turn started) so
    // unspoken idle panes stay clean new chats while every active pane
    // persists its exact conversation UUID across shared-cwd restarts.
    if !conversation_id.is_empty() && event != "SessionStart" {
        let changed = {
            let mut cur = rec.agy_session_id.lock().await;
            if cur.as_deref() == Some(conversation_id.as_str()) {
                false
            } else {
                *cur = Some(conversation_id.clone());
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
                    "agySessionId": conversation_id,
                }),
            )
            .await;
        }
    }

    let launch_cmd = rec.launch_command.lock().await.clone();
    let is_resumed = is_resumed_launch_command(&launch_cmd);
    let wants_inject = !is_resumed
        && (event == "SessionStart" || (event == "PreInvocation" && invocation_num <= 1));
    if !wants_inject {
        return (200, json!({}));
    }

    let conv_key = if conversation_id.is_empty() {
        "__default__".to_string()
    } else {
        conversation_id.clone()
    };
    {
        let mut injected = rec.agy_injected_conversations.lock().await;
        if injected.iter().any(|c| c == &conv_key) {
            return (200, json!({}));
        }
        injected.push(conv_key);
    }

    let Some(doc) = crate::commands_misc::load_role_persona_doc(&role) else {
        return (200, json!({}));
    };
    (
        200,
        json!({
            "injectSteps": [{
                "systemMessage": {
                    "systemMessage": doc
                }
            }]
        }),
    )
}
