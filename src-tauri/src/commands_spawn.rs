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
const CLAUDE_LEGACY_HOOKS: &[ClaudeHook] = &[];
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
    // Dev (cargo built in-tree) resolves via repo_root(). Installed/packaged
    // apps have no source tree, so fall back to exe-relative Resources where
    // `cargo tauri build` copies `../app/claude-hooks/*.js` (Tauri prefixes the
    // `../` segment as `_up_`). Mirrors statusline_script_path().
    let exe_parent = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|p| p.to_path_buf()));
    let mut candidates: Vec<PathBuf> = vec![repo_root()?.join("app/claude-hooks")];
    if let Some(parent) = &exe_parent {
        candidates.push(parent.join("../Resources/_up_/app/claude-hooks"));
        candidates.push(parent.join("../Resources/app/claude-hooks"));
        candidates.push(parent.join("../Resources/claude-hooks"));
    }
    for c in &candidates {
        if c.exists() {
            return Ok(c.clone());
        }
    }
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

/// Does this command launch one of Crew Deck's own hook scripts?
///
/// Matched on the script *file name*, not a full path, on purpose: an older
/// install keeps its own copy under a different directory and that leftover is
/// exactly what makes one session start fire the same hook twice. The command
/// has to look like a node invocation, so a user's own script that merely
/// mentions one of these names is left alone.
fn command_is_crew_hook(command: &str, script_names: &[&str]) -> bool {
    command.contains("node") && script_names.iter().any(|name| command.contains(name))
}

/// Take Crew Deck's own commands out of one event's entries.
///
/// Deliberately not "drop the whole entry": a user may have combined their own
/// command with ours inside a single entry, and an app update has no business
/// deleting a line it did not write — only the ones it did. Entries left with
/// nothing in them are dropped, and the event key with them.
fn strip_crew_hook_commands(hooks: &mut Map<String, Value>, matcher: &str, script_names: &[&str]) {
    let Some(Value::Array(entries)) = hooks.get_mut(matcher) else {
        return;
    };
    for entry in entries.iter_mut() {
        let Some(list) = entry.get_mut("hooks").and_then(Value::as_array_mut) else {
            continue;
        };
        list.retain(|hook| {
            !hook
                .get("command")
                .and_then(Value::as_str)
                .map(|command| command_is_crew_hook(command, script_names))
                .unwrap_or(false)
        });
    }
    entries.retain(|entry| {
        entry
            .get("hooks")
            .and_then(Value::as_array)
            .map(|list| !list.is_empty())
            .unwrap_or(true)
    });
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
        strip_crew_hook_commands(hooks, event, script_names);
        if hooks.contains_key(event) {
            any_hooks_left = true;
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

#[tauri::command]
pub(crate) fn claude_hooks_install() -> Result<Value, String> {
    let result = (|| -> Result<(), String> {
        let hooks_dir = claude_hooks_dir()?;
        let bundle_dir = claude_hooks_bundle_dir()?;
        fs::create_dir_all(&hooks_dir).map_err(|error| error.to_string())?;
        for hook in CLAUDE_HOOKS {
            let source = bundle_dir.join(hook.name);
            if !source.exists() {
                return Err(format!(
                    "bundled hook missing: {} (looked at {})",
                    hook.name,
                    source.display()
                ));
            }
            fs::copy(&source, hooks_dir.join(hook.name)).map_err(|error| error.to_string())?;
        }

        let settings_path = claude_settings_path()?;
        let mut settings = read_json_or_empty(&settings_path);
        let had_hooks = settings.get("hooks").is_some();
        if had_hooks {
            let backup_path = claude_dir()?.join("crew-deck/previous-hooks.json");
            if !backup_path.exists() {
                if let Some(parent) = backup_path.parent() {
                    fs::create_dir_all(parent).map_err(|error| error.to_string())?;
                }
                let hooks_value = settings.get("hooks").cloned().unwrap_or_else(|| json!({}));
                let serialized = serde_json::to_string_pretty(&hooks_value)
                    .map_err(|error| error.to_string())?;
                fs::write(backup_path, serialized).map_err(|error| error.to_string())?;
            }
        }

        let root = object_mut(&mut settings)?;
        let hooks_value = root.entry("hooks".to_string()).or_insert_with(|| json!({}));
        let hooks = object_mut(hooks_value)?;
        for legacy in CLAUDE_LEGACY_HOOKS {
            strip_crew_hook_commands(hooks, legacy.matcher, &[legacy.name]);
            let _ = fs::remove_file(hooks_dir.join(legacy.name));
        }
        for hook in CLAUDE_HOOKS {
            // Strip first, then always add one back. The old code only skipped
            // the add when an entry was already there, so every duplicate stayed
            // forever — a leftover from an older install, or one a user had
            // merged by hand — and each session start fired the hook once per
            // copy: the user watched load_my_persona() get typed N times.
            strip_crew_hook_commands(hooks, hook.matcher, &[hook.name]);
            let list_value = hooks
                .entry(hook.matcher.to_string())
                .or_insert_with(|| json!([]));
            if !list_value.is_array() {
                *list_value = json!([]);
            }
            let list = list_value
                .as_array_mut()
                .ok_or_else(|| "hook matcher is not an array".to_string())?;
            list.push(json!({
                "hooks": [{
                    "type": "command",
                    "command": format!("node \"{}\"", hooks_dir.join(hook.name).display()),
                    "timeout": 5,
                }]
            }));
        }
        write_json_pretty(&settings_path, &settings)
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
                strip_crew_hook_commands(hooks, hook.matcher, &[hook.name]);
            }
            for hook in CLAUDE_LEGACY_HOOKS {
                strip_crew_hook_commands(hooks, hook.matcher, &[hook.name]);
            }
            if hooks.is_empty() {
                object_mut(&mut settings)?.remove("hooks");
            }
        }
        write_json_pretty(&settings_path, &settings)?;
        for hook in CLAUDE_HOOKS {
            let _ = fs::remove_file(hooks_dir.join(hook.name));
        }
        for hook in CLAUDE_LEGACY_HOOKS {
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

#[tauri::command]
pub(crate) fn statusline_install() -> Result<Value, String> {
    let result = (|| -> Result<(), String> {
        let script_path = statusline_script_path()?;
        if !script_path.exists() {
            return Err(format!("script not found at {}", script_path.display()));
        }
        let settings_path = claude_settings_path()?;
        let mut settings = read_json_or_empty(&settings_path);
        let previous = settings
            .get("statusLine")
            .and_then(|value| value.get("command"))
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_default();
        if !previous.is_empty() && !previous.contains(STATUSLINE_MARKER) {
            let backup_path = claude_dir()?.join("crew-deck/previous-statusline.json");
            write_json_pretty(&backup_path, &json!({ "command": previous }))?;
        }
        let root = object_mut(&mut settings)?;
        let status_line_value = root
            .entry("statusLine".to_string())
            .or_insert_with(|| json!({}));
        let status_line = object_mut(status_line_value)?;
        status_line.insert("type".to_string(), json!("command"));
        status_line.insert(
            "command".to_string(),
            json!(format!("node \"{}\"", script_path.display())),
        );
        write_json_pretty(&settings_path, &settings)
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
        let restored = read_json_or_empty(&backup_path)
            .get("command")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|command| !command.is_empty())
            .map(str::to_string);
        if let Some(command) = restored {
            let root = object_mut(&mut settings)?;
            let status_line_value = root
                .entry("statusLine".to_string())
                .or_insert_with(|| json!({}));
            let status_line = object_mut(status_line_value)?;
            status_line.insert("type".to_string(), json!("command"));
            status_line.insert("command".to_string(), json!(command));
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
            "message": "Install dialog shown — user follows GUI prompts. Restart Koolo Deck after install completes."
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
                    .join(".koolo-deck/paste");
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
mod tests {
    use super::*;

    const CREW_ELSEWHERE: &str =
        "node \"/Applications/Old Crew.app/Contents/claude-hooks/session-start-persona.js\"";
    const CREW_HERE: &str = "node \"/Users/x/.claude/hooks/session-start-persona.js\"";
    const MINE: &str = "node /Users/x/.claude/hooks/mine.js";

    fn entry(commands: &[&str]) -> Value {
        json!({
            "hooks": commands
                .iter()
                .map(|c| json!({ "type": "command", "command": c, "timeout": 5 }))
                .collect::<Vec<_>>()
        })
    }

    fn commands(entry: &Value) -> Vec<String> {
        entry["hooks"]
            .as_array()
            .unwrap()
            .iter()
            .map(|h| h["command"].as_str().unwrap().to_string())
            .collect()
    }

    /// The case this was written for: two installations registered the hook, so
    /// one session start typed load_my_persona() twice.
    #[test]
    fn strips_every_copy_but_keeps_a_command_sharing_the_entry() {
        let mut hooks = Map::new();
        hooks.insert(
            "SessionStart".to_string(),
            json!([
                entry(&[CREW_ELSEWHERE]),
                entry(&[CREW_HERE, MINE]),
                entry(&["node /Users/x/.claude/hooks/session-start-persona.js.bak"]),
            ]),
        );
        strip_crew_hook_commands(&mut hooks, "SessionStart", &["session-start-persona.js"]);
        let left = hooks["SessionStart"].as_array().unwrap();
        assert_eq!(left.len(), 1, "only the user's own command should survive");
        assert_eq!(commands(&left[0]), vec![MINE.to_string()]);
    }

    #[test]
    fn leaves_a_command_that_only_mentions_the_name() {
        let mut hooks = Map::new();
        hooks.insert(
            "SessionStart".to_string(),
            json!([entry(&["sh /Users/x/session-start-persona.js"])]),
        );
        strip_crew_hook_commands(&mut hooks, "SessionStart", &["session-start-persona.js"]);
        assert_eq!(hooks["SessionStart"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn drops_an_emptied_event_and_touches_no_other() {
        let mut hooks = Map::new();
        hooks.insert("SessionStart".to_string(), json!([entry(&[CREW_HERE])]));
        hooks.insert("UserPromptSubmit".to_string(), json!([entry(&[CREW_HERE])]));
        strip_crew_hook_commands(&mut hooks, "SessionStart", &["session-start-persona.js"]);
        assert!(!hooks.contains_key("SessionStart"));
        assert!(hooks.contains_key("UserPromptSubmit"));
    }
}
