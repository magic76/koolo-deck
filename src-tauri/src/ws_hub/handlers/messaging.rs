// Messaging handlers — replaces pty-server/handlers/messaging.ts.
//
// send_message: dedup → PTY framing → write to target PTY → messages.jsonl
//   + broadcast agent_message to all WS clients.
//
// PTY framing (mirrors TS):
//   [from <fromRole> | id:<msgId> | re:<replyTo>] <pastedBody>
//   wrapped in bracketed-paste: \x1b[200~ + framed + \x1b[201~ + 150ms + \r

use std::fs;
use std::io::Write;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

use crate::ws_hub::session::{DispatchEntry, SessionStore};

const LARGE_MSG_BYTES: usize = 2048;

fn home() -> PathBuf {
    dirs::home_dir().unwrap_or_else(|| PathBuf::from("/tmp"))
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn sha1_hex(input: &str) -> String {
    // Minimal SHA-1 via a simple hash — not cryptographic, just for dedup keys.
    // Using FNV-1a 64-bit as a stand-in; collisions are fine for 30s dedup windows.
    let mut hash: u64 = 0xcbf29ce484222325;
    for &b in input.as_bytes() {
        hash ^= b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("{hash:016x}")
}

fn messages_log_path() -> PathBuf {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let date = days_to_date_key((secs / 86400) as i64);
    let dir = home().join(".koolo-deck/messages");
    let _ = fs::create_dir_all(&dir);
    dir.join(format!("{date}.jsonl"))
}

// Every message kind uses the same durable JSONL format and writer.
fn append_message_log(msg: &Value) -> Result<(), String> {
    static WRITER: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _guard = WRITER
        .lock()
        .map_err(|_| "message log lock poisoned".to_string())?;
    let path = messages_log_path();
    let mut f = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .map_err(|e| format!("message history could not be opened: {e}"))?;
    let mut line = serde_json::to_vec(msg).map_err(|e| e.to_string())?;
    line.push(b'\n');
    f.write_all(&line)
        .map_err(|e| format!("message history write failed: {e}"))?;
    Ok(())
}

// A failed history append must not turn an already-delivered message into a
// retryable delivery failure. Log-only destinations still require persistence.
pub(super) async fn publish_message(
    store: &SessionStore,
    msg: &Value,
) -> Result<Option<String>, String> {
    let warning = match append_message_log(msg) {
        Ok(()) => None,
        Err(error) if msg.get("delivered").and_then(Value::as_u64).unwrap_or(0) > 0 => {
            eprintln!("[ws_hub] message history warning: {error}");
            Some(error)
        }
        Err(error) => return Err(error),
    };
    store
        .broadcast_json(&json!({"type": "agent_message", "message": msg}))
        .await;
    Ok(warning)
}

pub(super) fn with_history_warning(mut response: Value, warning: Option<String>) -> Value {
    if let Some(warning) = warning {
        response["historyWarning"] = json!(warning);
    }
    response
}

pub async fn handle_send_message(
    params: &Value,
    caller_session: &str,
    store: &SessionStore,
) -> Result<Value, String> {
    let from_role = resolve_caller_role(caller_session, store).await;
    send_from_role(params, from_role, store, None).await
}

enum RemoteAuth<'a> {
    Telegram(&'a crate::ws_hub::telegram::Config),
    Slack(&'a crate::ws_hub::slack::Config),
}

impl RemoteAuth<'_> {
    fn channel_name(&self) -> &'static str {
        match self {
            Self::Telegram(_) => "Telegram",
            Self::Slack(_) => "Slack",
        }
    }

    fn is_current(&self) -> bool {
        match self {
            Self::Telegram(cfg) => cfg.is_current(),
            Self::Slack(cfg) => cfg.is_current(),
        }
    }
}

// Only the in-process Telegram receiver can use the authenticated user sender.
pub(in crate::ws_hub) async fn send_from_telegram(
    role: &str,
    content: &str,
    store: &SessionStore,
    authorization: &crate::ws_hub::telegram::Config,
) -> Result<Value, String> {
    send_from_role(
        &json!({"to": role, "content": content}),
        "user".into(),
        store,
        Some(RemoteAuth::Telegram(authorization)),
    )
    .await
}

// Only the in-process Slack Socket Mode receiver can use the authenticated user sender.
pub(in crate::ws_hub) async fn send_from_slack(
    role: &str,
    content: &str,
    store: &SessionStore,
    authorization: &crate::ws_hub::slack::Config,
) -> Result<Value, String> {
    send_from_role(
        &json!({"to": role, "content": content}),
        "user".into(),
        store,
        Some(RemoteAuth::Slack(authorization)),
    )
    .await
}

async fn send_from_role(
    params: &Value,
    from_role: String,
    store: &SessionStore,
    remote: Option<RemoteAuth<'_>>,
) -> Result<Value, String> {
    let is_remote = remote.is_some();
    let to = params.get("to").and_then(|v| v.as_str()).unwrap_or("");
    let content = params.get("content").and_then(|v| v.as_str()).unwrap_or("");
    let priority = if params.get("priority").and_then(|v| v.as_str()) == Some("urgent") {
        "urgent"
    } else {
        "normal"
    };
    let reply_to = params.get("replyTo").and_then(|v| v.as_i64());

    let expect_completion = params
        .get("expectCompletion")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    // Broadcast is removed. One `to:"*"` interrupts every live terminal, and
    // most recipients have nothing to do with the message but still answer —
    // each answer lands back in the sender's inbox and invites another
    // broadcast. Send to each role instead; `tag:<name>` still covers a
    // preconfigured group. Old `to:"*"` rows in the message log stay readable.
    if to == "*" {
        return Err("broadcast (to:\"*\") is disabled — send to each role individually, or use tag:<name> for a preconfigured group".into());
    }
    if expect_completion && to.starts_with("tag:") {
        return Err("expectCompletion requires unicast send; use handoff or loop send_message for tag targets".into());
    }

    if to.is_empty() || content.is_empty() {
        return Err("to and content are required".into());
    }

    if from_role.is_empty() {
        return Err("sender has no role assigned — set a role first".into());
    }

    // Never route remote messages to broadcast, special destinations or raw shells.
    let remote_target = if is_remote {
        if to == "*" || to == "user" || to.starts_with("tag:") || is_external_mcp_dest(to) {
            return Err("Choose one running agent role".into());
        }
        let targets = resolve_targets(to, &from_role, store).await?;
        if targets.len() != 1 || !targets[0].pty.has_foreground_agent().await {
            return Err("Role must have an active foreground CLI (not an idle shell)".into());
        }
        Some(targets[0].clone())
    } else {
        None
    };

    let dedup_key = format!("{from_role}|{to}|{}", sha1_hex(content));
    if store.msg_state.check_dedup(&dedup_key).await {
        return Ok(
            json!({ "ok": true, "deduplicated": true, "from": from_role, "to": to, "delivered": 0 }),
        );
    }

    let mut flat: String = content.split_whitespace().collect::<Vec<_>>().join(" ");
    if priority == "urgent" {
        flat = format!("🚨 URGENT 🚨 {flat}");
    }

    let message_id = store.msg_state.next_id().await;

    let content_bytes = content.len();
    let mut pasted_body = flat.clone();
    if content_bytes > LARGE_MSG_BYTES {
        let msgs_dir = home().join(".koolo-deck/msgs");
        let _ = fs::create_dir_all(&msgs_dir);
        let file_path = msgs_dir.join(format!("{message_id}.md"));
        if fs::write(&file_path, content).is_ok() {
            let urg = if priority == "urgent" {
                "🚨 URGENT 🚨 "
            } else {
                ""
            };
            pasted_body = format!("{urg}📄 Large message from {from_role} ({content_bytes} bytes). Read it:\n\ncat {}", file_path.display());
        }
    }

    let re_part = reply_to.map(|r| format!(" | re:{r}")).unwrap_or_default();
    let framed = if let Some(ref auth) = remote {
        format!(
            "[from user via {} | id:{message_id}{re_part} | reply with crew MCP send_message(to:\"user\", content:\"...\")] {pasted_body}",
            auth.channel_name()
        )
    } else {
        format!("[from {from_role} | id:{message_id}{re_part}] {pasted_body}")
    };

    if to == "user" {
        let message = json!({
            "id": message_id,
            "from": from_role,
            "to": to,
            "content": flat,
            "rawContent": content,
            "priority": priority,
            "replyTo": reply_to,
            "timestamp": now_ms(),
            "delivered": 0,
            "gateway": "app",
        });
        let history_warning = publish_message(store, &message).await?;
        store.msg_state.inbox.lock().await.push(message.clone());
        crate::ws_hub::slack::notify_user_message(&from_role, &flat, priority);
        return Ok(with_history_warning(
            json!({ "ok": true, "id": message_id, "from": from_role, "to": to, "delivered": 0, "gateway": "app" }),
            history_warning,
        ));
    }

    // External MCP client destination (e.g. agent replying to "chatgpt-bridge"
    // or "chatgpt"): no terminal to paste into. Log + broadcast only so
    // read_thread / message-log consumers can pick it up. delivered=0 (no PTY
    // paste) but not an error — the bridge reads the reply from the log.
    //
    // Normalize `to` to the synthetic role ("chatgpt") in the log so the
    // conversation has a stable participant name regardless of whether the
    // agent addressed the sessionId ("chatgpt-bridge") or the role ("chatgpt").
    // read_thread filters with `.all(participants)` semantics — both the
    // sender and recipient must be in the participants set — so a stable name
    // is required for `read_thread(role:"<agent>")` to match. Otherwise an
    // agent replying `to:"chatgpt-bridge"` would log `to:"chatgpt-bridge"`
    // while the bridge polls with participants `["chatgpt","<agent>"]` and
    // the message is silently dropped from the filtered view.
    if is_external_mcp_dest(to) {
        let dest = external_mcp_dest_role(to);
        let message = json!({
            "id": message_id,
            "from": from_role,
            "to": dest,
            "content": flat,
            "rawContent": content,
            "priority": priority,
            "replyTo": reply_to,
            "timestamp": now_ms(),
            "delivered": 0,
            "gateway": "external-mcp",
        });
        publish_message(store, &message).await?;
        return Ok(
            json!({ "ok": true, "id": message_id, "from": from_role, "to": dest, "delivered": 0, "gateway": "external-mcp" }),
        );
    }

    // Resolve targets
    let targets = match remote_target {
        Some(rec) => vec![rec],
        None => resolve_targets(to, &from_role, store).await?,
    };
    let target_count = targets.len();
    if target_count == 0 && !to.starts_with("tag:") {
        return Err(format!("no terminal with role '{to}'"));
    }
    if to == from_role {
        return Err("cannot send message to yourself".into());
    }

    // Preflight all recipients before any write; recheck after idle wait and
    // at each actual PTY write. A tag may still become blocked mid-delivery.
    for rec in &targets {
        if let Err(error) = rec.agent_guard().await {
            store.msg_state.recent_sends.lock().await.remove(&dedup_key);
            return Err(error);
        }
    }
    let mut delivered = 0;
    let mut delivered_roles = Vec::<String>::new();
    let mut blocked_error = None;
    for rec in &targets {
        let paste = format!("\x1b[200~{framed}\x1b[201~");
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64;
        *rec.last_input_at.lock().await = now;
        let result: Result<bool, String> = async {
            wait_for_idle(rec).await?;
            if let Some(ref authorization) = remote {
                if rec.role.lock().await.as_str() != to || !rec.pty.has_foreground_agent().await {
                    return Err("Agent is no longer in the foreground".into());
                }
                if !authorization.is_current() {
                    return Err("Remote control was disabled or changed".into());
                }
            }
            if std::env::var_os("CREW_DECK_BROWSER_TEST").is_some() && !is_remote {
                rec.agent_test_message(&framed).await?;
            } else {
                if let Err(error) = rec.agent_write(&paste).await {
                    if is_agent_blocked(&error) { return Err(error); }
                    return Ok(false);
                }
                tokio::time::sleep(Duration::from_millis(150)).await;
                if let Some(ref authorization) = remote {
                    if !authorization.is_current() || !rec.pty.has_foreground_agent().await {
                        return Err(super::super::agent_detection::after_paste("Agent left the foreground before submission".into(), false));
                    }
                }
                // Never submit Enter to a modal which appeared during the paste delay.
                rec.agent_write("\r").await.map_err(|e| super::super::agent_detection::after_paste(e, false))?;
            }
            Ok(true)
        }.await;
        match result {
            Ok(true) => delivered += 1,
            Ok(false) => continue,
            Err(error) if is_agent_blocked(&error) || super::super::agent_detection::is_after_paste(&error) => {
                finish_rejected_send(&store.msg_state, &dedup_key, delivered).await;
                if delivered == 0 { return Err(error); }
                blocked_error = Some(error);
                break;
            }
            Err(error) => return Err(error),
        }
        let target_role = rec.role.lock().await.clone();
        delivered_roles.push(target_role.clone());
        let preview: String = flat.chars().take(80).collect();
        crate::ws_hub::emit_to_renderers(
            store,
            "agent_update",
            json!({
                "role": target_role,
                "incomingFrom": from_role,
                "incomingPreview": preview,
                "incomingPriority": priority,
                "dispatched": flat.chars().take(80).collect::<String>(),
                "dispatchedFrom": from_role,
                "isMessage": true,
            }),
        )
        .await;
        if target_count > 1 {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }

    let message = json!({
        "id": message_id,
        "from": from_role,
        "to": to,
        "content": flat,
        "rawContent": content,
        "priority": priority,
        "replyTo": reply_to,
        "timestamp": now_ms(),
        "delivered": delivered,
    });
    let history_warning = publish_message(store, &message).await?;
    if let Some(error) = blocked_error {
        let mut detail: Value = serde_json::from_str(&error).unwrap_or_else(|_| json!({"code": "agent_blocked"}));
        detail["delivered"] = json!(delivered);
        detail["delivered_roles"] = json!(delivered_roles);
        detail["retry_hint"] = json!("Partial tag delivery: the tag dedup key remains active for 30 seconds. Never resend the whole tag; inspect any pasted draft first and retry only undelivered roles individually.");
        return Err(detail.to_string());
    }
    store.check_pending_replies(to, &message).await;

    if !to.starts_with("tag:") {
        mark_replied(&from_role, to, store).await;
    }

    let similar_roles = similar_roles_for(to, store).await;
    let dispatched_task_id = if expect_completion && delivered == 1 && targets.len() == 1 {
        let target_rec = &targets[0];
        let task_id = format!("sm-{}-{:04}", now_ms(), rand_suffix());
        let task_preview = flat.chars().take(80).collect::<String>();
        *target_rec.last_task.lock().await = task_preview.clone();
        *target_rec.current_task_id.lock().await = task_id.clone();
        *target_rec.dispatch_status.lock().await = "dispatched".into();
        *target_rec.task_attempt.lock().await += 1;
        let attempt = *target_rec.task_attempt.lock().await;
        store.dispatch_map.lock().await.insert(
            task_id.clone(),
            DispatchEntry {
                dispatcher_role: from_role.clone(),
                worker_role: to.to_string(),
                task_id: task_id.clone(),
                attempt,
                dispatched_at: now_ms(),
                task_summary: task_preview.clone(),
                replied: false,
                injected: false,
                stop_notified: false,
            },
        );
        Some(task_id)
    } else {
        None
    };

    let mut resp = json!({ "ok": true, "id": message_id, "from": from_role, "to": to, "delivered": delivered });
    if let Some(obj) = resp.as_object_mut() {
        if !similar_roles.is_empty() {
            obj.insert("similarRoles".to_string(), json!(similar_roles));
        }
        if let Some(task_id) = dispatched_task_id {
            obj.insert("taskId".to_string(), json!(task_id));
        }
    }
    Ok(with_history_warning(resp, history_warning))
}

pub async fn handle_check_inbox(params: &Value, store: &SessionStore) -> Result<Value, String> {
    let cursor = params.get("cursor").and_then(|v| v.as_i64());
    let mut inbox = store.msg_state.inbox.lock().await;
    match cursor {
        Some(c) if c >= 0 => {
            let events: Vec<Value> = inbox
                .iter()
                .filter(|e| e.get("id").and_then(|v| v.as_i64()).unwrap_or(0) > c)
                .cloned()
                .collect();
            let next_cursor = inbox
                .last()
                .and_then(|e| e.get("id").and_then(|v| v.as_i64()))
                .unwrap_or(c);
            Ok(json!({ "count": events.len(), "events": events, "cursor": next_cursor }))
        }
        _ => {
            let events: Vec<Value> = inbox.drain(..).collect();
            Ok(json!({ "count": events.len(), "events": events }))
        }
    }
}

async fn resolve_caller_role(caller_session: &str, store: &SessionStore) -> String {
    if caller_session.is_empty() {
        return String::new();
    }
    // External MCP clients (e.g. the ChatGPT-desktop bridge running as
    // mcp_proxy_chatgpt) connect with a fixed virtual sessionId and have no
    // terminal/role of their own. Map them to a synthetic sender role so
    // send_message's from_role requirement is satisfied and replies
    // addressed back to them are deliverable via read_thread (logged, not
    // PTY-pasted). Keep this list in sync with EXTERNAL_MCP_DESTS below.
    if is_external_mcp_client(caller_session) {
        return external_mcp_role(caller_session).to_string();
    }
    match store.find(caller_session).await {
        Some(r) => r.role.lock().await.clone(),
        None => String::new(),
    }
}

/// Fixed-virtual-sessionId external MCP clients (no terminal, no role).
/// Messages from these clients are logged under a synthetic role; messages
/// addressed TO them are logged (delivered=0) and readable via read_thread.
fn is_external_mcp_client(session: &str) -> bool {
    matches!(session, "chatgpt-bridge")
}

fn external_mcp_role(session: &str) -> &'static str {
    match session {
        "chatgpt-bridge" => "chatgpt",
        _ => "external",
    }
}

fn is_external_mcp_dest(to: &str) -> bool {
    // The synthetic role that resolve_caller_role maps the client to —
    // agents reply with `send_message(to:"chatgpt-bridge")` (the sessionId
    // they see in the framed inbound) OR `to:"chatgpt"` (the role). Accept
    // both so agents don't have to know the mapping.
    matches!(to, "chatgpt-bridge" | "chatgpt")
}

/// Canonical synthetic role for an external-mcp destination, used as the
/// logged `to` so read_thread participants matching is stable. Mirrors
/// external_mcp_role (which keys off sessionId) but keys off the `to` value.
fn external_mcp_dest_role(to: &str) -> &'static str {
    match to {
        "chatgpt-bridge" | "chatgpt" => "chatgpt",
        _ => "external",
    }
}

async fn resolve_targets(
    to: &str,
    from_role: &str,
    store: &SessionStore,
) -> Result<Vec<Arc<crate::ws_hub::session::TerminalRecord>>, String> {
    use std::sync::Arc;
    // Clone Arcs out of the live map before awaiting any per-record lock —
    // holding the live Mutex while awaiting a record Mutex risks deadlock if
    // another task holds the record lock and tries to acquire live.
    let records: Vec<Arc<crate::ws_hub::session::TerminalRecord>> = {
        let live = store.live.lock().await;
        live.values().cloned().collect()
    };
    let mut targets = Vec::new();
    for rec in &records {
        let role = rec.role.lock().await.clone();
        if role.is_empty()
            || role == from_role
            || !store
                .find_by_role(&role)
                .await
                .is_some_and(|current| Arc::ptr_eq(&current, rec))
        {
            continue;
        }
        if let Some(wanted_tag) = to.strip_prefix("tag:") {
            if role_tag(&role).as_deref() == Some(wanted_tag) {
                targets.push(rec.clone());
            }
        } else if to == role {
            targets.push(rec.clone());
        }
    }
    if to.starts_with("tag:") && targets.is_empty() {
        return Err(format!("no online agent has tag '{}'", &to[4..]));
    }
    Ok(targets)
}

fn role_config_value(role: &str, key: &str) -> Option<String> {
    let path = home().join(".koolo-deck/state.json");
    let raw = fs::read_to_string(path).ok()?;
    let value = serde_json::from_str::<Value>(&raw).ok()?;
    value
        .get("agentRoles")?
        .as_array()?
        .iter()
        .find_map(|entry| {
            let matches_role = entry.get("name").and_then(Value::as_str) == Some(role)
                || entry.get("role").and_then(Value::as_str) == Some(role);
            if matches_role {
                entry
                    .get(key)
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|value| !value.is_empty())
                    .map(ToOwned::to_owned)
            } else {
                None
            }
        })
}

fn role_tag(role: &str) -> Option<String> {
    role_config_value(role, "tag")
}

pub(in crate::ws_hub) fn is_agent_blocked(error: &str) -> bool {
    serde_json::from_str::<Value>(error).ok().is_some_and(|v|
        matches!(v["code"].as_str(), Some("agent_blocked" | "agent_blocked_after_paste")))
}

// If any role already received the message, retaining the entire tag key
// prevents a retry from duplicating those recipients. Refresh the TTL from
// the failure, since the idle wait itself may have consumed the old window.
async fn finish_rejected_send(state: &crate::ws_hub::session::MessageState, key: &str, delivered: usize) {
    let mut sends = state.recent_sends.lock().await;
    if delivered == 0 {
        sends.remove(key);
    } else {
        sends.insert(key.to_string(), std::time::Instant::now());
    }
}

async fn wait_for_idle(rec: &crate::ws_hub::session::TerminalRecord) -> Result<(), String> {
    let start = now_ms();
    loop {
        rec.agent_guard().await?;
        let now = now_ms();
        let last_activity = *rec.last_activity_at.lock().await;
        let last_input = *rec.last_input_at.lock().await;
        let output_busy = now.saturating_sub(last_activity) < 2000;
        let input_busy = now.saturating_sub(last_input) < 2000;
        if !output_busy && !input_busy {
            return Ok(());
        }
        if now.saturating_sub(start) >= 30_000 {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
}

async fn mark_replied(from_role: &str, to_role: &str, store: &SessionStore) {
    let mut dmap = store.dispatch_map.lock().await;
    for entry in dmap.values_mut() {
        if entry.worker_role == from_role && entry.dispatcher_role == to_role {
            entry.replied = true;
        }
    }
}

async fn similar_roles_for(to: &str, store: &SessionStore) -> Vec<String> {
    if to.starts_with("tag:") {
        return Vec::new();
    }
    let roles: Vec<String> = {
        let live = store.live.lock().await;
        live.values().cloned().collect::<Vec<_>>()
    }
    .iter()
    .map(|rec| {
        rec.role
            .try_lock()
            .map(|role| role.clone())
            .unwrap_or_default()
    })
    .filter(|role| !role.is_empty() && role != to && (role.contains(to) || to.contains(role)))
    .collect();
    roles
}

fn rand_suffix() -> u32 {
    use std::collections::hash_map::DefaultHasher;
    use std::hash::{Hash, Hasher};
    let mut h = DefaultHasher::new();
    now_ms().hash(&mut h);
    (h.finish() as u32) % 0x10000
}

// --- read_thread + search_messages (P4) ---

/// Convert days-since-epoch (UTC) to a `YYYY-MM-DD` date key.
/// Howard Hinnant's civil-from-days algorithm — no external date deps.
fn days_to_date_key(days: i64) -> String {
    let z = days + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = z - era * 146097; // [0, 146096]
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365; // [0, 399]
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100); // [0, 365]
    let mp = (5 * doy + 2) / 153; // [0, 11]
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32; // [1, 31]
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32; // [1, 12]
    let y = if m <= 2 { y + 1 } else { y };
    format!("{y:04}-{m:02}-{d:02}")
}

/// Read message log entries from the last `days` UTC days.
/// Picks up daily shards `~/.koolo-deck/messages/<YYYY-MM-DD>.jsonl` within
/// the window plus the legacy `~/.koolo-deck/messages.jsonl` monolith.
/// Missing files are skipped silently; unparseable lines are skipped.
fn read_recent_message_lines(days: u64) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();

    // Legacy single-file log (always included if present).
    let legacy = home().join(".koolo-deck/messages.jsonl");
    if legacy.is_file() {
        if let Ok(raw) = fs::read_to_string(&legacy) {
            for line in raw.lines() {
                let line = line.trim();
                if line.is_empty() {
                    continue;
                }
                if let Ok(v) = serde_json::from_str::<Value>(line) {
                    out.push(v);
                }
            }
        }
    }

    if days == 0 {
        return out;
    }

    let dir = home().join(".koolo-deck/messages");
    let cutoff_key = {
        let secs = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs() as i64;
        let today_days = secs / 86400;
        let cutoff_days = today_days - ((days as i64) - 1);
        days_to_date_key(cutoff_days)
    };

    let mut names: Vec<String> = Vec::new();
    if let Ok(rd) = fs::read_dir(&dir) {
        for entry in rd.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            // YYYY-MM-DD.jsonl — length 16, ends with .jsonl, date part >= cutoff
            if name.len() == 16 && name.ends_with(".jsonl") && name[..10] >= cutoff_key[..] {
                names.push(name);
            }
        }
    }
    names.sort();

    for name in &names {
        let path = dir.join(name);
        if let Ok(raw) = fs::read_to_string(&path) {
            for line in raw.lines() {
                let line = line.trim();
                if line.is_empty() {
                    continue;
                }
                if let Ok(v) = serde_json::from_str::<Value>(line) {
                    out.push(v);
                }
            }
        }
    }

    out
}

pub async fn handle_read_thread(params: &Value, _store: &SessionStore) -> Result<Value, String> {
    let participants: Vec<String> = params
        .get("participants")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(ToOwned::to_owned))
                .collect()
        })
        .unwrap_or_default();
    let since = params.get("since").and_then(|v| v.as_u64()).unwrap_or(0);
    let limit = params
        .get("limit")
        .and_then(|v| v.as_u64())
        .map(|n| n.clamp(1, 500) as usize)
        .unwrap_or(50);
    let include_raw = params
        .get("includeRaw")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    let all = read_recent_message_lines(365);

    let mut filtered: Vec<Value> = Vec::new();
    for msg in &all {
        let ts = msg.get("timestamp").and_then(|v| v.as_u64()).unwrap_or(0);
        if since > 0 && ts < since {
            continue;
        }
        if !participants.is_empty() {
            let from = msg.get("from").and_then(|v| v.as_str()).unwrap_or("");
            let to = msg.get("to").and_then(|v| v.as_str()).unwrap_or("");
            if !participants
                .iter()
                .all(|participant| participant == from || participant == to)
            {
                continue;
            }
        }
        filtered.push(strip_raw_content(msg, include_raw));
    }

    let total = filtered.len();
    let messages = if filtered.len() > limit {
        filtered.split_off(filtered.len() - limit)
    } else {
        filtered
    };

    Ok(json!({ "count": messages.len(), "total": total, "messages": messages }))
}

pub async fn handle_search_messages(
    params: &Value,
    _store: &SessionStore,
) -> Result<Value, String> {
    let query = match params.get("query").and_then(|v| v.as_str()) {
        Some(q) if !q.trim().is_empty() => q.trim().to_lowercase(),
        _ => return Err("query is required".into()),
    };
    let limit = params
        .get("limit")
        .and_then(|v| v.as_u64())
        .map(|n| n.clamp(1, 500) as usize)
        .unwrap_or(50);
    let since = params.get("since").and_then(|v| v.as_u64()).unwrap_or(0);

    let all = read_recent_message_lines(365);

    let mut matches: Vec<Value> = Vec::new();
    for msg in &all {
        let ts = msg.get("timestamp").and_then(|v| v.as_u64()).unwrap_or(0);
        if since > 0 && ts < since {
            continue;
        }
        let content = msg.get("content").and_then(|v| v.as_str()).unwrap_or("");
        let raw = msg.get("rawContent").and_then(|v| v.as_str()).unwrap_or("");
        let hay = format!("{content}\n{raw}").to_lowercase();
        if hay.contains(&query) {
            matches.push(strip_raw_content(msg, false));
        }
    }

    let total = matches.len();
    let messages = if matches.len() > limit {
        matches.split_off(matches.len() - limit)
    } else {
        matches
    };

    Ok(json!({ "count": messages.len(), "total": total, "messages": messages, "query": query }))
}

fn strip_raw_content(msg: &Value, include_raw: bool) -> Value {
    if include_raw {
        return msg.clone();
    }
    let Some(obj) = msg.as_object() else {
        return msg.clone();
    };
    let mut cloned = obj.clone();
    cloned.remove("rawContent");
    Value::Object(cloned)
}

// --- P2: send_message_and_wait ---

pub async fn handle_send_message_and_wait(
    params: &Value,
    caller_session: &str,
    store: &SessionStore,
) -> Result<Value, String> {
    let to = params.get("to").and_then(|v| v.as_str()).unwrap_or("");
    let content = params.get("content").and_then(|v| v.as_str()).unwrap_or("");
    let timeout_secs = params
        .get("timeoutSeconds")
        .and_then(|v| v.as_u64())
        .unwrap_or(300)
        .clamp(1, 3600);

    if to.is_empty() || content.is_empty() {
        return Err("to and content are required".into());
    }

    let from_role = resolve_caller_role(caller_session, store).await;
    if from_role.is_empty() {
        return Err("sender has no role assigned — set a role first".into());
    }

    // for_role = from_role (the caller). check_pending_replies resolves when
    // a future send_message arrives addressed TO from_role (message.to == for_role).
    let (tx, rx) = tokio::sync::oneshot::channel::<serde_json::Value>();
    {
        let mut waiters = store.pending_replies.lock().await;
        waiters.push(crate::ws_hub::session::PendingReply {
            for_role: from_role.clone(),
            tx,
        });
    }

    let send_result = handle_send_message(params, caller_session, store).await;
    let sent = match send_result {
        Ok(value) => value,
        Err(err) => {
            let mut waiters = store.pending_replies.lock().await;
            if let Some(idx) = waiters.iter().position(|w| w.for_role == from_role) {
                waiters.remove(idx);
            }
            return Err(err);
        }
    };
    let message_id = sent.get("id").and_then(Value::as_u64).unwrap_or(0);
    let delivered = sent.get("delivered").and_then(Value::as_u64).unwrap_or(0);

    let response = match tokio::time::timeout(Duration::from_secs(timeout_secs), rx).await {
        Ok(Ok(reply)) => Ok::<Value, String>(
            json!({ "ok": true, "id": message_id, "from": from_role, "to": to, "delivered": delivered, "reply": reply }),
        ),
        Ok(Err(_)) => Ok(
            json!({ "ok": true, "id": message_id, "from": from_role, "to": to, "delivered": delivered, "reply": null, "timedOut": true }),
        ),
        Err(_) => {
            let mut waiters = store.pending_replies.lock().await;
            if let Some(idx) = waiters.iter().position(|w| w.for_role == from_role) {
                waiters.remove(idx);
            }
            Ok(
                json!({ "ok": true, "id": message_id, "from": from_role, "to": to, "delivered": delivered, "reply": null, "timedOut": true }),
            )
        }
    }?;
    Ok(with_history_warning(
        response,
        sent.get("historyWarning")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned),
    ))
}

// --- P5: wait_for_marker + wait_for_many_markers ---

pub async fn handle_wait_for_marker(params: &Value, store: &SessionStore) -> Result<Value, String> {
    let role = params.get("role").and_then(|v| v.as_str()).unwrap_or("");
    let marker = params.get("marker").and_then(|v| v.as_str()).unwrap_or("");
    let timeout_secs = params
        .get("timeoutSeconds")
        .and_then(|v| v.as_u64())
        .unwrap_or(600)
        .clamp(1, 3600);

    if role.is_empty() || marker.is_empty() {
        return Err("role and marker are required".into());
    }

    let rec = store
        .find_by_role(role)
        .await
        .ok_or_else(|| format!("no terminal for role '{role}'"))?;
    let session_id = rec.session_id.clone();
    let from_chunk = params
        .get("fromPosition")
        .and_then(|v| v.as_u64())
        .map(|v| v as usize)
        .unwrap_or_else(|| rec.output_start_chunk.try_lock().map(|v| *v).unwrap_or(0));

    {
        let buf = rec.output_buffer.lock().await;
        let start_chunk = *rec.output_start_chunk.lock().await;
        let offset = from_chunk.saturating_sub(start_chunk).min(buf.len());
        let joined = strip_ansi(&buf.range(offset..).cloned().collect::<String>());
        if joined.contains(marker) {
            return Ok(
                json!({ "role": role, "found": true, "output": strip_ansi(&buf.iter().rev().take(30).cloned().collect::<Vec<_>>().into_iter().rev().collect::<String>()) }),
            );
        }
    }

    let (tx, rx) = tokio::sync::oneshot::channel::<String>();
    {
        let mut map = store.pending_markers.lock().await;
        map.entry(session_id.clone())
            .or_default()
            .push(crate::ws_hub::session::MarkerWaiter {
                marker: marker.to_string(),
                from_chunk,
                tx,
            });
    }

    match tokio::time::timeout(Duration::from_secs(timeout_secs), rx).await {
        Ok(Ok(result)) => Ok(json!({ "role": role, "found": true, "output": strip_ansi(&result) })),
        Ok(Err(_)) => {
            Ok(json!({ "role": role, "found": false, "output": tail_output(&rec).await }))
        }
        Err(_) => {
            let mut map = store.pending_markers.lock().await;
            if let Some(waiters) = map.get_mut(&session_id) {
                if let Some(idx) = waiters
                    .iter()
                    .position(|w| w.marker == marker && w.from_chunk == from_chunk)
                {
                    waiters.remove(idx);
                }
                if waiters.is_empty() {
                    map.remove(&session_id);
                }
            }
            Ok(json!({ "role": role, "found": false, "output": tail_output(&rec).await }))
        }
    }
}

fn strip_ansi(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\u{1b}' {
            if chars.peek() == Some(&'[') {
                let _ = chars.next();
                for c in chars.by_ref() {
                    if ('@'..='~').contains(&c) {
                        break;
                    }
                }
                continue;
            }
        }
        out.push(ch);
    }
    out
}

async fn tail_output(rec: &crate::ws_hub::session::TerminalRecord) -> String {
    let buf = rec.output_buffer.lock().await;
    strip_ansi(
        &buf.iter()
            .rev()
            .take(30)
            .cloned()
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect::<String>(),
    )
}

pub async fn handle_wait_for_many_markers(
    params: &Value,
    store: &SessionStore,
) -> Result<Value, String> {
    let waits = params
        .get("waits")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let mode = if params.get("mode").and_then(|v| v.as_str()) == Some("all") {
        "all"
    } else {
        "any"
    };
    let timeout_secs = params
        .get("timeoutSeconds")
        .and_then(|v| v.as_u64())
        .unwrap_or(600)
        .clamp(1, 3600);

    if waits.is_empty() {
        return Err("waits[] is required and must be non-empty".into());
    }

    let mut entries: Vec<(String, String, String)> = Vec::new();
    for w in &waits {
        let role = w.get("role").and_then(|v| v.as_str()).unwrap_or("");
        let marker = w.get("marker").and_then(|v| v.as_str()).unwrap_or("");
        if role.is_empty() || marker.is_empty() {
            return Err("each waits[] entry needs role and marker".into());
        }
        let rec = store
            .find_by_role(role)
            .await
            .ok_or_else(|| format!("no terminal with role '{role}'"))?;
        entries.push((role.to_string(), marker.to_string(), rec.session_id.clone()));
    }

    let mut results: Vec<Value> = Vec::new();
    let mut pending: Vec<(usize, String, String, String)> = Vec::new();
    for (i, (role, marker, session_id)) in entries.iter().enumerate() {
        let rec = store
            .find_by_role(role)
            .await
            .ok_or_else(|| format!("no terminal with role '{role}'"))?;
        let buf = rec.output_buffer.lock().await;
        let joined: String = buf.iter().cloned().collect();
        if joined.contains(marker.as_str()) {
            results.push(json!({ "role": role, "found": true, "output": "OK" }));
        } else {
            pending.push((i, role.clone(), marker.clone(), session_id.clone()));
        }
    }

    if mode == "any" && !results.is_empty() {
        return Ok(json!({ "mode": mode, "found": true, "results": results }));
    }
    if mode == "all" && pending.is_empty() {
        return Ok(json!({ "mode": mode, "found": true, "results": results }));
    }

    let mut receivers: Vec<(usize, String, tokio::sync::oneshot::Receiver<String>)> = Vec::new();
    for (i, role, marker, session_id) in &pending {
        let (tx, rx) = tokio::sync::oneshot::channel::<String>();
        {
            let mut map = store.pending_markers.lock().await;
            map.entry(session_id.clone())
                .or_default()
                .push(crate::ws_hub::session::MarkerWaiter {
                    marker: marker.clone(),
                    from_chunk: 0,
                    tx,
                });
        }
        receivers.push((*i, role.clone(), rx));
    }

    let deadline = tokio::time::Instant::now() + Duration::from_secs(timeout_secs);
    let mut settled_indices: Vec<usize> = Vec::new();

    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            break;
        }
        let mut pending_futs = Vec::new();
        for (fut_idx, (_, _role, rx)) in receivers.iter_mut().enumerate() {
            if settled_indices.contains(&fut_idx) {
                continue;
            }
            pending_futs.push(Box::pin(async move {
                let r = tokio::time::timeout(remaining, rx).await;
                (fut_idx, r)
            }));
        }
        if pending_futs.is_empty() {
            break;
        }
        let first_done = futures_util::future::select_all(pending_futs).await.0;
        let (idx, r) = first_done;
        match r {
            Ok(Ok(result)) => {
                let found = result == "OK";
                let role = &receivers[idx].1;
                results.push(json!({ "role": role, "found": found, "output": result }));
                settled_indices.push(idx);
                if mode == "any" && found {
                    break;
                }
                if mode == "all" && settled_indices.len() == receivers.len() {
                    break;
                }
            }
            Ok(Err(_)) => {
                let role = &receivers[idx].1;
                results.push(json!({ "role": role, "found": false, "output": "TERMINAL_CLOSED" }));
                settled_indices.push(idx);
            }
            Err(_) => break,
        }
    }

    for (idx, (_, _role, _rx)) in receivers.iter().enumerate() {
        if settled_indices.contains(&idx) {
            continue;
        }
        let (_, _role2, marker, session_id) = &pending[idx];
        let mut map = store.pending_markers.lock().await;
        if let Some(waiters) = map.get_mut(session_id) {
            if let Some(pos) = waiters.iter().position(|w| w.marker == *marker) {
                waiters.remove(pos);
            }
            if waiters.is_empty() {
                map.remove(session_id);
            }
        }
    }

    for (idx, (_, role, _rx)) in receivers.iter().enumerate() {
        if !settled_indices.contains(&idx) {
            results.push(json!({ "role": role, "found": false, "output": "TIMEOUT" }));
        }
    }

    let found = match mode {
        "all" => results
            .iter()
            .all(|r| r.get("found").and_then(|v| v.as_bool()).unwrap_or(false)),
        _ => results
            .iter()
            .any(|r| r.get("found").and_then(|v| v.as_bool()).unwrap_or(false)),
    };

    Ok(json!({ "mode": mode, "found": found, "results": results }))
}


#[cfg(test)]
mod a3_delivery_tests {
    use super::*;
    use crate::ws_hub::session::MessageState;

    #[tokio::test]
    async fn partial_tag_delivery_retains_key_and_does_not_repeat_a() {
        let state = MessageState::new();
        let key = "sender|tag:pair|payload";
        let mut a_writes = 0;
        assert!(!state.check_dedup(key).await);
        // A delivered, then B became blocked after the preflight.
        a_writes += 1;
        finish_rejected_send(&state, key, a_writes).await;
        if !state.check_dedup(key).await { a_writes += 1; }
        assert_eq!(a_writes, 1);
        // Retrying only B is independent from the tag's dedup key.
        assert!(!state.check_dedup("sender|B|payload").await);
        let no_delivery = "sender|tag:other|payload";
        assert!(!state.check_dedup(no_delivery).await);
        finish_rejected_send(&state, no_delivery, 0).await;
        assert!(!state.check_dedup(no_delivery).await);
    }
}
