use serde_json::{json, Map, Value};
use std::fs;
use std::path::PathBuf;
use std::process::Command;

fn state_path() -> Result<PathBuf, String> {
    dirs::home_dir()
        .map(|home| home.join(".koolo-deck/state.json"))
        .ok_or_else(|| "no $HOME".to_string())
}

fn read_state() -> Result<Value, String> {
    let path = state_path()?;
    if !path.exists() {
        return Ok(json!({}));
    }
    let contents = fs::read_to_string(&path).map_err(|e| e.to_string())?;
    serde_json::from_str(&contents).map_err(|e| format!("{} parse failed: {}", path.display(), e))
}

fn write_state(state: &Value) -> Result<(), String> {
    let path = state_path()?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let serialized = serde_json::to_string_pretty(state).map_err(|e| e.to_string())?;
    fs::write(&path, serialized).map_err(|e| e.to_string())
}

fn state_object_mut(state: &mut Value) -> Result<&mut Map<String, Value>, String> {
    if !state.is_object() {
        *state = json!({});
    }
    state
        .as_object_mut()
        .ok_or_else(|| "state.json not an object".to_string())
}

fn merge_state_entries(entries: Map<String, Value>) -> Result<Value, String> {
    let mut state = read_state()?;
    let obj = state_object_mut(&mut state)?;
    for (key, value) in entries {
        // Same silent-wipe guard as lib.rs::save_state — this path writes
        // arbitrary keys, so without it settings_patch_state could nuke a
        // populated roles/teams/terminal array with an empty one.
        const GUARDED_ARRAYS: &[&str] =
            &["agentRoles", "terminalState", "teamGroups", "tagLeaders", "teamProjects"];
        if GUARDED_ARRAYS.contains(&key.as_str()) {
            let incoming_empty = value.as_array().is_some_and(|a| a.is_empty());
            let existing_nonempty = obj
                .get(&key)
                .and_then(|v| v.as_array())
                .is_some_and(|a| !a.is_empty());
            if incoming_empty && existing_nonempty {
                log::warn!("[settings_patch_state] refused to wipe non-empty '{key}' with empty array — keeping existing value");
                continue;
            }
        }
        obj.insert(key, value);
    }
    write_state(&state)?;
    Ok(json!({ "ok": true }))
}

fn string_arg(args: &Value, key: &str) -> Result<String, String> {
    command_payload(args)
        .get(key)
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or_else(|| format!("{} missing", key))
}

fn command_payload(args: &Value) -> &Value {
    args.get("args").unwrap_or(args)
}

#[tauri::command]
pub fn settings_patch_state(args: Value) -> Result<Value, String> {
    let entries = args
        .as_object()
        .cloned()
        .ok_or_else(|| "patch must be an object".to_string())?;
    merge_state_entries(entries)
}

#[tauri::command]
pub fn settings_get_notify_sound_enabled() -> Result<bool, String> {
    let state = read_state().unwrap_or_else(|_| json!({}));
    Ok(state
        .get("notifySoundEnabled")
        .and_then(Value::as_bool)
        .unwrap_or(false))
}

#[tauri::command]
pub fn settings_set_notify_sound_enabled(args: Value) -> Result<Value, String> {
    let enabled = args.as_bool().unwrap_or(false);
    let mut entries = Map::new();
    entries.insert("notifySoundEnabled".to_string(), json!(enabled));
    merge_state_entries(entries)
}

#[tauri::command]
pub fn settings_set_context_poller_enabled(args: Value) -> Result<Value, String> {
    let enabled = args.as_bool().unwrap_or(false);
    let mut entries = Map::new();
    entries.insert("contextPollerEnabled".to_string(), json!(enabled));
    merge_state_entries(entries)
}

#[tauri::command]
pub fn helper_bootstrap(args: Value) -> Result<Value, String> {
    let system_context = string_arg(&args, "systemContext")?;
    let mut entries = Map::new();
    entries.insert("helperSystemContext".to_string(), json!(system_context));
    merge_state_entries(entries)
}

#[tauri::command]
pub fn mirror_role_system_context(args: Value) -> Result<Value, String> {
    let role = string_arg(&args, "role")?;
    let system_context = string_arg(&args, "content")?;
    let mut state = read_state().unwrap_or_else(|_| json!({}));
    let obj = state_object_mut(&mut state)?;
    let roles = obj
        .entry("agentRoles".to_string())
        .or_insert_with(|| json!([]))
        .as_array_mut()
        .ok_or_else(|| "agentRoles not an array".to_string())?;

    for entry in roles {
        let Some(entry_obj) = entry.as_object_mut() else {
            continue;
        };
        let matches_role = entry_obj.get("role").and_then(Value::as_str) == Some(role.as_str());
        if matches_role {
            entry_obj.insert("systemContext".to_string(), json!(system_context));
            write_state(&state)?;
            return Ok(json!({ "ok": true }));
        }
    }

    write_state(&state)?;
    Ok(json!({ "ok": true }))
}

#[tauri::command]
pub fn telegram_whoami(args: Value) -> Result<Value, String> {
    let bot_token = string_arg(&args, "botToken")?;
    let output = Command::new("curl")
        .arg("-sS")
        .arg("--max-time")
        .arg("15")
        .arg(format!(
            "https://api.telegram.org/bot{}/getMe",
            bot_token.trim()
        ))
        .output()
        .map_err(|e| e.to_string())?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_string());
    }
    serde_json::from_slice(&output.stdout)
        .map_err(|e| format!("telegram response parse failed: {}", e))
}

#[tauri::command]
pub fn open_file() -> Result<Option<String>, String> {
    Ok(None)
}

#[tauri::command]
pub fn open_directory() -> Result<Option<String>, String> {
    let folder = rfd::FileDialog::new()
        .set_title("Select directory")
        .pick_folder()
        .map(|p| p.to_string_lossy().to_string());
    Ok(folder)
}

#[tauri::command]
pub fn open_external(args: Value) -> Result<Value, String> {
    let payload = command_payload(&args);
    let url = payload
        .get("url")
        .and_then(Value::as_str)
        .or_else(|| payload.get("__arg").and_then(Value::as_str))
        .or_else(|| payload.as_str())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "url missing".to_string())?;
    // Absolute path, not a PATH lookup: a GUI-launched app gets the minimal
    // Launch Services environment, and a bare "open" that fails to resolve
    // there fails as a plain spawn error with nothing to show the user.
    Command::new("/usr/bin/open")
        .arg(url)
        .spawn()
        .map_err(|e| format!("open {url}: {e}"))?;
    Ok(json!({ "ok": true }))
}

#[tauri::command]
pub fn presence_activity() -> Result<Value, String> {
    let home = dirs::home_dir().ok_or("no $HOME")?;
    let state_path = home.join(".koolo-deck/state.json");
    let state = std::fs::read_to_string(&state_path)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .unwrap_or_else(|| json!({}));
    let presence = state
        .get("presence")
        .and_then(|v| v.as_str())
        .unwrap_or("local");
    let last_activity = state
        .get("lastActivityAt")
        .and_then(|v| v.as_u64())
        .unwrap_or(0);
    Ok(json!({ "presence": presence, "lastActivityAt": last_activity }))
}
