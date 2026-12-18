// allow: SIZE_OK — migration task explicitly requires all net-heavy commands in one file.

use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::fs;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;

// Per-file cache for ~/.claude/projects/*.jsonl. Keyed by path, value is
// (mtime_ms, entries). tokenStats and tokenDailyStats both scan Claude
// projects — without this, every page load parses 492MB of jsonl twice
// (parallel IPC calls). With the cache, the second call hits cached
// entries (validated by mtime) and skips re-parsing.
static CLAUDE_FILE_CACHE: OnceLock<Mutex<HashMap<PathBuf, (i64, Vec<Value>)>>> =
    OnceLock::new();

fn claude_cache() -> &'static Mutex<HashMap<PathBuf, (i64, Vec<Value>)>> {
    CLAUDE_FILE_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn read_claude_jsonl_cached(path: &Path) -> Vec<Value> {
    let mtime = file_mtime_ms(path).unwrap_or(0);
    {
        let cache = claude_cache().lock().unwrap();
        if let Some((cached_mtime, entries)) = cache.get(path) {
            if *cached_mtime == mtime && !entries.is_empty() {
                return entries.clone();
            }
        }
    }
    let mut entries = Vec::new();
    let Ok(file) = fs::File::open(path) else { return entries };
    for line in BufReader::new(file).lines().map_while(Result::ok) {
        let Ok(value) = serde_json::from_str::<Value>(&line) else { continue };
        let Some(message) = value.get("message") else { continue };
        let Some(usage) = message.get("usage") else { continue };
        let ts = value.get("timestamp").and_then(Value::as_str).unwrap_or("");
        let ts_ms = iso_timestamp_ms(ts).unwrap_or(0);
        let cwd = value
            .get("cwd")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or("(unknown)")
            .to_string();
        let model = message
            .get("model")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or("(unknown)")
            .to_string();
        let input = token_count(usage, "input_tokens");
        let cache_create = token_count(usage, "cache_creation_input_tokens");
        let cache_read = token_count(usage, "cache_read_input_tokens");
        let output = token_count(usage, "output_tokens");
        if input + cache_create + cache_read + output == 0 { continue }
        entries.push(json!({
            "ts_ms": ts_ms,
            "cwd": cwd,
            "model": model,
            "input": input,
            "cache_create": cache_create,
            "cache_read": cache_read,
            "output": output,
        }));
    }
    let mut cache = claude_cache().lock().unwrap();
    cache.insert(path.to_path_buf(), (mtime, entries.clone()));
    entries
}
use tauri::{AppHandle, Emitter};

const MAX_USER_PAGE_BUFFER_LINES: usize = 2_000;
const DAY_MS: i64 = 86_400_000;

struct UserPageRunner {
    child: Child,
    buffer: Arc<Mutex<Vec<String>>>,
}

static USER_PAGE_RUNNERS: OnceLock<Mutex<HashMap<String, UserPageRunner>>> = OnceLock::new();

fn runners() -> &'static Mutex<HashMap<String, UserPageRunner>> {
    USER_PAGE_RUNNERS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn home_dir() -> Result<PathBuf, String> {
    dirs::home_dir().ok_or_else(|| "no $HOME".to_string())
}

fn state_path() -> Result<PathBuf, String> {
    Ok(home_dir()?.join(".koolo-deck/state.json"))
}

fn crew_deck_dir() -> Result<PathBuf, String> {
    Ok(home_dir()?.join(".koolo-deck"))
}

fn read_json_file(path: &Path) -> Result<Value, String> {
    if !path.exists() {
        return Ok(json!({}));
    }
    let raw = fs::read_to_string(path).map_err(|e| e.to_string())?;
    serde_json::from_str(&raw).map_err(|e| format!("{} parse failed: {}", path.display(), e))
}

fn read_state() -> Result<Value, String> {
    read_json_file(&state_path()?)
}

fn write_state(state: &Value) -> Result<(), String> {
    let path = state_path()?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let serialized = serde_json::to_string_pretty(state).map_err(|e| e.to_string())?;
    fs::write(&path, serialized).map_err(|e| e.to_string())?;
    set_owner_only_permissions(&path);
    Ok(())
}

#[cfg(unix)]
fn set_owner_only_permissions(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    if let Ok(metadata) = fs::metadata(path) {
        let mut permissions = metadata.permissions();
        permissions.set_mode(0o600);
        let _ = fs::set_permissions(path, permissions);
    }
}

#[cfg(not(unix))]
fn set_owner_only_permissions(_path: &Path) {}

fn value_object(value: &Value) -> Option<&Map<String, Value>> {
    value.as_object()
}

fn command_payload(args: &Value) -> &Value {
    args.get("args").unwrap_or(args)
}

fn string_field(obj: &Map<String, Value>, key: &str) -> String {
    obj.get(key)
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string()
}

fn bool_field(obj: &Map<String, Value>, key: &str) -> bool {
    obj.get(key).and_then(Value::as_bool).unwrap_or(false)
}

fn positive_i64_field(obj: &Map<String, Value>, key: &str, fallback: i64) -> i64 {
    match obj.get(key).and_then(Value::as_i64) {
        Some(value) if value > 0 => value,
        Some(_) | None => fallback,
    }
}

fn string_array_field(obj: &Map<String, Value>, key: &str) -> Vec<Value> {
    obj.get(key)
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(|s| json!(s))
                .collect::<Vec<_>>()
        })
        .unwrap_or_default()
}

fn string_map_field(obj: &Map<String, Value>, key: &str) -> Value {
    let mut out = Map::new();
    if let Some(raw) = obj.get(key).and_then(Value::as_object) {
        for (route, role) in raw {
            if let Some(trimmed) = role.as_str().map(str::trim).filter(|s| !s.is_empty()) {
                out.insert(route.clone(), json!(trimmed));
            }
        }
    }
    Value::Object(out)
}

fn looks_masked(value: &str) -> bool {
    if value.contains('…') {
        return true;
    }
    !value.is_empty() && value.chars().all(|ch| ch == '•' || ch == '…')
}

fn mask_secret(value: &str, head: usize, tail: usize) -> String {
    if value.is_empty() {
        return String::new();
    }
    if value.chars().count() <= head + tail {
        return "•".repeat(value.chars().count());
    }
    let prefix: String = value.chars().take(head).collect();
    let suffix: String = value
        .chars()
        .rev()
        .take(tail)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    format!("{}…{}", prefix, suffix)
}

fn normalize_telegram(raw: Option<&Value>) -> Value {
    let empty = Map::new();
    let obj = raw.and_then(value_object).unwrap_or(&empty);
    let mut normalized = json!({
        "enabled": bool_field(obj, "enabled"),
        "receiveCommands": bool_field(obj, "receiveCommands"),
        "botToken": string_field(obj, "botToken"),
        "chatId": string_field(obj, "chatId"),
    });
    let sticky = string_field(obj, "stickyRole");
    if !sticky.is_empty() {
        normalized["stickyRole"] = json!(sticky);
    }
    normalized
}

#[tauri::command]
pub fn telegram_get() -> Result<Value, String> {
    let state = read_state().unwrap_or_else(|_| json!({}));
    let config = normalize_telegram(state.get("telegram"));
    let obj = config
        .as_object()
        .ok_or_else(|| "Telegram config not an object".to_string())?;
    let token = string_field(obj, "botToken");
    Ok(json!({
        "enabled": bool_field(obj, "enabled"),
        "receiveCommands": bool_field(obj, "receiveCommands"),
        "botToken": mask_secret(&token, 6, 4),
        "chatId": string_field(obj, "chatId"),
        "hasToken": !token.is_empty(),
    }))
}

#[tauri::command]
pub fn telegram_get_full() -> Result<Value, String> {
    let state = read_state().unwrap_or_else(|_| json!({}));
    Ok(normalize_telegram(state.get("telegram")))
}

#[tauri::command]
pub fn telegram_set(args: Value) -> Result<Value, String> {
    // Param MUST be named `args`: the crewDeckAPI bridge wraps payloads as
    // `{ args: … }`, so a differently-named param makes Tauri reject the invoke
    // ("missing required key next") before the body runs and Save silently fails.
    let next = command_payload(&args);
    let mut state = read_state().unwrap_or_else(|_| json!({}));
    if !state.is_object() {
        state = json!({});
    }
    let cur = normalize_telegram(state.get("telegram"));
    let cur_obj = cur
        .as_object()
        .ok_or_else(|| "Telegram config not an object".to_string())?;
    let next_obj = next.as_object().cloned().unwrap_or_default();
    let incoming = string_field(&next_obj, "botToken");
    let token = if incoming.is_empty() || looks_masked(&incoming) {
        string_field(cur_obj, "botToken")
    } else {
        incoming.trim().to_string()
    };
    let chat_id = match next_obj.get("chatId").and_then(Value::as_str) {
        Some(value) => value.trim().to_string(),
        None => string_field(cur_obj, "chatId"),
    };
    let receive_commands = bool_field(&next_obj, "enabled")
        && next_obj
            .get("receiveCommands")
            .and_then(Value::as_bool)
            .unwrap_or_else(|| bool_field(cur_obj, "receiveCommands"));
    if receive_commands
        && (chat_id.parse::<i64>().ok().filter(|id| *id > 0).is_none() || token.is_empty())
    {
        return Ok(json!({"ok":false,"error":"Remote commands require a private chat ID and bot token"}));
    }
    let sticky_role = string_field(cur_obj, "stickyRole");
    let mut next_telegram = json!({
        "enabled": bool_field(&next_obj, "enabled"),
        "receiveCommands": receive_commands,
        "botToken": token,
        "chatId": chat_id,
    });
    if !sticky_role.is_empty() {
        next_telegram["stickyRole"] = json!(sticky_role);
    }
    state
        .as_object_mut()
        .ok_or_else(|| "state.json not an object".to_string())?
        .insert("telegram".to_string(), next_telegram);
    write_state(&state)?;
    Ok(json!({ "ok": true }))
}

#[tauri::command]
pub fn telegram_test(args: Value) -> Result<Value, String> {
    let cur = telegram_get_full()?;
    let cur_obj = cur
        .as_object()
        .ok_or_else(|| "Telegram config not an object".to_string())?;
    let args_obj = args.as_object().cloned().unwrap_or_default();
    let incoming = string_field(&args_obj, "botToken");
    let token = if incoming.trim().is_empty() || looks_masked(incoming.trim()) {
        string_field(cur_obj, "botToken")
    } else {
        incoming.trim().to_string()
    };
    let chat = match args_obj
        .get("chatId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(value) => value.to_string(),
        None => string_field(cur_obj, "chatId"),
    };
    if token.is_empty() {
        return Ok(json!({ "ok": false, "error": "bot token missing" }));
    }
    if chat.is_empty() {
        return Ok(json!({ "ok": false, "error": "chat id missing" }));
    }
    telegram_request(
        &token,
        "sendMessage",
        &[
            ("chat_id".to_string(), chat),
            (
                "text".to_string(),
                "Koolo Deck — Telegram channel test".to_string(),
            ),
        ],
    )
}

#[tauri::command]
pub fn telegram_discover_chat_id(args: Value) -> Result<Value, String> {
    let cur = telegram_get_full()?;
    if cur.get("enabled").and_then(Value::as_bool) == Some(true)
        && cur.get("receiveCommands").and_then(Value::as_bool) == Some(true)
    {
        return Ok(json!({"ok":false,"error":"Disable remote commands and save before auto-detecting the chat ID"}));
    }
    let cur_obj = cur
        .as_object()
        .ok_or_else(|| "Telegram config not an object".to_string())?;
    let args_obj = args.as_object().cloned().unwrap_or_default();
    let incoming = string_field(&args_obj, "botToken");
    let token = if incoming.trim().is_empty() {
        string_field(cur_obj, "botToken")
    } else {
        incoming.trim().to_string()
    };
    if token.is_empty() {
        return Ok(json!({ "ok": false, "error": "bot token missing" }));
    }
    let response = telegram_request(&token, "getUpdates", &[])?;
    if !response.get("ok").and_then(Value::as_bool).unwrap_or(false) {
        return Ok(response);
    }
    let updates = response
        .get("result")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    for update in updates.iter().rev() {
        let chat = update.get("message").and_then(|m| m.get("chat"));
        if let Some(chat_obj) = chat.and_then(Value::as_object) {
            if string_field(chat_obj, "type") == "private" {
                if let Some(id) = chat_obj.get("id").and_then(Value::as_i64) {
                    return Ok(json!({
                        "ok": true,
                        "chatId": id.to_string(),
                        "firstName": string_field(chat_obj, "first_name"),
                        "username": string_field(chat_obj, "username"),
                    }));
                }
            }
        }
    }
    Ok(
        json!({ "ok": false, "error": "no recent message to the bot — send any message to it first, then retry" }),
    )
}

fn telegram_request(
    token: &str,
    method: &str,
    params: &[(String, String)],
) -> Result<Value, String> {
    let url = format!("https://api.telegram.org/bot{}/{}", token, method);
    let mut command = Command::new("curl");
    command
        .arg("-sS")
        .arg("--max-time")
        .arg("15")
        .arg("-X")
        .arg("POST");
    command
        .arg("-H")
        .arg("content-type: application/x-www-form-urlencoded");
    for (key, value) in params {
        command
            .arg("--data-urlencode")
            .arg(format!("{}={}", key, value));
    }
    command.arg(url);
    let output = command.output().map_err(|e| e.to_string())?;
    if !output.status.success() {
        return Ok(
            json!({ "ok": false, "error": String::from_utf8_lossy(&output.stderr).trim().to_string() }),
        );
    }
    let parsed: Value = serde_json::from_slice(&output.stdout)
        .map_err(|e| format!("telegram response parse failed: {}", e))?;
    if parsed.get("ok").and_then(Value::as_bool).unwrap_or(false) {
        Ok(json!({ "ok": true, "result": parsed.get("result").cloned().unwrap_or(Value::Null) }))
    } else {
        Ok(json!({
            "ok": false,
            "error": parsed.get("description").and_then(Value::as_str).unwrap_or("telegram request failed")
        }))
    }
}

fn normalize_slack(raw: Option<&Value>) -> Value {
    let empty = Map::new();
    let obj = raw.and_then(value_object).unwrap_or(&empty);
    json!({
        "enabled": bool_field(obj, "enabled"),
        "receiveCommands": bool_field(obj, "receiveCommands"),
        "botToken": string_field(obj, "botToken"),
        "appToken": string_field(obj, "appToken"),
        "channelId": string_field(obj, "channelId"),
        "allowedUserId": string_field(obj, "allowedUserId"),
    })
}

#[tauri::command]
pub fn slack_get() -> Result<Value, String> {
    let state = read_state().unwrap_or_else(|_| json!({}));
    let config = normalize_slack(state.get("slack"));
    let obj = config
        .as_object()
        .ok_or_else(|| "Slack config not an object".to_string())?;
    let bot_token = string_field(obj, "botToken");
    let app_token = string_field(obj, "appToken");
    Ok(json!({
        "enabled": bool_field(obj, "enabled"),
        "receiveCommands": bool_field(obj, "receiveCommands"),
        "botToken": mask_secret(&bot_token, 8, 4),
        "appToken": mask_secret(&app_token, 8, 4),
        "channelId": string_field(obj, "channelId"),
        "allowedUserId": string_field(obj, "allowedUserId"),
        "hasBotToken": !bot_token.is_empty(),
        "hasAppToken": !app_token.is_empty(),
    }))
}

#[tauri::command]
pub fn slack_get_full() -> Result<Value, String> {
    let state = read_state().unwrap_or_else(|_| json!({}));
    Ok(normalize_slack(state.get("slack")))
}

#[tauri::command]
pub fn slack_set(args: Value) -> Result<Value, String> {
    let next = command_payload(&args);
    let mut state = read_state().unwrap_or_else(|_| json!({}));
    if !state.is_object() {
        state = json!({});
    }
    let cur = normalize_slack(state.get("slack"));
    let cur_obj = cur
        .as_object()
        .ok_or_else(|| "Slack config not an object".to_string())?;
    let next_obj = next.as_object().cloned().unwrap_or_default();

    let incoming_bot = string_field(&next_obj, "botToken");
    let bot_token = if incoming_bot.is_empty() || looks_masked(&incoming_bot) {
        string_field(cur_obj, "botToken")
    } else {
        incoming_bot.trim().to_string()
    };
    let incoming_app = string_field(&next_obj, "appToken");
    let app_token = if incoming_app.is_empty() || looks_masked(&incoming_app) {
        string_field(cur_obj, "appToken")
    } else {
        incoming_app.trim().to_string()
    };
    let channel_id = match next_obj.get("channelId").and_then(Value::as_str) {
        Some(value) => value.trim().to_string(),
        None => string_field(cur_obj, "channelId"),
    };
    let allowed_user_id = match next_obj.get("allowedUserId").and_then(Value::as_str) {
        Some(value) => value.trim().to_string(),
        None => string_field(cur_obj, "allowedUserId"),
    };
    let enabled = bool_field(&next_obj, "enabled");
    let receive_commands = enabled
        && next_obj
            .get("receiveCommands")
            .and_then(Value::as_bool)
            .unwrap_or_else(|| bool_field(cur_obj, "receiveCommands"));

    if enabled && !bot_token.is_empty() && !bot_token.starts_with("xoxb-") {
        return Ok(json!({"ok": false, "error": "Bot token must start with xoxb-"}));
    }
    if receive_commands {
        if !bot_token.starts_with("xoxb-")
            || !app_token.starts_with("xapp-")
            || channel_id.is_empty()
            || allowed_user_id.is_empty()
        {
            return Ok(json!({
                "ok": false,
                "error": "Remote commands require Bot Token (xoxb-), App Token (xapp-), Channel ID, and Allowed User ID"
            }));
        }
    }

    let next_slack = json!({
        "enabled": enabled,
        "receiveCommands": receive_commands,
        "botToken": bot_token,
        "appToken": app_token,
        "channelId": channel_id,
        "allowedUserId": allowed_user_id,
    });
    state
        .as_object_mut()
        .ok_or_else(|| "state.json not an object".to_string())?
        .insert("slack".to_string(), next_slack);
    write_state(&state)?;
    Ok(json!({ "ok": true }))
}

#[tauri::command]
pub fn slack_test(args: Value) -> Result<Value, String> {
    let cur = slack_get_full()?;
    let cur_obj = cur
        .as_object()
        .ok_or_else(|| "Slack config not an object".to_string())?;
    let args_obj = args.as_object().cloned().unwrap_or_default();

    let incoming_bot = string_field(&args_obj, "botToken");
    let bot_token = if incoming_bot.trim().is_empty() || looks_masked(incoming_bot.trim()) {
        string_field(cur_obj, "botToken")
    } else {
        incoming_bot.trim().to_string()
    };
    let incoming_app = string_field(&args_obj, "appToken");
    let app_token = if incoming_app.trim().is_empty() || looks_masked(incoming_app.trim()) {
        string_field(cur_obj, "appToken")
    } else {
        incoming_app.trim().to_string()
    };
    let channel_raw = match args_obj
        .get("channelId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(value) => value.to_string(),
        None => string_field(cur_obj, "channelId"),
    };
    let channel = channel_raw
        .split(|c: char| c == ',' || c == ';' || c.is_whitespace())
        .map(str::trim)
        .find(|s| !s.is_empty())
        .unwrap_or("")
        .to_string();
    if bot_token.is_empty() {
        return Ok(json!({ "ok": false, "error": "bot token (xoxb-) missing" }));
    }
    if channel.is_empty() {
        return Ok(json!({ "ok": false, "error": "channel id missing" }));
    }

    let post_res = slack_api_post(
        &bot_token,
        "chat.postMessage",
        &json!({
            "channel": channel,
            "text": "Koolo Deck — Slack Socket Mode channel test"
        }),
    )?;
    if post_res.get("ok").and_then(Value::as_bool) != Some(true) {
        return Ok(post_res);
    }
    if !app_token.is_empty() {
        let sock_res = slack_api_post(&app_token, "apps.connections.open", &json!({}))?;
        if sock_res.get("ok").and_then(Value::as_bool) != Some(true) {
            let err = sock_res
                .get("error")
                .and_then(Value::as_str)
                .unwrap_or("apps.connections.open failed");
            return Ok(json!({
                "ok": false,
                "error": format!("Message sent, but App Token (Socket Mode) check failed: {err}")
            }));
        }
    }
    Ok(json!({ "ok": true }))
}

fn slack_api_post(token: &str, method: &str, body: &Value) -> Result<Value, String> {
    let url = format!("https://slack.com/api/{method}");
    let body_str = serde_json::to_string(body).map_err(|e| e.to_string())?;
    let output = Command::new("curl")
        .arg("-sS")
        .arg("--max-time")
        .arg("15")
        .arg("-X")
        .arg("POST")
        .arg("-H")
        .arg(format!("Authorization: Bearer {token}"))
        .arg("-H")
        .arg("Content-Type: application/json; charset=utf-8")
        .arg("--data")
        .arg(body_str)
        .arg(&url)
        .output()
        .map_err(|e| format!("failed to run curl: {e}"))?;
    if !output.status.success() {
        return Ok(json!({
            "ok": false,
            "error": String::from_utf8_lossy(&output.stderr).trim().to_string()
        }));
    }
    let parsed: Value = serde_json::from_slice(&output.stdout)
        .map_err(|e| format!("slack response parse failed: {e}"))?;
    if parsed.get("ok").and_then(Value::as_bool).unwrap_or(false) {
        Ok(json!({ "ok": true, "result": parsed }))
    } else {
        Ok(json!({
            "ok": false,
            "error": parsed.get("error").and_then(Value::as_str).unwrap_or("slack request failed")
        }))
    }
}

#[derive(Clone)]
struct DispatchEntry {
    task_id: String,
    dispatcher: String,
    worker: String,
    summary: String,
    dispatched_at: i64,
    updated_at: i64,
    attempt: i64,
    replied: bool,
    injected: bool,
    status: String,
    artifacts: Vec<Value>,
    error: String,
    events: Vec<Value>,
}

#[tauri::command]
pub fn tasks_list(args: Value) -> Result<Value, String> {
    let args_obj = args.as_object().cloned().unwrap_or_default();
    let since = args_obj
        .get("since")
        .and_then(Value::as_i64)
        .unwrap_or_else(|| now_ms() - DAY_MS);
    let status_filter = string_field(&args_obj, "status");
    let role_filter = string_field(&args_obj, "role");
    let entries = reconstruct_dispatch_entries()?;
    let mut cards = Vec::new();
    for entry in entries.values() {
        if !role_filter.is_empty() && entry.dispatcher != role_filter && entry.worker != role_filter
        {
            continue;
        }
        if entry.dispatched_at < since && entry.updated_at < since {
            continue;
        }
        if status_filter == "active" && entry.status != "active" {
            continue;
        }
        if status_filter == "completed" && entry.status == "active" {
            continue;
        }
        cards.push(task_card(entry));
    }
    cards.sort_by(|a, b| value_i64(b, "updatedAt").cmp(&value_i64(a, "updatedAt")));
    let windowed: Vec<&DispatchEntry> = entries
        .values()
        .filter(|entry| entry.dispatched_at >= since || entry.updated_at >= since)
        .collect();
    Ok(json!({
        "tasks": cards,
        "generatedAt": now_ms(),
        "counts": {
            "active": windowed.iter().filter(|entry| entry.status == "active").count(),
            "done": windowed.iter().filter(|entry| entry.status == "done").count(),
            "failed": windowed.iter().filter(|entry| entry.status == "failed" || entry.status == "stale").count(),
            "total": windowed.len(),
        }
    }))
}

#[tauri::command]
pub fn tasks_activity(args: Value) -> Result<Value, String> {
    let args_obj = args.as_object().cloned().unwrap_or_default();
    let since = args_obj
        .get("sinceMs")
        .and_then(Value::as_i64)
        .unwrap_or_else(|| now_ms() - 6 * 60 * 60 * 1000);
    let role_filter = string_field(&args_obj, "roleFilter").to_lowercase();
    let entries = reconstruct_dispatch_entries()?;
    let mut feeds: HashMap<String, Value> = HashMap::new();
    for entry in entries.values() {
        push_activity(
            &mut feeds,
            &entry.dispatcher,
            json!({
                "kind": "dispatched-out", "ts": entry.dispatched_at, "taskId": entry.task_id,
                "peer": entry.worker, "summary": entry.summary,
            }),
            since,
        );
        push_activity(
            &mut feeds,
            &entry.worker,
            json!({
                "kind": "dispatched-in", "ts": entry.dispatched_at, "taskId": entry.task_id,
                "peer": entry.dispatcher, "summary": entry.summary,
            }),
            since,
        );
        for event in &entry.events {
            match event.get("type").and_then(Value::as_str).unwrap_or("") {
                "progress" => push_activity(
                    &mut feeds,
                    &entry.worker,
                    json!({
                        "kind": "progress", "ts": value_i64(event, "ts"), "taskId": entry.task_id,
                        "summary": event.get("status").and_then(Value::as_str).unwrap_or("").chars().take(160).collect::<String>(),
                    }),
                    since,
                ),
                "reported" => {
                    push_activity(
                        &mut feeds,
                        &entry.worker,
                        json!({
                            "kind": "reported", "ts": value_i64(event, "ts"), "taskId": entry.task_id,
                            "peer": entry.dispatcher, "summary": event.get("summary").cloned().unwrap_or(Value::Null), "status": event.get("reportStatus").cloned().unwrap_or(Value::Null),
                        }),
                        since,
                    );
                    push_activity(
                        &mut feeds,
                        &entry.dispatcher,
                        json!({
                            "kind": "report-received", "ts": value_i64(event, "ts"), "taskId": entry.task_id,
                            "peer": entry.worker, "summary": event.get("summary").cloned().unwrap_or(Value::Null), "status": event.get("reportStatus").cloned().unwrap_or(Value::Null),
                        }),
                        since,
                    );
                }
                _ => {}
            }
        }
    }
    let mut roles: Vec<Value> = feeds.into_values().collect();
    for feed in &mut roles {
        if let Some(events) = feed.get_mut("events").and_then(Value::as_array_mut) {
            events.sort_by(|a, b| value_i64(b, "ts").cmp(&value_i64(a, "ts")));
        }
    }
    roles.sort_by(|a, b| value_i64(b, "lastActivityAt").cmp(&value_i64(a, "lastActivityAt")));
    if !role_filter.is_empty() {
        roles.retain(|feed| {
            feed.get("role")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_lowercase()
                .contains(&role_filter)
        });
    }
    Ok(json!({ "roles": roles, "generatedAt": now_ms(), "windowSinceMs": since }))
}

#[tauri::command]
pub fn tasks_mark_done(args: Value) -> Result<Value, String> {
    let args_obj = args.as_object().cloned().unwrap_or_default();
    let task_id = string_field(&args_obj, "taskId");
    if task_id.trim().is_empty() {
        return Ok(json!({ "ok": false, "error": "taskId required" }));
    }
    let entries = reconstruct_dispatch_entries()?;
    let Some(entry) = entries.get(task_id.trim()) else {
        return Ok(
            json!({ "ok": false, "error": format!("no dispatch entry for taskId={}", task_id.trim()) }),
        );
    };
    if entry.status == "done" || entry.status == "failed" {
        return Ok(json!({ "ok": true, "alreadyDone": true }));
    }
    append_dispatch_event(&json!({
        "type": "reported", "taskId": task_id.trim(), "timestamp": now_ms(), "role": entry.worker,
        "status": "done", "summary": "(manually marked done)",
    }))?;
    Ok(json!({ "ok": true }))
}

fn push_activity(feeds: &mut HashMap<String, Value>, role: &str, event: Value, since: i64) {
    if role.is_empty() {
        return;
    }
    let ts = value_i64(&event, "ts");
    let feed = feeds.entry(role.to_string()).or_insert_with(|| {
        json!({
            "role": role,
            "lastActivityAt": 0,
            "totalEvents": 0,
            "events": [],
        })
    });
    if let Some(obj) = feed.as_object_mut() {
        let total = obj.get("totalEvents").and_then(Value::as_i64).unwrap_or(0) + 1;
        obj.insert("totalEvents".to_string(), json!(total));
        let last = obj
            .get("lastActivityAt")
            .and_then(Value::as_i64)
            .unwrap_or(0)
            .max(ts);
        obj.insert("lastActivityAt".to_string(), json!(last));
        if ts >= since {
            if let Some(events) = obj.get_mut("events").and_then(Value::as_array_mut) {
                events.push(event);
            }
        }
    }
}

fn task_card(entry: &DispatchEntry) -> Value {
    json!({
        "taskId": entry.task_id,
        "dispatcher": entry.dispatcher,
        "worker": entry.worker,
        "summary": entry.summary,
        "dispatchedAt": entry.dispatched_at,
        "updatedAt": entry.updated_at,
        "status": entry.status,
        "attempt": entry.attempt,
        "replied": entry.replied,
        "injected": entry.injected,
        "artifacts": if entry.artifacts.is_empty() { Value::Null } else { Value::Array(entry.artifacts.clone()) },
        "error": if entry.error.is_empty() { Value::Null } else { json!(entry.error) },
        "events": entry.events,
    })
}

fn reconstruct_dispatch_entries() -> Result<HashMap<String, DispatchEntry>, String> {
    let mut entries: HashMap<String, DispatchEntry> = HashMap::new();
    for event in read_dispatch_events()? {
        // Two on-disk shapes coexist:
        //   1. dispatch_persist::PersistEvent (serde tag) — capitalized type,
        //      fields `task_id` / `dispatcher_role` / `worker_role` /
        //      `task_summary` (all snake_case via serde field rename).
        //   2. tasks_mark_done IPC writes raw `{"type":"reported", "taskId":...,
        //      "role":..., "status":"done", "summary":...}` (camelCase id,
        //      flat role/summary).
        // Normalize type + fields before matching so both shapes resolve.
        let raw_type = event.get("type").and_then(Value::as_str).unwrap_or("");
        let event_type = raw_type.to_ascii_lowercase();
        let task_id = event
            .get("task_id")
            .and_then(Value::as_str)
            .or_else(|| event.get("taskId").and_then(Value::as_str))
            .unwrap_or("")
            .to_string();
        if task_id.is_empty() {
            continue;
        }
        // Field readers that accept both shapes (snake_role vs flat).
        let field_str = |key_a: &str, key_b: &str| -> String {
            event
                .get(key_a)
                .and_then(Value::as_str)
                .or_else(|| event.get(key_b).and_then(Value::as_str))
                .unwrap_or("")
                .to_string()
        };
        let field_i64 = |key: &str| -> i64 {
            event.get(key).and_then(Value::as_i64).unwrap_or(0)
        };
        match event_type.as_str() {
            "dispatched" => {
                let dispatched_at = field_i64("dispatched_at").max(field_i64("timestamp"));
                let summary = field_str("task_summary", "summary");
                let dispatcher = field_str("dispatcher_role", "dispatcher");
                let worker = field_str("worker_role", "worker");
                entries.insert(
                    task_id.clone(),
                    DispatchEntry {
                        task_id,
                        dispatcher,
                        worker,
                        summary: summary.clone(),
                        dispatched_at,
                        updated_at: dispatched_at,
                        attempt: field_i64("attempt").max(1),
                        replied: false,
                        injected: false,
                        status: "active".to_string(),
                        artifacts: Vec::new(),
                        error: String::new(),
                        events: vec![
                            json!({ "type": "dispatched", "ts": dispatched_at, "text": summary }),
                        ],
                    },
                );
            }
            "progress" => {
                if let Some(entry) = entries.get_mut(&task_id) {
                    let timestamp = field_i64("timestamp");
                    entry.updated_at = entry.updated_at.max(timestamp);
                    entry.events.push(json!({ "type": "progress", "ts": timestamp, "status": event.get("text").and_then(Value::as_str).unwrap_or("") }));
                }
            }
            "reported" => {
                if let Some(entry) = entries.get_mut(&task_id) {
                    let timestamp = field_i64("timestamp");
                    let status = event
                        .get("status")
                        .and_then(Value::as_str)
                        .unwrap_or("done");
                    entry.status = if status == "failed" {
                        "failed".to_string()
                    } else {
                        "done".to_string()
                    };
                    entry.injected = true;
                    entry.updated_at = entry.updated_at.max(timestamp);
                    entry.artifacts = event
                        .get("artifacts")
                        .and_then(Value::as_array)
                        .cloned()
                        .unwrap_or_default();
                    entry.error = event
                        .get("error")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string();
                    entry.events.push(json!({
                        "type": "reported", "ts": timestamp, "reportStatus": status,
                        "summary": event.get("summary").cloned().unwrap_or(Value::Null),
                        "artifacts": event.get("artifacts").cloned().unwrap_or(Value::Null),
                        "error": event.get("error").cloned().unwrap_or(Value::Null),
                    }));
                }
            }
            "replied" => {
                if let Some(entry) = entries.get_mut(&task_id) {
                    entry.replied = true;
                }
            }
            _ => {}
        }
    }
    let stale_cutoff = now_ms() - 30 * 60 * 1000;
    for entry in entries.values_mut() {
        if entry.status == "active" && entry.updated_at < stale_cutoff {
            entry.status = "stale".to_string();
        }
        entry
            .events
            .sort_by(|a, b| value_i64(a, "ts").cmp(&value_i64(b, "ts")));
    }
    Ok(entries)
}

fn read_dispatch_events() -> Result<Vec<Value>, String> {
    let dir = crew_deck_dir()?;
    let jsonl = dir.join("dispatches.jsonl");
    let legacy = dir.join("dispatch-log.json");
    let mut events = Vec::new();
    if jsonl.exists() {
        let raw = fs::read_to_string(&jsonl).map_err(|e| e.to_string())?;
        for line in raw.lines().filter(|line| !line.trim().is_empty()) {
            if let Ok(event) = serde_json::from_str::<Value>(line) {
                events.push(event);
            }
        }
    }
    if legacy.exists() {
        let value = read_json_file(&legacy)?;
        if let Some(items) = value.as_array() {
            events.extend(items.iter().cloned());
        } else if let Some(items) = value.get("events").and_then(Value::as_array) {
            events.extend(items.iter().cloned());
        }
    }
    Ok(events)
}

fn append_dispatch_event(event: &Value) -> Result<(), String> {
    let path = crew_deck_dir()?.join("dispatches.jsonl");
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let line = serde_json::to_string(event).map_err(|e| e.to_string())?;
    fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .and_then(|mut file| std::io::Write::write_all(&mut file, format!("{}\n", line).as_bytes()))
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn digest_generate(args: Value) -> Result<Value, String> {
    let args_obj = args.as_object().cloned().unwrap_or_default();
    let date = match args_obj
        .get("date")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        Some(value) => value.to_string(),
        None => today_utc(),
    };
    let day_start = parse_ymd_epoch_ms(&date).ok_or_else(|| "invalid date".to_string())?;
    let day_end = day_start + DAY_MS;
    let messages = read_message_log(day_start, day_end);
    let mut per_role: HashMap<String, Value> = HashMap::new();
    let mut flow: HashMap<String, Value> = HashMap::new();
    let mut urgent = Vec::new();
    let mut prs: HashMap<String, i64> = HashMap::new();
    for message in &messages {
        let from = message
            .get("from")
            .and_then(Value::as_str)
            .unwrap_or("(unknown)");
        let to = message
            .get("to")
            .and_then(Value::as_str)
            .unwrap_or("(unknown)");
        let ts = message
            .get("timestamp")
            .and_then(Value::as_i64)
            .unwrap_or(0);
        touch_digest_role(&mut per_role, from, "msgsSent", ts);
        if !to.starts_with("tag:") && to != "*" {
            touch_digest_role(&mut per_role, to, "msgsReceived", ts);
        }
        let flow_key = format!("{}→{}", from, to);
        let flow_entry = flow
            .entry(flow_key)
            .or_insert_with(|| json!({ "from": from, "to": to, "count": 0 }));
        if let Some(obj) = flow_entry.as_object_mut() {
            let count = obj.get("count").and_then(Value::as_i64).unwrap_or(0) + 1;
            obj.insert("count".to_string(), json!(count));
        }
        if message.get("priority").and_then(Value::as_str) == Some("urgent") {
            urgent.push(json!({ "from": from, "to": to, "content": truncate_string(message.get("content").and_then(Value::as_str).unwrap_or(""), 180), "ts": ts }));
        }
        collect_keywords(
            message.get("content").and_then(Value::as_str).unwrap_or(""),
            &mut prs,
        );
    }
    let mut per_role_values: Vec<Value> = per_role.into_values().collect();
    per_role_values.sort_by(|a, b| {
        let a_total = value_i64(a, "msgsSent") + value_i64(a, "msgsReceived");
        let b_total = value_i64(b, "msgsSent") + value_i64(b, "msgsReceived");
        b_total.cmp(&a_total)
    });
    let first_ts = per_role_values
        .iter()
        .filter_map(|v| v.get("firstActivityMs").and_then(Value::as_i64))
        .min();
    let last_ts = per_role_values
        .iter()
        .filter_map(|v| v.get("lastActivityMs").and_then(Value::as_i64))
        .max();
    let active_roles: Vec<Value> = per_role_values
        .iter()
        .filter_map(|v| v.get("role").cloned())
        .collect();
    let mut flow_values: Vec<Value> = flow.into_values().collect();
    flow_values.sort_by(|a, b| value_i64(b, "count").cmp(&value_i64(a, "count")));
    urgent.sort_by(|a, b| value_i64(a, "ts").cmp(&value_i64(b, "ts")));
    Ok(json!({
        "date": date,
        "dayStart": day_start,
        "dayEnd": day_end,
        "overview": {
            "totalMessages": messages.len(),
            "activeRoles": active_roles,
            "urgentCount": urgent.len(),
            "spanMinutes": match (first_ts, last_ts) { (Some(first), Some(last)) => (last - first) / 60_000, _ => 0 },
            "firstActivityMs": first_ts,
            "lastActivityMs": last_ts,
        },
        "perRole": per_role_values,
        "flow": flow_values,
        "urgent": urgent,
        "keywords": { "prs": keyword_values(prs) },
        "memories": scan_memories_for_date(&date),
    }))
}

fn touch_digest_role(per_role: &mut HashMap<String, Value>, role: &str, field: &str, ts: i64) {
    let entry = per_role.entry(role.to_string()).or_insert_with(|| json!({
        "role": role, "msgsSent": 0, "msgsReceived": 0, "firstActivityMs": Value::Null, "lastActivityMs": Value::Null,
    }));
    if let Some(obj) = entry.as_object_mut() {
        let count = obj.get(field).and_then(Value::as_i64).unwrap_or(0) + 1;
        obj.insert(field.to_string(), json!(count));
        let first = obj
            .get("firstActivityMs")
            .and_then(Value::as_i64)
            .map_or(ts, |value| value.min(ts));
        let last = obj
            .get("lastActivityMs")
            .and_then(Value::as_i64)
            .map_or(ts, |value| value.max(ts));
        obj.insert("firstActivityMs".to_string(), json!(first));
        obj.insert("lastActivityMs".to_string(), json!(last));
    }
}

fn read_message_log(day_start: i64, day_end: i64) -> Vec<Value> {
    // Daily shards live at ~/.koolo-deck/messages/<YYYY-MM-DD>.jsonl, written
    // by ws_hub/handlers/messaging.rs::append_message_log. The old Electron
    // monolith /tmp/crew-deck/messages.jsonl is no longer written — reading
    // it returns an empty vec and Digest silently shows nothing. Walk the
    // days inside [day_start, day_end) and read each shard if present.
    let Some(home) = dirs::home_dir() else { return Vec::new() };
    let dir = home.join(".koolo-deck/messages");
    let mut out = Vec::new();
    let mut t = day_start;
    while t < day_end {
        let day_count = (t / 86_400_000) as i64;
        let key = day_key_from_unix_days(day_count);
        let path = dir.join(format!("{key}.jsonl"));
        if let Ok(raw) = fs::read_to_string(&path) {
            for line in raw.lines().filter(|line| !line.trim().is_empty()) {
                if let Ok(message) = serde_json::from_str::<Value>(line) {
                    let ts = message
                        .get("timestamp")
                        .and_then(Value::as_i64)
                        .unwrap_or(0);
                    if ts >= day_start && ts < day_end {
                        out.push(message);
                    }
                }
            }
        }
        t += DAY_MS;
    }
    out
}

fn day_key_from_unix_days(days: i64) -> String {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = mp + if mp < 10 { 3 } else { -9 };
    let year = y + if m <= 2 { 1 } else { 0 };
    format!("{year:04}-{m:02}-{d:02}")
}

fn collect_keywords(text: &str, prs: &mut HashMap<String, i64>) {
    for token in text.split(|ch: char| ch.is_whitespace() || ",;()[]{}<>".contains(ch)) {
        let clean = token.trim_matches(|ch: char| ch == '#' || ch == ':' || ch == '.' || ch == '!');
        if let Some(number) = clean
            .strip_prefix("PR#")
            .or_else(|| clean.strip_prefix("pr#"))
        {
            if number.chars().all(|ch| ch.is_ascii_digit()) && (3..=6).contains(&number.len()) {
                *prs.entry(format!("PR#{}", number)).or_insert(0) += 1;
            }
        } else if let Some(number) = clean.strip_prefix('#') {
            if number.chars().all(|ch| ch.is_ascii_digit()) && (3..=6).contains(&number.len()) {
                *prs.entry(format!("PR#{}", number)).or_insert(0) += 1;
            }
        }
    }
}

fn keyword_values(map: HashMap<String, i64>) -> Vec<Value> {
    let mut values: Vec<Value> = map
        .into_iter()
        .map(|(key, count)| json!({ "key": key, "count": count }))
        .collect();
    values.sort_by(|a, b| value_i64(b, "count").cmp(&value_i64(a, "count")));
    values
}

fn scan_memories_for_date(date: &str) -> Vec<Value> {
    let mut files = Vec::new();
    if let Ok(home) = home_dir() {
        collect_md_files(&home.join(".claude/crew/shared"), &mut files);
        collect_md_files(&home.join(".claude/crew/roles"), &mut files);
    }
    if let Ok(cwd) = std::env::current_dir() {
        let agents = cwd.join("AGENTS.md");
        if agents.exists() {
            files.push(agents);
        }
        collect_md_files(&cwd.join(".claude/memory"), &mut files);
    }
    let mut out = Vec::new();
    for file in files {
        if let Ok(raw) = fs::read_to_string(&file) {
            for line in raw.lines() {
                if let Some(rest) = line.strip_prefix("- ") {
                    if rest.starts_with(date) {
                        let time = rest.get(11..16).unwrap_or("");
                        let summary = rest.get(17..).unwrap_or("").trim();
                        out.push(json!({ "file": display_path(&file), "date": date, "time": time, "category": "", "summary": truncate_string(summary, 200) }));
                    }
                }
            }
        }
    }
    out.sort_by(|a, b| {
        a.get("time")
            .and_then(Value::as_str)
            .unwrap_or("")
            .cmp(b.get("time").and_then(Value::as_str).unwrap_or(""))
    });
    out
}

fn collect_md_files(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.filter_map(Result::ok) {
        let path = entry.path();
        if path.extension().and_then(|s| s.to_str()) == Some("md") {
            out.push(path);
        }
    }
}

#[tauri::command]
pub async fn token_stats(args: Value) -> Result<Value, String> {
    // Reading the transcript corpus is hundreds of MB of JSONL on a busy
    // machine. A *sync* Tauri command runs on the main thread, which blocks the
    // event loop for the whole scan: the window stops repainting and no click is
    // delivered — including this page's own Close. Opening it was a dead end
    // until the scan finished. Do the work on a blocking thread instead.
    tauri::async_runtime::spawn_blocking(move || token_stats_blocking(args))
        .await
        .map_err(|e| format!("token_stats: {e}"))?
}

fn token_stats_blocking(args: Value) -> Result<Value, String> {
    let args_obj = args.as_object().cloned().unwrap_or_default();
    let since = string_field(&args_obj, "since");
    let since_label = if since.is_empty() {
        "today".to_string()
    } else {
        since
    };
    let since_ms = since_window_ms(&since_label);
    let rows = read_token_rows(since_ms)?;
    let totals = sum_token_rows(&rows);
    Ok(json!({
        "since": since_label,
        "sinceMs": since_ms,
        "generatedAt": now_ms(),
        "rows": rows,
        "totals": totals,
        "modelDistribution": [],
    }))
}

#[tauri::command]
pub async fn token_daily_stats(args: Value) -> Result<Value, String> {
    // Same reason as token_stats: seconds of file scanning, and a sync command
    // would hold the main thread (and the UI) for all of it.
    tauri::async_runtime::spawn_blocking(move || token_daily_stats_blocking(args))
        .await
        .map_err(|e| format!("token_daily_stats: {e}"))?
}

fn token_daily_stats_blocking(args: Value) -> Result<Value, String> {
    let args_obj = args.as_object().cloned().unwrap_or_default();
    let days = args_obj
        .get("days")
        .and_then(Value::as_i64)
        .unwrap_or(30)
        .max(1);
    let generated_at = now_ms();
    let since_ms = generated_at - days * DAY_MS;
    let claude = read_claude_daily_stats(since_ms)?;
    let opencode_daily_rows = read_token_daily_rows(since_ms)?;
    let opencode_model_daily = read_token_model_daily_rows(since_ms)?;

    let mut merged_daily = claude.daily;
    let mut opencode_daily = HashMap::new();
    for row in opencode_daily_rows {
        let date = row
            .get("date")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if date.is_empty() {
            continue;
        }
        let tokens = value_i64(&row, "totalTokens");
        let messages = value_i64(&row, "messageCount");
        let day = merged_daily.entry(date.clone()).or_default();
        day.tokens += tokens;
        day.messages += messages;
        *opencode_daily.entry(date).or_insert(0) += tokens;
    }

    let mut daily = merged_daily
        .into_iter()
        .map(|(date, stats)| {
            json!({
                "date": date,
                "totalTokens": stats.tokens,
                "estimatedCostUsd": 0.0,
                "messageCount": stats.messages,
            })
        })
        .collect::<Vec<_>>();
    daily.sort_by(|a, b| value_str(a, "date").cmp(value_str(b, "date")));

    let mut model_daily = Vec::new();
    for (model, days) in claude.model_daily {
        let mut day_rows = days
            .into_iter()
            .map(|(date, messages)| json!({ "date": date, "messages": messages, "tokens": 0 }))
            .collect::<Vec<_>>();
        day_rows.sort_by(|a, b| value_str(a, "date").cmp(value_str(b, "date")));
        model_daily.push(json!({ "model": model, "source": "claude", "days": day_rows }));
    }
    for (model, days) in opencode_model_daily {
        let mut day_rows = days
            .into_iter()
            .map(|(date, tokens)| json!({ "date": date, "messages": 0, "tokens": tokens }))
            .collect::<Vec<_>>();
        day_rows.sort_by(|a, b| value_str(a, "date").cmp(value_str(b, "date")));
        model_daily.push(json!({ "model": model, "source": "opencode", "days": day_rows }));
    }
    model_daily.sort_by(|a, b| {
        value_str(a, "source")
            .cmp(value_str(b, "source"))
            .then_with(|| value_str(a, "model").cmp(value_str(b, "model")))
    });

    let mut opencode_daily_rows = opencode_daily
        .into_iter()
        .map(|(date, tokens)| json!({ "date": date, "tokens": tokens }))
        .collect::<Vec<_>>();
    opencode_daily_rows.sort_by(|a, b| value_str(a, "date").cmp(value_str(b, "date")));

    Ok(json!({
        "days": days,
        "sinceMs": since_ms,
        "generatedAt": generated_at,
        "daily": daily,
        "byFolder": [],
        "modelDaily": model_daily,
        "opencodeDaily": opencode_daily_rows,
    }))
}

fn read_token_rows(since_ms: i64) -> Result<Vec<Value>, String> {
    let mut rows = Vec::new();
    rows.extend(read_claude_token_rows(since_ms)?);
    let db = token_db_path()?;
    if db.exists() {
        let tables = sqlite_query(&db, "SELECT name FROM sqlite_master WHERE type='table';")?;
        if tables.lines().any(|line| line == "session") {
            rows.extend(read_opencode_session_rows(&db, since_ms)?);
        } else if tables
            .lines()
            .any(|line| line == "token_stats" || line == "token_usage")
        {
            let table = if tables.lines().any(|line| line == "token_stats") {
                "token_stats"
            } else {
                "token_usage"
            };
            let sql = format!("SELECT folder, SUM(input_tokens), SUM(cache_create_tokens), SUM(cache_read_tokens), SUM(output_tokens), COUNT(*) FROM {} WHERE timestamp >= {} GROUP BY folder ORDER BY SUM(input_tokens + cache_create_tokens + cache_read_tokens + output_tokens) DESC;", table, since_ms);
            let raw = sqlite_query(&db, &sql)?;
            rows.extend(raw.lines().filter_map(parse_token_usage_row));
        }
    }
    Ok(rows)
}

fn read_claude_token_rows(since_ms: i64) -> Result<Vec<Value>, String> {
    let projects_dir = home_dir()?.join(".claude/projects");
    let Ok(projects) = fs::read_dir(projects_dir) else {
        return Ok(Vec::new());
    };
    let mut acc: HashMap<String, [i64; 5]> = HashMap::new();
    for project in projects.filter_map(Result::ok) {
        let folder_path = project.path();
        if !folder_path.is_dir() { continue }
        let Ok(files) = fs::read_dir(&folder_path) else { continue };
        for file in files.filter_map(Result::ok) {
            let path = file.path();
            if path.extension().and_then(|ext| ext.to_str()) != Some("jsonl") { continue }
            if since_ms > 0 && file_mtime_ms(&path).is_none_or(|mtime| mtime < since_ms) { continue }
            for entry in read_claude_jsonl_cached(&path) {
                let ts = entry.get("ts_ms").and_then(Value::as_i64).unwrap_or(0);
                if since_ms > 0 && ts < since_ms { continue }
                let cwd = entry.get("cwd").and_then(Value::as_str).unwrap_or("(unknown)").to_string();
                let slot = acc.entry(cwd).or_insert([0, 0, 0, 0, 0]);
                slot[0] += entry.get("input").and_then(Value::as_i64).unwrap_or(0);
                slot[1] += entry.get("cache_create").and_then(Value::as_i64).unwrap_or(0);
                slot[2] += entry.get("cache_read").and_then(Value::as_i64).unwrap_or(0);
                slot[3] += entry.get("output").and_then(Value::as_i64).unwrap_or(0);
                slot[4] += 1;
            }
        }
    }
    let mut rows: Vec<Value> = acc
        .into_iter()
        .map(|(cwd, v)| {
            let total = v[0] + v[1] + v[2] + v[3];
            json!({
                "folder": cwd, "slug": "", "source": "claude",
                "inputTokens": v[0], "cacheCreateTokens": v[1], "cacheReadTokens": v[2],
                "outputTokens": v[3], "totalTokens": total,
                "cacheHitRate": if v[0] + v[1] + v[2] > 0 { v[2] as f64 / (v[0] + v[1] + v[2]) as f64 } else { 0.0 },
                "estimatedCostUsd": 0.0, "messageCount": v[4],
            })
        })
        .collect();
    rows.sort_by(|a, b| {
        b.get("totalTokens").and_then(Value::as_i64).unwrap_or(0)
            .cmp(&a.get("totalTokens").and_then(Value::as_i64).unwrap_or(0))
    });
    Ok(rows)
}

fn read_opencode_session_rows(db: &Path, since_ms: i64) -> Result<Vec<Value>, String> {
    // opencode's session.time_updated is set at creation only — resuming a
    // session via `-s <id>` does NOT bump it. Filtering on time_updated
    // hides every resumed session, so "week"/"month" ranges only showed
    // sessions created in that window, not sessions actually used. Use
    // MAX(part.time_created) as the real activity timestamp.
    let filter = if since_ms > 0 {
        format!("WHERE (SELECT MAX(p.time_created) FROM part p WHERE p.session_id = s.id) >= {}", since_ms)
    } else {
        String::new()
    };
    let sql = format!("SELECT directory, SUM(tokens_input), SUM(tokens_cache_read), SUM(tokens_cache_write), SUM(tokens_output), SUM(tokens_reasoning), COUNT(*) FROM session s {} GROUP BY directory ORDER BY SUM(tokens_input + tokens_cache_read + tokens_cache_write + tokens_output + tokens_reasoning) DESC;", filter);
    let raw = sqlite_query(db, &sql)?;
    Ok(raw.lines().filter_map(parse_opencode_row).collect())
}

fn parse_opencode_row(line: &str) -> Option<Value> {
    let parts: Vec<&str> = line.split('|').collect();
    if parts.len() < 7 {
        return None;
    }
    let input = parse_i64(parts[1]);
    let cache_read = parse_i64(parts[2]);
    let cache_write = parse_i64(parts[3]);
    let output = parse_i64(parts[4]);
    let reasoning = parse_i64(parts[5]);
    let total = input + cache_read + cache_write + output + reasoning;
    if total == 0 {
        return None;
    }
    Some(json!({
        "folder": if parts[0].is_empty() { "(unknown)" } else { parts[0] },
        "slug": "",
        "source": "opencode",
        "inputTokens": input,
        "cacheCreateTokens": cache_write,
        "cacheReadTokens": cache_read,
        "outputTokens": output + reasoning,
        "totalTokens": total,
        "cacheHitRate": if input + cache_read > 0 { cache_read as f64 / (input + cache_read) as f64 } else { 0.0 },
        "estimatedCostUsd": 0.0,
        "messageCount": parse_i64(parts[6]),
    }))
}

fn parse_token_usage_row(line: &str) -> Option<Value> {
    let parts: Vec<&str> = line.split('|').collect();
    if parts.len() < 6 {
        return None;
    }
    let input = parse_i64(parts[1]);
    let cache_create = parse_i64(parts[2]);
    let cache_read = parse_i64(parts[3]);
    let output = parse_i64(parts[4]);
    let total = input + cache_create + cache_read + output;
    Some(json!({
        "folder": parts[0], "slug": "", "source": "crew-deck",
        "inputTokens": input, "cacheCreateTokens": cache_create, "cacheReadTokens": cache_read,
        "outputTokens": output, "totalTokens": total,
        "cacheHitRate": if input + cache_create + cache_read > 0 { cache_read as f64 / (input + cache_create + cache_read) as f64 } else { 0.0 },
        "estimatedCostUsd": 0.0, "messageCount": parse_i64(parts[5]),
    }))
}

// SQL result cache for opencode. Avoids running the same correlated
// subquery twice per page load (tokenStats + tokenDailyStats both call
// this). Keyed by (sql, db_mtime).
static OPENCODE_SQL_CACHE: OnceLock<Mutex<HashMap<(String, i64), (i64, Vec<Vec<String>>)>>> =
    OnceLock::new();

fn opencode_sql_cache() -> &'static Mutex<HashMap<(String, i64), (i64, Vec<Vec<String>>)>> {
    OPENCODE_SQL_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn sqlite_query_cached(db: &Path, sql: &str) -> Result<Vec<Vec<String>>, String> {
    let mtime = fs::metadata(db).map(|m| m.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as i64).unwrap_or(0)).unwrap_or(0);
    let key = (sql.to_string(), mtime);
    {
        let cache = opencode_sql_cache().lock().unwrap();
        if let Some((_, rows)) = cache.get(&key) {
            return Ok(rows.clone());
        }
    }
    let raw = sqlite_query(db, sql)?;
    let rows: Vec<Vec<String>> = raw.lines().map(|line| line.split('|').map(String::from).collect()).collect();
    let mut cache = opencode_sql_cache().lock().unwrap();
    cache.insert(key, (mtime, rows.clone()));
    Ok(rows)
}

fn read_opencode_daily_aggregate(since_ms: i64) -> Result<Vec<(String, String, i64, i64)>, String> {
    let db = token_db_path()?;
    if !db.exists() { return Ok(Vec::new()); }
    let tables_check = sqlite_query_cached(&db, "SELECT name FROM sqlite_master WHERE type='table';")?;
    if !tables_check.iter().any(|r| r.first().map(|s| s.as_str()) == Some("session")) {
        return Ok(Vec::new());
    }
    let sql = format!("SELECT date((SELECT MAX(p.time_created) FROM part p WHERE p.session_id = s.id)/1000, 'unixepoch'), model, SUM(tokens_input + tokens_cache_read + tokens_cache_write + tokens_output + tokens_reasoning), COUNT(*) FROM session s WHERE (SELECT MAX(p.time_created) FROM part p WHERE p.session_id = s.id) >= {} GROUP BY 1, 2 ORDER BY 1;", since_ms);
    let rows = sqlite_query_cached(&db, &sql)?;
    let mut out = Vec::new();
    for r in rows {
        if r.len() < 4 { continue; }
        let date = r[0].clone();
        let model = parse_model(&r[1]);
        let tokens = parse_i64(&r[2]);
        let msgs = parse_i64(&r[3]);
        out.push((date, model, tokens, msgs));
    }
    Ok(out)
}

fn read_token_daily_rows(since_ms: i64) -> Result<Vec<Value>, String> {
    let mut rows = read_opencode_daily_aggregate(since_ms)?;
    rows.sort_by(|a, b| a.0.cmp(&b.0));
    let mut by_date: HashMap<String, (i64, i64)> = HashMap::new();
    for (date, _model, tokens, msgs) in rows {
        let slot = by_date.entry(date).or_insert((0, 0));
        slot.0 += tokens;
        slot.1 += msgs;
    }
    Ok(by_date.into_iter().map(|(date, (tokens, msgs))| json!({ "date": date, "totalTokens": tokens, "estimatedCostUsd": 0.0, "messageCount": msgs })).collect())
}

#[derive(Default)]
struct DailyUsageStats {
    tokens: i64,
    messages: i64,
}

#[derive(Default)]
struct ClaudeDailyStats {
    daily: HashMap<String, DailyUsageStats>,
    model_daily: HashMap<String, HashMap<String, i64>>,
}

fn read_claude_daily_stats(since_ms: i64) -> Result<ClaudeDailyStats, String> {
    let projects_dir = home_dir()?.join(".claude/projects");
    let Ok(projects) = fs::read_dir(projects_dir) else {
        return Ok(ClaudeDailyStats::default());
    };

    let mut stats = ClaudeDailyStats::default();
    for project in projects.filter_map(Result::ok) {
        let folder_path = project.path();
        if !folder_path.is_dir() { continue }
        let Ok(files) = fs::read_dir(folder_path) else { continue };
        for file in files.filter_map(Result::ok) {
            let path = file.path();
            if path.extension().and_then(|ext| ext.to_str()) != Some("jsonl") { continue }
            if since_ms > 0 && file_mtime_ms(&path).is_none_or(|mtime| mtime < since_ms) { continue }
            for entry in read_claude_jsonl_cached(&path) {
                let ts = entry.get("ts_ms").and_then(Value::as_i64).unwrap_or(0);
                if since_ms > 0 && ts < since_ms { continue }
                let days = ts / DAY_MS;
                let (year, month, day) = civil_from_days(days);
                let date_str = format!("{:04}-{:02}-{:02}", year, month, day);
                let model = entry.get("model").and_then(Value::as_str).unwrap_or("(unknown)").to_string();
                let tokens = entry.get("input").and_then(Value::as_i64).unwrap_or(0)
                    + entry.get("cache_create").and_then(Value::as_i64).unwrap_or(0)
                    + entry.get("cache_read").and_then(Value::as_i64).unwrap_or(0)
                    + entry.get("output").and_then(Value::as_i64).unwrap_or(0);
                let day = stats.daily.entry(date_str.clone()).or_default();
                day.tokens += tokens;
                day.messages += 1;
                *stats.model_daily.entry(model).or_default().entry(date_str).or_insert(0) += 1;
            }
        }
    }

    Ok(stats)
}

fn token_count(value: &Value, key: &str) -> i64 {
    value
        .get(key)
        .and_then(|token| {
            token
                .as_i64()
                .or_else(|| token.as_u64().and_then(|v| i64::try_from(v).ok()))
        })
        .unwrap_or(0)
}

fn file_mtime_ms(path: &Path) -> Option<i64> {
    let modified = fs::metadata(path).ok()?.modified().ok()?;
    let duration = modified.duration_since(std::time::UNIX_EPOCH).ok()?;
    i64::try_from(duration.as_millis()).ok()
}

fn iso_timestamp_ms(timestamp: &str) -> Option<i64> {
    let date = timestamp.get(0..10)?;
    let date_ms = parse_ymd_epoch_ms(date)?;
    if timestamp.len() < 19 {
        return Some(date_ms);
    }
    let hour = timestamp.get(11..13)?.parse::<i64>().ok()?;
    let minute = timestamp.get(14..16)?.parse::<i64>().ok()?;
    let second = timestamp.get(17..19)?.parse::<i64>().ok()?;
    if timestamp.get(10..11) != Some("T")
        || timestamp.get(13..14) != Some(":")
        || timestamp.get(16..17) != Some(":")
        || !(0..=23).contains(&hour)
        || !(0..=59).contains(&minute)
        || !(0..=60).contains(&second)
    {
        return None;
    }
    Some(date_ms + hour * 3_600_000 + minute * 60_000 + second * 1_000)
}

fn read_token_model_daily_rows(
    since_ms: i64,
) -> Result<HashMap<String, HashMap<String, i64>>, String> {
    let rows = read_opencode_daily_aggregate(since_ms)?;
    let mut out: HashMap<String, HashMap<String, i64>> = HashMap::new();
    for (date, model, tokens, _msgs) in rows {
        *out.entry(model).or_default().entry(date).or_insert(0) += tokens;
    }
    Ok(out)
}

fn token_db_path() -> Result<PathBuf, String> {
    let crew_db = crew_deck_dir()?.join("token-stats.db");
    // Only use crew_db if it has actual data (>100 bytes + sqlite3 can list tables)
    let crew_ok = crew_db.exists() && crew_db.metadata().map(|m| m.len() > 100).unwrap_or(false);
    if crew_ok {
        Ok(crew_db)
    } else {
        Ok(home_dir()?.join(".local/share/opencode/opencode.db"))
    }
}

fn sqlite_query(db: &Path, sql: &str) -> Result<String, String> {
    let output = Command::new("sqlite3")
        .arg("-bail")
        .arg("-noheader")
        .arg(db)
        .arg(sql)
        .output()
        .map_err(|e| e.to_string())?;
    if !output.status.success() {
        return Err(String::from_utf8_lossy(&output.stderr).trim().to_string());
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

fn sum_token_rows(rows: &[Value]) -> Value {
    let mut input = 0;
    let mut cache_create = 0;
    let mut cache_read = 0;
    let mut output = 0;
    let mut total = 0;
    let mut messages = 0;
    for row in rows {
        input += value_i64(row, "inputTokens");
        cache_create += value_i64(row, "cacheCreateTokens");
        cache_read += value_i64(row, "cacheReadTokens");
        output += value_i64(row, "outputTokens");
        total += value_i64(row, "totalTokens");
        messages += value_i64(row, "messageCount");
    }
    json!({
        "inputTokens": input,
        "cacheCreateTokens": cache_create,
        "cacheReadTokens": cache_read,
        "outputTokens": output,
        "totalTokens": total,
        "estimatedCostUsd": 0.0,
        "messageCount": messages,
        "overallCacheHitRate": if input + cache_create + cache_read > 0 { cache_read as f64 / (input + cache_create + cache_read) as f64 } else { 0.0 },
    })
}

#[tauri::command]
pub fn user_pages_list() -> Result<Value, String> {
    Ok(Value::Array(scan_user_pages()?))
}

#[tauri::command]
pub fn user_pages_run(args: Value, app: AppHandle) -> Result<Value, String> {
    let args_obj = command_payload(&args)
        .as_object()
        .cloned()
        .unwrap_or_default();
    let id = string_field(&args_obj, "id");
    let restart = bool_field(&args_obj, "restart");
    let pages = scan_user_pages()?;
    let Some(page) = pages
        .into_iter()
        .find(|page| page.get("id").and_then(Value::as_str) == Some(id.as_str()))
    else {
        return Ok(json!({ "ok": false, "error": format!("no page {}", id) }));
    };
    let page_type = page.get("type").and_then(Value::as_str).unwrap_or("");
    if page_type != "shell" && page_type != "exec" {
        return Ok(json!({ "ok": false, "error": "only shell/exec pages can be run" }));
    }
    let mut guard = runners().lock().map_err(|e| e.to_string())?;
    if restart {
        if let Some(mut runner) = guard.remove(&id) {
            let _ = runner.child.kill();
        }
    } else if let Some(runner) = guard.get_mut(&id) {
        if runner
            .child
            .try_wait()
            .map_err(|e| e.to_string())?
            .is_none()
        {
            let buffer = runner.buffer.lock().map_err(|e| e.to_string())?.clone();
            return Ok(json!({ "ok": true, "attached": true, "buffer": buffer }));
        }
    }
    let runner = start_user_page_runner(&page, &app)?;
    guard.insert(id, runner);
    Ok(json!({ "ok": true, "attached": false, "buffer": [] }))
}

#[tauri::command]
pub fn user_pages_stop(args: Value) -> Result<Value, String> {
    let args_obj = command_payload(&args)
        .as_object()
        .cloned()
        .unwrap_or_default();
    let id = string_field(&args_obj, "id");
    if let Some(mut runner) = runners().lock().map_err(|e| e.to_string())?.remove(&id) {
        let _ = runner.child.kill();
    }
    Ok(json!({ "ok": true }))
}

#[tauri::command]
pub fn user_pages_delete(args: Value, app: AppHandle) -> Result<Value, String> {
    let args_obj = command_payload(&args)
        .as_object()
        .cloned()
        .unwrap_or_default();
    let id = string_field(&args_obj, "id");
    if id.is_empty() || id.contains("..") || id.contains('/') {
        return Ok(json!({ "ok": false, "error": "invalid id" }));
    }
    let dir = user_pages_root()?.join(&id);
    if !dir.exists() {
        return Ok(json!({ "ok": false, "error": "not found" }));
    }
    if let Some(mut runner) = runners().lock().map_err(|e| e.to_string())?.remove(&id) {
        let _ = runner.child.kill();
    }
    fs::remove_dir_all(dir).map_err(|e| e.to_string())?;
    // Re-scan + emit so the sidebar list refreshes. Without this the
    // renderer's onUserPagesUpdated listener never fires and the deleted
    // item stays visible (looks like the ✗ button did nothing).
    let pages = scan_user_pages().unwrap_or_default();
    let _ = app.emit("user-pages-updated", pages);
    Ok(json!({ "ok": true }))
}

fn user_pages_root() -> Result<PathBuf, String> {
    Ok(home_dir()?.join(".config/crew-deck/user-pages"))
}

fn scan_user_pages() -> Result<Vec<Value>, String> {
    let root = user_pages_root()?;
    let Ok(entries) = fs::read_dir(root) else {
        return Ok(Vec::new());
    };
    let mut pages = Vec::new();
    for entry in entries.filter_map(Result::ok) {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        if let Some(page) = parse_user_page(&path) {
            pages.push(page);
        }
    }
    pages.sort_by(|a, b| {
        a.get("name")
            .and_then(Value::as_str)
            .unwrap_or("")
            .cmp(b.get("name").and_then(Value::as_str).unwrap_or(""))
    });
    Ok(pages)
}

fn parse_user_page(dir: &Path) -> Option<Value> {
    let cfg = read_json_file(&dir.join("config.json")).ok()?;
    let obj = cfg.as_object()?;
    let page_type = string_field(obj, "type");
    if !matches!(page_type.as_str(), "shell" | "exec" | "iframe" | "html") {
        return None;
    }
    let name = string_field(obj, "name");
    if name.trim().is_empty() {
        return None;
    }
    let id = dir.file_name()?.to_str()?.to_string();
    let mut page = Map::new();
    page.insert("id".to_string(), json!(id));
    page.insert("dir".to_string(), json!(dir.display().to_string()));
    page.insert("name".to_string(), json!(name.trim()));
    page.insert("type".to_string(), json!(page_type));
    let icon = string_field(obj, "icon");
    if !icon.trim().is_empty() {
        page.insert("icon".to_string(), json!(icon.trim()));
    }
    if page.get("type").and_then(Value::as_str) == Some("shell")
        || page.get("type").and_then(Value::as_str) == Some("exec")
    {
        let cmd = string_field(obj, "cmd");
        if cmd.trim().is_empty() {
            return None;
        }
        page.insert("cmd".to_string(), json!(cmd));
        let cwd = string_field(obj, "cwd");
        if !cwd.trim().is_empty() {
            page.insert("cwd".to_string(), json!(cwd.trim()));
        }
        if let Some(timeout) = obj
            .get("timeoutMs")
            .and_then(Value::as_i64)
            .filter(|value| *value > 0)
        {
            page.insert("timeoutMs".to_string(), json!(timeout));
        }
    } else if page.get("type").and_then(Value::as_str) == Some("iframe") {
        let url = string_field(obj, "url");
        if url.trim().is_empty() {
            return None;
        }
        page.insert("url".to_string(), json!(url.trim()));
    } else {
        let file = string_field(obj, "file");
        if file.trim().is_empty() {
            return None;
        }
        let expanded = expand_home(file.trim());
        let resolved = if Path::new(&expanded).is_absolute() {
            PathBuf::from(expanded)
        } else {
            dir.join(expanded)
        };
        if !resolved.exists() {
            return None;
        }
        page.insert("file".to_string(), json!(resolved.display().to_string()));
    }
    Some(Value::Object(page))
}

fn start_user_page_runner(page: &Value, app: &AppHandle) -> Result<UserPageRunner, String> {
    let obj = page
        .as_object()
        .ok_or_else(|| "page not an object".to_string())?;
    let id = string_field(obj, "id");
    let cmd = expand_home(&string_field(obj, "cmd"));
    let cwd = expand_home(&match obj.get("cwd").and_then(Value::as_str) {
        Some(value) => value.to_string(),
        None => home_dir()?.display().to_string(),
    });
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".to_string());
    let home = home_dir()?;
    // Build a PATH that always includes the user's login-shell PATH, so
    // the child can find `gh`/`git`/etc. even if .zshrc bails early in a
    // non-tty context. Resolve via `zsh -l -c 'echo $PATH'` once; if that
    // fails or yields nothing, fall back to the parent env PATH.
    let login_path = Command::new(&shell)
        .arg("-l")
        .arg("-c")
        .arg("echo $PATH")
        .output()
        .ok()
        .and_then(|o| String::from_utf8(o.stdout).ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| std::env::var("PATH").unwrap_or_default());
    let mut child = Command::new(&shell)
        .arg("-l")
        .arg("-i")
        .arg("-c")
        .arg(&cmd)
        .env("HOME", home.display().to_string())
        .env("PATH", login_path)
        .current_dir(cwd)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| e.to_string())?;
    let buffer = Arc::new(Mutex::new(Vec::new()));
    if let Some(stdout) = child.stdout.take() {
        spawn_output_reader(id.clone(), Arc::clone(&buffer), stdout, app.clone());
    }
    if let Some(stderr) = child.stderr.take() {
        spawn_output_reader(id, Arc::clone(&buffer), stderr, app.clone());
    }
    Ok(UserPageRunner { child, buffer })
}

fn spawn_output_reader<T: std::io::Read + Send + 'static>(
    id: String,
    buffer: Arc<Mutex<Vec<String>>>,
    stream: T,
    app: AppHandle,
) {
    thread::spawn(move || {
        let reader = BufReader::new(stream);
        for line in reader.lines().map_while(Result::ok) {
            if let Ok(mut guard) = buffer.lock() {
                if guard.len() >= MAX_USER_PAGE_BUFFER_LINES {
                    guard.remove(0);
                }
                guard.push(line.clone());
            } else {
                break;
            }
            let _ = app.emit(
                "user-pages-output",
                json!({
                    "id": id,
                    "chunk": line + "\n",
                    "stream": "stdout",
                }),
            );
        }
        let _ = app.emit("user-pages-exit", json!({ "id": id, "code": null }));
    });
}

fn expand_home(path: &str) -> String {
    if path == "~" {
        return home_dir()
            .map(|p| p.display().to_string())
            .unwrap_or_else(|_| path.to_string());
    }
    if let Some(rest) = path.strip_prefix("~/") {
        if let Ok(home) = home_dir() {
            return home.join(rest).display().to_string();
        }
    }
    path.to_string()
}

fn value_i64(value: &Value, key: &str) -> i64 {
    value.get(key).and_then(Value::as_i64).unwrap_or(0)
}

fn value_str<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or("")
}

fn parse_i64(value: &str) -> i64 {
    value.trim().parse::<i64>().unwrap_or(0)
}

fn parse_model(raw: &str) -> String {
    if let Ok(value) = serde_json::from_str::<Value>(raw) {
        if let Some(text) = value.as_str() {
            return if text.is_empty() {
                "(unknown)".to_string()
            } else {
                text.to_string()
            };
        }
        if let Some(id) = value
            .get("id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            return id.to_string();
        }
        if let Some(provider) = value
            .get("providerID")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            return provider.to_string();
        }
    }
    if raw.is_empty() {
        "(unknown)".to_string()
    } else {
        raw.to_string()
    }
}

fn since_window_ms(since: &str) -> i64 {
    let now = now_ms();
    match since {
        "today" => parse_ymd_epoch_ms(&today_utc()).unwrap_or(now),
        "week" => now - 7 * DAY_MS,
        "month" => now - 30 * DAY_MS,
        "all" => 0,
        _ => parse_ymd_epoch_ms(&today_utc()).unwrap_or(now),
    }
}

fn now_ms() -> i64 {
    let Ok(duration) = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH) else {
        return 0;
    };
    match i64::try_from(duration.as_millis()) {
        Ok(value) => value,
        Err(_) => i64::MAX,
    }
}

fn today_utc() -> String {
    let days = now_ms() / DAY_MS;
    let (year, month, day) = civil_from_days(days);
    format!("{:04}-{:02}-{:02}", year, month, day)
}

fn parse_ymd_epoch_ms(date: &str) -> Option<i64> {
    let mut parts = date.split('-');
    let year = parts.next()?.parse::<i64>().ok()?;
    let month = parts.next()?.parse::<i64>().ok()?;
    let day = parts.next()?.parse::<i64>().ok()?;
    if parts.next().is_some() || !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    Some(days_from_civil(year, month, day) * DAY_MS)
}

fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let adjusted_year = year - if month <= 2 { 1 } else { 0 };
    let era = if adjusted_year >= 0 {
        adjusted_year
    } else {
        adjusted_year - 399
    } / 400;
    let yoe = adjusted_year - era * 400;
    let month_prime = month + if month > 2 { -3 } else { 9 };
    let doy = (153 * month_prime + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = mp + if mp < 10 { 3 } else { -9 };
    (year + if month <= 2 { 1 } else { 0 }, month, day)
}

fn truncate_string(value: &str, max_chars: usize) -> String {
    value.chars().take(max_chars).collect()
}

fn display_path(path: &Path) -> String {
    if let Ok(home) = home_dir() {
        if let Ok(rest) = path.strip_prefix(&home) {
            return format!("~/{}", rest.display());
        }
    }
    path.display().to_string()
}
