use tauri::{Emitter, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent};

mod annotate;
mod app_shell;
pub mod cards;
mod bulletin;
mod commands_audio;
mod commands_facts;
mod commands_fs;
mod commands_mem;
mod commands_misc;
mod commands_net;
mod commands_spawn;
mod commands_worktree;
mod crew_cli;
mod commands_stub;
mod native_term;
mod hook_migration;
pub mod ws_hub;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            if cfg!(debug_assertions) {
                app.handle().plugin(
                    tauri_plugin_log::Builder::default()
                        .level(log::LevelFilter::Info)
                        .build(),
                )?;
            }

            if let Some(home) = dirs::home_dir() {
                hook_migration::migrate(&home);
            }

            spawn_ws_hub();

            #[cfg(target_os = "macos")]
            set_macos_dock_icon();

            // Register the crew MCP into claude / codex / opencode so a fresh
            // install works without manual setup. Idempotent; self-heals the
            // mcp_proxy path each launch. Best-effort — never blocks boot.
            commands_fs::register_all_mcp_on_startup(&app.handle().clone());

            // Same idea for the shell-side `crew` CLI: the panes' PATH already
            // points at ~/.koolo-deck/bin, so this is what puts a current binary
            // there. Best-effort too.
            crew_cli::install();

            // Start annotate HTTP server on :18382 (pty-server queries
            // /card and /region). Also handles card:show event emission
            // so show_card MCP tool works in Tauri without Electron main.
            annotate::start_http_server(app.handle().clone());

            let seed_script = build_state_seed_script();
            // Dev hot-reload: if CREW_DECK_DEV_URL is set (e.g. by
            // dev-hot.sh), load the Vite dev server URL instead of the
            // static dist/sidepanel.html. This enables HMR for Svelte/TS
            // edits without manual rebuild.
            let webview_url = std::env::var("CREW_DECK_DEV_URL")
                .ok()
                .map(|u| {
                    WebviewUrl::External(
                        tauri::Url::parse(&u).unwrap_or_else(|_| {
                            tauri::Url::parse("http://localhost:5173/sidepanel.html").unwrap()
                        }),
                    )
                })
                .unwrap_or_else(|| WebviewUrl::App("sidepanel.html".into()));
            // `disable_drag_drop_handler` keeps wry from intercepting NSView
            // drags so in-page HTML5 DnD (sidebar/team/grid reordering)
            // reaches JS. Finder file drops are handled in the renderer via
            // the HTML5 `drop` event (text/uri-list / public.file-url) with
            // resolve_drop_file_paths as the NSDragPboard fallback — see
            // terminal.ts.
            // Only hand the window an alpha channel if the saved opacity
            // actually asks for one — see window_wants_transparency. The
            // renderer needs the same answer to tell the user when a slider
            // move is waiting on a relaunch, and it cannot re-derive it: the
            // window is already built by the time any script runs.
            let transparent = window_wants_transparency();
            WebviewWindowBuilder::new(app, "main", webview_url)
                .title("Koolo Deck")
                .inner_size(1200.0, 800.0)
                .transparent(transparent)
                .disable_drag_drop_handler()
                .initialization_script(&format!(
                    "window.__CREW_WINDOW_TRANSPARENT__={transparent};"
                ))
                .initialization_script(&seed_script)
                .initialization_script(INIT_SCRIPT)
                .build()?;
            Ok(())
        })
        .on_window_event(|window, event| {
            // macOS moving a window between displays with different scale
            // factors can change the backing scale without a DOM `resize`,
            // leaving xterm canvases sized for the old DPR. Signal the
            // renderer to refit every terminal. Plain resizes are handled by
            // the renderer's own window `resize` listener, so don't emit on
            // Resized (it fires continuously while dragging).
            if matches!(event, WindowEvent::ScaleFactorChanged { .. }) {
                let _ = window.emit("window-repaint", ());
            }
            // Cmd+W (the default menu's Close Window) and the red button close
            // the main window, which stops every terminal and agent in it —
            // too easy to hit by accident. Ask first. The dialog runs from
            // run_on_main_thread rather than inside this handler so its modal
            // loop does not nest in the event loop's dispatch.
            if let WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == "main" {
                    api.prevent_close();
                    let win = window.clone();
                    let _ = window.app_handle().run_on_main_thread(move || {
                        // Cancel is first so Return keeps the window open.
                        let choice = rfd::MessageDialog::new()
                            .set_level(rfd::MessageLevel::Warning)
                            .set_title("Close Koolo Deck?")
                            .set_description("Every terminal and agent in this window will stop.")
                            .set_buttons(rfd::MessageButtons::OkCancelCustom(
                                "Cancel".into(),
                                "Close".into(),
                            ))
                            .show();
                        if choice == rfd::MessageDialogResult::Custom("Close".into()) {
                            let _ = win.destroy();
                        }
                    });
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            renderer_log,
            save_state,
            load_state,
            read_file,
            write_file,
            save_shot_to_paste,
            pick_directory,
            window_wiggle,
            capture_terminal,
            read_clipboard,
            read_file_content,
            read_file_base64,
            confirm_dialog,
            app_shell::reload_webview,
            commands_fs::memory_scan,
            commands_fs::memory_read,
            commands_fs::memory_write,
            commands_fs::memory_delete,
            commands_fs::msglog_read_spill,
            commands_fs::msglog_load_history,
            commands_fs::claude_session_tail,
            commands_fs::read_role_conversation,
            commands_fs::msglog_clear_history,
            commands_fs::msglog_prune,
            commands_fs::workflows_list,
            commands_fs::workflows_read,
            commands_fs::workflows_write,
            commands_fs::workflows_delete,
            commands_fs::workflows_list_defaults,
            commands_fs::mcp_config_list_user_servers,
            commands_fs::mcp_config_read_role_config,
            commands_fs::mcp_config_write_role_config,
            commands_fs::mcp_config_list_role_configs,
            commands_fs::mcp_servers_list,
            commands_fs::mcp_servers_add,
            commands_fs::mcp_servers_delete,
            commands_fs::mcp_servers_edit,
            commands_fs::mcp_servers_remove,
            commands_fs::mcp_servers_toggle,
            commands_fs::conversations_list,
            commands_fs::diag_collect,
            commands_fs::diag_reregister_mcp,
            commands_fs::save_avatar,
            commands_spawn::statusline_status,
            commands_spawn::statusline_install,
            commands_spawn::statusline_uninstall,
            commands_spawn::opencode_context_bar_status,
            commands_spawn::opencode_context_bar_install,
            commands_spawn::opencode_context_bar_uninstall,
            commands_spawn::prereq_check,
            commands_spawn::prereq_install_xcode_cli,
            commands_spawn::paste_image_as_path,
            commands_net::telegram_get,
            commands_net::telegram_get_full,
            commands_net::telegram_set,
            commands_net::telegram_test,
            commands_net::telegram_discover_chat_id,
            commands_net::slack_get,
            commands_net::slack_get_full,
            commands_net::slack_set,
            commands_net::slack_test,
            commands_net::tasks_list,
            commands_net::tasks_activity,
            commands_net::tasks_mark_done,
            commands_net::digest_generate,
            commands_net::token_stats,
            commands_net::token_daily_stats,
            commands_net::user_pages_list,
            commands_net::user_pages_run,
            commands_net::user_pages_stop,
            commands_net::user_pages_delete,
            commands_facts::pane_facts,
            commands_misc::settings_patch_state,
            commands_misc::settings_get_notify_sound_enabled,
            commands_misc::settings_set_notify_sound_enabled,
            commands_misc::settings_set_context_poller_enabled,
            commands_misc::helper_bootstrap,
            commands_misc::mirror_role_system_context,
            commands_misc::prepare_role_persona,
            commands_misc::telegram_whoami,
            commands_misc::presence_activity,
            commands_misc::open_file,
            commands_misc::open_directory,
            commands_misc::open_external,
            commands_worktree::worktree_ensure,
            commands_worktree::worktree_status,
            commands_worktree::worktree_remove,
            commands_mem::memory_create,
            commands_mem::memory_move_to_crew,
            commands_mem::memory_analyze,
            commands_mem::memory_delete_line,
            commands_mem::memory_get_hits,
            commands_mem::memory_role_view,
            commands_mem::workflows_load_default,
            commands_mem::workflows_load_all_defaults,
            commands_stub::list_opencode_models,
            commands_stub::extension_path,
            commands_stub::extension_reveal,
            commands_stub::extension_copy_to,
            annotate::annotate_start,
            annotate::annotate_send,
            annotate::annotate_stop,
            annotate::annotate_cancel,
            annotate::annotate_toggle,
            annotate::annotate_capture,
            resolve_drop_file_paths,
            type_text,
            check_accessibility,
            open_accessibility_settings,
            get_frontmost_app,
            press_enter,
            commands_audio::start_microphone,
            commands_audio::stop_microphone,
            native_term::native_term_show,
            native_term::native_term_set_rect,
            native_term::native_term_hide,
            native_term::native_term_set_font,
            native_term::native_term_set_opacity,
            native_term::native_term_set_hud,
            bulletin::open_bulletin_window,
            bulletin::bulletin_snapshot,
            cards::cards_list,
            cards::card_get,
            cards::card_delete,
            cards::card_open_window,
            native_term::native_term_focus,
            native_term::native_term_destroy,
            native_term::native_term_detach,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

fn state_path() -> Option<std::path::PathBuf> {
    dirs::home_dir().map(|h| h.join(".koolo-deck/state.json"))
}

// Merge a single key→value into ~/.koolo-deck/state.json without losing
// other keys. Called by the chrome.storage.local.set shim via debounce.
// Covers agentRoles, terminalState, projectRoot, terminalCmd, etc. —
// every chrome.storage.local.set call in the renderer.
#[tauri::command]
fn save_state(args: serde_json::Value) -> Result<(), String> {
    let key = args
        .get("key")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let value = args
        .get("value")
        .cloned()
        .unwrap_or(serde_json::Value::Null);
    if key.is_empty() {
        return Err("save_state: missing key".into());
    }
    let path = state_path().ok_or_else(|| "no $HOME".to_string())?;
    let raw = match std::fs::read_to_string(&path) {
        Ok(s) => s,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(format!("save_state: read state.json failed (refusing to write): {e}")),
    };
    let mut state: serde_json::Value = if raw.is_empty() {
        serde_json::json!({})
    } else {
        serde_json::from_str(&raw).map_err(|e| {
            format!("save_state: state.json parse failed (refusing to write to avoid nuking): {e}")
        })?
    };
    let obj = state
        .as_object_mut()
        .ok_or_else(|| "state.json not an object".to_string())?;

    // Silent-wipe guard: refuse to overwrite a non-empty array with an empty
    // one for critical keys. The renderer's localStorage can go stale (boot
    // seed race, debounced save_state lag), and writing agentRoles: [] over
    // 29 real roles nukes the app. This is the "state.json silent-wipe" bug
    // documented in CLAUDE.md's gotchas.
    const GUARDED_ARRAYS: &[&str] = &["agentRoles", "terminalState", "teamGroups", "tagLeaders", "teamProjects"];
    if GUARDED_ARRAYS.contains(&key.as_str()) {
        let incoming_empty = value.as_array().is_some_and(|a| a.is_empty());
        let existing_nonempty = obj
            .get(&key)
            .and_then(|v| v.as_array())
            .is_some_and(|a| !a.is_empty());
        if incoming_empty && existing_nonempty {
            log::warn!("[save_state] refused to wipe non-empty '{key}' with empty array — keeping existing value");
            return Ok(());
        }
    }

    obj.insert(key, value);
    let serialized = serde_json::to_string_pretty(&state).map_err(|e| e.to_string())?;
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    std::fs::write(&path, serialized).map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
fn load_state(_args: Option<serde_json::Value>) -> Result<serde_json::Value, String> {
    let path = state_path().ok_or_else(|| "no $HOME".to_string())?;
    let contents = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
    serde_json::from_str(&contents).map_err(|e| e.to_string())
}

#[tauri::command]
fn read_file(args: serde_json::Value) -> Result<String, String> {
    let path = args.get("path").and_then(|v| v.as_str()).unwrap_or("");
    if path.is_empty() {
        return Err("read_file: missing path".into());
    }
    std::fs::read_to_string(path).map_err(|e| e.to_string())
}

#[tauri::command]
fn write_file(args: serde_json::Value) -> Result<(), String> {
    let path = args.get("path").and_then(|v| v.as_str()).unwrap_or("");
    let content = args.get("content").and_then(|v| v.as_str()).unwrap_or("");
    if path.is_empty() {
        return Err("write_file: missing path".into());
    }
    if let Some(parent) = std::path::Path::new(path).parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    std::fs::write(path, content).map_err(|e| e.to_string())
}

// Decode a base64 JPEG (e.g. a region screenshot from the voice call) to a file
// under ~/.koolo-deck/paste and return its path, so it can be handed to a CLI
// agent by typing the path into its terminal. Mirrors paste_image_as_path's
// output dir + naming so agents get images the same way regardless of source.
#[tauri::command]
fn save_shot_to_paste(args: serde_json::Value) -> Result<serde_json::Value, String> {
    let data = args.get("data").and_then(|v| v.as_str()).unwrap_or("");
    if data.is_empty() {
        return Err("save_shot_to_paste: missing data".into());
    }
    use base64::Engine as _;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data)
        .map_err(|e| e.to_string())?;
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let dir = dirs::home_dir()
        .unwrap_or_else(|| std::path::PathBuf::from("/tmp"))
        .join(".koolo-deck/paste");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = dir.join(format!("voice-{ts}.jpg"));
    std::fs::write(&path, &bytes).map_err(|e| e.to_string())?;
    Ok(serde_json::json!({ "ok": true, "path": path.to_string_lossy() }))
}

#[tauri::command]
async fn pick_directory(_args: Option<serde_json::Value>) -> Result<Option<String>, String> {
    // MVP: return $HOME. Full impl would use tauri-plugin-dialog.
    Ok(dirs::home_dir().map(|h| h.display().to_string()))
}

// Resize +1px then restore 300ms later, forcing the WKWebView compositor
// to repaint. Matches app/main.ts wiggleWindow() for the black-screen glitch.
#[tauri::command]
async fn window_wiggle(
    app: tauri::AppHandle,
    _args: Option<serde_json::Value>,
) -> Result<serde_json::Value, String> {
    use tauri::WebviewWindow;
    let win: WebviewWindow = app.get_webview_window("main").ok_or("no main window")?;
    let pos = win.outer_position().map_err(|e| e.to_string())?;
    let size = win.outer_size().map_err(|e| e.to_string())?;
    let w = size.width;
    let h = size.height;
    // Use PhysicalSize — outer_size() returns physical pixels on Retina.
    // LogicalSize would double the size on 2x displays.
    // +30px (not +1) so macOS WKWebView actually relayouts and reloads —
    // a +1px nudge is too small to force the compositor to repaint.
    // Hold the enlarged size for 1s (was 300ms — too fast, the restore
    // raced the reload and the window snapped back before WKWebView
    // finished re-layout). 1s gives reload + repaint time to settle.
    win.set_size(tauri::PhysicalSize::new(w + 30, h + 30))
        .map_err(|e| e.to_string())?;
    win.set_position(tauri::PhysicalPosition::new(pos.x, pos.y))
        .map_err(|e| e.to_string())?;
    std::thread::sleep(std::time::Duration::from_millis(1000));
    win.set_size(tauri::PhysicalSize::new(w, h))
        .map_err(|e| e.to_string())?;
    win.set_position(tauri::PhysicalPosition::new(pos.x, pos.y))
        .map_err(|e| e.to_string())?;
    Ok(serde_json::json!({ "ok": true }))
}

// capture:terminal — capture a screen rect via macOS screencapture CLI.
// __crewInvoke wraps the payload as { args: payload }, so the rect fields
// live under _args["args"]. See read_file_content above for the same
// pattern.
#[tauri::command]
async fn capture_terminal(_args: serde_json::Value, app: tauri::AppHandle) -> Result<String, String> {
    let args = _args.get("args").unwrap_or(&_args);
    let full_window = args.get("fullWindow").and_then(|v| v.as_bool()).unwrap_or(false);

    if full_window {
        let win = app.get_webview_window("main");
        #[cfg(target_os = "macos")]
        let native_window_id: Option<i32> = win
            .as_ref()
            .and_then(|w| {
                use objc2_app_kit::NSWindow;
                let ns_window_ptr = w.ns_window().ok()?;
                if ns_window_ptr.is_null() {
                    return None;
                }
                let ns_window: &NSWindow = unsafe { &*(ns_window_ptr as *const NSWindow) };
                Some(ns_window.windowNumber() as i32)
            });
        #[cfg(not(target_os = "macos"))]
        let native_window_id: Option<i32> = None;
        let window_id = native_window_id.unwrap_or(-1);

        if window_id > 0 {
            let tmp_path = std::env::temp_dir().join(format!(
                "crew-screenshot-{}.png",
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap_or_default()
                    .as_millis()
            ));
            let wid_arg = format!("-l{window_id}");
            log::info!("[capture:terminal] fullWindow mode window_id={window_id}");
            let output = tokio::process::Command::new("screencapture")
                .arg(&wid_arg)
                .arg("-x")
                .arg(&tmp_path)
                .output()
                .await
                .map_err(|e| format!("screencapture exec: {e}"))?;
            log::info!(
                "[capture:terminal] screencapture status={} stderr={}",
                output.status,
                String::from_utf8_lossy(&output.stderr)
            );
            if !output.status.success() {
                return Err(format!("screencapture: {}", String::from_utf8_lossy(&output.stderr)));
            }
            let bytes = std::fs::read(&tmp_path).map_err(|e| format!("read: {e}"))?;
            let _ = std::fs::remove_file(&tmp_path);
            use base64::Engine as _;
            return Ok(base64::engine::general_purpose::STANDARD.encode(&bytes));
        }
        return Err("failed to get window id".into());
    }

    let x = args.get("x").and_then(|v| v.as_f64()).unwrap_or(0.0) as i32;
    let y = args.get("y").and_then(|v| v.as_f64()).unwrap_or(0.0) as i32;
    let w = args.get("width").and_then(|v| v.as_f64()).unwrap_or(0.0) as i32;
    let h = args.get("height").and_then(|v| v.as_f64()).unwrap_or(0.0) as i32;
    let win = app.get_webview_window("main");
    let (win_x, win_y) = win
        .as_ref()
        .and_then(|w| w.inner_position().ok())
        .map(|pos| (pos.x, pos.y))
        .unwrap_or((0, 0));
    let sx = x + win_x;
    let sy = y + win_y;
    log::info!(
        "[capture:terminal] rect mode webview=({x},{y},{w},{h}) win=({win_x},{win_y}) screen=({sx},{sy},{w},{h})"
    );
    if w >= 10 && h >= 10 {
        let tmp_path = std::env::temp_dir().join(format!(
            "crew-screenshot-{}.png",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis()
        ));
        let rect = format!("{sx},{sy},{w},{h}");
        log::info!("[capture:terminal] screencapture -R {rect}");
        let output = tokio::process::Command::new("screencapture")
            .arg("-R")
            .arg(&rect)
            .arg("-x")
            .arg(&tmp_path)
            .output()
            .await
            .map_err(|e| format!("screencapture exec: {e}"))?;
        log::info!(
            "[capture:terminal] screencapture status={} stderr={}",
            output.status,
            String::from_utf8_lossy(&output.stderr)
        );
        if !output.status.success() {
            return Err(format!("screencapture: {}", String::from_utf8_lossy(&output.stderr)));
        }
        let bytes = std::fs::read(&tmp_path).map_err(|e| format!("read: {e}"))?;
        let _ = std::fs::remove_file(&tmp_path);
        log::info!("[capture:terminal] read {} bytes", bytes.len());
        use base64::Engine as _;
        return Ok(base64::engine::general_purpose::STANDARD.encode(&bytes));
    }
    log::warn!("[capture:terminal] rect too small (w={w} h={h}), falling back to annotate region");
    match annotate::capture_screen_region() {
        Some(base64) => Ok(base64),
        None => Ok(String::new()),
    }
}

// Read file content as string — used by INIT_SCRIPT's iframe interceptor
// to load file:// URLs (WKWebView blocks file:// in iframes).
// NOTE: takes `args: Value` (not `path: String`) because __crewInvoke wraps
// every payload as { args: payload } — a named `path` param wouldn't match
// (Tauri looks for top-level `path`, but it lives under `args.path`). Same
// pattern as save_state/read_file above.
#[tauri::command]
fn read_file_content(args: serde_json::Value) -> Result<String, String> {
    let path = args
        .get("path")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "read_file_content: missing path".to_string())?;
    std::fs::read_to_string(path).map_err(|e| e.to_string())
}

#[tauri::command]
fn read_file_base64(args: serde_json::Value) -> Result<String, String> {
    let path = args
        .get("path")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "read_file_base64: missing path".to_string())?;
    // Expand a leading ~ so callers can pass home-relative paths instead of
    // hardcoding an absolute home dir (which breaks on other users' machines).
    let resolved = match path.strip_prefix("~/") {
        Some(rest) => dirs::home_dir()
            .ok_or_else(|| "no $HOME".to_string())?
            .join(rest),
        None => std::path::PathBuf::from(path),
    };
    let bytes = std::fs::read(&resolved).map_err(|e| e.to_string())?;
    use base64::Engine as _;
    Ok(base64::engine::general_purpose::STANDARD.encode(&bytes))
}

// Native confirm dialog — used by INIT_SCRIPT's window.confirm() override.
// Tauri WKWebView blocks native JS confirm() (returns false without showing
// a dialog), so roles.ts delete / template re-apply silently failed. This
// shows a real macOS dialog via rfd and returns the user's choice.
// Takes `args: Value` (same __crewInvoke { args: payload } wrapping reason
// as read_file_content).
#[tauri::command]
fn confirm_dialog(args: serde_json::Value) -> Result<bool, String> {
    let message = args
        .get("message")
        .and_then(|v| v.as_str())
        .unwrap_or("Confirm?");
    let result = rfd::MessageDialog::new()
        .set_level(rfd::MessageLevel::Info)
        .set_buttons(rfd::MessageButtons::YesNo)
        .set_title("Koolo Deck")
        .set_description(message)
        .show();
    Ok(matches!(result, rfd::MessageDialogResult::Yes))
}

// Read macOS clipboard via pbpaste. WKWebView's navigator.clipboard API
// requires a permission prompt on first use — bypassing it keeps Cmd+V
// working without the double-press workaround.
//
// pbpaste picks its output encoding from the process's locale env. A GUI
// app launched via Finder/LaunchServices has no LANG, so pbpaste may emit
// non-UTF-8 bytes (or even empty stdout) for CJK clipboard content, and
// String::from_utf8_lossy then drops the glyphs. Force a UTF-8 locale on
// the child so pbpaste always emits UTF-8.
/// Renderer-side errors, forwarded into the app log.
///
/// A Tauri webview has no console anyone can reach: there is no devtools in a
/// release build and no terminal for it in a dev one, so an exception during
/// boot shows up only as a window that renders its static HTML and nothing
/// else. That is a long way to travel to learn one stack trace.
#[tauri::command]
fn renderer_log(args: serde_json::Value) -> Result<(), String> {
    let msg = args
        .get("message")
        .and_then(|v| v.as_str())
        .unwrap_or("(no message)");
    let where_ = args.get("where").and_then(|v| v.as_str()).unwrap_or("");
    let stack = args.get("stack").and_then(|v| v.as_str()).unwrap_or("");
    log::warn!("[renderer] {where_} {msg}{}", if stack.is_empty() { String::new() } else { format!("\n{stack}") });
    Ok(())
}

#[tauri::command]
fn read_clipboard() -> Result<String, String> {
    let output = std::process::Command::new("pbpaste")
        .env("LANG", "en_US.UTF-8")
        .env("LC_ALL", "en_US.UTF-8")
        .output()
        .map_err(|e| e.to_string())?;
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

// Pre-seed localStorage with ~/.koolo-deck/state.json so the renderer's
// chrome.storage.local.get() shim sees real agentRoles/terminalState on boot.
/// Whether the window should be built with an alpha channel.
///
/// This is decided once, here, because macOS decides `NSWindow.isOpaque` when
/// the window is created and Tauri exposes no way to flip it afterwards. An
/// alpha window costs the compositor its opaque fast path on every frame, so a
/// deck that is never see-through should not be paying for one — but a deck
/// that *is* cannot be made see-through later either, which is why changing the
/// slider across 100% only takes full effect on the next launch.
///
/// Reads the persisted value directly rather than waiting for the renderer: by
/// the time the renderer could tell us, the window already exists. Anything
/// missing or unparseable means 100%, i.e. opaque.
fn window_wants_transparency() -> bool {
    let Some(home) = dirs::home_dir() else {
        return false;
    };
    let Ok(contents) = std::fs::read_to_string(home.join(".koolo-deck/state.json")) else {
        return false;
    };
    let Ok(state) = serde_json::from_str::<serde_json::Value>(&contents) else {
        return false;
    };
    state
        .get("terminalOpacity")
        .and_then(|v| v.as_f64())
        .is_some_and(|op| op < 1.0)
}

fn build_state_seed_script() -> String {
    let home = match dirs::home_dir() {
        Some(h) => h,
        None => return "".into(),
    };
    let state_path = home.join(".koolo-deck/state.json");
    let contents = match std::fs::read_to_string(&state_path) {
        Ok(c) => c,
        Err(_) => return "".into(),
    };
    let mut state: serde_json::Value = match serde_json::from_str(&contents) {
        Ok(v) => v,
        Err(_) => return "".into(),
    };
    // Backfill systemContext from memory files if empty. Tauri migration
    // lost systemContext from state.json (Electron stored it in chrome.storage
    // which wasn't backed by state.json). The memory files (<cwd>/.claude/
    // memory/<role>.md) still have it, written by mirrorRoleSystemContext.
    backfill_system_contexts(&mut state, &home);
    let obj = match state.as_object() {
        Some(o) => o,
        None => return "".into(),
    };
    let mut lines = String::from("(function(){");
    for (key, value) in obj {
        let serialized = serde_json::to_string(value).unwrap_or_else(|_| "null".into());
        let escaped = serialized
            .replace('\\', "\\\\")
            .replace('\'', "\\'")
            .replace('\n', "\\n");
        lines.push_str(&format!(
            "try{{localStorage.setItem('{}','{}');}}catch(e){{}}",
            key, escaped
        ));
    }
    lines.push_str("})();");
    lines
}

fn backfill_system_contexts(state: &mut serde_json::Value, home: &std::path::Path) {
    let Some(roles) = state.get_mut("agentRoles").and_then(|v| v.as_array_mut()) else {
        return;
    };
    for role in roles.iter_mut() {
        let Some(role_obj) = role.as_object_mut() else { continue };
        let sc = role_obj.get("systemContext").and_then(|v| v.as_str()).unwrap_or("");
        if !sc.is_empty() { continue; }
        let role_name = role_obj.get("role").and_then(|v| v.as_str()).unwrap_or("");
        let cwd = role_obj.get("cwd").and_then(|v| v.as_str()).unwrap_or("");
        if role_name.is_empty() || cwd.is_empty() { continue; }
        let expanded_cwd = if cwd.starts_with("~") {
            home.join(&cwd[2..])
        } else {
            std::path::PathBuf::from(cwd)
        };
        let mem_path = expanded_cwd.join(format!(".claude/memory/{}.md", role_name));
        let Ok(mem_content) = std::fs::read_to_string(&mem_path) else { continue };
        let begin = "<!-- BEGIN systemContext";
        let end = "<!-- END systemContext";
        let Some(bs) = mem_content.find(begin) else { continue };
        let Some(es) = mem_content.find(end) else { continue };
        if es <= bs { continue; }
        let inner = &mem_content[bs + begin.len()..es];
        let trimmed = inner.trim_start_matches(['\n', '\r', ' ', '\t', '-', '-']);
        let protocol = role_obj.get("protocol").and_then(|v| v.as_str()).unwrap_or("");
        let ctx = if !protocol.is_empty() && trimmed.starts_with(protocol) {
            trimmed[protocol.len()..].trim_start_matches(['\n', '\r', ' ', '\t'])
        } else {
            trimmed
        };
        if !ctx.is_empty() {
            role_obj.insert("systemContext".to_string(), serde_json::json!(ctx));
        }
    }
}

fn spawn_ws_hub() {
    use std::net::TcpStream;
    // If :18316 already has a listener, skip — renderer uses the existing one.
    if TcpStream::connect("127.0.0.1:18316").is_ok() {
        log::info!("[tauri] :18316 already in use, skipping ws_hub spawn");
        return;
    }
    std::thread::spawn(|| {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
            .expect("Failed to create tokio runtime for ws_hub");
        runtime.block_on(async {
            let addr: std::net::SocketAddr = "127.0.0.1:18316".parse().unwrap();
            ws_hub::start(addr);
            // start() uses tokio::spawn (fire-and-forget). Keep the runtime
            // alive until the process exits.
            std::future::pending::<()>().await;
        });
    });
}

/// Set the macOS Dock / app-switcher icon at runtime so unbundled dev builds
/// (`cargo run` / `target/debug/app`) show the Koolo Deck icon instead of a
/// generic executable icon.
#[cfg(target_os = "macos")]
fn set_macos_dock_icon() {
    use objc2::AnyThread;
    use objc2_app_kit::{NSApplication, NSImage};
    use objc2_foundation::{MainThreadMarker, NSData};

    const ICON_BYTES: &[u8] = include_bytes!("../icons/icon.png");
    if let Some(mtm) = MainThreadMarker::new() {
        let data = NSData::with_bytes(ICON_BYTES);
        if let Some(image) = NSImage::initWithData(NSImage::alloc(), &data) {
            let ns_app = NSApplication::sharedApplication(mtm);
            unsafe { ns_app.setApplicationIconImage(Some(&image)) };
        }
    }
}

#[cfg(target_os = "macos")]
#[tauri::command]
fn resolve_drop_file_paths() -> Result<Vec<String>, String> {
    use objc2::rc::Retained;
    use objc2_app_kit::{NSDragPboard, NSFilenamesPboardType};
    use objc2_app_kit::{NSPasteboard, NSPasteboardType};
    use objc2_foundation::{NSArray, NSString};

    let pb = unsafe { NSPasteboard::pasteboardWithName(&NSDragPboard) };
    let types: Retained<NSArray<NSPasteboardType>> =
        unsafe { NSArray::arrayWithObject(NSFilenamesPboardType) };
    if unsafe { pb.availableTypeFromArray(&types) }.is_none() {
        return Ok(Vec::new());
    }
    let raw = match unsafe { pb.propertyListForType(NSFilenamesPboardType) } {
        Some(v) => v,
        None => return Ok(Vec::new()),
    };
    let arr: Retained<NSArray> = raw.downcast().map_err(|e| format!("downcast: {e:?}"))?;
    let mut paths = Vec::with_capacity(arr.count());
    for item in arr.iter() {
        let s: Retained<NSString> = match item.downcast() {
            Ok(s) => s,
            Err(_) => continue,
        };
        let cstr = unsafe { std::ffi::CStr::from_ptr(s.UTF8String()) };
        paths.push(cstr.to_string_lossy().into_owned());
    }
    Ok(paths)
}

#[cfg(not(target_os = "macos"))]
#[tauri::command]
fn resolve_drop_file_paths() -> Result<Vec<String>, String> {
    Ok(Vec::new())
}

// ─── Voice "type into another app" ──────────────────────────────────────────
// The live-voice typing mode pastes AI-composed text into whatever app is
// frontmost, via the clipboard + a synthetic Cmd+V. We save and restore the
// user's clipboard so their copied content survives. The keystroke needs macOS
// Accessibility permission.

#[cfg(target_os = "macos")]
async fn pbpaste_read() -> String {
    tokio::process::Command::new("pbpaste")
        .output()
        .await
        .ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
        .unwrap_or_default()
}

#[cfg(target_os = "macos")]
async fn pbcopy_write(text: &str) -> Result<(), String> {
    use tokio::io::AsyncWriteExt;
    let mut child = tokio::process::Command::new("pbcopy")
        .stdin(std::process::Stdio::piped())
        .spawn()
        .map_err(|e| e.to_string())?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin.write_all(text.as_bytes()).await.map_err(|e| e.to_string())?;
        stdin.shutdown().await.ok();
    }
    child.wait().await.map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(target_os = "macos")]
#[tauri::command]
async fn type_text(args: serde_json::Value) -> Result<serde_json::Value, String> {
    let payload = args.get("args").unwrap_or(&args);
    let text = payload.get("text").and_then(|v| v.as_str()).unwrap_or("");
    if text.is_empty() {
        return Err("type_text: empty text".into());
    }
    // Optional target: the app process to bring frontmost before pasting, so the
    // paste lands in the field the user last focused even while they were
    // looking at Crew Deck.
    let target = payload
        .get("target")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty());
    let saved = pbpaste_read().await;
    pbcopy_write(text).await?;
    if let Some(app) = target {
        let script = format!(
            "tell application \"System Events\" to set frontmost of process \"{}\" to true",
            app.replace('"', "")
        );
        let _ = tokio::process::Command::new("osascript")
            .args(["-e", &script])
            .output()
            .await;
        // Let the app come forward and restore its focused field.
        tokio::time::sleep(std::time::Duration::from_millis(180)).await;
    }
    let out = tokio::process::Command::new("osascript")
        .args([
            "-e",
            "tell application \"System Events\" to keystroke \"v\" using command down",
        ])
        .output()
        .await
        .map_err(|e| e.to_string())?;
    // Let the frontmost app read the pasteboard before we restore it.
    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    let _ = pbcopy_write(&saved).await;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        if err.contains("assistive") || err.contains("-1719") || err.contains("not allowed") {
            return Err("accessibility-denied".into());
        }
        return Err(format!("paste failed: {}", err.trim()));
    }
    Ok(serde_json::json!({ "ok": true }))
}

/// Whether the app has Accessibility permission. A harmless System Events query
/// that triggers the system prompt on first denial.
#[cfg(target_os = "macos")]
#[tauri::command]
async fn check_accessibility() -> Result<bool, String> {
    let out = tokio::process::Command::new("osascript")
        .args([
            "-e",
            "tell application \"System Events\" to get name of first process",
        ])
        .output()
        .await
        .map_err(|e| e.to_string())?;
    Ok(out.status.success())
}

#[cfg(target_os = "macos")]
#[tauri::command]
fn open_accessibility_settings() -> Result<(), String> {
    std::process::Command::new("open")
        .arg("x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility")
        .spawn()
        .map_err(|e| e.to_string())?;
    Ok(())
}

/// Press Return in the target app — a separate step from type_text so the user
/// can read what was typed and only then say "send". Brings the target app
/// frontmost first, same as type_text.
#[cfg(target_os = "macos")]
#[tauri::command]
async fn press_enter(args: serde_json::Value) -> Result<serde_json::Value, String> {
    let target = args
        .get("args")
        .unwrap_or(&args)
        .get("target")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty());
    if let Some(app) = target {
        let script = format!(
            "tell application \"System Events\" to set frontmost of process \"{}\" to true",
            app.replace('"', "")
        );
        let _ = tokio::process::Command::new("osascript")
            .args(["-e", &script])
            .output()
            .await;
        tokio::time::sleep(std::time::Duration::from_millis(180)).await;
    }
    let out = tokio::process::Command::new("osascript")
        .args(["-e", "tell application \"System Events\" to key code 36"])
        .output()
        .await
        .map_err(|e| e.to_string())?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        if err.contains("assistive") || err.contains("-1719") || err.contains("not allowed") {
            return Err("accessibility-denied".into());
        }
        return Err(format!("enter failed: {}", err.trim()));
    }
    Ok(serde_json::json!({ "ok": true }))
}

/// Name of the frontmost app's process, so the typing mode can remember the
/// user's last non-Crew-Deck app as the paste target.
#[cfg(target_os = "macos")]
#[tauri::command]
async fn get_frontmost_app() -> Result<Option<String>, String> {
    let out = tokio::process::Command::new("osascript")
        .args([
            "-e",
            "tell application \"System Events\" to name of first process whose frontmost is true",
        ])
        .output()
        .await
        .map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Ok(None);
    }
    let name = String::from_utf8_lossy(&out.stdout).trim().to_string();
    Ok(if name.is_empty() { None } else { Some(name) })
}

#[cfg(not(target_os = "macos"))]
#[tauri::command]
async fn type_text(_args: serde_json::Value) -> Result<serde_json::Value, String> {
    Err("type_text: macOS only".into())
}

#[cfg(not(target_os = "macos"))]
#[tauri::command]
async fn check_accessibility() -> Result<bool, String> {
    Ok(true)
}

#[cfg(not(target_os = "macos"))]
#[tauri::command]
fn open_accessibility_settings() -> Result<(), String> {
    Ok(())
}

#[cfg(not(target_os = "macos"))]
#[tauri::command]
async fn get_frontmost_app() -> Result<Option<String>, String> {
    Ok(None)
}

#[cfg(not(target_os = "macos"))]
#[tauri::command]
async fn press_enter(_args: serde_json::Value) -> Result<serde_json::Value, String> {
    Err("press_enter: macOS only".into())
}

const INIT_SCRIPT: &str = r#"
window.__crewDeckPort = 18316;
window.__crewDeckIsTauri = true;

// Bridge ipcRenderer.invoke(channel, ...args) → __TAURI__.invoke.
// preload.ts wraps every crewDeckAPI method as ipcRenderer.invoke('ipc:channel', args).
// Channel naming: 'memory:scan' → Rust fn memory_scan.
// Tauri invoke args must be a single object; we wrap the optional second arg.
// Also intercept <a target="_blank"> clicks → open_external (WKWebView
// can't open system browser from target="_blank" like Electron's
// setWindowOpenHandler does). NOTE: command name must match the
// #[tauri::command] fn in commands_misc.rs (renamed native_open_external
// → open_external in commit eb8e53f); a mismatch silently rejects the
// invoke and the link goes nowhere.
document.addEventListener('click', function(e) {
  var link = e.target.closest('a[target="_blank"]');
  if (!link || !link.href) return;
  if (link.href.startsWith('http://') || link.href.startsWith('https://')) {
    e.preventDefault();
    e.stopPropagation();
    __crewInvoke('open_external', { url: link.href }).catch(function(err) {
      console.warn('[crew] openExternal failed:', err);
    });
  }
}, true);
  function __crewInvoke(cmd, payload) {
    var invokeFn = null;
    try { invokeFn = window.__TAURI__?.core?.invoke; } catch(e) {}
    if (!invokeFn) {
      try { invokeFn = window.__TAURI_INTERNALS__?.invoke; } catch(e) {}
    }
    if (!invokeFn) return Promise.reject(new Error('no Tauri invoke available'));
    var wrapped = (payload && typeof payload === 'object' && !Array.isArray(payload))
      ? { args: payload }
      : { args: payload };
    return invokeFn(cmd, wrapped);
  }
  // WKWebView blocks file:// URLs in iframes. Intercept and load content
  // via read_file_content Tauri command → set as srcdoc.
  function __crewPatchIframeSrc(iframe) {
    var src = iframe.getAttribute('src') || '';
    if (!src.startsWith('file://')) return;
    var filePath = src.replace(/^file:\/\//, '');
    __crewInvoke('read_file_content', { path: filePath }).then(function(content) {
      iframe.removeAttribute('src');
      iframe.srcdoc = content;
    }).catch(function(e) {
      console.warn('[crew] iframe file:// load failed:', src, e);
    });
  }
  // Patch existing + future iframes (defer until DOM ready)
  function __crewInitIframePatcher() {
    document.querySelectorAll('iframe[src^="file://"]').forEach(__crewPatchIframeSrc);
    var obs = new MutationObserver(function(mutations) {
      mutations.forEach(function(m) {
        m.addedNodes.forEach(function(node) {
          if (node.tagName === 'IFRAME') __crewPatchIframeSrc(node);
          if (node.querySelectorAll) {
            node.querySelectorAll('iframe[src^="file://"]').forEach(__crewPatchIframeSrc);
          }
        });
      });
    });
    obs.observe(document.body, { childList: true, subtree: true });
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', __crewInitIframePatcher);
  } else {
    __crewInitIframePatcher();
  }
  if (!window.ipcRenderer) {
    window.ipcRenderer = {
      invoke: async function(channel) {
        var args = arguments.length > 1 ? arguments[1] : null;
        var cmd = String(channel)
          .replace(/[:-]/g, '_')
          .replace(/([a-z])([A-Z])/g, '$1_$2')
          .toLowerCase();
        var payload = args && typeof args === 'object' && !Array.isArray(args) ? args : { __arg: args };
        try {
          return await __crewInvoke(cmd, payload);
        } catch(e) {
          console.warn('[ipc shim] invoke failed:', channel, '→', cmd, e);
          throw e;
        }
      },
      send: function(channel) {
        var args = arguments.length > 1 ? arguments[1] : null;
        var cmd = String(channel)
          .replace(/[:-]/g, '_')
          .replace(/([a-z])([A-Z])/g, '$1_$2')
          .toLowerCase();
        try {
          __crewInvoke(cmd, args && typeof args === 'object' ? args : { __arg: args }).catch(function(){});
        } catch(e) {}
      },
      on: function(channel, listener) { return function(){}; },
      removeAllListeners: function(channel) {},
    };
  }

// Debounce helper for save_state calls.
var __crewSaveTimer = null;
function __crewScheduleSave() {
  if (__crewSaveTimer) clearTimeout(__crewSaveTimer);
  __crewSaveTimer = setTimeout(function() {
    __crewSaveTimer = null;
    try {
      // Walk localStorage, send each key/value to Tauri save_state.
      // Filter to keys that look like state.json fields (not xterm/runtime).
      var stateKeys = ['agentRoles','terminalState','termLayoutMode','panelMode',
        'terminalCmd','projectRoot','startCmd','petEnabled','notchHelperEnabled',
        'appLang','sidebarWidth','sidebarCollapsed','officeOpen','showOfficeButton',
        'teamGroups','tagLeaders','teamProjects','gridSlotRoles','gridColFrs','gridRowFrs',
        'gridLayoutSpec','termOrder','inGridTerminalIds','recentTermIds','roleFreshStart',
        'notifySoundEnabled','welcomeDismissed','memoryPrimerSeen',
        'roleClaudeSessions','roleCodexSessions','roleOpencodeSessions','roleAgySessions',
        'sharedRoles','modelList','modelTiers','opencodeModelList','opencodeModelTiers',
        'modelListInitialized','helperBootstrapped','appMode',
        'teamsTagMigrationDone','teamsTagMigrationV2Done',
        'browserCallOrigins','p2pPeers','p2pRelay',
        'terminalFontSize','terminalOpacity','sidebarMode','memoryScanFolders','extensionInstallPath',
        'rolePresets','workerStartCmd','contextPollerEnabled',
        'crew_deck_gemini_api_key','crew_deck_live_voice','crew_deck_live_model',
        'crew_deck_live_style','crew_deck_live_can_interrupt','crew_deck_live_ai_muted',
        'crew_deck_live_type_mode',
        // UI state written straight to localStorage (never via
        // chrome.storage) — the Storage.setItem wrapper below is what
        // makes these reach state.json now.
        'crewPanelState','officeRoom','crewDeck.theme',
        'msglog.kindFilter','msglog.typeFilter','msglog.hideAcks','chatInput.stickyRole',
        'userPages.collapsed','crew-deck.sidebar.groups.collapsed'];
      stateKeys.forEach(function(k) {
        var raw = localStorage.getItem(k);
        if (raw == null) return;
        try {
          var parsed = JSON.parse(raw);
          __crewInvoke('save_state', { key: k, value: parsed }).catch(function(){});
        } catch(e) {}
      });
    } catch(e) {}
  }, 800);
}

// chrome.storage shim. localStorage is the backing store. Electron fired
// onChanged in the writing context too, so listeners (teams.ts cross-panel
// sync) get the same behaviour here.
var __crewStorageListeners = [];
window.chrome = window.chrome || {};
if (!window.chrome.storage) {
  window.chrome.storage = {
    local: {
      get: function(keys, cb) {
        var result = {};
        if (typeof keys === 'string') {
          try { result[keys] = JSON.parse(localStorage.getItem(keys)); } catch(e) { result[keys] = null; }
        } else if (Array.isArray(keys)) {
          keys.forEach(function(k) { try { result[k] = JSON.parse(localStorage.getItem(k)); } catch(e) { result[k] = null; } });
        } else if (keys && typeof keys === 'object') {
          Object.keys(keys).forEach(function(k) { try { result[k] = JSON.parse(localStorage.getItem(k)); } catch(e) { result[k] = keys[k]; } });
        }
        if (cb) cb(result);
        return Promise.resolve(result);
      },
      set: function(items, cb) {
        Object.keys(items).forEach(function(k) { localStorage.setItem(k, JSON.stringify(items[k])); });
        if (cb) cb();
        return Promise.resolve();
      },
    },
    onChanged: {
      addListener: function(fn) {
        if (typeof fn === 'function' && __crewStorageListeners.indexOf(fn) < 0) __crewStorageListeners.push(fn);
      },
      removeListener: function(fn) {
        var i = __crewStorageListeners.indexOf(fn);
        if (i >= 0) __crewStorageListeners.splice(i, 1);
      },
    },
  };
}

// Wrap Storage.prototype.setItem so EVERY localStorage write — not just
// chrome.storage.local.set — schedules a debounced state.json save and
// fires onChanged. persisted()/theme/office/crew-panel write localStorage
// directly and were silently never persisted before this.
(function() {
  try {
    var proto = window.Storage && window.Storage.prototype;
    if (!proto || proto.__crewDeckWrapped) return;
    var origSet = proto.setItem;
    proto.setItem = function(k, v) {
      var isLocal = false;
      try { isLocal = (this === window.localStorage); } catch(e) {}
      var oldRaw = null;
      if (isLocal) { try { oldRaw = this.getItem(k); } catch(e) {} }
      var r = origSet.call(this, String(k), String(v));
      if (isLocal) {
        var nv, ov = null;
        try { nv = JSON.parse(String(v)); } catch(e) { nv = String(v); }
        if (oldRaw != null) { try { ov = JSON.parse(oldRaw); } catch(e) { ov = oldRaw; } }
        var changes = {};
        changes[String(k)] = { oldValue: ov, newValue: nv };
        for (var i = 0; i < __crewStorageListeners.length; i++) {
          try { __crewStorageListeners[i](changes, 'local'); } catch(e) {}
        }
        try { __crewScheduleSave(); } catch(e) {}
      }
      return r;
    };
    proto.__crewDeckWrapped = true;
  } catch(e) {}
})();
window.crewDeckAPI = window.crewDeckAPI || new Proxy({}, {
  get(t, p) {
    if (t[p]) return t[p];
    var name = String(p);
    if (name === 'getPathForFile') {
      // Electron's webUtils.getPathForFile is synchronous and has no Tauri
      // equivalent (a dropped File carries no path in WKWebView). Return
      // file.path if the engine happens to expose it; callers must fall
      // back to the HTML5 text/uri-list or resolve_drop_file_paths path,
      // which is how terminal.ts's drop handler recovers real paths.
      return function(file) { return (file && file.path) || ''; };
    }
    if (name.startsWith('on')) {
      // Event listener: onXxxYyy → listen for Tauri event.
      // Mapping: onCardShow → 'card:show' (colon), onWindowRepaint →
      // 'window-repaint' (dash), onFocusRole → 'focus-role' (dash), etc.
      // We subscribe to both separators — Tauri emits whatever the Rust
      // side chose. Emitted names must match one of the two or the listener
      // never fires (e.g. an underscore emitter will not match).
      var base = name.slice(2); // strip 'on'
      var events = [];
      // camelCase → kebab + try both ':' and '-' separators
      var kebab = base.replace(/([A-Z])/g, function(m, c, i) {
        return (i > 0 ? '-' : '') + c.toLowerCase();
      });
      // Push several variants so whichever the Rust side emits will match
      events.push(kebab, kebab.replace('-', ':'));
      return function(cb) {
        var listeners = [];
        var invoke = window.__TAURI__?.event?.listen || window.__TAURI_INTERNALS__?.invoke;
        if (!invoke) return function(){};
        // Tauri 2.x event.listen returns a promise<unlisten>
        events.forEach(function(ev) {
          try {
            var p = window.__TAURI__.event.listen(ev, function(event) {
              try {
                var payload = event.payload || event.data || {};
                cb(payload);
              } catch(e) { console.warn('[crewAPI] ' + ev + ' handler error:', e); }
            });
            if (p && p.then) listeners.push(p);
          } catch(e) {}
        });
        // Return unlisten function
        return function() {
          listeners.forEach(function(p) {
            if (p && p.then) p.then(function(un) { try { un(); } catch(e) {} }).catch(function(){});
          });
        };
      };
    }
    var channel = name.replace(/([A-Z])/g, function(m, c, i) {
      return (i > 0 ? '-' : '') + c.toLowerCase();
    });
    return function() {
      var args = arguments.length > 0 ? arguments[0] : null;
      return window.ipcRenderer.invoke(channel, args);
    };
  }
});
"#;
