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
- CrewNotch (Swift): macOS dynamic island + 桌寵 showing agent state.\n\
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
