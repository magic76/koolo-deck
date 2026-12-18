// allow: SIZE_OK — migration task explicitly requires all spawn-heavy IPC ports in one file.
use serde_json::{json, Map, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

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

fn output_text(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).trim().to_string()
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
        // Keep malformed settings intact: migration deliberately leaves these
        // for the user to repair instead of recreating an empty configuration.
        if settings_path.exists() {
            let raw = fs::read_to_string(&settings_path).map_err(|_| "Cannot read Claude settings".to_string())?;
            if !serde_json::from_str::<Value>(&raw).is_ok_and(|v| v.is_object()) {
                return Err("Claude settings are malformed; left unchanged".into());
            }
        }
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

