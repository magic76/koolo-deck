// Annotation + trace handlers. 1:1 port of pty-server/annotation-handlers.ts.
// Companion extension sends annotation/trace via WS; ws_hub writes
// screenshots + page content to ~/.koolo-deck/annotations/, injects a
// short prompt into the target role's PTY, and acks back to the caller.

use std::collections::HashSet;
use std::sync::Mutex;
use std::time::Duration;

use serde_json::{json, Value};
use tokio_tungstenite::tungstenite::Message;

use crate::ws_hub::session::{SessionStore, TerminalRecord, WsSink};
use std::sync::Arc;
use tokio::sync::Mutex as TokioMutex;

const PASTE_BEGIN: &str = "\x1b[200~";
const PASTE_END: &str = "\x1b[201~";

static RECENT_IDS: Mutex<Option<HashSet<String>>> = Mutex::new(None);
static FIRST_ANNOTATION_SEEN: Mutex<Option<HashSet<String>>> = Mutex::new(None);

fn annotation_dir() -> std::path::PathBuf {
    dirs::home_dir()
        .unwrap_or_default()
        .join(".koolo-deck/annotations")
}

fn ensure_annotation_dir() {
    let _ = std::fs::create_dir_all(annotation_dir());
}

fn dedup_id(id: &str) -> bool {
    let mut guard = RECENT_IDS.lock().unwrap();
    let set = guard.get_or_insert_with(HashSet::new);
    if id.is_empty() {
        return false;
    }
    if set.contains(id) {
        return true;
    }
    set.insert(id.to_string());
    // 30s retention
    let id_clone = id.to_string();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(30));
        if let Ok(mut g) = RECENT_IDS.lock() {
            if let Some(s) = g.as_mut() {
                s.remove(&id_clone);
            }
        }
    });
    false
}

fn strip_data_uri_prefix(s: &str) -> &str {
    if let Some(idx) = s.find(",") {
        if s.starts_with("data:") {
            return &s[idx + 1..];
        }
    }
    s
}

fn save_screenshot(data_url: &str, filename: &str) -> Option<std::path::PathBuf> {
    use base64::Engine;
    let base64_data = strip_data_uri_prefix(data_url);
    let buffer = base64::engine::general_purpose::STANDARD
        .decode(base64_data)
        .ok()?;
    let path = annotation_dir().join(filename);
    std::fs::write(&path, &buffer).ok()?;
    Some(path)
}

pub async fn handle_annotation(
    msg: &Value,
    rec: Arc<TerminalRecord>,
    caller_sink: Option<Arc<TokioMutex<Option<WsSink>>>>,
    _store: Arc<SessionStore>,
) -> Value {
    if let Err(error) = rec.agent_guard().await {
        log::warn!("[annotation] agent_blocked: prompt not submitted");
        return serde_json::from_str(&error).unwrap_or_else(|_| json!({"ok": false, "code": "agent_blocked"}));
    }
    ensure_annotation_dir();
    let ann_id = msg.get("id").and_then(|v| v.as_str()).unwrap_or("");
    if dedup_id(ann_id) {
        log::info!("[PTY] annotation id={ann_id} already processed — dropping duplicate");
        return json!({ "ok": true, "dropped": true, "reason": "duplicate" });
    }

    let mut screenshot_paths: Vec<String> = Vec::new();
    let screenshots: Vec<Value> = msg
        .get("screenshots")
        .and_then(|v| v.as_array())
        .cloned()
        .or_else(|| msg.get("screenshot").map(|s| vec![s.clone()]))
        .unwrap_or_default();
    for (i, s) in screenshots.iter().enumerate() {
        let s_str = s.as_str().unwrap_or("");
        if s_str.is_empty() {
            continue;
        }
        let filename = if screenshots.len() == 1 {
            "screenshot.jpg".to_string()
        } else {
            format!("screenshot-{}.jpg", i + 1)
        };
        if let Some(p) = save_screenshot(s_str, &filename) {
            screenshot_paths.push(p.display().to_string());
        }
    }

    let mut auto_screenshot_path: Option<String> = None;
    let mut auto_page_content_path: Option<String> = None;
    if let Some(auto_ss) = msg.get("autoScreenshot").and_then(|v| v.as_str()) {
        if !auto_ss.is_empty() && screenshot_paths.is_empty() {
            if let Some(p) = save_screenshot(auto_ss, "auto-screenshot.jpg") {
                auto_screenshot_path = Some(p.display().to_string());
            }
        }
    }
    if let Some(auto_pc) = msg.get("autoPageContent").and_then(|v| v.as_str()) {
        if !auto_pc.is_empty() {
            let path = annotation_dir().join("auto-page.txt");
            if std::fs::write(&path, auto_pc).is_ok() {
                auto_page_content_path = Some(path.display().to_string());
            }
        }
    }

    let mut lines: Vec<String> = Vec::new();
    lines.push("# Annotation".to_string());
    lines.push(format!(
        "- Page: {}",
        msg.get("pageUrl").and_then(|v| v.as_str()).unwrap_or("N/A")
    ));
    lines.push(format!(
        "- Title: {}",
        msg.get("pageTitle")
            .and_then(|v| v.as_str())
            .unwrap_or("N/A")
    ));

    if let Some(els) = msg.get("selectedElements").and_then(|v| v.as_array()) {
        lines.push(format!("\n## Selected Elements ({})", els.len()));
        for el in els {
            let sel = el
                .get("selectorPath")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let tag = el.get("tag").and_then(|v| v.as_str()).unwrap_or("");
            let id = el.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let classes: Vec<String> = el
                .get("classes")
                .and_then(|v| v.as_array())
                .map(|a| {
                    a.iter()
                        .filter_map(|c| c.as_str().map(String::from))
                        .collect()
                })
                .unwrap_or_default();
            let id_part = if !id.is_empty() {
                format!("#{id}")
            } else {
                String::new()
            };
            let class_part = if !classes.is_empty() {
                format!(".{}", classes.join("."))
            } else {
                String::new()
            };
            lines.push(format!("- `{sel}` — <{tag}>{id_part} {class_part}"));
            if let Some(text) = el.get("textContent").and_then(|v| v.as_str()) {
                if !text.is_empty() {
                    let preview: String = text.chars().take(100).collect();
                    lines.push(format!("  Text: \"{preview}\""));
                }
            }
            if let Some(bbox) = el.get("boundingBox").and_then(|v| v.as_object()) {
                let w = bbox.get("width").and_then(|v| v.as_f64()).unwrap_or(0.0);
                let h = bbox.get("height").and_then(|v| v.as_f64()).unwrap_or(0.0);
                let x = bbox.get("x").and_then(|v| v.as_f64()).unwrap_or(0.0);
                let y = bbox.get("y").and_then(|v| v.as_f64()).unwrap_or(0.0);
                lines.push(format!("  Box: {w}x{h} @ ({x}, {y})"));
            }
            if let Some(styles) = el.get("computedStyles").and_then(|v| v.as_object()) {
                if !styles.is_empty() {
                    lines.push(format!(
                        "  Styles: {}",
                        serde_json::to_string(styles).unwrap_or_default()
                    ));
                }
            }
        }
    }

    if let Some(drawings) = msg.get("drawings").and_then(|v| v.as_array()) {
        lines.push(format!("\n## Drawings ({})", drawings.len()));
        for (i, d) in drawings.iter().enumerate() {
            lines.push(format!("### Drawing {}", i + 1));
            if let Some(bbox) = d.get("bbox").and_then(|v| v.as_object()) {
                let w = bbox
                    .get("width")
                    .and_then(|v| v.as_f64())
                    .unwrap_or(0.0)
                    .round();
                let h = bbox
                    .get("height")
                    .and_then(|v| v.as_f64())
                    .unwrap_or(0.0)
                    .round();
                let x = bbox
                    .get("x")
                    .and_then(|v| v.as_f64())
                    .unwrap_or(0.0)
                    .round();
                let y = bbox
                    .get("y")
                    .and_then(|v| v.as_f64())
                    .unwrap_or(0.0)
                    .round();
                lines.push(format!("- Box: {w}x{h} @ ({x}, {y})"));
            }
            let el = d.get("element").unwrap_or(&Value::Null);
            let tag = el.get("tag").and_then(|v| v.as_str()).unwrap_or("?");
            let id = el.get("id").and_then(|v| v.as_str()).unwrap_or("");
            let classes: Vec<String> = el
                .get("classes")
                .and_then(|v| v.as_array())
                .map(|a| {
                    a.iter()
                        .filter_map(|c| c.as_str().map(String::from))
                        .collect()
                })
                .unwrap_or_default();
            let id_part = if !id.is_empty() {
                format!("#{id}")
            } else {
                String::new()
            };
            let class_part = if !classes.is_empty() {
                format!(".{}", classes.join("."))
            } else {
                String::new()
            };
            lines.push(format!("- Element: <{tag}>{id_part}{class_part}"));
            let sel = el
                .get("selectorPath")
                .and_then(|v| v.as_str())
                .unwrap_or("(no selector)");
            lines.push(format!("- Selector: `{sel}`"));
            if let Some(styles) = el.get("computedStyles").and_then(|v| v.as_object()) {
                if !styles.is_empty() {
                    lines.push(format!(
                        "- Styles: {}",
                        serde_json::to_string(styles).unwrap_or_default()
                    ));
                }
            }
            if let Some(note) = d.get("note").and_then(|v| v.as_str()) {
                if !note.is_empty() {
                    lines.push(format!("- Note: {note}"));
                }
            }
        }
        lines.push("\n## Next steps".to_string());
        lines.push("- Style change: `inspect_source(selectorPath)` → `Read` → `style_diff` → `apply_style_patch`".to_string());
        lines.push("- Other change: `inspect_source(selectorPath)` → `Read` → `Edit`".to_string());
        lines.push("- Unsure which tool: call `companion_guide()` once.".to_string());
    }

    if let Some(errs) = msg.get("consoleErrors").and_then(|v| v.as_array()) {
        lines.push(format!("\n## Console Errors ({})", errs.len()));
        for err in errs {
            let level = err.get("level").and_then(|v| v.as_str()).unwrap_or("");
            let message = err.get("message").and_then(|v| v.as_str()).unwrap_or("");
            lines.push(format!("- [{level}] {message}"));
        }
    }
    if let Some(fails) = msg.get("networkFailures").and_then(|v| v.as_array()) {
        lines.push(format!("\n## Network Failures ({})", fails.len()));
        for fail in fails {
            let status = fail.get("status").and_then(|v| v.as_str()).unwrap_or("?");
            let method = fail.get("method").and_then(|v| v.as_str()).unwrap_or("");
            let url = fail.get("url").and_then(|v| v.as_str()).unwrap_or("");
            lines.push(format!("- [{status}] {method} {url}"));
        }
    }
    if let Some(figma_links) = msg.get("figmaLinks").and_then(|v| v.as_array()) {
        lines.push(format!("\n## Figma Designs ({})", figma_links.len()));
        for link in figma_links {
            let label = link.get("label").and_then(|v| v.as_str()).unwrap_or("");
            let url = link.get("url").and_then(|v| v.as_str()).unwrap_or("");
            lines.push(format!("- {label}: {url}"));
        }
    } else if let Some(figma_url) = msg.get("figmaUrl").and_then(|v| v.as_str()) {
        if !figma_url.is_empty() {
            lines.push(format!("\n## Figma Design\n{figma_url}"));
        }
    }
    if let Some(refs) = msg.get("referenceLinks").and_then(|v| v.as_array()) {
        lines.push("\n## Reference Links".to_string());
        for link in refs {
            let label = link.get("label").and_then(|v| v.as_str()).unwrap_or("");
            let url = link.get("url").and_then(|v| v.as_str()).unwrap_or("");
            lines.push(format!("- {label}: {url}"));
        }
    }
    if auto_screenshot_path.is_some() || auto_page_content_path.is_some() {
        lines.push("\n## Auto-captured at send time".to_string());
        if let Some(p) = &auto_screenshot_path {
            lines.push(format!("- Screenshot: {p}"));
        }
        if let Some(p) = &auto_page_content_path {
            lines.push(format!("- Page innerText snapshot: {p}"));
        }
    }
    let context_md = lines.join("\n");

    let user_text = msg
        .get("description")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .split_whitespace()
        .collect::<Vec<&str>>()
        .join(" ");
    let mut blocks: Vec<String> = Vec::new();
    if !user_text.is_empty() {
        blocks.push(format!("📨 [companion] {user_text}"));
    } else {
        blocks.push("📨 Message from browser companion.".to_string());
    }
    blocks.push(String::new());
    blocks.push("<context>".to_string());
    blocks.push(context_md);
    blocks.push("</context>".to_string());
    if !screenshot_paths.is_empty() {
        blocks.push(String::new());
        blocks.push(format!(
            "User-attached screenshot(s): {}",
            screenshot_paths.join(" ")
        ));
    }
    blocks.push(String::new());
    blocks.push("Routing & tool rules: call mcp__crew__companion_guide() if unfamiliar with handling companion annotations.".to_string());

    let short_cmd = blocks.join("\n");

    // Determine if this is the first annotation to this terminal (longer delay)
    let session_id = rec.session_id.clone();
    let first_time = {
        let mut guard = FIRST_ANNOTATION_SEEN.lock().unwrap();
        let set = guard.get_or_insert_with(HashSet::new);
        let was_new = !set.contains(&session_id);
        set.insert(session_id.clone());
        was_new
    };
    let delay_ms = if first_time { 500 } else { 150 };

    if let Err(error) = submit_annotation(&rec, &short_cmd, delay_ms).await {
        if let Ok(mut ids) = RECENT_IDS.lock() {
            if let Some(ids) = ids.as_mut() { ids.remove(ann_id); }
        }
        if super::super::agent_detection::is_after_paste(&error) {
            log::warn!("[annotation] text pasted; submission incomplete; inspect pane before retry");
        } else {
            log::warn!("[annotation] prompt not submitted (blocked or write failure)");
        }
        return serde_json::from_str(&error).unwrap_or_else(|_| json!({"ok": false, "error": "PTY write failed"}));
    }

    // Record dispatch entry
    let task_id = format!(
        "ann-{}-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0),
        uuid::Uuid::new_v4()
            .to_string()
            .chars()
            .take(6)
            .collect::<String>()
    );
    let role = rec.role.lock().await.clone();
    let task_preview = msg
        .get("description")
        .and_then(|v| v.as_str())
        .unwrap_or("(annotation)")
        .trim()
        .split_whitespace()
        .collect::<Vec<&str>>()
        .join(" ")
        .chars()
        .take(80)
        .collect::<String>();
    *rec.last_task.lock().await = task_preview.clone();
    *rec.current_task_id.lock().await = task_id.clone();
    *rec.dispatch_status.lock().await = "dispatched".to_string();
    *rec.task_attempt.lock().await += 1;

    // Ack back to the caller
    if let Some(sink) = caller_sink {
        let ack = json!({
            "type": "annotation_ack",
            "taskId": task_id,
            "worker": role,
            "attempt": *rec.task_attempt.lock().await,
        });
        let mut guard = sink.lock().await;
        if let Some(s) = guard.as_mut() {
            use futures_util::SinkExt;
            let _ = s.send(Message::Text(ack.to_string())).await;
        }
    }

    log::info!(
        "[PTY] annotation prompt sent ({} bytes, delay={}ms, double-enter)",
        short_cmd.len(),
        delay_ms
    );

    json!({ "ok": true, "taskId": task_id, "worker": role })
}

pub async fn handle_trace(msg: &Value, rec: Arc<TerminalRecord>) -> Value {
    let el = msg.get("element").unwrap_or(&Value::Null);
    let text_content = el
        .get("textContent")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    let classes: Vec<String> = el
        .get("classes")
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .take(5)
                .filter_map(|v| v.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default();
    let selector = el
        .get("selectorPath")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let tag = el.get("tag").and_then(|v| v.as_str()).unwrap_or("");
    let data_attrs: Vec<String> = el
        .get("dataAttributes")
        .and_then(|v| v.as_object())
        .map(|m| m.keys().cloned().collect())
        .unwrap_or_default();
    let matched_requests: Vec<Value> = msg
        .get("apiRequests")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let text_fragments: Vec<String> = msg
        .get("textFragments")
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default();
    let total_requests = msg
        .get("totalRequests")
        .and_then(|v| v.as_u64())
        .unwrap_or(matched_requests.len() as u64);

    let mut blocks = Vec::new();
    blocks.push("🔍 [companion] Trace element".to_string());
    blocks.push(String::new());
    blocks.push(format!("Tag: {tag}"));
    if !classes.is_empty() {
        blocks.push(format!("Classes: {}", classes.join(" ")));
    }
    if !selector.is_empty() {
        blocks.push(format!("Selector: {selector}"));
    }
    if !data_attrs.is_empty() {
        blocks.push(format!("Data attributes: {}", data_attrs.join(", ")));
    }
    if !text_content.is_empty() {
        let preview = text_content.chars().take(200).collect::<String>();
        blocks.push(format!("Text: {preview}"));
    }
    if !matched_requests.is_empty() {
        blocks.push(format!(
            "\n## API Requests ({total_requests} total, showing {})",
            matched_requests.len()
        ));
        for req in matched_requests.iter().take(10) {
            let method = req.get("method").and_then(|v| v.as_str()).unwrap_or("");
            let url = req.get("url").and_then(|v| v.as_str()).unwrap_or("");
            let status = req.get("status").and_then(|v| v.as_str()).unwrap_or("?");
            blocks.push(format!("- [{status}] {method} {url}"));
        }
    }
    if !text_fragments.is_empty() {
        blocks.push(format!("\n## Text Fragments ({})", text_fragments.len()));
        for frag in text_fragments.iter().take(5) {
            blocks.push(format!("- {frag}"));
        }
    }

    let prompt = blocks.join("\n");
    if let Err(error) = submit_annotation(&rec, &prompt, 150).await {
        if super::super::agent_detection::is_after_paste(&error) {
            log::warn!("[annotation] trace text pasted; submission incomplete; inspect pane before retry");
        } else {
            log::warn!("[annotation] trace prompt not submitted (blocked or write failure)");
        }
        return serde_json::from_str(&error).unwrap_or_else(|_| json!({"ok": false, "error": "PTY write failed"}));
    }
    json!({ "ok": true })
}

async fn submit_annotation(rec: &TerminalRecord, prompt: &str, delay_ms: u64) -> Result<(), String> {
    rec.agent_write(&format!("{PASTE_BEGIN}{prompt}{PASTE_END}")).await?;
    tokio::time::sleep(Duration::from_millis(delay_ms)).await;
    rec.agent_write("\r").await.map_err(|e| super::super::agent_detection::after_paste(e, false))?;
    tokio::time::sleep(Duration::from_millis(100)).await;
    rec.agent_write("\r").await.map_err(|e| super::super::agent_detection::after_paste(e, true))
}
