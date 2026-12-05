// introspect_deck — the app's own state, readable by an agent.
//
// Debugging the deck used to mean asking the user to paste console snippets
// externally: which panes are parked, what grid slots hold, whether a pane
// thinks a CLI is running. This hands an agent both halves in one call — what
// the hub knows (terminals, and what went into each PTY from where) and what
// the renderer knows (layout, native views, per-pane flags).

use std::time::Duration;

use serde_json::{json, Value};

use crate::ws_hub::session::SessionStore;

const DEFAULT_INPUT_LIMIT: usize = 40;
const RENDERER_TIMEOUT: Duration = Duration::from_secs(2);

pub async fn handle_introspect_deck(params: &Value, store: &SessionStore) -> Result<Value, String> {
    let role_filter = params.get("role").and_then(Value::as_str).unwrap_or("");
    let limit = params
        .get("inputLimit")
        .and_then(Value::as_u64)
        .map(|n| n as usize)
        .unwrap_or(DEFAULT_INPUT_LIMIT);

    let records: Vec<_> = store.live.lock().await.values().cloned().collect();
    let mut terminals = Vec::new();
    for rec in records {
        let role = rec.role.lock().await.clone();
        if !role_filter.is_empty() && role != role_filter {
            continue;
        }
        let journal = rec.pty.input_journal();
        let skip = journal.len().saturating_sub(limit);
        terminals.push(json!({
            "sessionId": rec.session_id,
            "role": role,
            "pid": rec.pty.pid,
            "cwd": *rec.cwd.lock().await,
            "dispatchStatus": *rec.dispatch_status.lock().await,
            "contextPercent": *rec.context_percent.lock().await,
            "lastActivityAt": *rec.last_activity_at.lock().await,
            "personaLoaded": *rec.persona_loaded.lock().await,
            "startCommand": *rec.start_command.lock().await,
            "launchCommand": *rec.launch_command.lock().await,
            "input": journal.into_iter().skip(skip).collect::<Vec<_>>(),
        }));
    }
    let orphans: Vec<Value> = store
        .orphans
        .lock()
        .await
        .iter()
        .map(|o| json!({ "sessionId": o.record.session_id, "orphanedForSecs": o.killed_at.elapsed().as_secs() }))
        .collect();

    Ok(json!({
        "hub": { "terminals": terminals, "orphans": orphans },
        "renderer": ask_renderer(store).await,
    }))
}

/// The renderer holds layout and native-view state the hub never sees. Every
/// terminal WS gets the broadcast; the renderer answers once (it dedups by id)
/// through the same `__mcp` reply path the companion uses.
async fn ask_renderer(store: &SessionStore) -> Value {
    let id = format!(
        "introspect-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    );
    let (tx, rx) = tokio::sync::oneshot::channel();
    store.pending_mcp_requests.lock().await.insert(id.clone(), tx);
    store
        .broadcast_json(&json!({ "type": "introspect_request", "id": id }))
        .await;
    match tokio::time::timeout(RENDERER_TIMEOUT, rx).await {
        Ok(Ok(reply)) => reply.get("data").cloned().unwrap_or(Value::Null),
        _ => {
            store.pending_mcp_requests.lock().await.remove(&id);
            json!({ "error": "renderer did not answer within 2s" })
        }
    }
}
