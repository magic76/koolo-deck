// Extracted from ws_hub.rs handle_conn — dispatch handlers that don't
// need mutable access to local loop state (pty_arc, rec_arc, killed_by_user,
// mcp_session). Those four (mcp_init, terminal_init, kill_pty, switch_model)
// remain inline in handle_conn.

use std::sync::Arc;

use serde_json::{json, Value};
use tokio::sync::Mutex;

use crate::ws_hub::session::{SessionStore, TerminalRecord, WsSink};
use crate::ws_hub::{send_json, walk_dir};

// Same managed shell subset and CLI-specific option semantics as persona-launch.ts.
#[derive(Debug, PartialEq, Eq, Clone, Copy)]
enum PersonaCli { Claude, Codex, Opencode, Agy }

impl PersonaCli {
    fn label(self) -> &'static str {
        match self {
            Self::Claude => "claude", Self::Codex => "codex",
            Self::Opencode => "opencode", Self::Agy => "agy",
        }
    }
}

fn launch_words(command: &str) -> Option<Vec<String>> {
    let mut chars = command.chars().peekable();
    let mut words = Vec::new();
    while let Some(c) = chars.peek().copied() {
        if c.is_whitespace() { chars.next(); continue; }
        if c == ';' { chars.next(); words.clear(); continue; }
        if c == '&' || c == '|' {
            chars.next();
            if chars.next() != Some(c) { return None; }
            words.clear(); continue;
        }
        if c == '#' { return None; }
        let mut word = String::new();
        let mut quote = None;
        while let Some(c) = chars.peek().copied() {
            if quote.is_none() && (c.is_whitespace() || ";|&".contains(c)) { break; }
            chars.next();
            if quote == Some(c) { quote = None; continue; }
            if quote.is_none() && (c == '\'' || c == '"') { quote = Some(c); continue; }
            if c == '\\' && quote != Some('\'') { word.push(chars.next()?); continue; }
            if c == '\u{60}' || (c == '$' && chars.peek() == Some(&'(')) { return None; }
            word.push(c);
        }
        if quote.is_some() { return None; }
        words.push(word);
    }
    Some(words)
}
fn flag_of(value: &str) -> &str { value.split('=').next().unwrap_or(value) }
fn assignment(value: &str) -> bool {
    let Some((name, _)) = value.split_once('=') else { return false; };
    let mut c = name.chars();
    c.next().is_some_and(|v| v.is_ascii_alphabetic() || v == '_')
        && c.all(|v| v.is_ascii_alphanumeric() || v == '_')
}
fn takes_value(cli: PersonaCli, flag: &str) -> bool {
    if cli == PersonaCli::Claude && flag == "-p" { return false; }
    matches!(flag, "-m" | "--model" | "--permission-mode" | "--mcp-config" | "--settings"
        | "--setting-sources" | "--system-prompt" | "--append-system-prompt"
        | "--system-prompt-file" | "--append-system-prompt-file" | "--agent" | "--agents"
        | "--effort" | "--max-turns" | "--max-budget-usd" | "--add-dir" | "--output-format"
        | "--input-format" | "--tools" | "--allowedTools" | "--disallowedTools"
        | "--allowed-tools" | "--disallowed-tools" | "--session-id" | "--betas"
        | "--fallback-model" | "--plugin-dir" | "--name" | "--profile" | "-p"
        | "--sandbox" | "-s" | "--ask-for-approval" | "-a" | "--cd" | "-C"
        | "--config" | "-c" | "--enable" | "--disable" | "--image" | "-i"
        | "--prompt" | "--prompt-interactive" | "--conversation" | "--session")
}
fn is_resume_flag(cli: PersonaCli, flag: &str) -> bool {
    match cli {
        PersonaCli::Claude => matches!(flag, "--resume" | "-r" | "--continue" | "-c"),
        PersonaCli::Codex => matches!(flag, "resume" | "--resume"),
        PersonaCli::Opencode => matches!(flag, "-s" | "--session"),
        PersonaCli::Agy => matches!(flag, "-c" | "--continue" | "--conversation"),
    }
}
fn persona_launch(command: &str) -> Option<(PersonaCli, bool, bool)> {
    let words = launch_words(command)?;
    let mut i = usize::from(words.first().is_some_and(|v| v == "env"));
    while words.get(i).is_some_and(|v| assignment(v)) { i += 1; }
    let cli = match words.get(i)?.rsplit('/').next()? {
        "claude" => PersonaCli::Claude, "codex" => PersonaCli::Codex,
        "opencode" => PersonaCli::Opencode, "agy" => PersonaCli::Agy,
        _ => return None,
    };
    let args = &words[i+1..];
    if args.iter().any(|v| v.trim_start_matches(|c: char| c.is_ascii_digit()).starts_with(['<','>'])) {
        return None;
    }
    let mut resume = false;
    let mut initial = false;
    let mut positional = false;
    let mut i = 0;
    while i < args.len() {
        let value = args[i].as_str();
        let flag = flag_of(value);
        if value == "--" {
            if matches!(cli, PersonaCli::Claude | PersonaCli::Codex) {
                initial |= args.get(i+1).is_some_and(|v| v == "load_my_persona()");
            }
            break;
        }
        if !(cli == PersonaCli::Codex && positional) && is_resume_flag(cli, flag) {
            resume = true;
            break;
        }
        let prompt_flag = (cli == PersonaCli::Opencode && flag == "--prompt")
            || (cli == PersonaCli::Agy && matches!(flag, "-i" | "--prompt-interactive"));
        if prompt_flag {
            let prompt = value.split_once('=').map(|(_, v)| v)
                .or_else(|| args.get(i+1).map(String::as_str));
            initial |= prompt == Some("load_my_persona()");
        }
        if value.starts_with('-') {
            if !value.contains('=') && takes_value(cli, flag) { i += 1; }
        } else {
            if !positional && matches!(cli, PersonaCli::Claude | PersonaCli::Codex) {
                initial |= value == "load_my_persona()";
            }
            positional = true;
        }
        i += 1;
    }
    Some((cli, resume, initial && !resume))
}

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
            *store.active_role.lock().await = role;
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
                let pty = rec.pty.clone();
                let _ = super::annotation::handle_trace(parsed, pty).await;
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
        "agent_stopped" => {
            let sid = parsed
                .get("sessionId")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            if !sid.is_empty() {
                store.fail_pending_markers(&sid, "TERMINAL_CLOSED").await;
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
                let (cli, is_resume, initial) = persona_launch(&command)
                    .map(|(cli, resume, initial)| (Some(cli), resume, initial))
                    .unwrap_or((None, false, false));
                log::info!("[launch] session={} repeat={} cli={cli:?} initial={initial} resume={is_resume}",
                    rec.session_id, !prior.is_empty());
                let duplicate = !prior.trim().is_empty() && prior.trim() == command.trim();
                *rec.launch_command.lock().await = command;
                let changed = {
                    let mut persona = rec.persona.lock().await;
                    let changed = persona.begin(initial, is_resume, duplicate);
                    if changed { persona.cli = cli.map(PersonaCli::label); }
                    changed
                };
                if !changed {
                    // A repeated record frame must not reset MCP readiness,
                    // invalidate an in-flight recall, or reschedule blind paste.
                    store.broadcast_json(&rec.persona_update().await).await;
                    return DispatchAction::Continue;
                }
                *rec.persona_injected_at.lock().await = None;
                *rec.persona_loaded.lock().await = is_resume || initial;
                store.broadcast_json(&rec.persona_update().await).await;
                if cli == Some(PersonaCli::Codex) && !is_resume && !initial {
                    // Old launch mode remains available for a command without
                    // the managed initial prompt. Never blind-paste over a
                    // pending initial prompt on an unverified Codex build.
                    rec.inject_persona(std::time::Duration::from_secs(10), "startup").await;
                }
            }
        }
        "reload_persona" => {
            let sid = parsed.get("sessionId").and_then(Value::as_str).unwrap_or("");
            let role = parsed.get("role").and_then(Value::as_str).unwrap_or("");
            if let Some(rec) = rec_arc {
                if !sid.is_empty() && sid == rec.session_id && !role.is_empty() {
                    // Same live record, same socket, same currently reserved role.
                    let lifecycle = store.terminal_lifecycle.lock().await;
                    if store.find_by_role(role).await.is_some_and(|current| Arc::ptr_eq(&current, rec)) {
                        rec.reload_persona().await;
                    }
                    drop(lifecycle);
                }
            }
        }
        "inject_persona" => {
            let sid = parsed
                .get("sessionId")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            if let Some(rec) = store.find(&sid).await {
                let source = parsed
                    .get("source")
                    .and_then(|v| v.as_str())
                    .unwrap_or("manual");
                // Reload is restricted to the exact terminal connection above.
                if source != "reload" {
                    rec.inject_persona(std::time::Duration::from_secs(6), source).await;
                    store.broadcast_json(&rec.persona_update().await).await;
                }
            }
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

#[cfg(test)]
mod persona_tests {
    use super::*;

    #[test]
    fn resume_is_cli_specific() {
        for command in ["claude --resume x", "claude -r x", "claude --continue", "claude -c",
            "agy -c", "agy --continue", "agy --conversation x", "codex resume x",
            "codex --resume x", "opencode -s x", "opencode --session x",
            "hash -r 2>/dev/null; cd /tmp || cd; A=x /usr/local/bin/claude -c"] {
            assert!(persona_launch(command).unwrap().1, "{command}");
        }
        for command in ["codex -c model=abc", "codex --model resume", "claude --model x",
            "opencode", "agy -i \"hello --continue\"", "claude \"hello --resume x\"",
            "hash -r 2>/dev/null; cd /tmp || cd; codex -c model=x"] {
            assert!(!persona_launch(command).unwrap().1, "{command}");
        }
    }

    #[test]
    fn identifies_actual_initial_prompt() {
        for command in ["claude \"load_my_persona()\"", "codex -c model=x \"load_my_persona()\"",
            "opencode --prompt \"load_my_persona()\"", "agy -i \"load_my_persona()\""] {
            assert!(persona_launch(command).unwrap().2, "{command}");
        }
        for command in ["claude --model \"load_my_persona()\"", "agy -p \"load_my_persona()\"",
            "codex resume x", "claude \"my prompt load_my_persona()\""] {
            assert!(!persona_launch(command).unwrap().2, "{command}");
        }
    }
}
