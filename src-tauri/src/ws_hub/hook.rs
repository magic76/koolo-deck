// P0 — Hook receiver HTTP server on :18317.
//
// Claude Code hooks (UserPromptSubmit, PreToolUse, PostToolUse, Stop,
// Notification) POST here to update agent state in ws_hub. Also handles
// inject-persona (PTY stdin write after 6s delay) and the permission flow
// (request / pending / decide) used by CrewNotch.
//
// Raw tokio::net::TcpListener + hand-rolled HTTP parsing — no axum/hyper dep.

use std::collections::HashMap;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::Mutex;

use crate::ws_hub::session::SessionStore;

const HOOK_ADDR: &str = "127.0.0.1:18317";
const PERMISSION_TIMEOUT_MS: u64 = 5 * 60 * 1000;
const MAX_HEADER_BYTES: usize = 16 * 1024;
const MAX_BODY_BYTES: usize = 4 * 1024 * 1024;
static STARTUP_MS: OnceLock<std::sync::Mutex<u64>> = OnceLock::new();

/// Pending permission request — stored in a standalone map (NOT on
/// SessionStore, to avoid struct changes). CrewNotch polls
/// `GET /permission/pending` and resolves via `POST /permission/decide`.
#[derive(serde::Serialize)]
struct PermissionRequest {
    id: String,
    session_id: String,
    role: String,
    tool_name: String,
    tool_input: Value,
    timestamp: u64,
    #[serde(skip)]
    decision_tx: Option<tokio::sync::oneshot::Sender<String>>,
}

/// Global handle to the permissions map. Set once in start_hook_receiver,
/// read by ws_hub::build_crew_state_snapshot so crew_state broadcasts carry
/// the actual pending permission list (was hardcode `permissions: []`,
/// which is why CrewNotch stopped bouncing notifications).
pub static PERMISSIONS_GLOBAL:
    std::sync::OnceLock<Arc<Mutex<HashMap<String, PermissionRequest>>>> =
    std::sync::OnceLock::new();

/// Snapshot of pending permissions as JSON, shaped the way CrewNotch's
/// PtyServerClient expects: `{id, tool, input, role, timestamp}`. Note
/// field aliases — struct stores `tool_name` / `tool_input` (Claude hook
/// convention) but CrewNotch reads `tool` / `input`.
pub async fn pending_permissions_json() -> Vec<Value> {
    let Some(map_arc) = PERMISSIONS_GLOBAL.get() else {
        return Vec::new();
    };
    let map = map_arc.lock().await;
    map.values()
        .map(|r| {
            json!({
                "id": r.id,
                "tool": r.tool_name,
                "input": serde_json::to_string(&r.tool_input).unwrap_or_default(),
                "role": r.role,
                "timestamp": r.timestamp,
            })
        })
        .collect()
}

/// Broadcast a fresh crew_state snapshot to all WS clients (renderer +
/// CrewNotch + pet). Called after any mutation to the permissions map so
/// CrewNotch picks up the new pending list immediately, instead of
/// waiting for the next 2s observer tick.
async fn broadcast_crew_state(store: &SessionStore) {
    let snapshot = crate::ws_hub::build_crew_state_snapshot(store).await;
    crate::ws_hub::emit_to_renderers(store, "crew_state", snapshot).await;
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

/// Bind :18317 and accept connections. Each connection is handled in its
/// own task. The `permissions` map is shared across handlers.
pub async fn start_hook_receiver(store: Arc<SessionStore>) {
    STARTUP_MS.get_or_init(|| std::sync::Mutex::new(now_ms()));
    let permissions: Arc<Mutex<HashMap<String, PermissionRequest>>> =
        Arc::new(Mutex::new(HashMap::new()));
    let _ = PERMISSIONS_GLOBAL.set(permissions.clone());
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
        let perms = permissions.clone();
        tokio::spawn(async move {
            if let Err(e) = handle_conn(stream, peer, store, perms).await {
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
    permissions: Arc<Mutex<HashMap<String, PermissionRequest>>>,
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
        ("POST", "/permission") => handle_permission_request(body, &store, permissions).await,
        ("GET", "/permission/pending") => handle_permission_pending(permissions).await,
        ("POST", "/permission/decide") => handle_permission_decide(body, &store, permissions).await,
        ("POST", "/enable") => handle_enable_notch().await,
        ("POST", "/disable") => handle_disable_notch().await,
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
            // Notification events remain available in the desktop log.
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
async fn handle_inject_persona(body: Value, store: &SessionStore) -> (u16, Value) {
    let session_id = body
        .get("session_id")
        .or_else(|| body.get("sessionId"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let role = body
        .get("role")
        .or_else(|| body.get("roleName"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let rec = match lookup_session(session_id, role, &body, store).await {
        Some(r) => r,
        None => {
            log::warn!(
                "[hook] inject-persona MISS: session_id='{session_id}' role='{role}'"
            );
            return (200, json!({ "ok": false, "error": "no terminal found" }));
        }
    };
    *rec.persona_loaded.lock().await = true;
    let pty = rec.pty.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(6)).await;
        if let Err(e) = pty.write("load_my_persona()\r").await {
            log::warn!("[hook] inject-persona write failed: {e}");
        } else {
            log::info!("[hook] inject-persona wrote load_my_persona() to PTY");
        }
    });
    (200, json!({ "ok": true, "scheduled": true }))
}

/// Create a pending permission entry. Returns its id. A timeout task
/// removes the entry after 5min (auto-deny).
async fn handle_permission_request(
    body: Value,
    store: &SessionStore,
    permissions: Arc<Mutex<HashMap<String, PermissionRequest>>>,
) -> (u16, Value) {
    let id = uuid::Uuid::new_v4().to_string();
    let session_id = body
        .get("session_id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let role = body
        .get("role")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let tool_name = body
        .get("tool_name")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let tool_input = body.get("tool_input").cloned().unwrap_or(Value::Null);
    let timestamp = now_ms();
    let (tx, rx) = tokio::sync::oneshot::channel::<String>();
    let req = PermissionRequest {
        id: id.clone(),
        session_id: session_id.clone(),
        role,
        tool_name,
        tool_input,
        timestamp,
        decision_tx: Some(tx),
    };
    permissions.lock().await.insert(id.clone(), req);
    broadcast_crew_state(store).await;
    let perms = permissions.clone();
    let id_for_timeout = id.clone();
    tokio::spawn(async move {
        let _ = tokio::time::sleep(Duration::from_millis(PERMISSION_TIMEOUT_MS)).await;
        let mut map = perms.lock().await;
        if let Some(mut removed) = map.remove(&id_for_timeout) {
            if let Some(tx) = removed.decision_tx.take() {
                let _ = tx.send("deny".to_string());
            }
            log::info!("[hook] permission {id_for_timeout} auto-denied after timeout");
        }
        // No broadcast here — store isn't available in this task. The 2s
        // observer_broadcast_loop will pick up the change on its next tick.
    });
    // Block until decision arrives (TS mirrors this — hook script blocks
    // waiting for CrewNotch to respond). The HTTP response carries the decision.
    let decision =
        match tokio::time::timeout(Duration::from_millis(PERMISSION_TIMEOUT_MS + 1000), rx).await {
            Ok(Ok(d)) => d,
            _ => "deny".to_string(),
        };
    (200, json!({ "id": id, "decision": decision }))
}

/// Return all pending permissions as a JSON array.
async fn handle_permission_pending(
    permissions: Arc<Mutex<HashMap<String, PermissionRequest>>>,
) -> (u16, Value) {
    let map = permissions.lock().await;
    let arr: Vec<&PermissionRequest> = map.values().collect();
    (200, json!({ "pending": arr }))
}

/// Resolve a pending permission by id. `decision` is "allow" or "deny".
async fn handle_permission_decide(
    body: Value,
    store: &SessionStore,
    permissions: Arc<Mutex<HashMap<String, PermissionRequest>>>,
) -> (u16, Value) {
    let id = body.get("id").and_then(|v| v.as_str()).unwrap_or("");
    let decision = body.get("decision").and_then(|v| v.as_str()).unwrap_or("");
    if id.is_empty() {
        return (400, json!({ "ok": false, "error": "id required" }));
    }
    let removed = permissions.lock().await.remove(id);
    let Some(mut req) = removed else {
        return (
            200,
            json!({ "ok": false, "error": "permission not found (already decided or expired)" }),
        );
    };
    if let Some(tx) = req.decision_tx.take() {
        let _ = tx.send(decision.to_string());
    }
    log::info!("[hook] permission {id} decided: {decision}");
    broadcast_crew_state(store).await;
    (200, json!({ "ok": true, "decision": decision }))
}

fn read_notch_component_state(home: Option<&std::path::Path>) -> (bool, bool) {
    let mut pet_enabled = true;
    let mut notch_enabled = true;
    if let Some(home) = home {
        let state_path = home.join(".crew-deck/state.json");
        if let Ok(data) = std::fs::read(state_path) {
            if let Ok(json) = serde_json::from_slice::<Value>(&data) {
                pet_enabled = json
                    .get("petEnabled")
                    .and_then(Value::as_bool)
                    .unwrap_or(true);
                notch_enabled = json
                    .get("notchHelperEnabled")
                    .and_then(Value::as_bool)
                    .unwrap_or(true);
            }
        }
    }
    (pet_enabled, notch_enabled)
}

/// Kill existing CrewNotch, then spawn a new detached instance.
/// Mirrors pty-server/server.ts /enable handler. Searches for the
/// CrewNotch binary in repo notch-helper/ and ~/.crew-deck/.
pub async fn handle_enable_notch() -> (u16, Value) {
    let _ = tokio::process::Command::new("pkill")
        .arg("-f")
        .arg("CrewNotch")
        .output()
        .await;

    let home = dirs::home_dir();
    let (pet_enabled, notch_enabled) = read_notch_component_state(home.as_deref());
    if !pet_enabled && !notch_enabled {
        log::info!("[hook] CrewNotch disabled by component state");
        return (200, json!({ "ok": true, "status": "disabled" }));
    }

    let mut launch_args = Vec::new();
    if !pet_enabled {
        launch_args.push("--no-pet");
    }
    if !notch_enabled {
        launch_args.push("--no-notch");
    }

    let candidates: Vec<std::path::PathBuf> = {
        let mut v = Vec::new();
        if let Some(h) = &home {
            v.push(h.join("koolo-deck/notch-helper/CrewNotch"));
            v.push(h.join("git/koolo-deck/notch-helper/CrewNotch"));
            v.push(h.join(".crew-deck/CrewNotch"));
        }
        if let Ok(exe) = std::env::current_exe() {
            if let Some(parent) = exe.parent() {
                v.push(parent.join("notch-helper/CrewNotch"));
            }
        }
        v
    };

    let bin = candidates.iter().find(|p| p.exists());
    let Some(bin) = bin else {
        log::warn!("[hook] CrewNotch binary not found in {:?}", candidates);
        return (200, json!({ "ok": true, "status": "binary_not_found" }));
    };

    let bin_path = bin.to_path_buf();
    let result = tokio::process::Command::new(&bin_path)
        .args(&launch_args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn();

    match result {
        Ok(child) => {
            log::info!("[hook] spawned CrewNotch pid={}", child.id().unwrap_or(0));
            (200, json!({ "ok": true, "status": "enabled" }))
        }
        Err(e) => {
            log::warn!("[hook] failed to spawn CrewNotch: {e}");
            (200, json!({ "ok": true, "status": "spawn_failed" }))
        }
    }
}

/// Kill any running CrewNotch process.
async fn handle_disable_notch() -> (u16, Value) {
    let _ = tokio::process::Command::new("pkill")
        .arg("-f")
        .arg("CrewNotch")
        .output()
        .await;
    log::info!("[hook] CrewNotch disabled");
    (200, json!({ "ok": true, "status": "disabled" }))
}
