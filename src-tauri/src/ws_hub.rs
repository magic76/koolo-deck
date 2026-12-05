// Rust WS hub — replaces Node pty-server. Phase A.
//
// Bind a TcpListener, accept WS connections, dispatch messages.
// Test port :18318 (doesn't conflict with running Node pty-server :18316
// or its hook receiver on :18317). Final switch to :18316 is user-manual.

mod archive;
mod context;
mod dispatch_persist;
mod handlers;
mod hook;
mod mcp;
mod memory_search;
mod pty;
mod session;
mod spawn_registry;
mod stuck_detector;
mod telegram;

use std::net::SocketAddr;
use std::sync::Arc;

use futures_util::StreamExt;
use serde_json::{json, Value};
use tokio::net::TcpStream;
use tokio::sync::Mutex;
use tokio_tungstenite::tungstenite::Message;

use crate::ws_hub::pty::Pty;
use crate::ws_hub::session::{spawn_pump, SessionStore, TerminalRecord, WsSink, TERM_RESET};

pub fn start_command_from_config(config: Option<&Value>) -> Option<String> {
    config
        .and_then(|value| value.get("startCommand"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|command| !command.is_empty())
        .map(ToOwned::to_owned)
}

pub fn start_command_for_role(role: &str) -> Option<String> {
    let path = dirs::home_dir()?.join(".crew-deck/state.json");
    let state = std::fs::read_to_string(path).ok()?;
    let value = serde_json::from_str::<Value>(&state).ok()?;
    value
        .get("agentRoles")?
        .as_array()?
        .iter()
        .find_map(|entry| {
            let matches_role = entry.get("name").and_then(Value::as_str) == Some(role)
                || entry.get("role").and_then(Value::as_str) == Some(role);
            if !matches_role {
                return None;
            }
            start_command_from_config(Some(entry))
        })
}

/// Global handle to the ws_hub SessionStore, set once in run().
pub static GLOBAL_STORE: std::sync::OnceLock<std::sync::Arc<SessionStore>> =
    std::sync::OnceLock::new();

/// Best-effort accessor used by Tauri commands. Returns a clone of the Arc
/// if ws_hub has booted, else None (caller degrades gracefully).
pub fn global_store() -> Option<std::sync::Arc<SessionStore>> {
    GLOBAL_STORE.get().cloned()
}

pub static FOCUS_TX: std::sync::OnceLock<tokio::sync::mpsc::UnboundedSender<(String, String)>> =
    std::sync::OnceLock::new();

pub fn focus_role(role: String, message: String) {
    if let Some(tx) = FOCUS_TX.get() {
        let _ = tx.send((role, message));
    }
}

pub fn start(addr: SocketAddr) {
    tokio::spawn(async move {
        if let Err(e) = run(addr).await {
            log::error!("[ws_hub] fatal: {e}");
        }
    });
}

pub async fn run(addr: SocketAddr) -> anyhow::Result<()> {
    // rustls 0.23 requires explicit CryptoProvider install.
    let _ = rustls::crypto::ring::default_provider().install_default();
    let listener = tokio::net::TcpListener::bind(addr).await?;
    log::info!("[ws_hub] listening on {addr}");
    let store = Arc::new(SessionStore::new());
    let _ = GLOBAL_STORE.set(store.clone());
    let (focus_tx, mut focus_rx) = tokio::sync::mpsc::unbounded_channel::<(String, String)>();
    let _ = FOCUS_TX.set(focus_tx);
    {
        let s = store.clone();
        tokio::spawn(async move {
            while let Some((role, message)) = focus_rx.recv().await {
                emit_to_renderers(&s, "focus_role", serde_json::json!({ "role": role, "message": message })).await;
            }
        });
    }
    crate::ws_hub::archive::sweep_stale_archives();
    handlers::plans::load_all_plans_from_disk(&store).await;
    dispatch_persist::load_persisted(&store).await;
    // P3 Layer 2: transcript poller. Layer 1 (PTY scan) is in spawn_pump.
    tokio::spawn(context::start_context_poller(store.clone()));
    // The browser harness uses a separate home and must not bind the desktop hook port.
    if std::env::var_os("CREW_DECK_BROWSER_TEST").is_none() {
        tokio::spawn(hook::start_hook_receiver(store.clone()));
    }

    tokio::spawn(stuck_detector_loop(store.clone()));
    tokio::spawn(spawn_registry_gc_loop());
    tokio::spawn(observer_broadcast_loop(store.clone()));
    // Never poll a real bot from the standalone smoke/test hub.
    if addr.port() == 18316 && std::env::var_os("CREW_DECK_BROWSER_TEST").is_none() {
        tokio::spawn(telegram::run(store.clone()));
    }
    loop {
        let (stream, peer) = listener.accept().await?;
        let store = store.clone();
        tokio::spawn(async move {
            if let Err(e) = handle_conn(stream, store).await {
                log::warn!("[ws_hub] conn from {peer} ended: {e}");
            }
        });
    }
}

async fn stuck_detector_loop(store: Arc<SessionStore>) {
    stuck_detector::start();
    loop {
        tokio::time::sleep(stuck_detector::SWEEP_INTERVAL).await;
        stuck_detector::check_stuck(&store).await;
    }
}

async fn spawn_registry_gc_loop() {
    loop {
        tokio::time::sleep(std::time::Duration::from_secs(60)).await;
        spawn_registry::gc_orphan_py_bridges();
    }
}

async fn observer_broadcast_loop(store: Arc<SessionStore>) {
    loop {
        tokio::time::sleep(std::time::Duration::from_secs(2)).await;
        let observers = store.observer_sinks.lock().await.clone();
        if observers.is_empty() {
            continue;
        }
        let snapshot = build_crew_state_snapshot(&store).await;
        let text = serde_json::to_string(&snapshot).unwrap_or_default();
        for sink in &observers {
            use futures_util::SinkExt;
            let mut guard = sink.lock().await;
            if let Some(s) = guard.as_mut() {
                let _ = s
                    .send(tokio_tungstenite::tungstenite::Message::Text(text.clone()))
                    .await;
            }
        }
    }
}

pub async fn build_crew_state_snapshot(store: &SessionStore) -> Value {
    let now: u64 = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;
    let records: Vec<Arc<TerminalRecord>> = {
        let live = store.live.lock().await;
        live.values().cloned().collect()
    };
    let mut roles = Vec::with_capacity(records.len());
    for rec in &records {
        let role = rec.role.lock().await.clone();
        if role.is_empty() {
            continue;
        }
        let dispatch_status = rec.dispatch_status.lock().await.clone();
        let last_stop_at = *rec.last_stop_at.lock().await;
        let last_activity_at = *rec.last_activity_at.lock().await;
        let stop_idle_ms = if last_stop_at > 0 {
            now.saturating_sub(last_stop_at)
        } else {
            0
        };
        let output_idle_ms = now.saturating_sub(last_activity_at);
        let inactive_threshold = 20 * 60 * 1000;
        let status = if dispatch_status == "dispatched" {
            "dispatched"
        } else if last_activity_at > 0 && output_idle_ms < inactive_threshold && (last_stop_at == 0 || last_activity_at > last_stop_at) {
            "running"
        } else {
            "idle"
        };
        let idle_seconds = if last_stop_at > 0 {
            stop_idle_ms / 1000
        } else {
            output_idle_ms / 1000
        };
        let last_task = rec.last_task.lock().await.clone();
        let context_percent = *rec.context_percent.lock().await;
        let current_tool = rec.current_tool.lock().await.clone();
        let tool_input = rec.tool_input.lock().await.clone();
        let user_prompt = rec.last_user_prompt.lock().await.clone();
        let assistant_msg = rec.last_assistant_message.lock().await.clone();
        let start_cmd = rec.start_command.lock().await.clone();
        let agent_type = if start_cmd.contains("opencode") {
            "opencode"
        } else if start_cmd.contains("codex") {
            "codex"
        } else {
            "claude"
        };
        roles.push(json!({
            "name": role,
            "status": status,
            "dispatchStatus": dispatch_status,
            "agentType": agent_type,
            "idleSeconds": idle_seconds,
            "lastActivityAt": last_activity_at,
            "lastStopAt": last_stop_at,
            "taskSummary": if last_task.is_empty() { Value::Null } else { json!(last_task) },
            "contextPercent": context_percent,
            "currentTool": if current_tool.is_empty() { Value::Null } else { json!(current_tool) },
            "toolInput": if tool_input.is_null() { Value::Null } else { tool_input },
            "userPrompt": if user_prompt.is_empty() { Value::Null } else { json!(user_prompt) },
            "assistantMessage": if assistant_msg.is_empty() { Value::Null } else { json!(assistant_msg) },
        }));
    }
    json!({ "type": "crew_state", "roles": roles, "permissions": [] })
}

pub async fn emit_to_renderers(store: &SessionStore, event: &str, payload: Value) {
    let mut msg = json!({ "type": event });
    if let Value::Object(obj) = payload {
        if let Value::Object(ref mut target) = msg {
            for (k, v) in obj {
                target.insert(k, v);
            }
        }
    }
    store.broadcast_json(&msg).await;
}

pub fn walk_dir(root: &std::path::Path, query: &str, max_items: usize, max_depth: usize) -> Vec<Value> {
    const SKIP_DIRS: &[&str] = &[
        "node_modules",
        ".git",
        "dist",
        "build",
        ".next",
        "out",
        "coverage",
        "__pycache__",
        ".cache",
        "vendor",
        ".yarn",
        ".turbo",
    ];
    let mut items = Vec::new();
    fn walk(
        dir: &std::path::Path,
        query: &str,
        items: &mut Vec<Value>,
        depth: usize,
        max_depth: usize,
        max_items: usize,
    ) {
        if depth > max_depth || items.len() >= max_items {
            return;
        }
        let entries = match std::fs::read_dir(dir) {
            Ok(e) => e,
            Err(_) => return,
        };
        for entry in entries.flatten() {
            if items.len() >= max_items {
                return;
            }
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with('.') && depth > 0 {
                continue;
            }
            if SKIP_DIRS.contains(&name.as_str()) {
                continue;
            }
            let full_path = entry.path();
            let rel = full_path
                .strip_prefix(dir)
                .unwrap_or(&full_path)
                .to_string_lossy()
                .to_string();
            if query.is_empty() || name.to_lowercase().contains(query) {
                let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
                items.push(json!({ "path": rel, "type": if is_dir { "dir" } else { "file" } }));
            }
            if entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                walk(&full_path, query, items, depth + 1, max_depth, max_items);
            }
        }
    }
    walk(root, query, &mut items, 0, max_depth, max_items);
    items
}

pub async fn send_json(sink: &Arc<Mutex<Option<WsSink>>>, v: Value) {
    use futures_util::SinkExt;
    let text = serde_json::to_string(&v).unwrap();
    let mut guard = sink.lock().await;
    if let Some(s) = guard.as_mut() {
        let _ = s.send(Message::Text(text)).await;
    }
}

async fn send_raw(sink: &Arc<Mutex<Option<WsSink>>>, text: String) {
    use futures_util::SinkExt;
    let mut guard = sink.lock().await;
    if let Some(s) = guard.as_mut() {
        let _ = s.send(Message::Text(text)).await;
    }
}

async fn handle_conn(raw: TcpStream, store: Arc<SessionStore>) -> anyhow::Result<()> {
    let ws = if std::env::var_os("CREW_DECK_BROWSER_TEST").is_some() {
        use tokio_tungstenite::tungstenite::handshake::server::{Request, Response, ErrorResponse};
        use tokio_tungstenite::tungstenite::http::StatusCode;
        tokio_tungstenite::accept_hdr_async(raw, |request: &Request, response: Response| {
            // Only the loopback test UI or local non-browser clients (MCP) may connect.
            if let Some(origin) = request.headers().get("origin") {
                if origin.as_bytes() != b"http://127.0.0.1:5174" {
                    let mut error = ErrorResponse::new(Some("Browser test origin rejected".to_string()));
                    *error.status_mut() = StatusCode::FORBIDDEN;
                    return Err(error);
                }
            }
            Ok(response)
        }).await?
    } else {
        tokio_tungstenite::accept_async(raw).await?
    };
    let (sink, mut stream_rx) = ws.split();
    let mut ws_sink: Arc<Mutex<Option<WsSink>>> = Arc::new(Mutex::new(Some(sink)));
    store.register_broadcast_sink(ws_sink.clone()).await;
    // Hydrate the freshly-connected renderer with persisted state so the
    // plan sidebar and topic board aren't empty until the next broadcast.
    // Spawned (not awaited) so
    // the WS read loop starts immediately — hydration frames arrive after.
    {
        let s = ws_sink.clone();
        let st = store.clone();
        tokio::spawn(async move {
            handlers::plans::hydrate_to_sink(&st, &s).await;
            handlers::consensus::hydrate_to_sink(&s).await;
        });
    }

    let mut pty_arc: Option<Arc<Pty>> = None;
    let mut rec_arc: Option<Arc<TerminalRecord>> = None;
    let mut killed_by_user = false;
    // MCP bridge clients register their CREW_DECK_SESSION_ID so we can
    // resolve which terminal a __mcp request originates from.
    let mut mcp_session: Option<String> = None;

    while let Some(msg) = stream_rx.next().await {
        let msg = match msg {
            Ok(m) => m,
            Err(_) => break,
        };
        match msg {
            Message::Text(text) => {
                if !text.starts_with('{') {
                    if let Some(p) = &pty_arc {
                        let _ = p.write(&text).await;
                    }
                    continue;
                }
                let parsed: Value = match serde_json::from_str(&text) {
                    Ok(v) => v,
                    Err(_) => continue,
                };
                // __mcp envelope: {"__mcp":true,"id":"...","type":"<tool>",...params}
                // Check the flag first — the `type` field holds the tool name,
                // not "__mcp", so the match ty below would never hit it.
                if parsed.get("__mcp").and_then(|v| v.as_bool()) == Some(true) {
                    if parsed.get("type").is_none() {
                        if let Some(id) = parsed.get("id").and_then(|v| v.as_str()) {
                            let mut pending = store.pending_mcp_requests.lock().await;
                            if let Some(tx) = pending.remove(id) {
                                let _ = tx.send(parsed.clone());
                            }
                        }
                        continue;
                    }
                    let id = parsed
                        .get("id")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    let mcp_type = parsed
                        .get("type")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    let caller = mcp_session.clone().unwrap_or_default();
                    let result = mcp::dispatch(&mcp_type, &parsed, &caller, &store).await;
                    let resp = match result {
                        Ok(data) => json!({ "__mcp": true, "id": id, "data": data }),
                        Err(err) => json!({ "__mcp": true, "id": id, "error": err }),
                    };
                    send_json(&ws_sink, resp).await;
                    continue;
                }
                let ty = parsed.get("type").and_then(|v| v.as_str()).unwrap_or("");
                match ty {
                    "mcp_init" => {
                        mcp_session = parsed
                            .get("sessionId")
                            .and_then(|v| v.as_str())
                            .map(String::from);
                    }
                    "terminal_init" => {
                        store.sweep_expired().await;
                        let sid = parsed
                            .get("sessionId")
                            .and_then(|v| v.as_str())
                            .map(String::from)
                            .filter(|s| !s.is_empty())
                            .unwrap_or_else(|| {
                                format!(
                                    "server-{}",
                                    std::time::SystemTime::now()
                                        .duration_since(std::time::UNIX_EPOCH)
                                        .unwrap()
                                        .as_millis()
                                )
                            });
                        let cols = parsed.get("cols").and_then(|v| v.as_u64()).unwrap_or(80) as u16;
                        let rows = parsed.get("rows").and_then(|v| v.as_u64()).unwrap_or(24) as u16;
                        let cwd = parsed
                            .get("cwd")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string();
                        let record_cwd = if cwd.is_empty() {
                            dirs::home_dir()
                                .map(|h| h.display().to_string())
                                .unwrap_or_else(|| "/tmp".to_string())
                        } else {
                            cwd.clone()
                        };

                        let existing_rec = store.find(&sid).await;
                        let (adopted_role, adopted_start_command) = if let Some(existing) =
                            &existing_rec
                        {
                            let role = existing.role.lock().await.clone();
                            let start_command = existing.start_command.lock().await.clone();
                            let start_command = if start_command.is_empty() && !role.is_empty() {
                                start_command_for_role(&role).unwrap_or_default()
                            } else {
                                start_command
                            };
                            (role, start_command)
                        } else {
                            (String::new(), String::new())
                        };

                        if let Some(orphan) = store.adopt(&sid).await {
                            // Install this connection's sink into the orphan's
                            // ws_sink arc — the already-running pump forwards
                            // to it from now on. Transfer registration and
                            // local replies as well; the old connection sink
                            // is empty and cannot receive broadcasts or ACKs.
                            let adopted_sink = orphan.ws_sink.clone();
                            *adopted_sink.lock().await = ws_sink.lock().await.take();
                            store.unregister_broadcast_sink(&ws_sink).await;
                            store.register_broadcast_sink(adopted_sink.clone()).await;
                            ws_sink = adopted_sink.clone();
                            send_raw(&adopted_sink, TERM_RESET.to_string()).await;
                            let buf_snapshot = orphan.recent_output.lock().await.clone();
                            for chunk in &buf_snapshot {
                                send_raw(&adopted_sink, chunk.clone()).await;
                            }
                            let rec = Arc::new(TerminalRecord {
                                session_id: sid.clone(),
                                pty: orphan.pty.clone(),
                                role: Mutex::new(adopted_role),
                                cwd: Mutex::new(record_cwd.clone()),
                                ws_sink: adopted_sink.clone(),
                                output_buffer: Mutex::new(buf_snapshot),
                                output_start_chunk: Mutex::new(0),
                                output_buffer_bytes: Mutex::new(0),
                                killed_by_user: Mutex::new(false),
                                _pump: Mutex::new(None),
                                progress_log: Mutex::new(Vec::new()),
                                last_progress_at: Mutex::new(0),
                                current_task_id: Mutex::new(String::new()),
                                dispatch_status: Mutex::new("idle".into()),
                                task_attempt: Mutex::new(0),
                                last_task: Mutex::new(String::new()),
                                last_user_prompt: Mutex::new(String::new()),
                                current_tool: Mutex::new(String::new()),
                                tool_input: Mutex::new(serde_json::Value::Null),
                                last_stop_at: Mutex::new(0),
                                last_assistant_message: Mutex::new(String::new()),
                                last_input_at: Mutex::new(0),
                                last_activity_at: Mutex::new(0),
                                last_activity_broadcast: Mutex::new(0),
                                context_percent: Mutex::new(0),
                                context_scan_carry: Mutex::new(String::new()),
                                has_crew_statusline: Mutex::new(false),
                                claude_transcript_path: Mutex::new(None),
                                transcript_size_bytes: Mutex::new(0),
                                codex_session_id: Mutex::new(None),
                                open_code_session_id: Mutex::new(None),
                                start_command: Mutex::new(adopted_start_command),
                                launch_command: Mutex::new(String::new()),
                                persona_loaded: Mutex::new(false),
                            });
                            {
                                let mut bytes = rec.output_buffer_bytes.lock().await;
                                *bytes =
                                    rec.output_buffer.lock().await.iter().map(|s| s.len()).sum();
                            }
                            let _ = orphan.pty.resize(cols, rows);
                            store.register(rec.clone()).await;
                            pty_arc = Some(orphan.pty.clone());
                            rec_arc = Some(rec);
                            send_json(&adopted_sink, json!({ "type": "shell_adopted" })).await;
                        } else {
                            // Fresh spawn: reader thread → channel → pump task.
                            let (pty, rx) = Pty::spawn(cols, rows, &cwd, &sid)?;
                            let pty_handle = Arc::new(pty);
                            let rec = Arc::new(TerminalRecord {
                                session_id: sid.clone(),
                                pty: pty_handle.clone(),
                                role: Mutex::new(String::new()),
                                cwd: Mutex::new(record_cwd.clone()),
                                ws_sink: ws_sink.clone(),
                                output_buffer: Mutex::new(Vec::new()),
                                output_start_chunk: Mutex::new(0),
                                output_buffer_bytes: Mutex::new(0),
                                killed_by_user: Mutex::new(false),
                                _pump: Mutex::new(None),
                                progress_log: Mutex::new(Vec::new()),
                                last_progress_at: Mutex::new(0),
                                current_task_id: Mutex::new(String::new()),
                                dispatch_status: Mutex::new("idle".into()),
                                task_attempt: Mutex::new(0),
                                last_task: Mutex::new(String::new()),
                                last_user_prompt: Mutex::new(String::new()),
                                current_tool: Mutex::new(String::new()),
                                tool_input: Mutex::new(serde_json::Value::Null),
                                last_stop_at: Mutex::new(0),
                                last_assistant_message: Mutex::new(String::new()),
                                last_input_at: Mutex::new(0),
                                last_activity_at: Mutex::new(0),
                                last_activity_broadcast: Mutex::new(0),
                                context_percent: Mutex::new(0),
                                context_scan_carry: Mutex::new(String::new()),
                                has_crew_statusline: Mutex::new(false),
                                claude_transcript_path: Mutex::new(None),
                                transcript_size_bytes: Mutex::new(0),
                                codex_session_id: Mutex::new(None),
                                open_code_session_id: Mutex::new(None),
                                start_command: Mutex::new(String::new()),
                                launch_command: Mutex::new(String::new()),
                                persona_loaded: Mutex::new(false),
                            });
                            let pump = spawn_pump(rx, sid.clone(), ws_sink.clone(), store.clone());
                            *rec._pump.lock().await = Some(pump);
                            store.register(rec.clone()).await;
                            pty_arc = Some(pty_handle);
                            rec_arc = Some(rec);
                            // Defer shell_spawned until the freshly-spawned zsh
                            // has finished init (~650ms cold start, longer with
                            // oh-my-zsh plugins). The renderer's launch path
                            // races the shell's zle init — writing the CLI command
                            // before the prompt is drawn loses the first byte.
                            // 1.2s covers cold start + plugin load + margin.
                            tokio::time::sleep(std::time::Duration::from_millis(1200)).await;
                            send_json(&ws_sink, json!({ "type": "shell_spawned" })).await;
                        }
                    }
                    "resize" => {
                        if let Some(p) = &pty_arc {
                            let cols =
                                parsed.get("cols").and_then(|v| v.as_u64()).unwrap_or(80) as u16;
                            let rows =
                                parsed.get("rows").and_then(|v| v.as_u64()).unwrap_or(24) as u16;
                            let _ = p.resize(cols, rows);
                        }
                    }
                    "kill_pty" => {
                        if let Some(p) = &pty_arc {
                            killed_by_user = true;
                            if let Some(rec) = &rec_arc {
                                *rec.killed_by_user.lock().await = true;
                            }
                            let _ = p.kill().await;
                            if let Some(mut sink) = ws_sink.lock().await.take() {
                                use futures_util::SinkExt;
                                let _ = sink.close().await;
                            }
                        }
                    }
                    "switch_model" => {
                        let model = parsed
                            .get("model")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string();
                        if !model.is_empty() {
                            if let Some(rec) = &rec_arc {
                                let role = rec.role.lock().await.clone();
                                let home = dirs::home_dir().unwrap_or_default();
                                let state_path = home.join(".crew-deck/state.json");
                                let mut new_cmd = String::new();
                                if let Ok(raw) = std::fs::read_to_string(&state_path) {
                                    if let Ok(mut state) = serde_json::from_str::<Value>(&raw) {
                                        if let Some(roles) = state
                                            .get_mut("agentRoles")
                                            .and_then(|v| v.as_array_mut())
                                        {
                                            for r in roles.iter_mut() {
                                                if r.get("role").and_then(|v| v.as_str())
                                                    == Some(&role)
                                                {
                                                    let start_cmd = r
                                                        .get("startCommand")
                                                        .and_then(|v| v.as_str())
                                                        .unwrap_or("")
                                                        .to_string();
                                                    new_cmd = if start_cmd.contains("--model") {
                                                        let parts: Vec<&str> = start_cmd
                                                            .splitn(2, "--model")
                                                            .collect();
                                                        format!("{}--model '{}'", parts[0], model)
                                                    } else {
                                                        format!("{} --model '{}'", start_cmd, model)
                                                    };
                                                    r["startCommand"] = json!(&new_cmd);
                                                    r["model"] = json!(model);
                                                    *rec.start_command.lock().await =
                                                        new_cmd.clone();
                                                    break;
                                                }
                                            }
                                            let _ = std::fs::write(
                                                &state_path,
                                                serde_json::to_string_pretty(&state)
                                                    .unwrap_or_default(),
                                            );
                                        }
                                    }
                                }
                                send_json(&ws_sink, json!({ "type": "switch_model_result", "ok": true, "newCmd": format!("--model '{}'", model), "startCommand": new_cmd, "model": model })).await;
                                killed_by_user = true;
                                *rec.killed_by_user.lock().await = true;
                                // Give the renderer time to receive the result
                                // and patch localStorage BEFORE we kill the PTY
                                // + close the ws. Without this delay, close can
                                // race ahead of send_json's flush → result lost
                                // → renderer never updates localStorage →
                                // respawn uses the OLD model, or PTY dies with
                                // no respawn at all (terminal hangs).
                                tokio::time::sleep(std::time::Duration::from_millis(150)).await;
                                if let Some(p) = &pty_arc {
                                    let _ = p.kill().await;
                                }
                                if let Some(mut sink) = ws_sink.lock().await.take() {
                                    use futures_util::SinkExt;
                                    let _ = sink.close().await;
                                }
                            }
                        }
                    }
                    _ => {
                        let action = handlers::dispatch_events::handle_dispatch_event(
                            ty, &parsed, &store, &ws_sink, &rec_arc,
                        )
                        .await;
                        if matches!(action, handlers::dispatch_events::DispatchAction::Continue) {
                            continue;
                        }
                    }
                }
            }
            Message::Binary(b) => {
                if let Some(p) = &pty_arc {
                    use std::io::Write;
                    if let Ok(mut w) = p.writer.try_lock() {
                        let _ = w.write_all(&b);
                        let _ = w.flush();
                    }
                }
            }
            Message::Close(_) => break,
            _ => {}
        }
    }

    // Finish unregistering the old connection before publishing an orphan.
    // Otherwise a reconnect could adopt and re-register its sink while the
    // disconnecting connection is still about to unregister the same Arc.
    store.unregister_broadcast_sink(&ws_sink).await;
    store.unregister_companion(&ws_sink).await;
    store.unregister_observer(&ws_sink).await;

    if let Some(rec) = rec_arc.take() {
        if !killed_by_user {
            store.orphan(rec).await;
        } else {
            store
                .fail_pending_markers(&rec.session_id, "TERMINAL_CLOSED")
                .await;
            store.unregister(&rec.session_id).await;
        }
    }

    Ok(())
}
