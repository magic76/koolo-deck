// allow: SIZE_OK — migration task explicitly requires all spawn-heavy IPC ports in one file.
use serde_json::{json, Map, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

struct ClaudeHook {
    name: &'static str,
    matcher: &'static str,
}

struct CodexHook {
    name: &'static str,
    matcher: &'static str,
}

const CLAUDE_HOOKS: &[ClaudeHook] = &[
    ClaudeHook {
        name: "stop-track.js",
        matcher: "Stop",
    },
    ClaudeHook {
        name: "session-start-persona.js",
        matcher: "SessionStart",
    },
];
const CODEX_HOOKS: &[CodexHook] = &[
    CodexHook {
        name: "stop-track.js",
        matcher: "Stop",
    },
    CodexHook {
        name: "session-start-persona.js",
        matcher: "SessionStart",
    },
];
const CODEX_SCRIPT_NAMES: &[&str] = &[
    "stop-track.js",
    "session-start-persona.js",
    "codex-permission-request.js",
    "crew-notch-codex-hook.py",
];
const STATUSLINE_MARKER: &str = "crew-statusline.cjs";
const OPENCODE_RELATIVE_PLUGIN: &str = "./plugins/crew-context-status.tsx";

fn repo_root() -> Result<PathBuf, String> {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .map(Path::to_path_buf)
        .ok_or_else(|| "cannot resolve repo root".to_string())
}

fn home_dir() -> Result<PathBuf, String> {
    dirs::home_dir().ok_or_else(|| "no $HOME".to_string())
}

fn claude_dir() -> Result<PathBuf, String> {
    Ok(home_dir()?.join(".claude"))
}

fn claude_settings_path() -> Result<PathBuf, String> {
    Ok(claude_dir()?.join("settings.json"))
}

fn claude_hooks_dir() -> Result<PathBuf, String> {
    Ok(claude_dir()?.join("hooks"))
}

fn claude_hooks_bundle_dir() -> Result<PathBuf, String> {
    Ok(repo_root()?.join("app/claude-hooks"))
}

fn codex_dir() -> Result<PathBuf, String> {
    Ok(home_dir()?.join(".codex"))
}

fn statusline_script_path() -> Result<PathBuf, String> {
    let exe_parent = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|p| p.to_path_buf()));
    let mut candidates: Vec<PathBuf> = vec![repo_root()?.join("app/resources/crew-statusline.cjs")];
    if let Some(parent) = &exe_parent {
        candidates.push(parent.join("../Resources/crew-statusline.cjs"));
        candidates.push(parent.join("../Resources/_up_/app/resources/crew-statusline.cjs"));
        candidates.push(parent.join("../Resources/app/resources/crew-statusline.cjs"));
    }
    for c in &candidates {
        if c.exists() {
            return Ok(c.clone());
        }
    }
    Ok(repo_root()?.join("app/resources/crew-statusline.cjs"))
}

fn opencode_config_dir() -> Result<PathBuf, String> {
    Ok(home_dir()?.join(".config/opencode"))
}

fn opencode_installed_plugin_path() -> Result<PathBuf, String> {
    Ok(opencode_config_dir()?.join("plugins/crew-context-status.tsx"))
}

fn opencode_bundled_plugin_path() -> Result<PathBuf, String> {
    Ok(repo_root()?.join("app/resources/opencode-context-status.tsx"))
}

fn read_json_or_empty(path: &Path) -> Value {
    fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}))
}

// Never replace a malformed or unreadable user settings file with an empty object.
fn read_settings_checked(path: &Path) -> Result<Value, String> {
    match fs::read_to_string(path) {
        Ok(raw) => {
            let value: Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
            if !value.is_object() { return Err("settings must be a JSON object".into()); }
            Ok(value)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(json!({})),
        Err(e) => Err(e.to_string()),
    }
}

fn write_settings_if_changed(path: &Path, before: &Value, after: &Value) -> Result<(), String> {
    if before == after { return Ok(()); }
    write_json_pretty(path, after)
}

fn copy_if_changed(source: &Path, target: &Path) -> Result<(), String> {
    let bundled = fs::read(source).map_err(|e| e.to_string())?;
    if fs::read(target).ok().as_deref() != Some(bundled.as_slice()) {
        fs::write(target, bundled).map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn write_json_pretty(path: &Path, value: &Value) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let serialized = serde_json::to_string_pretty(value).map_err(|error| error.to_string())?;
    fs::write(path, serialized).map_err(|error| error.to_string())
}

fn object_mut(value: &mut Value) -> Result<&mut Map<String, Value>, String> {
    if !value.is_object() {
        *value = json!({});
    }
    value
        .as_object_mut()
        .ok_or_else(|| "JSON value is not an object".to_string())
}

fn hook_entry_references_script(entry: &Value, script_names: &[&str]) -> bool {
    entry
        .get("hooks")
        .and_then(Value::as_array)
        .map(|hooks| {
            hooks.iter().any(|hook| {
                hook.get("command")
                    .and_then(Value::as_str)
                    .map(|command| script_names.iter().any(|name| command.contains(name)))
                    .unwrap_or(false)
            })
        })
        .unwrap_or(false)
}

fn remove_json_hook_entries(hooks: &mut Map<String, Value>, matcher: &str, script_names: &[&str]) {
    let Some(Value::Array(entries)) = hooks.get_mut(matcher) else {
        return;
    };
    entries.retain(|entry| !hook_entry_references_script(entry, script_names));
    if entries.is_empty() {
        hooks.remove(matcher);
    }
}

fn plugin_file_spec(path: &Path) -> String {
    format!("file://{}", path.display())
}

fn plugin_list_contains(value: Option<&Value>, file_spec: &str) -> bool {
    value
        .and_then(Value::as_array)
        .map(|plugins| {
            plugins.iter().any(|entry| {
                entry
                    .as_str()
                    .map(|plugin| plugin == file_spec || plugin == OPENCODE_RELATIVE_PLUGIN)
                    .unwrap_or(false)
            })
        })
        .unwrap_or(false)
}

fn parse_hook_event_header(line: &str) -> Option<&str> {
    let trimmed = line.trim();
    let body = trimmed.strip_prefix("[[hooks.")?.strip_suffix("]]")?;
    if body.contains('.') {
        None
    } else {
        Some(body)
    }
}

fn line_starts_hook_subtable(line: &str, event: &str) -> bool {
    line.trim().starts_with(&format!("[[hooks.{event}."))
}

fn is_toml_key_value_or_blank(line: &str) -> bool {
    let trimmed = line.trim();
    trimmed.is_empty()
        || trimmed
            .split_once('=')
            .map(|(key, _)| {
                key.trim()
                    .chars()
                    .all(|ch| ch.is_alphanumeric() || ch == '_')
            })
            .unwrap_or(false)
}

fn normalize_trailing_blank_lines(input: &str) -> String {
    let mut output = input.to_string();
    while output.contains("\n\n\n") {
        output = output.replace("\n\n\n", "\n\n");
    }
    if output.ends_with('\n') {
        output = output.trim_end_matches('\n').to_string();
        output.push('\n');
    }
    output
}

fn strip_crew_hook_blocks(toml: &str, script_names: &[&str]) -> String {
    let lines: Vec<&str> = toml.split('\n').collect();
    let mut result: Vec<&str> = Vec::new();
    let mut index = 0;
    while index < lines.len() {
        let line = lines[index];
        if let Some(event) = parse_hook_event_header(line) {
            let mut block = vec![line];
            index += 1;
            while index < lines.len() {
                let next_line = lines[index];
                if line_starts_hook_subtable(next_line, event)
                    || is_toml_key_value_or_blank(next_line)
                {
                    block.push(next_line);
                    index += 1;
                    continue;
                }
                break;
            }
            let block_text = block.join("\n");
            if !script_names.iter().any(|name| block_text.contains(name)) {
                result.extend(block);
            }
        } else {
            result.push(line);
            index += 1;
        }
    }
    normalize_trailing_blank_lines(&result.join("\n"))
}

fn hook_wired_in_toml(toml: &str, matcher: &str, script_name: &str) -> bool {
    let lines: Vec<&str> = toml.split('\n').collect();
    let mut index = 0;
    while index < lines.len() {
        let line = lines[index];
        if parse_hook_event_header(line) == Some(matcher) {
            let mut block = vec![line];
            index += 1;
            while index < lines.len() {
                let next_line = lines[index];
                if line_starts_hook_subtable(next_line, matcher)
                    || is_toml_key_value_or_blank(next_line)
                {
                    block.push(next_line);
                    index += 1;
                    continue;
                }
                break;
            }
            if block.join("\n").contains(script_name) {
                return true;
            }
        } else {
            index += 1;
        }
    }
    false
}

fn clean_hooks_json(raw_json: &str, script_names: &[&str]) -> Option<String> {
    let mut parsed = match serde_json::from_str::<Value>(raw_json) {
        Ok(value) => value,
        Err(_) => return Some(raw_json.to_string()),
    };
    let Some(root) = parsed.as_object_mut() else {
        return Some(raw_json.to_string());
    };
    let Some(hooks_value) = root.get_mut("hooks") else {
        return Some(raw_json.to_string());
    };
    let Some(hooks) = hooks_value.as_object_mut() else {
        return Some(raw_json.to_string());
    };

    let crew_events = ["Stop", "SessionStart", "PermissionRequest"];
    let mut any_hooks_left = false;
    for event in crew_events {
        if let Some(Value::Array(entries)) = hooks.get_mut(event) {
            entries.retain(|entry| !hook_entry_references_script(entry, script_names));
            if entries.is_empty() {
                hooks.remove(event);
            } else {
                any_hooks_left = true;
            }
        }
    }
    if hooks
        .iter()
        .any(|(key, value)| !crew_events.contains(&key.as_str()) && value.is_array())
    {
        any_hooks_left = true;
    }
    if !any_hooks_left {
        root.remove("hooks");
    }
    if root.is_empty() {
        None
    } else {
        serde_json::to_string_pretty(&parsed).ok()
    }
}

fn output_text(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).trim().to_string()
}

#[tauri::command]
pub(crate) fn claude_hooks_status() -> Result<Value, String> {
    let hooks_dir = claude_hooks_dir()?;
    let bundle_dir = claude_hooks_bundle_dir()?;
    let settings = read_json_or_empty(&claude_settings_path()?);
    let hooks = CLAUDE_HOOKS
        .iter()
        .map(|hook| {
            let entries = settings
                .get("hooks")
                .and_then(|value| value.get(hook.matcher))
                .and_then(Value::as_array);
            let wired = entries
                .map(|items| {
                    items
                        .iter()
                        .any(|entry| hook_entry_references_script(entry, &[hook.name]))
                })
                .unwrap_or(false);
            json!({
                "name": hook.name,
                "matcher": hook.matcher,
                "scriptCopied": hooks_dir.join(hook.name).exists(),
                "wiredInSettings": wired,
                "bundledScriptExists": bundle_dir.join(hook.name).exists(),
            })
        })
        .collect::<Vec<Value>>();
    let all_installed = hooks.iter().all(|status| {
        status
            .get("scriptCopied")
            .and_then(Value::as_bool)
            .unwrap_or(false)
            && status
                .get("wiredInSettings")
                .and_then(Value::as_bool)
                .unwrap_or(false)
    });
    Ok(json!({ "allInstalled": all_installed, "hooks": hooks }))
}

fn install_claude_hooks_at(settings_path: &Path, hooks_dir: &Path, bundle_dir: &Path, backup_path: &Path) -> Result<(), String> {
    let before = read_settings_checked(settings_path)?;
    let mut settings = before.clone();
    let root = settings.as_object_mut().ok_or("settings must be an object")?;
    let hooks_value = root.entry("hooks".to_string()).or_insert_with(|| json!({}));
    let hooks = hooks_value.as_object_mut().ok_or("hooks must be an object")?;
    for hook in CLAUDE_HOOKS {
        let list = hooks.entry(hook.matcher.to_string()).or_insert_with(|| json!([]))
            .as_array_mut().ok_or("hook matcher must be an array")?;
        let command = format!("node \"{}\"", hooks_dir.join(hook.name).display());
        // Keep all other hook groups and commands intact. Only update our own
        // canonical command, identified by the full managed file path.
        if !list.iter().any(|entry| hook_entry_references_script(entry, &[&command])) {
            list.push(json!({"hooks": [{"type": "command", "command": command, "timeout": 5}]}));
        }
    }
    // Validate every source before touching the installed copies or settings.
    for hook in CLAUDE_HOOKS {
        if !bundle_dir.join(hook.name).is_file() {
            return Err(format!("bundled hook missing: {}", hook.name));
        }
    }
    fs::create_dir_all(hooks_dir).map_err(|e| e.to_string())?;
    for hook in CLAUDE_HOOKS {
        copy_if_changed(&bundle_dir.join(hook.name), &hooks_dir.join(hook.name))?;
    }
    if before != settings {
        if let Some(old_hooks) = before.get("hooks") {
            if !backup_path.exists() { write_json_pretty(backup_path, old_hooks)?; }
        }
    }
    write_settings_if_changed(settings_path, &before, &settings)
}

#[tauri::command]
pub(crate) fn claude_hooks_install() -> Result<Value, String> {
    let result = (|| -> Result<(), String> {
        install_claude_hooks_at(
            &claude_settings_path()?,
            &claude_hooks_dir()?,
            &claude_hooks_bundle_dir()?,
            &claude_dir()?.join("crew-deck/previous-hooks.json"),
        )
    })();
    Ok(match result {
        Ok(()) => json!({ "ok": true }),
        Err(error) => json!({ "ok": false, "error": error }),
    })
}

#[tauri::command]
pub(crate) fn claude_hooks_uninstall() -> Result<Value, String> {
    let result = (|| -> Result<(), String> {
        let settings_path = claude_settings_path()?;
        let hooks_dir = claude_hooks_dir()?;
        let mut settings = read_json_or_empty(&settings_path);
        if let Some(hooks) = settings.get_mut("hooks").and_then(Value::as_object_mut) {
            for hook in CLAUDE_HOOKS {
                remove_json_hook_entries(hooks, hook.matcher, &[hook.name]);
            }
            if hooks.is_empty() {
                object_mut(&mut settings)?.remove("hooks");
            }
        }
        write_json_pretty(&settings_path, &settings)?;
        for hook in CLAUDE_HOOKS {
            let _ = fs::remove_file(hooks_dir.join(hook.name));
        }
        Ok(())
    })();
    Ok(match result {
        Ok(()) => json!({ "ok": true }),
        Err(error) => json!({ "ok": false, "error": error }),
    })
}

#[tauri::command]
pub(crate) fn codex_hooks_status() -> Result<Value, String> {
    let codex = codex_dir()?;
    let hooks_dir = codex.join("hooks");
    let bundle_dir = claude_hooks_bundle_dir()?;
    let config_path = codex.join("config.toml");
    let toml = fs::read_to_string(config_path).unwrap_or_default();
    let hooks = CODEX_HOOKS
        .iter()
        .map(|hook| {
            json!({
                "name": hook.name,
                "matcher": hook.matcher,
                "scriptCopied": hooks_dir.join(hook.name).exists(),
                "wiredInToml": hook_wired_in_toml(&toml, hook.matcher, hook.name),
                "bundledScriptExists": bundle_dir.join(hook.name).exists(),
            })
        })
        .collect::<Vec<Value>>();
    let all_installed = hooks.iter().all(|status| {
        status
            .get("scriptCopied")
            .and_then(Value::as_bool)
            .unwrap_or(false)
            && status
                .get("wiredInToml")
                .and_then(Value::as_bool)
                .unwrap_or(false)
    });
    Ok(json!({ "allInstalled": all_installed, "hooks": hooks }))
}

#[tauri::command]
pub(crate) fn codex_hooks_install() -> Result<Value, String> {
    let result = (|| -> Result<(), String> {
        let codex = codex_dir()?;
        let hooks_dir = codex.join("hooks");
        let bundle_dir = claude_hooks_bundle_dir()?;
        let config_path = codex.join("config.toml");

        fs::create_dir_all(&hooks_dir).map_err(|e| e.to_string())?;

        // Copy hook scripts from bundle to ~/.codex/hooks/
        for hook in CODEX_HOOKS {
            let source = bundle_dir.join(hook.name);
            if !source.exists() {
                return Err(format!("bundled hook missing: {} (looked at {})", hook.name, source.display()));
            }
            fs::copy(&source, hooks_dir.join(hook.name)).map_err(|e| e.to_string())?;
        }
        // Read existing config.toml (or empty), strip old crew hook blocks,
        // then append fresh blocks for each hook.
        let mut toml = fs::read_to_string(&config_path).unwrap_or_default();
        toml = strip_crew_hook_blocks(&toml, CODEX_SCRIPT_NAMES);

        // Append hook blocks. Codex toml format:
        //   [[hooks.Stop]]
        //   command = "node /path/stop-track.js"
        //   timeout = 5
        for hook in CODEX_HOOKS {
            let script_path = hooks_dir.join(hook.name);
            let block = format!(
                "\n[[hooks.{event}]]\ncommand = \"node '{path}'\"\ntimeout = 5\n",
                event = hook.matcher,
                path = script_path.display()
            );
            toml.push_str(&block);
        }

        fs::write(&config_path, &toml).map_err(|e| e.to_string())?;
        Ok(())
    })();
    Ok(match result {
        Ok(()) => json!({ "ok": true }),
        Err(error) => json!({ "ok": false, "error": error }),
    })
}

#[tauri::command]
pub(crate) fn codex_hooks_uninstall() -> Result<Value, String> {
    let result = (|| -> Result<(), String> {
        let codex = codex_dir()?;
        let hooks_dir = codex.join("hooks");
        let config_path = codex.join("config.toml");
        let hooks_json_path = codex.join("hooks.json");
        if config_path.exists() {
            let content = fs::read_to_string(&config_path).map_err(|error| error.to_string())?;
            fs::write(
                &config_path,
                strip_crew_hook_blocks(&content, CODEX_SCRIPT_NAMES),
            )
            .map_err(|error| error.to_string())?;
        }
        for hook in CODEX_HOOKS {
            let _ = fs::remove_file(hooks_dir.join(hook.name));
        }
        if hooks_json_path.exists() {
            if let Ok(raw_json) = fs::read_to_string(&hooks_json_path) {
                match clean_hooks_json(&raw_json, CODEX_SCRIPT_NAMES) {
                    Some(cleaned) => {
                        let _ = fs::write(&hooks_json_path, cleaned);
                    }
                    None => {
                        let _ = fs::remove_file(&hooks_json_path);
                    }
                }
            }
        }
        Ok(())
    })();
    Ok(match result {
        Ok(()) => json!({ "ok": true }),
        Err(error) => json!({ "ok": false, "error": error }),
    })
}

#[tauri::command]
pub(crate) fn statusline_status() -> Result<Value, String> {
    let script_path = statusline_script_path()?;
    let settings = read_json_or_empty(&claude_settings_path()?);
    let current_command = settings
        .get("statusLine")
        .and_then(|value| value.get("command"))
        .and_then(Value::as_str)
        .unwrap_or("");
    Ok(json!({
        "hasAny": !current_command.is_empty(),
        "currentCommand": current_command,
        "isCrewInstalled": current_command.contains(STATUSLINE_MARKER),
        "scriptPath": script_path.display().to_string(),
        "scriptExists": script_path.exists(),
    }))
}

fn install_statusline_at(settings_path: &Path, script_path: &Path, backup_path: &Path) -> Result<(), String> {
    if !script_path.is_file() {
        return Err(format!("script not found at {}", script_path.display()));
    }
    let before = read_settings_checked(settings_path)?;
    let mut settings = before.clone();
    let command = format!("node \"{}\"", script_path.display());
    let previous = before.get("statusLine");
    let current_command = previous.and_then(|v| v.get("command")).and_then(Value::as_str).unwrap_or("");
    if current_command == command {
        return Ok(());
    }
    if let Some(old) = previous {
        // Preserve a previous custom statusline in full, including options.
        // A bundle relocation must not overwrite that original backup.
        if !current_command.contains(STATUSLINE_MARKER) || !backup_path.exists() {
            write_json_pretty(backup_path, old)?;
        }
    }
    let root = settings.as_object_mut().ok_or("settings must be an object")?;
    root.insert("statusLine".to_string(), json!({"type": "command", "command": command}));
    write_settings_if_changed(settings_path, &before, &settings)
}

#[tauri::command]
pub(crate) fn statusline_install() -> Result<Value, String> {
    let result = (|| -> Result<(), String> {
        install_statusline_at(&claude_settings_path()?, &statusline_script_path()?,
            &claude_dir()?.join("crew-deck/previous-statusline.json"))
    })();
    Ok(match result {
        Ok(()) => json!({ "ok": true }),
        Err(error) => json!({ "ok": false, "error": error }),
    })
}

#[tauri::command]
pub(crate) fn statusline_uninstall() -> Result<Value, String> {
    let result = (|| -> Result<bool, String> {
        let settings_path = claude_settings_path()?;
        let backup_path = claude_dir()?.join("crew-deck/previous-statusline.json");
        let mut settings = read_json_or_empty(&settings_path);
        let mut restored = read_json_or_empty(&backup_path);
        if restored.get("command").and_then(Value::as_str).is_some_and(|c| !c.trim().is_empty()) {
            if restored.get("type").is_none() { restored["type"] = json!("command"); }
            let root = object_mut(&mut settings)?;
            root.insert("statusLine".to_string(), restored);
            write_json_pretty(&settings_path, &settings)?;
            return Ok(true);
        }
        if let Some(status_line) = settings
            .get_mut("statusLine")
            .and_then(Value::as_object_mut)
        {
            status_line.remove("type");
            status_line.remove("command");
            if status_line.is_empty() {
                object_mut(&mut settings)?.remove("statusLine");
            }
        }
        write_json_pretty(&settings_path, &settings)?;
        Ok(false)
    })();
    Ok(match result {
        Ok(restored) => json!({ "ok": true, "restored": restored }),
        Err(error) => json!({ "ok": false, "error": error }),
    })
}

#[tauri::command]
pub(crate) fn opencode_context_bar_status() -> Result<Value, String> {
    let installed_path = opencode_installed_plugin_path()?;
    let bundled_path = opencode_bundled_plugin_path()?;
    let file_spec = plugin_file_spec(&installed_path);
    let tui_json = read_json_or_empty(&opencode_config_dir()?.join("tui.json"));
    Ok(json!({
        "isInstalled": installed_path.exists(),
        "isInTuiJson": plugin_list_contains(tui_json.get("plugin"), &file_spec),
        "bundledExists": bundled_path.exists(),
        "installedPath": installed_path.display().to_string(),
    }))
}

#[tauri::command]
pub(crate) fn opencode_context_bar_install() -> Result<Value, String> {
    let result = (|| -> Result<(), String> {
        let bundled_path = opencode_bundled_plugin_path()?;
        if !bundled_path.exists() {
            return Err(format!(
                "bundled plugin not found at {}",
                bundled_path.display()
            ));
        }
        let installed_path = opencode_installed_plugin_path()?;
        let plugins_dir = installed_path
            .parent()
            .ok_or_else(|| "cannot resolve opencode plugins dir".to_string())?;
        fs::create_dir_all(plugins_dir).map_err(|error| error.to_string())?;
        fs::copy(&bundled_path, &installed_path).map_err(|error| error.to_string())?;

        let tui_path = opencode_config_dir()?.join("tui.json");
        let file_spec = plugin_file_spec(&installed_path);
        let mut tui_json = read_json_or_empty(&tui_path);
        let root = object_mut(&mut tui_json)?;
        let plugin_value = root
            .entry("plugin".to_string())
            .or_insert_with(|| json!([]));
        if !plugin_value.is_array() {
            *plugin_value = json!([]);
        }
        if !plugin_list_contains(Some(plugin_value), &file_spec) {
            plugin_value
                .as_array_mut()
                .ok_or_else(|| "plugin field is not an array".to_string())?
                .push(json!(file_spec));
        }
        write_json_pretty(&tui_path, &tui_json)
    })();
    Ok(match result {
        Ok(()) => json!({ "ok": true }),
        Err(error) => json!({ "ok": false, "error": error }),
    })
}

#[tauri::command]
pub(crate) fn opencode_context_bar_uninstall() -> Result<Value, String> {
    let result = (|| -> Result<(), String> {
        let installed_path = opencode_installed_plugin_path()?;
        let file_spec = plugin_file_spec(&installed_path);
        let _ = fs::remove_file(&installed_path);
        let tui_path = opencode_config_dir()?.join("tui.json");
        let mut tui_json = read_json_or_empty(&tui_path);
        if let Some(plugins) = tui_json.get_mut("plugin").and_then(Value::as_array_mut) {
            plugins.retain(|entry| {
                entry
                    .as_str()
                    .map(|plugin| plugin != file_spec && plugin != OPENCODE_RELATIVE_PLUGIN)
                    .unwrap_or(true)
            });
        }
        write_json_pretty(&tui_path, &tui_json)
    })();
    Ok(match result {
        Ok(()) => json!({ "ok": true }),
        Err(error) => json!({ "ok": false, "error": error }),
    })
}

#[tauri::command]
pub(crate) fn prereq_check() -> Result<Value, String> {
    let xcode_cli = Command::new("xcode-select")
        .arg("-p")
        .stdin(Stdio::null())
        .output()
        .map(|output| output.status.success())
        .unwrap_or(false);

    let git_path = Command::new("which")
        .arg("git")
        .stdin(Stdio::null())
        .output()
        .ok()
        .filter(|output| output.status.success())
        .map(|output| output_text(&output.stdout))
        .unwrap_or_default();
    let git_works = if git_path.is_empty() {
        false
    } else {
        Command::new("git")
            .arg("--version")
            .stdin(Stdio::null())
            .output()
            .map(|output| output.status.success())
            .unwrap_or(false)
    };
    Ok(json!({
        "xcodeCli": xcode_cli,
        "gitPath": git_path,
        "gitWorks": git_works,
        "isStub": git_path == "/usr/bin/git" && !xcode_cli,
    }))
}

#[tauri::command]
pub(crate) fn prereq_install_xcode_cli() -> Result<Value, String> {
    match Command::new("xcode-select")
        .arg("--install")
        .stdin(Stdio::null())
        .output()
    {
        Ok(output) if output.status.success() => Ok(json!({
            "ok": true,
            "message": "Install dialog shown — user follows GUI prompts. Restart Crew Deck after install completes."
        })),
        Ok(output) => {
            let message = format!(
                "{} {} {}",
                output_text(&output.stdout),
                output_text(&output.stderr),
                output.status
            );
            if message.contains("already installed") || message.contains("254") {
                Ok(json!({ "ok": true, "message": "Already installed." }))
            } else {
                Ok(json!({ "ok": false, "error": message.trim() }))
            }
        }
        Err(error) => Ok(json!({ "ok": false, "error": error.to_string() })),
    }
}

#[tauri::command]
pub(crate) fn paste_image_as_path() -> Result<Value, String> {
    #[cfg(target_os = "macos")]
    {
        use objc2_app_kit::{NSPasteboard, NSPasteboardTypePNG};
        use objc2_foundation::NSString;
        let pb = unsafe { NSPasteboard::generalPasteboard() };
        if let Some(data) = unsafe { pb.dataForType(NSPasteboardTypePNG) } {
            if data.length() > 0 {
                let ts = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_millis())
                    .unwrap_or(0);
                let dir = dirs::home_dir()
                    .unwrap_or_else(|| std::path::PathBuf::from("/tmp"))
                    .join(".crew-deck/paste");
                let _ = std::fs::create_dir_all(&dir);
                // Write the clipboard PNG to a temp file, then convert to
                // JPEG q70 via `sips` (macOS built-in). This matches the
                // extension screenshot compression (PNG → JPEG q70) so the
                // agent receives a comparable payload regardless of how the
                // image entered the terminal. Falls back to the raw PNG if
                // sips fails (e.g. non-image or sips missing).
                let png_path = dir.join(format!("screenshot-{ts}.png"));
                let jpg_path = dir.join(format!("screenshot-{ts}.jpg"));
                let ns_path = NSString::from_str(&png_path.to_string_lossy());
                if data.writeToFile_atomically(&ns_path, true) {
                    let sips = std::process::Command::new("sips")
                        .args(["-s", "format", "jpeg", "-s", "formatOptions", "70"])
                        .arg(&png_path)
                        .arg("--out").arg(&jpg_path)
                        .output();
                    if let Ok(out) = sips {
                        if out.status.success() && jpg_path.exists() {
                            let _ = std::fs::remove_file(&png_path);
                            return Ok(json!({ "ok": true, "path": jpg_path.to_string_lossy() }));
                        }
                    }
                    // sips failed — return the raw PNG so the paste still works.
                    return Ok(json!({ "ok": true, "path": png_path.to_string_lossy() }));
                }
                return Ok(json!({ "ok": false, "reason": "write failed" }));
            }
        }
        return Ok(json!({ "ok": false, "reason": "no image in clipboard" }));
    }
    #[cfg(not(target_os = "macos"))]
    Ok(json!({ "ok": false, "reason": "macOS only" }))
}


#[cfg(test)]
mod integration_install_tests {
    use super::*;

    #[test]
    fn unchanged_integrations_preserve_settings_and_user_hooks() {
        let root = std::env::temp_dir().join(format!("deck-integrations-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&root).unwrap();
        let settings = root.join("settings.json");
        let bundle = root.join("bundle");
        let hooks = root.join("hooks");
        let hooks_backup = root.join("previous-hooks.json");
        let status_backup = root.join("previous-statusline.json");
        let script = root.join(STATUSLINE_MARKER);
        fs::create_dir_all(&bundle).unwrap();
        for hook in CLAUDE_HOOKS { fs::write(bundle.join(hook.name), "version 1").unwrap(); }
        fs::write(&script, "statusline").unwrap();
        let user_hook = json!({"hooks":[{"type":"command","command":"my-stop-hook"}]});
        let custom_status = json!({"type":"command","command":"my-statusline","padding":3});
        write_json_pretty(&settings, &json!({"hooks":{"Stop":[user_hook.clone()]},"statusLine":custom_status.clone(),"other":true})).unwrap();
        install_claude_hooks_at(&settings, &hooks, &bundle, &hooks_backup).unwrap();
        install_statusline_at(&settings, &script, &status_backup).unwrap();
        let parsed = read_settings_checked(&settings).unwrap();
        assert_eq!(parsed["hooks"]["Stop"][0], user_hook);
        assert_eq!(parsed["other"], true);
        assert_eq!(read_settings_checked(&status_backup).unwrap(), custom_status);
        // Noncanonical formatting lets the test detect even a same-value rewrite.
        let exact = serde_json::to_string(&parsed).unwrap();
        fs::write(&settings, &exact).unwrap();
        install_claude_hooks_at(&settings, &hooks, &bundle, &hooks_backup).unwrap();
        install_statusline_at(&settings, &script, &status_backup).unwrap();
        assert_eq!(fs::read_to_string(&settings).unwrap(), exact);
        fs::write(bundle.join(CLAUDE_HOOKS[0].name), "version 2").unwrap();
        install_claude_hooks_at(&settings, &hooks, &bundle, &hooks_backup).unwrap();
        assert_eq!(fs::read_to_string(hooks.join(CLAUDE_HOOKS[0].name)).unwrap(), "version 2");
        assert_eq!(fs::read_to_string(&settings).unwrap(), exact);
        fs::write(&settings, "{ invalid").unwrap();
        assert!(install_claude_hooks_at(&settings, &hooks, &bundle, &hooks_backup).is_err());
        assert!(install_statusline_at(&settings, &script, &status_backup).is_err());
        assert_eq!(fs::read_to_string(&settings).unwrap(), "{ invalid");
        fs::remove_dir_all(root).unwrap();
    }
}
