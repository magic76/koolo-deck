use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Read, Write};
use std::sync::Mutex;
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

#[derive(Clone, Copy, Debug)]
pub struct Region {
    pub x: i32,
    pub y: i32,
    pub w: i32,
    pub h: i32,
}

static MONITORED_REGION: Mutex<Option<Region>> = Mutex::new(None);
static OVERLAY_LABELS: Mutex<Vec<String>> = Mutex::new(Vec::new());

const OVERLAY_INIT_SCRIPT: &str = r#"
window.__crewDeckIsTauri = true;
window.crewDeckAPI = {
  annotateStop: function() { return window.__TAURI__.core.invoke('annotate_stop'); },
  annotateCancel: function() { return window.__TAURI__.core.invoke('annotate_cancel'); },
  annotateSend: function(args) { return window.__TAURI__.core.invoke('annotate_send', { args: args }); },
  annotateGetCursor: function() {
    // Fallback: return null so annotation-overlay.html uses offX/offY path.
    // This is correct for multi-screen — overlay local coords + offX = absolute.
    return Promise.resolve(null);
  },
};
"#;

#[tauri::command]
pub async fn annotate_toggle(app: AppHandle, args: Value) -> Result<Value, String> {
    let active =
        MONITORED_REGION.lock().unwrap().is_some() || !OVERLAY_LABELS.lock().unwrap().is_empty();
    if active {
        close_overlays(&app);
        *MONITORED_REGION.lock().unwrap() = None;
        let _ = app.emit("annotate:deactivated", Value::Null);
        return Ok(json!({ "ok": true, "active": false }));
    }

    let focused_role = args
        .get("focusedRole")
        .or_else(|| args.get("__arg"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let locale = args
        .get("locale")
        .or_else(|| args.get("__arg"))
        .and_then(|v| v.as_str())
        .unwrap_or("en");

    let monitors = app.available_monitors().map_err(|e| e.to_string())?;
    let mut labels = Vec::new();
    for (i, monitor) in monitors.iter().enumerate() {
        let pos = monitor.position();
        let size = monitor.size();
        let label = format!("annotate-overlay-{}", i);
        let off_x = pos.x;
        let off_y = pos.y;
        let w = size.width as f64;
        let h = size.height as f64;
        let url = format!(
            "annotation-overlay.html?w={}&h={}&locale={}&focusedRole={}&offX={}&offY={}",
            w as i32, h as i32, locale, focused_role, off_x, off_y
        );
        match WebviewWindowBuilder::new(&app, &label, WebviewUrl::App(url.into()))
            .title("")
            .inner_size(w, h)
            .position(off_x as f64, off_y as f64)
            .decorations(false)
            .transparent(true)
            .always_on_top(true)
            .skip_taskbar(true)
            .resizable(false)
            .minimizable(false)
            .maximizable(false)
            .visible(false)
            .initialization_script(OVERLAY_INIT_SCRIPT)
            .build()
        {
            Ok(win) => {
                let _ = win.set_always_on_top(true);
                win.show().ok();
                labels.push(label);
            }
            Err(e) => {
                log::warn!("[annotate] overlay {} creation failed: {}", i, e);
            }
        }
    }
    *OVERLAY_LABELS.lock().unwrap() = labels;
    Ok(json!({ "ok": true, "active": true, "needsPermission": false }))
}

#[tauri::command]
pub async fn annotate_send(app: AppHandle, args: Value) -> Result<Value, String> {
    let crop = args
        .get("args")
        .and_then(|v| v.get("crop"))
        .or_else(|| args.get("crop"))
        .or_else(|| {
            // Try direct args.crop (when shim doesn't wrap)
            let inner = args.get("args")?;
            inner.get("crop").or(args.get("crop"))
        });
    let crop = match crop {
        Some(c) => c,
        None => return Err("annotate_send: missing crop".into()),
    };
    let region = Region {
        x: crop.get("x").and_then(|v| v.as_i64()).unwrap_or(0) as i32,
        y: crop.get("y").and_then(|v| v.as_i64()).unwrap_or(0) as i32,
        w: crop.get("w").and_then(|v| v.as_i64()).unwrap_or(0) as i32,
        h: crop.get("h").and_then(|v| v.as_i64()).unwrap_or(0) as i32,
    };
    close_overlays(&app);
    *MONITORED_REGION.lock().unwrap() = Some(region);
    show_green_frame(&app, region);
    let _ = app.emit(
        "annotate:monitoring",
        json!({ "x": region.x, "y": region.y, "w": region.w, "h": region.h }),
    );
    Ok(
        json!({ "ok": true, "region": { "x": region.x, "y": region.y, "w": region.w, "h": region.h } }),
    )
}

#[tauri::command]
pub async fn annotate_stop(app: AppHandle) -> Result<Value, String> {
    close_overlays(&app);
    let had = MONITORED_REGION.lock().unwrap().is_some();
    *MONITORED_REGION.lock().unwrap() = None;
    let _ = app.emit("annotate:deactivated", Value::Null);
    Ok(json!({ "ok": true, "hadRegion": had }))
}

#[tauri::command]
pub async fn annotate_cancel(app: AppHandle) -> Result<Value, String> {
    close_overlays(&app);
    let had = MONITORED_REGION.lock().unwrap().is_some();
    if !had {
        let _ = app.emit("annotate:deactivated", Value::Null);
    }
    Ok(json!({ "ok": true, "hadRegion": had }))
}

#[tauri::command]
pub async fn annotate_start(app: AppHandle, args: Value) -> Result<Value, String> {
    annotate_toggle(app, args).await
}

fn close_overlays(app: &AppHandle) {
    let labels = std::mem::take(&mut *OVERLAY_LABELS.lock().unwrap());
    for label in labels {
        if let Some(win) = app.get_webview_window(&label) {
            let _ = win.close();
        }
    }
    // Also close green frame if open
    if let Some(win) = app.get_webview_window("annotate-green-frame") {
        let _ = win.close();
    }
}

fn show_green_frame(app: &AppHandle, region: Region) {
    let html = r#"<!DOCTYPE html><html><head><style>
* { margin:0; padding:0; }
html,body { width:100%; height:100%; background:transparent; overflow:hidden; }
#frame { width:100%; height:100%; border:3px solid #4ec9b0; border-radius:2px;
  box-sizing:border-box; }
</style></head><body><div id="frame"></div></body></html>"#;
    // Write to temp file — Tauri 2.x has no WebviewUrl::Html variant.
    let tmp = std::env::temp_dir().join("crew-green-frame.html");
    let _ = std::fs::write(&tmp, html);
    let url = format!("file://{}", tmp.display());
    let _ = WebviewWindowBuilder::new(
        app,
        "annotate-green-frame",
        WebviewUrl::External(
            tauri::Url::parse(&url)
                .unwrap_or_else(|_| tauri::Url::parse("about:blank").unwrap())
                .clone(),
        ),
    )
    .title("")
    .inner_size(region.w as f64, region.h as f64)
    .position(region.x as f64, region.y as f64)
    .decorations(false)
    .transparent(true)
    .always_on_top(true)
    .skip_taskbar(true)
    .resizable(false)
    .build();
    // Click-through: green frame is visual only, must not block
    // mouse interaction with the content underneath.
    if let Some(win) = app.get_webview_window("annotate-green-frame") {
        let _ = win.set_ignore_cursor_events(true);
    }
}

pub fn start_http_server(app: AppHandle) {
    use std::net::TcpListener;

    // If :18382 already has a listener (Electron main running), skip —
    // pty-server will reach the existing :18382 server.
    if std::net::TcpStream::connect("127.0.0.1:18382").is_ok() {
        log::info!("[annotate] :18382 already in use, skipping HTTP server");
        return;
    }
    let app_clone = app.clone();
    std::thread::spawn(move || {
        let listener = match TcpListener::bind("127.0.0.1:18382") {
            Ok(l) => {
                log::info!("[annotate] HTTP server on :18382");
                l
            }
            Err(e) => {
                log::warn!(
                    "[annotate] :18382 bind failed ({}), card/region endpoints unavailable",
                    e
                );
                return;
            }
        };
        for stream in listener.incoming() {
            let stream = match stream {
                Ok(s) => s,
                Err(_) => continue,
            };
            let app = app_clone.clone();
            std::thread::spawn(move || handle_http(stream, app));
        }
    });
}

fn handle_http(mut stream: std::net::TcpStream, app: AppHandle) {
    let mut reader = BufReader::new(&mut stream);
    let mut request_line = String::new();
    if reader.read_line(&mut request_line).is_err() {
        return;
    }
    let parts: Vec<&str> = request_line.split_whitespace().collect();
    if parts.len() < 2 {
        return;
    }
    let method = parts[0];
    let path = parts[1];

    // Read headers + body
    let mut content_length = 0;
    loop {
        let mut header = String::new();
        if reader.read_line(&mut header).is_err() {
            return;
        }
        let trimmed = header.trim();
        if trimmed.is_empty() {
            break;
        }
        let lower = header.to_lowercase();
        if lower.starts_with("content-length:") {
            content_length = lower
                .trim_start_matches("content-length:")
                .trim()
                .parse()
                .unwrap_or(0);
        }
    }
    let mut body = vec![0u8; content_length];
    if content_length > 0 {
        let _ = reader.read_exact(&mut body);
    }
    let body_str = String::from_utf8_lossy(&body);

    let (status, response) = match (method, path) {
        ("POST", "/card") => {
            let parsed: Value = serde_json::from_str(&body_str).unwrap_or(Value::Null);
            let payload = json!({
                "html": parsed.get("html").and_then(|v| v.as_str()).unwrap_or(""),
                "title": parsed.get("title").and_then(|v| v.as_str()).unwrap_or(""),
                "role": parsed.get("role").and_then(|v| v.as_str()).unwrap_or(""),
                "component": parsed.get("component").and_then(|v| v.as_str()).unwrap_or(""),
                "props": parsed.get("props").cloned().unwrap_or(Value::Null),
            });
            let _ = app.emit("card:show", payload);
            (200, json!({ "ok": true, "delivered": true }))
        }
        ("GET", p) if p.starts_with("/region") => {
            let region = *MONITORED_REGION.lock().unwrap();
            match region {
                Some(r) => (
                    200,
                    json!({ "ok": true, "region": { "x": r.x, "y": r.y, "w": r.w, "h": r.h } }),
                ),
                None => (
                    200,
                    json!({ "ok": false, "error": "No monitoring region set" }),
                ),
            }
        }
        ("GET", p) if p.starts_with("/focus") => {
            let (role, message) = focus_query(p);
            let focused = match app.get_webview_window("main") {
                Some(win) => {
                    let _ = win.unminimize();
                    let _ = win.show();
                    let _ = win.set_focus();
                    if !role.is_empty() {
                        crate::ws_hub::focus_role(role.clone(), message.clone());
                        let _ = app.emit("focus-role", json!({ "role": role, "message": message }));
                    }
                    true
                }
                None => false,
            };
            (
                200,
                json!({ "ok": true, "role": role, "sentMessage": !message.is_empty(), "focused": focused }),
            )
        }
        ("GET", p) if p.starts_with("/cursor") => (200, json!({ "ok": true })),
        ("POST", p) if p.starts_with("/stop") => {
            close_overlays(&app);
            *MONITORED_REGION.lock().unwrap() = None;
            let _ = app.emit("annotate:deactivated", Value::Null);
            (200, json!({ "ok": true }))
        }
        _ => (404, json!({ "error": "not found" })),
    };

    let response_str = serde_json::to_string(&response).unwrap_or_default();
    let reply = format!(
        "HTTP/1.1 {} OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nAccess-Control-Allow-Origin: *\r\n\r\n{}",
        status,
        response_str.len(),
        response_str
    );
    let _ = stream.write_all(reply.as_bytes());
}

fn focus_query(path: &str) -> (String, String) {
    let url = match tauri::Url::parse(&format!("http://127.0.0.1:18382{path}")) {
        Ok(url) => url,
        Err(_) => return (String::new(), String::new()),
    };
    let mut role = String::new();
    let mut message = String::new();
    for (key, value) in url.query_pairs() {
        match key.as_ref() {
            "role" => role = value.trim().to_string(),
            "message" => message = value.to_string(),
            _ => {}
        }
    }
    (role, message)
}

pub fn get_monitored_region() -> Option<Region> {
    *MONITORED_REGION.lock().unwrap()
}

// Capture screen region via macOS screencapture CLI.
// Returns base64-encoded PNG.
pub fn capture_screen_region() -> Option<String> {
    let region = get_monitored_region()?;
    if region.w < 5 || region.h < 5 {
        return None;
    }
    let tmp_path = std::env::temp_dir().join("crew-screenshot.png");
    let rect = format!("{},{},{},{}", region.x, region.y, region.w, region.h);
    let output = std::process::Command::new("screencapture")
        .args(["-R", &rect, "-x", "-t", "png"])
        .arg(&tmp_path)
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let png_data = std::fs::read(&tmp_path).ok()?;
    let _ = std::fs::remove_file(&tmp_path);
    Some(base64_encode(&png_data))
}

/// Capture the currently-framed monitor region as a COMPRESSED JPEG (downscaled
/// to max 1024px, quality ~50) and return base64. Used by the voice-call region
/// screenshot so the image doesn't blow the LLM's context window. Errors if no
/// region is framed or it's too small.
#[tauri::command]
pub async fn annotate_capture() -> Result<Value, String> {
    let region = get_monitored_region().ok_or_else(|| "no region framed".to_string())?;
    if region.w < 5 || region.h < 5 {
        return Err("framed region too small".into());
    }
    let raw = std::env::temp_dir().join("crew-region-shot-raw.jpg");
    let out = std::env::temp_dir().join("crew-region-shot.jpg");
    let rect = format!("{},{},{},{}", region.x, region.y, region.w, region.h);
    let cap = std::process::Command::new("screencapture")
        .args(["-R", &rect, "-x", "-t", "jpg"])
        .arg(&raw)
        .output()
        .map_err(|e| e.to_string())?;
    if !cap.status.success() {
        return Err("screencapture failed".into());
    }
    // Downscale + recompress to keep the base64 small (LLM context). Fall back
    // to the raw capture if `sips` isn't available for some reason.
    let sips = std::process::Command::new("sips")
        .args(["-Z", "1024", "-s", "format", "jpeg", "-s", "formatOptions", "50"])
        .arg(&raw)
        .arg("--out")
        .arg(&out)
        .output();
    let final_path = match &sips {
        Ok(o) if o.status.success() => &out,
        _ => &raw,
    };
    let bytes = std::fs::read(final_path).map_err(|e| e.to_string())?;
    let _ = std::fs::remove_file(&raw);
    let _ = std::fs::remove_file(&out);
    // Raw base64 (no data-URL prefix) — Gemini's realtimeInput.video.data wants
    // TYPE_BYTES, and a `data:image/...;base64,` prefix fails its decoder.
    Ok(json!({ "ok": true, "mime": "image/jpeg", "data": base64_raw(&bytes) }))
}

/// Pure base64, no data-URL prefix.
fn base64_raw(data: &[u8]) -> String {
    const CHARS: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut result = String::with_capacity((data.len() + 2) / 3 * 4);
    for chunk in data.chunks(3) {
        let n = (chunk[0] as u32) << 16
            | (chunk.get(1).copied().unwrap_or(0) as u32) << 8
            | chunk.get(2).copied().unwrap_or(0) as u32;
        result.push(CHARS[((n >> 18) & 63) as usize] as char);
        result.push(CHARS[((n >> 12) & 63) as usize] as char);
        if chunk.len() > 1 {
            result.push(CHARS[((n >> 6) & 63) as usize] as char);
        } else {
            result.push('=');
        }
        if chunk.len() > 2 {
            result.push(CHARS[(n & 63) as usize] as char);
        } else {
            result.push('=');
        }
    }
    result
}

/// PNG data-URL form used by capture_screen_region's monitoring path.
fn base64_encode(data: &[u8]) -> String {
    format!("data:image/png;base64,{}", base64_raw(data))
}
