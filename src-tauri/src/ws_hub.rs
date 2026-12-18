// Rust WS hub — replaces Node pty-server. Phase A.
//
// Bind a TcpListener, accept WS connections, dispatch messages.
// Desktop WS port :18316; isolated browser test port :18318.

pub(crate) mod agent_detection;
mod archive;
mod context;
mod dispatch_persist;
mod handlers;
mod mcp;
mod memory_search;
mod pty;
mod session;
mod slack;
mod spawn_registry;
mod stuck_detector;
mod telegram;

use std::net::SocketAddr;
use std::panic::AssertUnwindSafe;
use std::sync::Arc;

use futures_util::{FutureExt, StreamExt};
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

fn clean_command_token(word: &str) -> &str {
    word.trim_matches(|ch: char| {
        ch.is_ascii_punctuation() && !matches!(ch, '/' | '_' | '-' | '.')
    })
}

fn command_segment_uses_cli(segment: &str, cli: &str) -> bool {
    let mut words = segment.split_whitespace();
    let mut executable = words.next().map(clean_command_token);
    if executable == Some("env") {
        executable = words.next().map(clean_command_token);
    }
    while executable.is_some_and(|word| {
        word.split_once('=')
            .map(|(name, _)| {
                !name.is_empty()
                    && name.chars().all(|ch| ch.is_ascii_alphanumeric() || ch == '_')
            })
            .unwrap_or(false)
    }) {
        executable = words.next().map(clean_command_token);
    }
    executable
        .and_then(|word| word.rsplit('/').next())
        == Some(cli)
}

fn command_uses_cli(start_command: &str, cli: &str) -> bool {
    // Treat quoted separators in arguments as text, not new command segments.
    let single_quote = 39 as char;
    let backslash = 92 as char;
    let mut quote: Option<char> = None;
    let mut escaped = false;
    let mut segment_start = 0;
    for (index, ch) in start_command.char_indices() {
        if escaped {
            escaped = false;
            continue;
        }
        if ch == backslash && quote != Some(single_quote) {
            escaped = true;
            continue;
        }
        if let Some(active_quote) = quote {
            if ch == active_quote {
                quote = None;
            }
            continue;
        }
        if ch == single_quote || ch == '"' {
            quote = Some(ch);
            continue;
        }
        if matches!(ch, ';' | '&' | '|') {
            if command_segment_uses_cli(&start_command[segment_start..index], cli) {
                return true;
            }
            segment_start = index + ch.len_utf8();
        }
    }
    command_segment_uses_cli(&start_command[segment_start..], cli)
}

fn agent_type_from_start_command(start_command: &str) -> &'static str {
    if command_uses_cli(start_command, "opencode") {
        "opencode"
    } else if command_uses_cli(start_command, "codex") {
        "codex"
    } else if command_uses_cli(start_command, "agy") {
        "agy"
    } else {
        "claude"
    }
}

pub(super) fn role_config(role: &str) -> Option<Value> {
    let path = dirs::home_dir()?.join(".koolo-deck/state.json");
    let state = std::fs::read_to_string(path).ok()?;
    let value = serde_json::from_str::<Value>(&state).ok()?;
    value
        .get("agentRoles")?
        .as_array()?
        .iter()
        .find(|entry| {
            entry.get("name").and_then(Value::as_str) == Some(role)
                || entry.get("role").and_then(Value::as_str) == Some(role)
        })
        .cloned()
}

pub fn start_command_for_role(role: &str) -> Option<String> {
    start_command_from_config(role_config(role).as_ref())
}

/// Global handle to the ws_hub SessionStore, set once in run(). Lets Tauri
/// commands reach the broadcaster without wiring the store through Tauri's
/// managed-state plumbing.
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
    dispatch_persist::load_persisted(&store).await;
    // P3 Layer 2: transcript poller. Layer 1 (PTY scan) is in spawn_pump.
    tokio::spawn(context::start_context_poller(store.clone()));
    tokio::spawn(stuck_detector_loop(store.clone()));
    // Sample only dirty screens, independently of the output pump; a quick
    // working->idle transition between ticks is intentionally not guessed.
    {
        let store = store.clone();
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(std::time::Duration::from_secs(1)).await;
                let records: Vec<_> = store.live.lock().await.values().cloned().collect();
                let active = store.active_role.lock().await.clone();
                for rec in records {
                    let role = rec.role.lock().await.clone();
                    rec.pty.set_screen_active(!role.is_empty() && role == active);
                    if rec.pty.screen_dirty() {
                        let _ = rec.explain_agent(None).await;
                    }
                }
            }
        });
    }
    tokio::spawn(spawn_registry_gc_loop());
    tokio::spawn(observer_broadcast_loop(store.clone()));
    // Never poll a real bot from the standalone smoke/test hub.
    if addr.port() == 18316 && std::env::var_os("CREW_DECK_BROWSER_TEST").is_none() {
        tokio::spawn(telegram::run(store.clone()));
        tokio::spawn(slack::run(store.clone()));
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
        let agent_type = agent_type_from_start_command(&start_cmd);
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

async fn handle_conn(raw: TcpStream, store: Arc<SessionStore>) -> anyhow::Result<()> {
    let ws = if std::env::var_os("CREW_DECK_BROWSER_TEST").is_some() {
        use tokio_tungstenite::tungstenite::handshake::server::{ErrorResponse, Request, Response};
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
        })
        .await?
    } else {
        tokio_tungstenite::accept_async(raw).await?
    };
    let (sink, mut stream_rx) = ws.split();
    let mut ws_sink: Arc<Mutex<Option<WsSink>>> = Arc::new(Mutex::new(Some(sink)));
    store.register_broadcast_sink(ws_sink.clone()).await;
    // Hydrate the freshly-connected renderer with persisted state so the
    // topic board / token chip aren't empty until the next
    // broadcast. Mirrors TS server.ts initTerminalClient's
    // sendConsensusTo + getLatestBudget catch-up. Spawned (not awaited) so
    // the WS read loop starts immediately — hydration frames arrive after.
    {
        let s = ws_sink.clone();
        tokio::spawn(async move {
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
                        p.mark_seen();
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
                    // A handler that panics must fail this one call, not the
                    // connection: this loop is the caller's only reader, and a
                    // panic here used to stop it while the socket stayed open,
                    // so every later request from that agent hung to timeout.
                    let result = match AssertUnwindSafe(mcp::dispatch(&mcp_type, &parsed, &caller, &store))
                        .catch_unwind()
                        .await
                    {
                        Ok(result) => result,
                        Err(panic) => {
                            let what = panic
                                .downcast_ref::<String>()
                                .map(String::as_str)
                                .or_else(|| panic.downcast_ref::<&str>().copied())
                                .unwrap_or("unknown panic");
                            log::error!("[mcp] {mcp_type} panicked: {what}");
                            Err(format!("internal error: {mcp_type} crashed in Koolo Deck ({what})"))
                        }
                    };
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
                    "agy_conversation" => {
                        // Bind only to the MCP connection's initialized Deck pane,
                        // never a sessionId supplied in the event payload.
                        if let (Some(sid), Some(id)) = (mcp_session.as_deref(),
                            parsed.get("conversationId").and_then(Value::as_str)) {
                            if uuid::Uuid::parse_str(id).is_ok() {
                                if let Some(rec) = store.find(sid).await {
                                    let role = rec.role.lock().await.clone();
                                    if !role.is_empty() && store.find_by_role(&role).await
                                        .is_some_and(|current| current.session_id == rec.session_id) {
                                        let changed = {
                                            let mut current = rec.agy_session_id.lock().await;
                                            if current.as_deref() == Some(id) { false }
                                            else { *current = Some(id.to_owned()); true }
                                        };
                                        if changed {
                                            emit_to_renderers(&store, "agent_update", json!({
                                                "role": role, "sessionId": &rec.session_id,
                                                "agySessionId": id
                                            })).await;
                                        }
                                    }
                                }
                            }
                        }
                    }
                    "terminal_init" => {
                        // Init and teardown must be ordered across sockets.
                        let lifecycle = store.terminal_lifecycle.lock().await;
                        if rec_arc.is_some() {
                            send_json(
                                &ws_sink,
                                json!({"type":"terminal_init_error","error":"terminal already initialized"}),
                            )
                            .await;
                            continue;
                        }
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
                        let intended_role = parsed
                            .get("intendedRole")
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        if store.find(&sid).await.is_some() {
                            // The original socket has not finished teardown yet.
                            // Reconnect normally; never spawn a second PTY with
                            // the same session ID or overwrite the live record.
                            eprintln!("[ws_hub] session {sid} still connected; refusing duplicate init");
                            break;
                        }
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

                        if let Some(orphan) = store.adopt(&sid).await {
                            // Reuse the actual PTY and record, not its stale
                            // role binding. The renderer must bind again.
                            let rec = orphan.record;
                            let adopted_sink = rec.ws_sink.clone();
                            let new_sink = ws_sink.lock().await.take();
                            store.unregister_broadcast_sink(&ws_sink).await;
                            store.register_broadcast_sink(adopted_sink.clone()).await;
                            ws_sink = adopted_sink.clone();
                            *rec.cwd.lock().await = record_cwd.clone();
                            let _ = rec.pty.resize(cols, rows);
                            store.register(rec.clone(), intended_role, true).await;
                            pty_arc = Some(rec.pty.clone());
                            rec_arc = Some(rec.clone());
                            // Replay current buffered output while attaching the
                            // new sink. The pump uses this same sink arc.
                            {
                                use futures_util::SinkExt;
                                let mut guard = adopted_sink.lock().await;
                                *guard = new_sink;
                                if let Some(sink) = guard.as_mut() {
                                    let _ = sink.send(Message::Text(TERM_RESET.to_string())).await;
                                    let snapshot = {
                                        let buf = rec.output_buffer.lock().await;
                                        let start = buf
                                            .len()
                                            .saturating_sub(crate::ws_hub::session::MAX_REPLAY_LINES);
                                        buf.range(start..).cloned().collect::<Vec<_>>()
                                    };
                                    for chunk in snapshot {
                                        let _ = sink.send(Message::Text(chunk)).await;
                                    }
                                }
                            }
                            drop(lifecycle);
                            log::info!("[shell] adopted session={sid}");
                            send_json(&adopted_sink, json!({ "type": "shell_adopted" })).await;
                        } else {
                            // Fresh spawn: reader thread → channel → pump task.
                            let (pty, rx) = match Pty::spawn(cols, rows, &cwd, &sid) {
                                Ok(pair) => pair,
                                Err(error) => {
                                    eprintln!("[ws_hub] failed to spawn session {sid}: {error}");
                                    break;
                                }
                            };
                            let pty_handle = Arc::new(pty);
                            let rec = Arc::new(TerminalRecord {
                                session_id: sid.clone(),
                                pty: pty_handle.clone(),
                                role: Mutex::new(String::new()),
                                cwd: Mutex::new(record_cwd.clone()),
                                ws_sink: ws_sink.clone(),
                                output_buffer: Mutex::new(std::collections::VecDeque::new()),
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
                                persona_injected_at: Mutex::new(None),
                                agy_session_id: Mutex::new(None),
                            });
                            store.register(rec.clone(), intended_role, false).await;
                            let pump = spawn_pump(rx, sid.clone(), ws_sink.clone(), store.clone());
                            *rec._pump.lock().await = Some(pump);
                            pty_arc = Some(pty_handle);
                            rec_arc = Some(rec);
                            drop(lifecycle);
                            // Defer shell_spawned until the freshly-spawned zsh
                            // has finished init (~650ms cold start, longer with
                            // oh-my-zsh plugins). The renderer's launch path
                            // races the shell's zle init — writing the CLI command
                            // before the prompt is drawn loses the first byte.
                            // 1.2s covers cold start + plugin load + margin.
                            tokio::time::sleep(std::time::Duration::from_millis(1200)).await;
                            log::info!("[shell] spawned session={sid}");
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
                                let state_path = home.join(".koolo-deck/state.json");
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
                                                    new_cmd = with_model_flag(&start_cmd, &model);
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
                        if w.write_all(&b).is_ok() {
                            let _ = w.flush();
                            if !b.is_empty() { p.mark_seen(); }
                        }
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
    let _lifecycle = store.terminal_lifecycle.lock().await;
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
            store.unregister(&rec).await;
        }
    }

    Ok(())
}

/// Point a start command at `model`, leaving every other flag where it was.
///
/// This used to keep only what came *before* `--model` and drop the rest, so
/// `claude --model 'a' --mcp-config <role>.json --strict-mcp-config` came back
/// from a model switch as `claude --model 'b'`. The role then launched without
/// its MCP config, fell back to whatever `.mcp.json` its cwd had, and nothing
/// said so.
fn with_model_flag(start_cmd: &str, model: &str) -> String {
    let flag = format!("--model '{model}'");
    let bytes = start_cmd.as_bytes();
    let mut search = 0;
    while let Some(off) = start_cmd[search..].find("--model") {
        let at = search + off;
        let after = at + "--model".len();
        let starts_token = at == 0 || bytes[at - 1].is_ascii_whitespace();
        let rest = &start_cmd[after..];
        let value_start = if rest.starts_with('=') {
            after + 1
        } else if rest.starts_with(|c: char| c.is_whitespace()) {
            after + (rest.len() - rest.trim_start().len())
        } else {
            // `--modelfoo` is some other flag.
            search = after;
            continue;
        };
        if !starts_token {
            search = after;
            continue;
        }
        let value = &start_cmd[value_start..];
        let value_len = match value.chars().next() {
            Some(q @ ('\'' | '"')) => value[1..].find(q).map(|i| i + 2).unwrap_or(value.len()),
            Some(_) => value.find(char::is_whitespace).unwrap_or(value.len()),
            None => 0,
        };
        return format!("{}{}{}", &start_cmd[..at], flag, &start_cmd[value_start + value_len..]);
    }
    if start_cmd.trim().is_empty() {
        flag
    } else {
        format!("{} {}", start_cmd.trim_end(), flag)
    }
}

#[cfg(test)]
mod agent_type_tests {
    use super::agent_type_from_start_command;

    #[test]
    fn identifies_cli_executables_by_token_and_path_basename() {
        assert_eq!(agent_type_from_start_command("agy --continue"), "agy");
        assert_eq!(
            agent_type_from_start_command("source ~/.zshrc && /opt/homebrew/bin/agy"),
            "agy"
        );
        assert_eq!(agent_type_from_start_command("env CREW=1 opencode"), "opencode");
        assert_eq!(agent_type_from_start_command("codex --yolo"), "codex");
    }

    #[test]
    fn does_not_classify_cli_names_in_arguments_or_substrings() {
        assert_eq!(agent_type_from_start_command("claude --model agy"), "claude");
        assert_eq!(agent_type_from_start_command("notagy"), "claude");
        assert_eq!(agent_type_from_start_command("echo opencode"), "claude");
        assert_eq!(
            agent_type_from_start_command("claude --prompt 'run & agy'"),
            "claude"
        );
    }
}

#[cfg(test)]
mod with_model_flag_tests {
    use super::with_model_flag;

    #[test]
    fn keeps_flags_after_the_model() {
        assert_eq!(
            with_model_flag(
                "claude --model 'claude-opus-5' --mcp-config /x/crew-dev.json --strict-mcp-config",
                "claude-opus-5-5"
            ),
            "claude --model 'claude-opus-5-5' --mcp-config /x/crew-dev.json --strict-mcp-config"
        );
    }

    #[test]
    fn handles_each_value_spelling() {
        assert_eq!(with_model_flag("claude --model \"a b\" -c", "m"), "claude --model 'm' -c");
        assert_eq!(with_model_flag("claude --model bare -c", "m"), "claude --model 'm' -c");
        assert_eq!(with_model_flag("claude --model=bare -c", "m"), "claude --model 'm' -c");
        assert_eq!(with_model_flag("claude --mcp-config x --model 'a'", "m"), "claude --mcp-config x --model 'm'");
    }

    #[test]
    fn appends_when_absent_and_ignores_lookalikes() {
        assert_eq!(with_model_flag("claude -c", "m"), "claude -c --model 'm'");
        assert_eq!(with_model_flag("claude --models-dir d", "m"), "claude --models-dir d --model 'm'");
        assert_eq!(with_model_flag("", "m"), "--model 'm'");
    }
}
