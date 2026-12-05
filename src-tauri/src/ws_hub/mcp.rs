// MCP dispatch — replaces pty-server mcp-handlers.ts + handlers/*.ts.
//
// __mcp envelope: {"__mcp":true,"id":"<uuid>","type":"<tool>",...params}
// Response:       {"__mcp":true,"id":"<uuid>","data":<value>}
//                {"__mcp":true,"id":"<uuid>","error":"<string>"}

use std::sync::Arc;
use std::time::Duration;
use std::{fs, path::PathBuf};

use futures_util::SinkExt;
use serde_json::{json, Value};
use tokio_tungstenite::tungstenite::Message;

use crate::ws_hub::session::{SessionStore, TerminalRecord};

pub async fn dispatch(
    type_: &str,
    params: &Value,
    caller_session: &str,
    store: &SessionStore,
) -> Result<Value, String> {
    if is_browser_tool(type_) {
        if type_ == "take_screenshot" {
            if let Some(result) = take_screenshot_fallback(caller_session, store).await {
                return result;
            }
        }
        return forward_to_companion(type_, params, caller_session, store).await;
    }
    match type_ {
        "get_peers" => handle_get_peers(params, caller_session, store).await,
        "list_terminals" => handle_list_terminals(store).await,
        "read_terminal_output" => handle_read_terminal_output(params, store).await,
        "read_session_archive" => {
            crate::ws_hub::handlers::archive::handle_read_session_archive(params, store).await
        }
        "remember" | "recall" | "memory_audit" => {
            crate::ws_hub::handlers::memory::handle(type_, params, caller_session, store).await
        }
        "send_message" => {
            crate::ws_hub::handlers::messaging::handle_send_message(params, caller_session, store)
                .await
        }
        "check_inbox" => {
            crate::ws_hub::handlers::messaging::handle_check_inbox(params, store).await
        }
        "read_thread" => {
            crate::ws_hub::handlers::messaging::handle_read_thread(params, store).await
        }
        "search_messages" => {
            crate::ws_hub::handlers::messaging::handle_search_messages(params, store).await
        }
        "write_to_terminal" | "handoff" | "report_done" | "get_dispatches" | "emit_progress"
        | "get_progress" => {
            crate::ws_hub::handlers::dispatch::handle(type_, params, caller_session, store).await
        }
        "plan"
        | "list_plans"
        | "get_plan"
        | "approve_plan"
        | "abort_plan"
        | "append_plan_step"
        | "delete_plan"
        | "undelete_plan"
        | "purge_deleted_plan"
        | "mark_step_done"
        | "clear_finished_plans"
        | "edit_plan_draft"
        | "plan_from_user" => {
            crate::ws_hub::handlers::plans::handle(type_, params, caller_session, store).await
        }
        "topic_board_push"
        | "topic_board_answer"
        | "topic_board_revise"
        | "topic_board_get"
        | "topic_board_user_propose"
        | "consensus_select"
        | "consensus_unselect"
        | "consensus_discuss"
        | "consensus_clear"
        | "consensus_check"
        | "consensus_reset" => {
            crate::ws_hub::handlers::consensus::handle(type_, params, caller_session, store).await
        }
        "send_message_and_wait" => {
            crate::ws_hub::handlers::messaging::handle_send_message_and_wait(
                params,
                caller_session,
                store,
            )
            .await
        }
        "wait_for_marker" => {
            crate::ws_hub::handlers::messaging::handle_wait_for_marker(params, store).await
        }
        "wait_for_many_markers" => {
            crate::ws_hub::handlers::messaging::handle_wait_for_many_markers(params, store).await
        }
        "capture_desktop" => {
            crate::ws_hub::handlers::screenshot::handle_capture_desktop(params, store).await
        }
        "capture_region" => {
            crate::ws_hub::handlers::screenshot::handle_capture_region(params, store).await
        }
        "show_card" => crate::ws_hub::handlers::cards::handle_show_card(params, store).await,
        "retro_generate" => {
            crate::ws_hub::handlers::retro::handle_retro_generate(params, store).await
        }
        "spawn_worker" => crate::ws_hub::handlers::worker::handle_spawn_worker(params, store).await,
        "spawn_adhoc_worker" => {
            crate::ws_hub::handlers::worker::handle_spawn_adhoc_worker(params, store).await
        }
        "kill_worker" => crate::ws_hub::handlers::worker::handle_kill_worker(params, store).await,
        "update_role_config" => {
            crate::ws_hub::handlers::worker::handle_update_role_config(params, store).await
        }
        "debug_origin" => forward_to_companion("debug_origin", params, caller_session, store).await,
        "has_companion" => Ok(json!({ "connected": store.has_companion().await })),
        "search_archive" => {
            crate::ws_hub::handlers::messaging::handle_search_messages(params, store).await
        }
        _ => Err(format!("not yet implemented: {type_}")),
    }
}

async fn take_screenshot_fallback(
    _caller_session: &str,
    _store: &SessionStore,
) -> Option<Result<Value, String>> {
    #[cfg(target_os = "macos")]
    {
        let rec = _store.find(_caller_session).await;
        if let Some(rec) = rec {
            let role = rec.role.lock().await.clone();
            if !role.is_empty() {
                if let Ok(b64) =
                    crate::ws_hub::handlers::screenshot::capture_full_window_viewport(&role, _store).await
                {
                    if !b64.is_empty() {
                        let ts = std::time::SystemTime::now()
                            .duration_since(std::time::UNIX_EPOCH)
                            .unwrap_or_default()
                            .as_secs();
                        return Some(Ok(json!({
                            "dataUrl": format!("data:image/jpeg;base64,{b64}"),
                            "url": "",
                            "timestamp": format!("{}", ts),
                        })));
                    }
                }
            }
        }
        None
    }
    #[cfg(not(target_os = "macos"))]
    { None }
}

async fn forward_to_companion(
    type_: &str,
    params: &Value,
    caller_session: &str,
    store: &SessionStore,
) -> Result<Value, String> {
    let id = params
        .get("id")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "browser tool: missing __mcp id".to_string())?;
    let route = match connected_companion(store).await {
        Some(companion) => Some(companion),
        None => caller_terminal_sink(caller_session, store).await,
    }
    .ok_or_else(|| "Extension route not found".to_string())?;
    let (tx, rx) = tokio::sync::oneshot::channel();
    store
        .pending_mcp_requests
        .lock()
        .await
        .insert(id.to_string(), tx);

    let mut augmented = params.clone();
    if let Some(object) = augmented.as_object_mut() {
        object.insert("__caller_session".to_string(), json!(caller_session));
        if let Some(watched_tab) = params.get("__watched_tab").cloned() {
            object.insert("__watched_tab".to_string(), watched_tab);
        }
    }
    let request = serde_json::to_string(&augmented).map_err(|error| error.to_string())?;
    {
        let mut guard = route.lock().await;
        let Some(sink) = guard.as_mut() else {
            store.pending_mcp_requests.lock().await.remove(id);
            return Err("extension route disconnected".to_string());
        };
        if let Err(error) = sink.send(Message::Text(request)).await {
            store.pending_mcp_requests.lock().await.remove(id);
            return Err(format!("extension route send failed for {type_}: {error}"));
        }
    }

    match tokio::time::timeout(Duration::from_secs(605), rx).await {
        Ok(Ok(response)) => {
            if let Some(error) = response.get("error") {
                Err(error
                    .as_str()
                    .map(ToOwned::to_owned)
                    .unwrap_or_else(|| error.to_string()))
            } else {
                Ok(response.get("data").cloned().unwrap_or(Value::Null))
            }
        }
        Ok(Err(_closed)) => Err("companion request cancelled".to_string()),
        Err(_elapsed) => {
            store.pending_mcp_requests.lock().await.remove(id);
            Err("companion request timed out".to_string())
        }
    }
}

async fn caller_terminal_sink(
    caller_session: &str,
    store: &SessionStore,
) -> Option<Arc<tokio::sync::Mutex<Option<crate::ws_hub::session::WsSink>>>> {
    if caller_session.is_empty() {
        return None;
    }
    store
        .live
        .lock()
        .await
        .get(caller_session)
        .map(|record| record.ws_sink.clone())
}

async fn connected_companion(
    store: &SessionStore,
) -> Option<Arc<tokio::sync::Mutex<Option<crate::ws_hub::session::WsSink>>>> {
    let clients = store.companion_clients.lock().await.clone();
    for client in clients {
        if client.lock().await.is_some() {
            return Some(client);
        }
    }
    None
}

// Clone Arcs out of the live map before awaiting any per-record lock —
// holding the live Mutex while awaiting a record Mutex risks deadlock if
// another task holds the record lock and tries to acquire live.
async fn handle_get_peers(
    params: &Value,
    caller_session: &str,
    store: &SessionStore,
) -> Result<Value, String> {
    let include_memory = params
        .get("include_memory")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let caller_role = match store.find(caller_session).await {
        Some(rec) => rec.role.lock().await.clone(),
        None => String::new(),
    };
    let records: Vec<Arc<TerminalRecord>> = {
        let live = store.live.lock().await;
        live.iter()
            .filter(|(sid, _)| sid.as_str() != caller_session)
            .map(|(_, rec)| rec.clone())
            .collect()
    };
    let mut peers = Vec::with_capacity(records.len());
    let now = now_ms();
    for rec in &records {
        let role = rec.role.lock().await.clone();
        if role.is_empty() || role == caller_role {
            continue;
        }
        let config = role_config(&role);
        let cwd = config
            .get("cwd")
            .and_then(Value::as_str)
            .filter(|value| !value.is_empty())
            .map(expand_tilde_string)
            .unwrap_or_else(|| {
                rec.cwd
                    .try_lock()
                    .map(|cwd| cwd.clone())
                    .unwrap_or_default()
            });
        let last_activity_at = *rec.last_activity_at.lock().await;
        let last_stop_at = *rec.last_stop_at.lock().await;
        let idle_seconds = if last_stop_at > 0 {
            now.saturating_sub(last_stop_at) / 1000
        } else if last_activity_at > 0 {
            now.saturating_sub(last_activity_at) / 1000
        } else {
            0
        };
        let snippet = memory_snippet(
            &role,
            &cwd,
            config
                .get("systemContext")
                .and_then(Value::as_str)
                .unwrap_or(""),
        );
        let ws_connected = rec.ws_sink.lock().await.is_some();
        let context_percent = *rec.context_percent.lock().await;
        let dispatch_status = rec.dispatch_status.lock().await.clone();
        peers.push(json!({
            "role": role,
            "sessionId": rec.session_id,
            "tag": config.get("tag").and_then(Value::as_str).unwrap_or(""),
            "cwd": cwd,
            "avatar": config.get("avatar").and_then(Value::as_str).unwrap_or(""),
            "wsConnected": ws_connected,
            "lastActivityAt": last_activity_at,
            "idleSeconds": idle_seconds,
            "dispatchStatus": dispatch_status,
            "contextPercent": context_percent,
            "codexRolloutPath": Value::Null,
            "codexSessionId": rec.codex_session_id.lock().await.clone(),
            "openCodeSessionId": rec.open_code_session_id.lock().await.clone(),
            "hasMemory": !snippet.is_empty(),
            "memorySnippet": if include_memory { json!(snippet) } else { Value::Null },
        }));
    }
    Ok(json!({ "callerRole": caller_role, "peers": peers }))
}

async fn handle_list_terminals(store: &SessionStore) -> Result<Value, String> {
    let records: Vec<Arc<TerminalRecord>> = {
        let live = store.live.lock().await;
        live.iter().map(|(_, rec)| rec.clone()).collect()
    };
    let mut terminals = Vec::with_capacity(records.len());
    for rec in &records {
        let role = rec.role.lock().await.clone();
        if role.is_empty() {
            continue;
        }
        let config = role_config(&role);
        terminals.push(json!({
            "role": role,
            "sessionId": rec.session_id,
            "cwd": config.get("cwd").and_then(Value::as_str).map(expand_tilde_string).unwrap_or_else(|| rec.cwd.try_lock().map(|cwd| cwd.clone()).unwrap_or_default()),
            "systemContext": config.get("systemContext").and_then(Value::as_str).unwrap_or(""),
            "model": config.get("model").and_then(Value::as_str).unwrap_or(""),
            "claudeFlags": config.get("claudeFlags").and_then(Value::as_str).unwrap_or(""),
        }));
    }
    Ok(Value::Array(terminals))
}

async fn handle_read_terminal_output(
    params: &Value,
    store: &SessionStore,
) -> Result<Value, String> {
    let role = params.get("role").and_then(|v| v.as_str()).unwrap_or("");
    let lines = params
        .get("lines")
        .and_then(|v| v.as_u64())
        .unwrap_or(60)
        .clamp(1, 500) as usize;
    if role.is_empty() {
        return Err("read_terminal_output: missing role".into());
    }
    let rec = store
        .find_by_role(role)
        .await
        .ok_or_else(|| format!("no terminal for role '{role}'"))?;
    let buf = rec.output_buffer.lock().await;
    let full_text = strip_ansi(&buf.join(""));
    let all_lines = full_text.split('\n').collect::<Vec<_>>();
    let start = all_lines.len().saturating_sub(lines);
    let output = all_lines[start..].join("\n");
    Ok(json!({ "role": role, "output": output, "totalLines": all_lines.len() }))
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn role_config(role: &str) -> serde_json::Map<String, Value> {
    let Some(home) = dirs::home_dir() else {
        return serde_json::Map::new();
    };
    let raw = fs::read_to_string(home.join(".crew-deck/state.json")).unwrap_or_default();
    let parsed = serde_json::from_str::<Value>(&raw).unwrap_or(Value::Null);
    parsed
        .get("agentRoles")
        .and_then(Value::as_array)
        .and_then(|roles| {
            roles.iter().find_map(|entry| {
                let matches_role = entry.get("name").and_then(Value::as_str) == Some(role)
                    || entry.get("role").and_then(Value::as_str) == Some(role);
                if matches_role {
                    entry.as_object().cloned()
                } else {
                    None
                }
            })
        })
        .unwrap_or_default()
}

fn expand_tilde_string(value: &str) -> String {
    if value == "~" {
        return dirs::home_dir()
            .map(|path| path.display().to_string())
            .unwrap_or_else(|| value.to_string());
    }
    if let Some(rest) = value.strip_prefix("~/") {
        return dirs::home_dir()
            .map(|path| path.join(rest).display().to_string())
            .unwrap_or_else(|| value.to_string());
    }
    value.to_string()
}

fn memory_snippet(role: &str, cwd: &str, fallback: &str) -> String {
    if cwd.is_empty() {
        return fallback.to_string();
    }
    let cwd_path = PathBuf::from(cwd);
    for path in [
        cwd_path.join(".claude/memory").join(format!("{role}.md")),
        cwd_path.join("AGENTS.md"),
    ] {
        let raw = fs::read_to_string(path).unwrap_or_default();
        let trimmed = raw.trim();
        if !trimmed.is_empty() {
            return if trimmed.len() > 500 {
                format!("{}…", &trimmed[..500])
            } else {
                trimmed.to_string()
            };
        }
    }
    fallback.to_string()
}

fn strip_ansi(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\u{1b}' && chars.peek() == Some(&'[') {
            let _ = chars.next();
            for c in chars.by_ref() {
                if ('@'..='~').contains(&c) {
                    break;
                }
            }
            continue;
        }
        out.push(ch);
    }
    out
}

fn is_browser_tool(type_: &str) -> bool {
    matches!(
        type_,
        "get_current_page"
            | "get_page_content"
            | "get_console_errors"
            | "take_screenshot"
            | "query_selector"
            | "get_open_tabs"
            | "get_api_requests"
            | "fill_input"
            | "click_element"
            | "watch_tab"
            | "unwatch_tab"
            | "get_html"
            | "evaluate"
            | "navigate_to"
            | "scroll"
            | "hover"
            | "press_key"
            | "select_option"
            | "browser_call"
            | "evaluate_script"
            | "inspect_react"
            | "mock_api"
            | "mock_api_clear"
            | "mock_api_list"
            | "mutate_react"
            | "capture_api_response"
            | "inspect_source"
            | "highlight_component"
            | "extract_browser_auth"
    )
}
