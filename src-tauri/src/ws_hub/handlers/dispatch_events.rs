// Extracted from ws_hub.rs handle_conn — dispatch handlers that don't
// need mutable access to local loop state (pty_arc, rec_arc, killed_by_user,
// mcp_session). Those four (mcp_init, terminal_init, kill_pty, switch_model)
// remain inline in handle_conn.

use std::sync::Arc;

use serde_json::{json, Value};
use tokio::sync::Mutex;

use crate::ws_hub::session::{SessionStore, TerminalRecord, WsSink};
use crate::ws_hub::{send_json, walk_dir};

/// What the dispatch handler wants the caller's loop to do next.
#[derive(Debug)]
pub enum DispatchAction {
    /// `continue` — skip remaining processing for this message.
    Continue,
    /// Fall through — nothing special, proceed normally.
    FallThrough,
}

/// Handle a dispatch event that doesn't need mutable loop state.
///
/// The four handlers that DO need mutable state (`mcp_init`, `terminal_init`,
/// `kill_pty`, `switch_model`) are handled inline in `handle_conn` before
/// calling this function.
pub async fn handle_dispatch_event(
    ty: &str,
    parsed: &Value,
    store: &Arc<SessionStore>,
    ws_sink: &Arc<Mutex<Option<WsSink>>>,
    rec_arc: &Option<Arc<TerminalRecord>>,
) -> DispatchAction {
    match ty {
        "set_active_role" => {
            let role = parsed
                .get("role")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let prior = {
                let mut active = store.active_role.lock().await;
                std::mem::replace(&mut *active, role.clone())
            };
            if prior != role {
                if let Some(rec) = store.find_by_role(&prior).await { rec.pty.set_screen_active(false); }
            }
            if let Some(rec) = store.find_by_role(&role).await { rec.pty.set_screen_active(true); }
        }
        "submit_agent_prompt" => {
            let result = async {
                let rec = rec_arc.as_ref().ok_or("No terminal")?;
                let text = parsed.get("text").and_then(Value::as_str).ok_or("No prompt")?;
                if text.trim().is_empty() { return Err("Empty prompt".to_string()); }
                rec.agent_write(&format!("\x1b[200~{text}\x1b[201~")).await?;
                tokio::time::sleep(std::time::Duration::from_millis(60)).await;
                rec.agent_write("\r").await.map_err(|e| super::super::agent_detection::after_paste(e, false))
            }.await;
            let response = match result {
                Ok(()) => json!({"type": "agent_prompt_result", "ok": true}),
                Err(error) => {
                    let mut detail = serde_json::from_str::<Value>(&error).ok().filter(Value::is_object)
                        .unwrap_or_else(|| json!({"ok": false, "code": "write_failed"}));
                    detail["type"] = json!("agent_prompt_result");
                    detail
                },
            };
            send_json(ws_sink, response).await;
            return DispatchAction::Continue;
        }
        "capture_terminal_result" => {
            super::screenshot::resolve_capture_terminal_result(parsed).await;
            return DispatchAction::Continue;
        }
        "annotation" => {
            let target_role = parsed
                .get("targetRole")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let role_lookup = if target_role.is_empty() {
                None
            } else {
                store.find_by_role(target_role).await
            };
            let rec = if let Some(r) = role_lookup {
                Some(r)
            } else if target_role.is_empty() {
                let active = store.active_role.lock().await.clone();
                if active.is_empty() {
                    None
                } else {
                    store.find_by_role(&active).await
                }
            } else {
                rec_arc.clone()
            };
            if let Some(rec) = rec {
                let _ = super::annotation::handle_annotation(
                    parsed,
                    rec.clone(),
                    Some(ws_sink.clone()),
                    store.clone(),
                )
                .await;
            } else {
                log::warn!("[ws_hub] annotation: no target terminal");
            }
            return DispatchAction::Continue;
        }
        "trace" => {
            if let Some(rec) = rec_arc {
                let _ = super::annotation::handle_trace(parsed, rec.clone()).await;
            }
            return DispatchAction::Continue;
        }
        "codex_thread" => {
            let sid = parsed
                .get("sessionId")
                .and_then(|v| v.as_str());
            let thread_id = parsed.get("threadId").and_then(|v| v.as_str());
            if let (Some(sid), Some(thread_id)) = (sid, thread_id) {
                if let Some(rec) = store.find(sid).await {
                    let mut current = rec.codex_session_id.lock().await;
                    if current.as_deref() != Some(thread_id) {
                        *current = Some(thread_id.to_string());
                    }
                }
            }
        }
        "companion_mcp_ready" => {
            store.register_companion(ws_sink.clone()).await;
            log::info!("[ws_hub] companion MCP registered");
        }
        "list_roles" => {
            let id = parsed
                .get("id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let roles: Vec<Value> = {
                let by_role = store.by_role.lock().await;
                by_role
                    .keys()
                    .map(|r| json!({ "role": r, "cwd": "", "avatar": "", "tag": "" }))
                    .collect()
            };
            send_json(
                ws_sink,
                json!({ "type": "roles_list_result", "id": id, "roles": roles }),
            )
            .await;
        }
        "daemon_version" => {
            send_json(
                ws_sink,
                json!({ "type": "daemon_version", "version": env!("CARGO_PKG_VERSION") }),
            )
            .await;
        }
        "set_project_root" => {}
        "headers_read" => {
            let id = parsed
                .get("id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let path = dirs::home_dir().map(|h| h.join(".koolo-deck/headers.json"));
            let (profiles, active_id) = match path {
                Some(p) if p.exists() => {
                    let raw = std::fs::read_to_string(&p).unwrap_or_default();
                    let parsed: Value = serde_json::from_str(&raw).unwrap_or(json!({}));
                    (
                        parsed.get("profiles").cloned().unwrap_or(json!([])),
                        parsed
                            .get("activeId")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string(),
                    )
                }
                _ => (json!([]), String::new()),
            };
            send_json(
                ws_sink,
                json!({ "type": "headers_read_result", "id": id, "profiles": profiles, "activeId": active_id }),
            )
            .await;
        }
        "headers_write" => {
            let id = parsed
                .get("id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let profiles = parsed.get("profiles").cloned().unwrap_or(json!([]));
            let active_id = parsed
                .get("activeId")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let path = dirs::home_dir().map(|h| h.join(".koolo-deck/headers.json"));
            if let Some(p) = path {
                let _ = std::fs::create_dir_all(
                    p.parent().unwrap_or(std::path::Path::new(".")),
                );
                let payload = json!({
                    "profiles": profiles,
                    "activeId": active_id,
                    "updatedAt": std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .unwrap_or_default()
                        .as_millis()
                });
                let _ = std::fs::write(
                    &p,
                    serde_json::to_string_pretty(&payload).unwrap_or_default(),
                );
            }
            send_json(
                ws_sink,
                json!({ "type": "headers_write_result", "id": id, "ok": true }),
            )
            .await;
        }
        "presence_update" => {
            let presence = parsed
                .get("presence")
                .and_then(|v| v.as_str())
                .unwrap_or("local");
            if let Some(home) = dirs::home_dir() {
                let path = home.join(".koolo-deck/state.json");
                let mut state = std::fs::read_to_string(&path)
                    .ok()
                    .and_then(|s| serde_json::from_str::<Value>(&s).ok())
                    .unwrap_or(json!({}));
                if let Some(obj) = state.as_object_mut() {
                    obj.insert("presence".into(), json!(presence));
                }
                let _ = std::fs::write(
                    &path,
                    serde_json::to_string_pretty(&state).unwrap_or_default(),
                );
            }
        }
        "hot_reload" => {}
        "browser_test_identity" if std::env::var_os("CREW_DECK_BROWSER_TEST").is_some() => {
            let reservations = store.by_role.lock().await.clone();
            let live_sessions: Vec<String> = store.live.lock().await.keys().cloned().collect();
            let mut bound = serde_json::Map::new();
            for role in reservations.keys() {
                if let Some(rec) = store.find_by_role(role).await {
                    bound.insert(role.clone(), json!(rec.session_id));
                }
            }
            send_json(
                ws_sink,
                json!({
                    "type": "browser_test_identity",
                    "roundId": std::env::var("CREW_DECK_BROWSER_TEST_ROUND_ID").unwrap_or_default(),
                    "reservations": reservations,
                    "bound": bound,
                    "liveSessions": live_sessions
                }),
            )
            .await;
        }
        "browser_test_history" if std::env::var_os("CREW_DECK_BROWSER_TEST").is_some() => {
            let result = crate::commands_fs::msglog_load_history(None);
            let response = match result {
                Ok(data) => json!({"type": "browser_test_history_result", "messages": data["messages"]}),
                Err(error) => json!({"type": "browser_test_history_result", "error": error}),
            };
            // On reload, terminal adoption transfers the connection sink to
            // the restored record. The original connection sink is then empty.
            let reply_sink = rec_arc.as_ref().map(|rec| &rec.ws_sink).unwrap_or(ws_sink);
            send_json(reply_sink, response).await;
        }
        "observer_init" => {
            store.register_observer(ws_sink.clone()).await;
            let snapshot = crate::ws_hub::build_crew_state_snapshot(store).await;
            send_json(ws_sink, snapshot).await;
        }
        "search_files" => {
            let id = parsed
                .get("id")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let query = parsed
                .get("query")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_lowercase();
            let root_str = parsed
                .get("root")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            let root = if root_str.is_empty() {
                dirs::home_dir().unwrap_or_default()
            } else if root_str.starts_with("~/") {
                dirs::home_dir()
                    .map(|h| h.join(root_str.strip_prefix("~/").unwrap()))
                    .unwrap_or_default()
            } else {
                std::path::PathBuf::from(&root_str)
            };
            let items = walk_dir(&root, &query, 20, 5);
            send_json(
                ws_sink,
                json!({ "type": "search_files_result", "id": id, "items": items }),
            )
            .await;
        }
        "launch_command" => {
            let command = parsed
                .get("command")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            if let Some(rec) = rec_arc {
                // Logged because the renderer is the only one that knows how
                // many times it wrote a start command, and it has no log the
                // user can hand over. A second line here for one session is
                // the whole diagnosis of "the launch command got typed into
                // the CLI it already started".
                let prior = rec.launch_command.lock().await.clone();
                log::info!(
                    "[launch] session={} role={} repeat={} cmd={command}",
                    rec.session_id,
                    rec.role.lock().await,
                    !prior.is_empty(),
                );
                *rec.launch_command.lock().await = command.clone();
                *rec.persona_loaded.lock().await = true;
            }
        }
        "inject_persona" => {
            // Persona context is synced pre-launch into ~/.koolo-deck/personas
            // and per-role AGENTS.md / --append-system-prompt-file rather than
            // typing `load_my_persona()` into the user's terminal.
        }
        // Renderer-originated consensus / topic-board ops.
        "consensus_select"
        | "consensus_unselect"
        | "consensus_discuss"
        | "consensus_reset"
        | "consensus_clear"
        | "consensus_check"
        | "topic_board_user_propose" => {
            let ty_str = ty.to_string();
            let result = crate::ws_hub::mcp::dispatch(
                &ty_str,
                parsed,
                "", // renderer isn't an MCP client
                store,
            )
            .await;
            if let Err(e) = result {
                log::warn!("[ws_hub] renderer op '{ty_str}' failed: {e}");
            }
        }
        "set_terminal_role" => {
            if let (Some(rec), Some(role)) =
                (rec_arc, parsed.get("role").and_then(|v| v.as_str()))
            {
                if parsed.get("sessionId").and_then(Value::as_str) != Some(rec.session_id.as_str())
                    || !store
                        .bind_role(
                            rec,
                            role,
                            parsed.get("explicitAssignment").and_then(Value::as_bool) == Some(true),
                        )
                        .await
                {
                    eprintln!(
                        "[ws_hub] ignored stale role binding role={role} session={}",
                        rec.session_id
                    );
                    return DispatchAction::Continue;
                }
                let start_command =
                    crate::ws_hub::start_command_from_config(parsed.get("config"))
                        .or_else(|| crate::ws_hub::start_command_for_role(role))
                        .unwrap_or_default();
                *rec.start_command.lock().await = start_command;
                crate::ws_hub::emit_to_renderers(
                    store,
                    "agent_update",
                    json!({
                        "role": role,
                        "sessionId": &rec.session_id,
                    }),
                )
                .await;
            }
        }
        _ => {}
    }
    DispatchAction::FallThrough
}
