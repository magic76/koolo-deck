// capture_desktop / capture_region — replaces pty-server/handlers/meta.ts.
//
// Uses the macOS `screencapture` CLI (the TS version used Electron's
// desktopCapturer; in Tauri/ws_hub we shell out instead). Output is a
// base64-encoded PNG.

use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::OnceLock;
use std::time::Duration;
use std::time::{SystemTime, UNIX_EPOCH};

use base64::Engine;
use futures_util::SinkExt;
use serde_json::{json, Value};
use tokio::process::Command;
use tokio::sync::{oneshot, Mutex};
use tokio_tungstenite::tungstenite::Message;

use crate::ws_hub::session::SessionStore;

static PENDING_CAPTURES: OnceLock<Mutex<HashMap<String, oneshot::Sender<Result<String, String>>>>> =
    OnceLock::new();

fn pending_captures() -> &'static Mutex<HashMap<String, oneshot::Sender<Result<String, String>>>> {
    PENDING_CAPTURES.get_or_init(|| Mutex::new(HashMap::new()))
}

fn strip_data_url(value: &str) -> String {
    if let Some(rest) = value.strip_prefix("data:image/png;base64,") {
        return rest.to_string();
    }
    if let Some(rest) = value.strip_prefix("data:image/jpeg;base64,") {
        return rest.to_string();
    }
    if let Some(rest) = value.strip_prefix("data:text/plain;charset=utf-8,") {
        return urlencoding_decode(rest);
    }
    value.to_string()
}

fn urlencoding_decode(s: &str) -> String {
    let mut out = String::new();
    let bytes = s.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).unwrap_or("");
            if let Ok(byte) = u8::from_str_radix(hex, 16) {
                out.push(byte as char);
                i += 3;
                continue;
            }
        }
        if bytes[i] == b'+' {
            out.push(' ');
        } else {
            out.push(bytes[i] as char);
        }
        i += 1;
    }
    out
}

async fn remove_pending_capture(id: &str) {
    pending_captures().lock().await.remove(id);
}

fn home() -> PathBuf {
    dirs::home_dir().unwrap_or_else(|| PathBuf::from("/tmp"))
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

async fn run_capture(args: &[&str]) -> Result<(PathBuf, Vec<u8>), String> {
    let ts = now_ms();
    let path = home().join(format!("/tmp/crew_capture_{ts}.png"));
    // screencapture writes to the path we pass.
    let mut cmd = Command::new("screencapture");
    cmd.args(args);
    cmd.arg(path.as_os_str());
    let status = cmd
        .status()
        .await
        .map_err(|e| format!("screencapture spawn failed: {e}"))?;
    if !status.success() {
        let _ = fs::remove_file(&path);
        return Err(format!(
            "screencapture exited {status} (Screen Recording permission?)"
        ));
    }
    let bytes = fs::read(&path).map_err(|e| format!("read capture failed: {e}"))?;
    Ok((path, bytes))
}

pub async fn handle_capture_desktop(
    _params: &Value,
    _store: &SessionStore,
) -> Result<Value, String> {
    let (path, bytes) = run_capture(&["-x"]).await?;
    let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
    let _ = fs::remove_file(&path);
    Ok(json!({ "image": b64, "mime": "image/png" }))
}

pub async fn capture_terminal_viewport(role: &str, store: &SessionStore) -> Result<String, String> {
    capture_viewport(role, store, false).await
}

/// Our own window, matched by pid.
///
/// It used to match on the process name being `app` and the title being
/// `Crew Deck` — two different builds' worth of assumptions in one predicate.
/// `app` is what the dev binary is called, so a packaged build (owner
/// `Crew Deck`) never matched and this returned -1. The pid is the same
/// question without the guess.
fn get_app_window_id() -> i32 {
    let pid = std::process::id();
    let out = std::process::Command::new("python3")
        .arg("-c")
        .arg(format!(r#"
import Quartz
windows = Quartz.CGWindowListCopyWindowInfo(Quartz.kCGWindowListOptionOnScreenOnly, Quartz.kCGNullWindowID)
best = 0
for w in windows:
    if w.get('kCGWindowOwnerPID', 0) != {pid}:
        continue
    b = w.get('kCGWindowBounds', {{}})
    if b.get('Width', 0) < 200 or b.get('Height', 0) < 200:
        continue
    best = w.get('kCGWindowNumber', 0)
    break
print(best)
"#))
        .output();
    match out {
        Ok(o) if o.status.success() => {
            let s = String::from_utf8_lossy(&o.stdout).trim().to_string();
            s.parse().unwrap_or(-1)
        }
        _ => -1,
    }
}

pub async fn capture_full_window_viewport(role: &str, store: &SessionStore) -> Result<String, String> {
    let t0 = std::time::Instant::now();
    log::info!("[screenshot] capture_full_window direct screencapture (no renderer)");

    // No `open -a "Crew Deck"` here any more. That asked Launch Services for
    // whatever app carries the name, which is the installed bundle — so running
    // a dev build, a phone `/screenshot` would launch the *packaged* app and
    // leave the build that took the request untouched. `screencapture -l`
    // reads a window's contents without it being frontmost, and the repaint
    // nudge below is what actually deals with a stale frame, so raising
    // anything was never what made this work.

    if !role.is_empty() {
        crate::ws_hub::emit_to_renderers(store, "focus_role", json!({ "role": role })).await;
        log::info!("[screenshot] broadcast focus_role to {role} t={}ms", t0.elapsed().as_millis());
    }

    // Force xterm canvas repaint by writing a harmless escape sequence
    // (cursor visibility toggle off+on). Without this, screencapture -l
    // returns a stale frame buffer when the app was backgrounded — xterm
    // doesn't repaint until the compositor requests a frame.
    if let Some(rec) = store.find_by_role(role).await {
        let _ = rec.pty.write("\x1b[?25l\x1b[?25h").await;
    }

    tokio::time::sleep(Duration::from_millis(1000)).await;

    let window_id = get_app_window_id();
    log::info!("[screenshot] window_id={} t={}ms", window_id, t0.elapsed().as_millis());

    let ts = now_ms();
    let png_path = home().join(format!("/tmp/crew-screenshot-{ts}.png"));
    let jpg_path = home().join(format!("/tmp/crew-screenshot-{ts}.jpg"));

    let wid_arg = format!("-l{window_id}");
    let status = tokio::process::Command::new("screencapture")
        .arg(&wid_arg)
        .arg("-x")
        .arg(&png_path)
        .status()
        .await
        .map_err(|e| format!("screencapture spawn: {e}"))?;

    if !status.success() {
        let _ = std::fs::remove_file(&png_path);
        return Err(format!("screencapture exit {}", status));
    }
    log::info!("[screenshot] screencapture ok t={}ms", t0.elapsed().as_millis());

    let _ = tokio::process::Command::new("sips")
        .arg("-s").arg("format").arg("jpeg")
        // Uses standard JPEG compression for screenshot transport.
        // send path no longer re-encodes what arrives already JPEG.
        .arg("-s").arg("formatOptions").arg("85")
        .arg("-Z").arg("1600")
        .arg(&png_path)
        .arg("--out").arg(&jpg_path)
        .output()
        .await;

    let final_path = if jpg_path.exists() { &jpg_path } else { &png_path };
    let bytes = std::fs::read(final_path).map_err(|e| format!("read: {e}"))?;
    let _ = std::fs::remove_file(&png_path);
    let _ = std::fs::remove_file(&jpg_path);

    let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
    log::info!("[screenshot] done {} bytes t={}ms", bytes.len(), t0.elapsed().as_millis());
    Ok(b64)
}

async fn capture_viewport(role: &str, store: &SessionStore, full_window: bool) -> Result<String, String> {
    let t0 = std::time::Instant::now();
    let rec = store
        .find_by_role(role)
        .await
        .ok_or_else(|| format!("no terminal for role '{role}'"))?;
    log::info!("[screenshot] capture_viewport role={role} full_window={full_window} t={}ms find_by_role ok", t0.elapsed().as_millis());
    let id = format!("{role}-{}", uuid::Uuid::new_v4().simple());
    let (tx, rx) = oneshot::channel();
    let payload = json!({ "type": "capture_terminal", "role": role, "id": &id, "fullWindow": full_window });
    let text = serde_json::to_string(&payload).map_err(|e| format!("serialize: {e}"))?;
    pending_captures().lock().await.insert(id.clone(), tx);
    log::info!("[screenshot] capture_viewport role={role} id={id} t={}ms sending to renderer ws", t0.elapsed().as_millis());
    let send_result = {
        let mut guard = rec.ws_sink.lock().await;
        match guard.as_mut() {
            Some(sink) => sink.send(Message::Text(text)).await.map_err(|e| format!("send: {e}")),
            None => Err(format!("terminal '{role}' ws not connected")),
        }
    };
    if let Err(e) = send_result {
        remove_pending_capture(&id).await;
        log::warn!("[screenshot] capture_viewport role={role} id={id} t={}ms ws send FAILED: {e}", t0.elapsed().as_millis());
        return Err(e);
    }
    log::info!("[screenshot] capture_viewport role={role} id={id} t={}ms ws sent, waiting for result (30s timeout)", t0.elapsed().as_millis());
    match tokio::time::timeout(Duration::from_secs(30), rx).await {
        Ok(Ok(result)) => {
            log::info!("[screenshot] capture_viewport role={role} id={id} t={}ms result received: {}", t0.elapsed().as_millis(), if result.is_ok() { "ok" } else { "err" });
            result
        }
        Ok(Err(_)) => {
            log::warn!("[screenshot] capture_viewport role={role} id={id} t={}ms waiter closed (renderer dropped)", t0.elapsed().as_millis());
            Err("waiter closed".to_string())
        }
        Err(_) => {
            remove_pending_capture(&id).await;
            log::warn!("[screenshot] capture_viewport role={role} id={id} t={}ms TIMED OUT (30s) — renderer never sent capture_terminal_result", t0.elapsed().as_millis());
            Err(format!("timed out for role '{role}'"))
        }
    }
}

pub async fn resolve_capture_terminal_result(message: &Value) {
    let Some(id) = message.get("id").and_then(Value::as_str) else {
        log::warn!("[screenshot] resolve_capture_terminal_result: no id in message");
        return;
    };
    let pending = pending_captures().lock().await.remove(id);
    let Some(tx) = pending else {
        log::warn!("[screenshot] resolve_capture_terminal_result: id={id} not in pending_captures (already timed out or unknown)");
        return;
    };
    log::info!("[screenshot] resolve_capture_terminal_result: id={id} found in pending_captures, processing");

    if let Some(rect) = message.get("rect") {
        let x = rect.get("x").and_then(Value::as_f64).unwrap_or(0.0) as i32;
        let y = rect.get("y").and_then(Value::as_f64).unwrap_or(0.0) as i32;
        let w = rect.get("width").and_then(Value::as_f64).unwrap_or(800.0) as i32;
        let h = rect.get("height").and_then(Value::as_f64).unwrap_or(600.0) as i32;
        if w < 10 || h < 10 {
            let _ = tx.send(Err("viewport too small".to_string()));
            return;
        }
        let png_path = std::env::temp_dir().join(format!("crew-screenshot-{}.png", id));
        let jpg_path = std::env::temp_dir().join(format!("crew-screenshot-{}.jpg", id));
        let region = format!("{},{},{},{}", x, y, w, h);
        log::info!("[screenshot] screencapture -R {} → {}", region, png_path.display());
        let output = tokio::process::Command::new("screencapture")
            .arg("-R").arg(&region)
            .arg("-x")
            .arg(&png_path)
            .output()
            .await;
        match output {
            Ok(o) if o.status.success() => {
                let _ = tokio::process::Command::new("sips")
                    .arg("-s").arg("format").arg("jpeg")
                    .arg("-s").arg("formatQuality").arg("85")
                    .arg("-Z").arg("1600")
                    .arg(&png_path)
                    .arg("--out").arg(&jpg_path)
                    .output()
                    .await;
                let final_path = if jpg_path.exists() { &jpg_path } else { &png_path };
                match std::fs::read(final_path) {
                    Ok(bytes) => {
                        let _ = std::fs::remove_file(&png_path);
                        let _ = std::fs::remove_file(&jpg_path);
                        let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
                        let _ = tx.send(Ok(b64));
                    }
                    Err(e) => { let _ = tx.send(Err(format!("read: {e}"))); }
                }
            }
            Ok(o) => {
                let stderr = String::from_utf8_lossy(&o.stderr);
                let _ = tx.send(Err(format!("screencapture: {}", stderr)));
            }
            Err(e) => { let _ = tx.send(Err(format!("exec: {e}"))); }
        }
        return;
    }
    let result = match message.get("dataURL").and_then(Value::as_str) {
        Some(d) if !d.is_empty() => Ok(strip_data_url(d)),
        _ => Err(message.get("error").and_then(Value::as_str).unwrap_or("capture failed").to_string()),
    };
    let _ = tx.send(result);
}

pub async fn handle_capture_region(params: &Value, _store: &SessionStore) -> Result<Value, String> {
    // Priority: explicit params (x/y/width/height) > the user-selected
    // monitoring box (✏️ drag). The MCP `screenshot target:"region"` path
    // sends no params, so it falls through to the monitoring box — matching
    // the Electron behavior where capture_region read `monitoredRegion`.
    let (x, y, width, height) = if let Some(w) = params.get("width").and_then(|v| v.as_f64()) {
        let h = params.get("height").and_then(|v| v.as_f64()).ok_or("capture_region: height is required")?;
        let xp = params.get("x").and_then(|v| v.as_f64()).unwrap_or(0.0);
        let yp = params.get("y").and_then(|v| v.as_f64()).unwrap_or(0.0);
        (xp, yp, w, h)
    } else {
        // No explicit region — use the monitoring box if set.
        let mr = crate::annotate::get_monitored_region();
        log::info!("[capture_region] get_monitored_region() = {:?}", mr);
        match mr {
            Some(r) => (r.x as f64, r.y as f64, r.w as f64, r.h as f64),
            None => return Err("capture_region: no region set. Ask the user to click ✏️ and drag a box.".into()),
        }
    };
    log::info!("[capture_region] rect = {},{},{},{}", x, y, width, height);
    let rect = format!("{x},{y},{width},{height}");
    // Use JPEG (q70) instead of PNG — much smaller base64 payload, avoids
    // ws response truncation on large screenshots (~200KB PNG → ~50KB JPEG).
    let (path, bytes) = run_capture(&["-x", "-t", "jpg", &format!("-R{rect}")]).await?;
    log::info!("[capture_region] captured {} bytes from {}", bytes.len(), path.display());
    let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
    log::info!("[capture_region] base64 len = {}", b64.len());
    let _ = fs::remove_file(&path);
    Ok(
        json!({ "image": b64, "mime": "image/jpeg", "region": { "x": x, "y": y, "width": width, "height": height } }),
    )
}
