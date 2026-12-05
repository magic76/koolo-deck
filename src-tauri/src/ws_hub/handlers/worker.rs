use serde_json::{json, Value};

use crate::ws_hub::session::SessionStore;

pub async fn handle_spawn_worker(params: &Value, store: &SessionStore) -> Result<Value, String> {
    // mcp_proxy schema uses "roleName"; accept "role" as fallback for direct ws_hub callers.
    let role = params
        .get("roleName")
        .and_then(|v| v.as_str())
        .or_else(|| params.get("role").and_then(|v| v.as_str()))
        .ok_or("spawn_worker: roleName is required")?;
    let cwd = params.get("cwd").and_then(|v| v.as_str()).unwrap_or("");
    store
        .broadcast_json(&json!({
            "type": "spawn_worker_request",
            "role": role,
            "cwd": cwd,
        }))
        .await;
    Ok(json!({ "ok": true, "queued": true }))
}

pub async fn handle_spawn_adhoc_worker(
    params: &Value,
    store: &SessionStore,
) -> Result<Value, String> {
    let role_name = params
        .get("roleName")
        .and_then(|v| v.as_str())
        .ok_or("spawn_adhoc_worker: roleName is required")?;
    let cwd = params.get("cwd").and_then(|v| v.as_str()).unwrap_or("");
    let start_command = params.get("startCommand").and_then(|v| v.as_str());
    let system_context = params.get("systemContext").and_then(|v| v.as_str());
    let mut payload = json!({
        "type": "spawn_adhoc_worker_request",
        "roleName": role_name,
        "cwd": cwd,
    });
    if let Some(sc) = start_command {
        payload["startCommand"] = json!(sc);
    }
    if let Some(ctx) = system_context {
        payload["systemContext"] = json!(ctx);
    }
    store.broadcast_json(&payload).await;
    Ok(json!({ "ok": true, "queued": true }))
}

pub async fn handle_kill_worker(params: &Value, store: &SessionStore) -> Result<Value, String> {
    // mcp_proxy schema uses "roleName"; accept "role" as fallback for direct ws_hub callers.
    let role = params
        .get("roleName")
        .and_then(|v| v.as_str())
        .or_else(|| params.get("role").and_then(|v| v.as_str()))
        .ok_or("kill_worker: roleName is required")?;
    store
        .broadcast_json(&json!({ "type": "kill_worker_request", "role": role }))
        .await;
    Ok(json!({ "ok": true, "queued": true }))
}

pub async fn handle_update_role_config(
    params: &Value,
    store: &SessionStore,
) -> Result<Value, String> {
    // mcp_proxy schema uses "roleName"; accept "role" as fallback for direct ws_hub callers.
    let role = params
        .get("roleName")
        .and_then(|v| v.as_str())
        .or_else(|| params.get("role").and_then(|v| v.as_str()))
        .ok_or("update_role_config: roleName is required")?;
    // mcp_proxy sends flat fields (systemContext, startCommand, cwd, avatar, tag,
    // model, claudeFlags); collect them into a `config` object for the renderer.
    // If caller already sent a `config` object, use it verbatim.
    let config = if let Some(c) = params.get("config") {
        if !c.is_null() {
            c.clone()
        } else {
            collect_flat_role_config(params)
        }
    } else {
        collect_flat_role_config(params)
    };
    store
        .broadcast_json(&json!({
            "type": "update_role_config_request",
            "role": role,
            "config": config,
        }))
        .await;
    Ok(json!({ "ok": true, "queued": true }))
}

fn collect_flat_role_config(params: &Value) -> Value {
    let flat_keys = [
        "systemContext",
        "startCommand",
        "cwd",
        "avatar",
        "tag",
        "model",
        "claudeFlags",
    ];
    let mut obj = serde_json::Map::new();
    for key in flat_keys {
        if let Some(v) = params.get(key) {
            if !v.is_null() {
                obj.insert(key.to_string(), v.clone());
            }
        }
    }
    Value::Object(obj)
}
