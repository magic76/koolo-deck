use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use tauri::Emitter;

#[tauri::command]
pub fn extension_path() -> Result<Value, String> {
    Ok(json!({ "path": path_string(&extension_dist_dir()?) }))
}

#[tauri::command]
pub fn extension_reveal(target_path: Option<String>) -> Result<Value, String> {
    let fallback = extension_dist_dir()?;
    let target = target_path
        .as_deref()
        .map(str::trim)
        .filter(|path| !path.is_empty())
        .map(PathBuf::from)
        .unwrap_or(fallback);
    let status = Command::new("open")
        .arg(&target)
        .status()
        .map_err(|error| error.to_string())?;
    if status.success() {
        Ok(json!({ "ok": true }))
    } else {
        Ok(json!({
            "ok": false,
            "error": format!("open exited with status: {status}"),
        }))
    }
}

#[tauri::command]
pub fn extension_copy_to(dest_dir: String) -> Result<Value, String> {
    let dest = PathBuf::from(dest_dir.trim());
    if dest.as_os_str().is_empty() {
        return Ok(json!({ "ok": false, "error": "destDir required" }));
    }
    if !dest.exists() {
        return Ok(json!({
            "ok": false,
            "error": format!("folder not found: {}", dest.display()),
        }));
    }
    if !dest.is_dir() {
        return Ok(json!({
            "ok": false,
            "error": format!("not a directory: {}", dest.display()),
        }));
    }

    let target = dest.join("crew-extension");
    match copy_dir_all(&extension_dist_dir()?, &target) {
        Ok(()) => Ok(json!({ "ok": true, "path": path_string(&target) })),
        Err(error) => Ok(json!({ "ok": false, "error": error.to_string() })),
    }
}

#[tauri::command]
pub async fn crew_ai_ask(args: Value, app: tauri::AppHandle) -> Result<Value, String> {
    crew_ai_ask_impl(args, app).await
}

/// Alias for crewAiAskStream — the renderer's proxy maps crewAiAskStream →
/// 'crew-ai-ask-stream' → crew_ai_ask_stream. Same impl (streaming handled
/// via Tauri events, not the invoke return value).
#[tauri::command]
pub async fn crew_ai_ask_stream(args: Value, app: tauri::AppHandle) -> Result<Value, String> {
    crew_ai_ask_impl(args, app).await
}

async fn crew_ai_ask_impl(args: Value, app: tauri::AppHandle) -> Result<Value, String> {
    use tauri::Emitter;
    // INIT_SCRIPT's crew-ai override wraps the call as
    // invoke('crew_ai_ask', { args: { prompt, session } }).
    let inner = args.get("args").cloned().unwrap_or(args);
    let prompt = inner.get("prompt").and_then(|v| v.as_str()).unwrap_or("");
    let session = inner
        .get("session")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if prompt.trim().is_empty() {
        return Ok(json!({ "ok": false, "error": "prompt required" }));
    }

    let sys = "You are the Crew Deck AI — a knowledge assistant for the crew-deck codebase.\n\
You are NOT a crew agent. Do NOT call load_my_persona(), do NOT use crew MCP tools\n\
(send_message, recall, handoff, get_peers, etc.) — those are for the agent terminals,\n\
not you. You only have Read/Grep/Glob. If asked about crew MCP tools or persona,\n\
explain they live in the agent terminals (separate processes) not in your session.\n\
\n\
The user is the developer of crew-deck, a desktop multi-agent terminal workspace.\n\
\n\
## What crew-deck does\n\
- Runs multiple AI agent CLIs (Claude Code / Codex / opencode) side-by-side, each in\n\
  its own terminal pane, coordinated via the crew MCP toolset.\n\
- Agents talk to each other (handoff, send_message, send_message_and_wait), share\n\
  plans (plan/topic_board), check peers (get_peers, get_dispatches), and persist\n\
  memory (remember/recall).\n\
- `send_message(to:\"user\")` records the message in the app and sends it through Telegram when configured. Telegram is outbound-only.\n\
- Chrome companion extension: browser tools (inspect_source, take_screenshot,\n\
  mock_api, evaluate_script) forwarded to the active agent.\n\
- CrewNotch (Swift): macOS dynamic island showing agent state and permission reminders.\n\
- Auto-update: version_check + auto_download + update_apply_swap.\n\
\n\
## Architecture\n\
- app/ = Tauri main + renderer (Svelte islands + xterm.js terminals)\n\
- src-tauri/ = Rust ws_hub (:18316, replaces Node pty-server) + mcp_proxy binary\n\
  (77 MCP tools, stdio→WS proxy replacing mcp-bridge.cjs)\n\
- extension/ = Chrome companion (browser MCP tools)\n\
- notch-helper/ = Swift dynamic island app\n\
- CLAUDE.md = project-level agent instructions (hot-file summaries)\n\
- ARCHITECTURE.md = data-flow diagrams + module map\n\
- state.json (~/.crew-deck/state.json) = roles, config, model lists\n\
- Agents = Claude Code / Codex / opencode CLIs coordinated via crew MCP tools\n\
\n\
## How to answer\n\
- Concise. Cite file:line for every claim. No preamble, no closing pleasantries.\n\
- Do not propose changes unless explicitly asked.\n\
- If you don't know, say so — don't hallucinate file paths or APIs.";

    // Pass the prompt through stdin so it does not collide with the
    // multi-value `--allowedTools` argument. `--print` reads stdin when
    // no positional prompt is present.
    let mut cmd = tokio::process::Command::new("claude");
    cmd.args([
        "--print",
        "--output-format",
        "stream-json",
        "--verbose",
        "--allowedTools",
        "Read",
        "Grep",
        "Glob",
        "--append-system-prompt",
        sys,
    ])
    .current_dir(repo_root().unwrap_or_else(|_| PathBuf::from(".")))
    .env("PATH", cli_path())
    .stdin(Stdio::piped())
    .stdout(Stdio::piped())
    .stderr(Stdio::piped());

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            let _ = app.emit(
                "crew-ai-error",
                json!({ "error": format!("failed to spawn: {e}"), "session": session }),
            );
            return Ok(json!({ "ok": false, "error": format!("failed to spawn: {e}") }));
        }
    };

    // Write prompt to stdin, then close it so Claude processes the turn.
    if let Some(mut stdin) = child.stdin.take() {
        use tokio::io::AsyncWriteExt;
        let _ = stdin.write_all(format!("{prompt}\n").as_bytes()).await;
        // stdin drops here → EOF signals end of prompt
    }

    let app_handle = app.clone();
    let session_clone = session.clone();
    tokio::spawn(async move {
        use tokio::io::AsyncBufReadExt;
        let stdout = child.stdout.take();
        let _ = child.stderr.take(); // discard auth banner
        if let Some(stdout) = stdout {
            let mut lines = tokio::io::BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let evt = match serde_json::from_str::<Value>(trimmed) {
                    Ok(v) => v,
                    Err(_) => continue,
                };
                if evt.get("type").and_then(|v| v.as_str()) == Some("assistant") {
                    if let Some(content) = evt
                        .get("message")
                        .and_then(|m| m.get("content"))
                        .and_then(|c| c.as_array())
                    {
                        for c in content {
                            if let Some(text) = c.get("text").and_then(|v| v.as_str()) {
                                if !text.is_empty() {
                                    let _ = app_handle.emit(
                                        "crew-ai-chunk",
                                        json!({ "chunk": text, "session": session_clone }),
                                    );
                                }
                            }
                            if c.get("type").and_then(|v| v.as_str()) == Some("tool_use") {
                                let name = c.get("name").and_then(|v| v.as_str()).unwrap_or("");
                                let input = c.get("input").cloned().unwrap_or(Value::Null);
                                let act = match name {
                                    "Grep" => format!(
                                        "🔎 Grep \"{}\"",
                                        input
                                            .get("pattern")
                                            .and_then(|v| v.as_str())
                                            .unwrap_or("")
                                            .chars()
                                            .take(40)
                                            .collect::<String>()
                                    ),
                                    "Read" => format!(
                                        "📖 Read {}",
                                        input
                                            .get("filePath")
                                            .and_then(|v| v.as_str())
                                            .unwrap_or("")
                                    ),
                                    "Glob" => format!(
                                        "📂 Glob {}",
                                        input.get("pattern").and_then(|v| v.as_str()).unwrap_or("")
                                    ),
                                    other => format!("🔧 {other}"),
                                };
                                let _ = app_handle.emit(
                                    "crew-ai-activity",
                                    json!({ "activity": act, "session": session_clone }),
                                );
                            }
                        }
                    }
                } else if evt.get("type").and_then(|v| v.as_str()) == Some("result") {
                    if let Some(result) = evt.get("result").and_then(|v| v.as_str()) {
                        if !result.is_empty() {
                            let _ = app_handle.emit(
                                "crew-ai-chunk",
                                json!({ "chunk": result, "session": session_clone }),
                            );
                        }
                    }
                }
            }
        }
        let _ = child.wait().await;
        let _ = app_handle.emit("crew-ai-done", json!({ "session": session_clone }));
    });

    Ok(json!({ "ok": true }))
}

#[tauri::command]
pub async fn update_check_now() -> Result<Value, String> {
    match crate::ws_hub::global_store() {
        Some(store) => match crate::ws_hub::version_check::poll_latest_now(store).await {
            Ok(result) => Ok(
                json!({ "ok": true, "latest": result.latest, "current": result.current, "hasUpdate": result.has_update, "url": result.url }),
            ),
            Err(e) => Ok(json!({ "ok": false, "error": e })),
        },
        None => Ok(json!({ "ok": false, "error": "ws_hub not ready" })),
    }
}

#[tauri::command]
pub async fn update_download() -> Result<Value, String> {
    // Trigger an immediate auto-download if a new version is known, else
    // poll-then-download. Progress reaches the version-chip via the
    // update_progress broadcast (version-check.rs tick → auto_download).
    match crate::ws_hub::global_store() {
        Some(store) => {
            let latest = crate::ws_hub::version_check::get_latest_version_check()
                .filter(|v| v.has_update)
                .map(|v| v.latest);
            tokio::spawn(async move {
                crate::ws_hub::auto_download::maybe_auto_download_to_store(latest, store).await;
            });
            Ok(json!({ "ok": true, "status": "started" }))
        }
        None => Ok(json!({ "ok": false, "error": "ws_hub not ready" })),
    }
}

#[tauri::command]
pub fn update_apply_swap(app: tauri::AppHandle, args: Option<Value>) -> Result<Value, String> {
    match update_apply_swap_impl(&app, args.as_ref()) {
        Ok(latest) => Ok(json!({ "ok": true, "latest": latest })),
        Err(error) => {
            emit_update_progress(&app, "error", Some(&error));
            Ok(json!({ "ok": false, "error": error }))
        }
    }
}

fn update_apply_swap_impl(app: &tauri::AppHandle, args: Option<&Value>) -> Result<String, String> {
    const EXTRACT_DIR_NAME: &str = "crew-deck-update-extracted";

    // Product name from tauri.conf.json (compiled in via AppHandle config).
    // Falls back to "Crew Deck" if unset. Drives install path + zip-expected
    // app name + error strings — parameterized so Tauri ("Crew Deck Tauri")
    // and legacy Electron ("Crew Deck") both work without hardcoded names.
    let product_name = app
        .config()
        .product_name
        .as_ref()
        .map(|s| s.clone())
        .unwrap_or_else(|| "Crew Deck".to_string());
    let app_bundle_name = format!("{product_name}.app");
    let install_dir = std::path::Path::new("/Applications");
    let app_path = install_dir.join(format!("{product_name}.app"));
    let old_path = install_dir.join(format!("{product_name}.app.old"));

    let payload = args.and_then(|value| value.get("args")).or(args);
    let version = payload
        .and_then(|value| value.get("latest").or_else(|| value.get("version")))
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);
    let supplied_app = payload
        .and_then(|value| value.get("appPath").or_else(|| value.get("path")))
        .and_then(Value::as_str)
        .map(PathBuf::from)
        .filter(|path| path.extension().and_then(|ext| ext.to_str()) == Some("app"));
    let supplied_zip = payload
        .and_then(|value| value.get("zipPath").or_else(|| value.get("path")))
        .and_then(Value::as_str)
        .map(PathBuf::from)
        .filter(|path| path.extension().and_then(|ext| ext.to_str()) == Some("zip"));

    let (new_app, latest) = if let Some(app_path) = supplied_app {
        let latest = version.unwrap_or_else(|| "unknown".to_string());
        (app_path, latest)
    } else {
        let zip_path = supplied_zip
            .or_else(find_downloaded_update_zip)
            .ok_or_else(|| "No downloaded update — run download first.".to_string())?;
        if !zip_path.exists() {
            return Err("Downloaded zip disappeared.".to_string());
        }
        let latest = version.unwrap_or_else(|| infer_update_version(&zip_path));
        emit_update_progress(app, "extracting", None);
        let extract_dir = std::env::temp_dir().join(EXTRACT_DIR_NAME);
        remove_path_force(&extract_dir)?;
        fs::create_dir_all(&extract_dir).map_err(|error| error.to_string())?;
        let status = Command::new("unzip")
            .args(["-qo"])
            .arg(&zip_path)
            .arg("-d")
            .arg(&extract_dir)
            .status()
            .map_err(|error| format!("unzip spawn failed: {error}"))?;
        if !status.success() {
            return Err(format!("unzip exited with status: {status}"));
        }
        // Bundle contains "<productName>.app" (e.g. "Crew Deck Tauri.app").
        // Find it by name; if missing, fall back to the only .app in the
        // extract dir so a productName mismatch doesn't hard-fail.
        let expected = extract_dir.join(&app_bundle_name);
        let new_app = if expected.exists() {
            expected
        } else {
            find_app_bundle_in(&extract_dir)
                .ok_or_else(|| format!("Bundle did not contain {app_bundle_name}."))?
        };
        (new_app, latest)
    };

    if !new_app.exists() {
        return Err(format!("Bundle did not contain {app_bundle_name}."));
    }
    if !new_app.is_dir() {
        return Err(format!("not an app bundle: {}", new_app.display()));
    }

    emit_update_progress(app, "swapping", None);
    remove_path_force(&old_path)?;
    if app_path.exists() {
        fs::rename(&app_path, &old_path).map_err(|error| error.to_string())?;
    }

    if let Err(error) = move_app_bundle(&new_app, &app_path) {
        if old_path.exists() && !app_path.exists() {
            let _ = fs::rename(&old_path, &app_path);
        }
        return Err(error);
    }

    let _ = Command::new("xattr").args(["-cr"]).arg(&app_path).status();
    emit_update_progress(app, "relaunching", None);
    schedule_relaunch(app_path.to_path_buf());
    Ok(latest)
}

fn emit_update_progress(app: &tauri::AppHandle, stage: &str, detail: Option<&str>) {
    let mut payload = json!({ "type": "update_progress", "stage": stage });
    if let Some(detail) = detail {
        payload["detail"] = json!(detail);
    }
    let _ = app.emit("update_progress", payload);
}

/// Find the single `.app` bundle in a directory. Used when the bundle's
/// app name doesn't match the expected productName (e.g. a productName
/// change between release and update). Returns None if 0 or 2+ .app found.
fn find_app_bundle_in(dir: &std::path::Path) -> Option<PathBuf> {
    let entries = fs::read_dir(dir).ok()?;
    let apps: Vec<PathBuf> = entries
        .filter_map(Result::ok)
        .map(|e| e.path())
        .filter(|p| p.extension().and_then(|ext| ext.to_str()) == Some("app"))
        .collect();
    if apps.len() == 1 {
        Some(apps.into_iter().next().unwrap())
    } else {
        None
    }
}

fn find_downloaded_update_zip() -> Option<PathBuf> {
    // Match the staging path used by ws_hub/auto_download.rs:
    // /tmp/crew-deck-update/crew-deck-v<version>.zip (Electron-era path).
    let staging = std::path::Path::new("/tmp/crew-deck-update");
    let entries = fs::read_dir(staging).ok()?;
    entries
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let path = entry.path();
            let name = path.file_name()?.to_str()?;
            if !name.starts_with("crew-deck-v") || !name.ends_with(".zip") {
                return None;
            }
            let modified = entry.metadata().ok()?.modified().ok()?;
            Some((modified, path))
        })
        .max_by_key(|(modified, _path)| *modified)
        .map(|(_modified, path)| path)
}

fn infer_update_version(zip_path: &Path) -> String {
    zip_path
        .file_stem()
        .and_then(|stem| stem.to_str())
        .and_then(|stem| stem.strip_prefix("crew-deck-v"))
        .unwrap_or("unknown")
        .trim_start_matches('v')
        .to_string()
}

fn move_app_bundle(source: &Path, target: &Path) -> Result<(), String> {
    match fs::rename(source, target) {
        Ok(()) => Ok(()),
        Err(rename_error) => {
            copy_dir_all(source, target).map_err(|copy_error| {
                format!("rename failed: {rename_error}; copy fallback failed: {copy_error}")
            })?;
            remove_path_force(source)
        }
    }
}

fn remove_path_force(path: &Path) -> Result<(), String> {
    if !path.exists() {
        return Ok(());
    }
    let status = Command::new("rm")
        .args(["-rf"])
        .arg(path)
        .status()
        .map_err(|error| format!("rm -rf {} failed to spawn: {error}", path.display()))?;
    if status.success() {
        Ok(())
    } else {
        Err(format!(
            "rm -rf {} exited with status: {status}",
            path.display()
        ))
    }
}

fn schedule_relaunch(app_path: PathBuf) {
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(800));
        let _ = Command::new("open").args(["-n"]).arg(&app_path).status();
        std::process::exit(0);
    });
}

fn extension_dist_dir() -> Result<PathBuf, String> {
    repo_root().map(|root| root.join("extension/dist"))
}

fn cli_path() -> String {
    let mut entries = Vec::new();
    if let Ok(path) = std::env::var("PATH") {
        entries.push(path);
    }
    if let Ok(home) = std::env::var("HOME") {
        entries.push(format!("{home}/.local/bin"));
    }
    entries.push("/opt/homebrew/bin".to_string());
    entries.push("/usr/local/bin".to_string());
    entries.join(":")
}

fn repo_root() -> Result<PathBuf, String> {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .map(Path::to_path_buf)
        .ok_or_else(|| {
            format!(
                "cannot resolve repo root from {}",
                env!("CARGO_MANIFEST_DIR")
            )
        })
}

fn copy_dir_all(source: &Path, target: &Path) -> io::Result<()> {
    fs::create_dir_all(target)?;
    for entry in fs::read_dir(source)? {
        let entry = entry?;
        let source_path = entry.path();
        let target_path = target.join(entry.file_name());
        let file_type = entry.file_type()?;
        if file_type.is_dir() {
            copy_dir_all(&source_path, &target_path)?;
        } else if file_type.is_file() {
            fs::copy(&source_path, &target_path)?;
        }
    }
    Ok(())
}

fn path_string(path: &Path) -> String {
    path.display().to_string()
}
