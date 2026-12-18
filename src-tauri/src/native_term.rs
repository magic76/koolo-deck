//! Native SwiftTerm terminal views (AppKit NSViews) embedded in the Tauri
//! window, each fed by an existing ws_hub PTY session.
//!
//! Flow: a SwiftTerm view owns no PTY. It receives bytes via `nt_feed` (driven
//! by the session pump) and reports keystrokes through `on_input`, which writes
//! to that view's session.
//!
//! One view per terminal, not one view total. Grid mode shows several panes at
//! once and every one of them is native, so a single global view could only ever
//! serve the focused tile and would have to be re-bound (and the screen replayed)
//! on every switch. Views are keyed by session id and live as long as the pane
//! does; `ctx` carries the view's id so a callback knows which pane fired it.

use std::ffi::c_void;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use tauri::{Emitter, Manager};

pub type NTInputCb = extern "C" fn(*mut c_void, *const u8, usize);
pub type NTResizeCb = extern "C" fn(*mut c_void, i32, i32);
pub type NTPasteCb = extern "C" fn(*mut c_void);
pub type NTDropCb = extern "C" fn(*mut c_void, *const std::ffi::c_char);
pub type NTLinkCb = extern "C" fn(*mut c_void, *const std::ffi::c_char);
/// Cmd+= / Cmd+- / Cmd+0 pressed in a native view: +1 in, -1 out, 0 reset.
pub type NTZoomCb = extern "C" fn(*mut c_void, i32);
/// The pane's grid-zoom button (drawn by the native HUD) was clicked.
pub type NTPaneZoomCb = extern "C" fn(*mut c_void);
/// A metadata tap: an OSC sequence that paints nothing but reports something
/// about the session. Kind 0 = window title (OSC 0/2), 1 = shell cwd (OSC 7).
pub type NTMetaCb = extern "C" fn(*mut c_void, i32, *const std::ffi::c_char);

#[cfg(target_os = "macos")]
extern "C" {
    fn nt_create(
        x: f64,
        y: f64,
        w: f64,
        h: f64,
        window: *mut c_void,
        input_cb: NTInputCb,
        resize_cb: NTResizeCb,
        paste_cb: NTPasteCb,
        drop_cb: NTDropCb,
        link_cb: NTLinkCb,
        zoom_cb: NTZoomCb,
        pane_zoom_cb: NTPaneZoomCb,
        meta_cb: NTMetaCb,
        ctx: *mut c_void,
    ) -> *mut c_void;
    fn nt_feed(handle: *mut c_void, bytes: *const u8, len: usize);
    fn nt_refresh(handle: *mut c_void);
    fn nt_set_font(handle: *mut c_void, size: f64, family: *const std::ffi::c_char);
    fn nt_set_opacity(handle: *mut c_void, alpha: f64);
    fn nt_set_corner(handle: *mut c_void, radius: f64, mask: i32);
    fn nt_set_hud(handle: *mut c_void, json: *const std::ffi::c_char);
    fn nt_set_frame(handle: *mut c_void, x: f64, y: f64, w: f64, h: f64);
    fn nt_set_hidden(handle: *mut c_void, hidden: bool);
    fn nt_toggle_detach(handle: *mut c_void);
    fn nt_focus(handle: *mut c_void);
    fn nt_capture(handle: *mut c_void) -> *mut std::ffi::c_char;
    fn nt_view_state(handle: *mut c_void) -> i64;
    fn nt_render_html_jpeg(html: *const std::ffi::c_char, width: f64) -> *mut std::ffi::c_char;
    fn nt_activate_app();
    fn nt_free_string(ptr: *mut std::ffi::c_char);
    fn nt_destroy(handle: *mut c_void);
}

/// The native AppKit bridge is only built on macOS. Keep the Rust API available
/// to Linux smoke binaries while making native-view operations inert there.
#[cfg(not(target_os = "macos"))]
#[allow(dead_code)]
unsafe extern "C" fn nt_create(
    _x: f64,
    _y: f64,
    _w: f64,
    _h: f64,
    _window: *mut c_void,
    _input_cb: NTInputCb,
    _resize_cb: NTResizeCb,
    _paste_cb: NTPasteCb,
    _drop_cb: NTDropCb,
    _link_cb: NTLinkCb,
    _zoom_cb: NTZoomCb,
    _pane_zoom_cb: NTPaneZoomCb,
    _meta_cb: NTMetaCb,
    _ctx: *mut c_void,
) -> *mut c_void {
    std::ptr::null_mut()
}

#[cfg(not(target_os = "macos"))]
unsafe extern "C" fn nt_feed(_handle: *mut c_void, _bytes: *const u8, _len: usize) {}

#[cfg(not(target_os = "macos"))]
unsafe extern "C" fn nt_refresh(_handle: *mut c_void) {}

#[cfg(not(target_os = "macos"))]
unsafe extern "C" fn nt_set_font(
    _handle: *mut c_void,
    _size: f64,
    _family: *const std::ffi::c_char,
) {
}

#[cfg(not(target_os = "macos"))]
unsafe extern "C" fn nt_set_opacity(_handle: *mut c_void, _alpha: f64) {}

#[cfg(not(target_os = "macos"))]
unsafe extern "C" fn nt_set_corner(_handle: *mut c_void, _radius: f64, _mask: i32) {}

#[cfg(not(target_os = "macos"))]
unsafe extern "C" fn nt_set_hud(_handle: *mut c_void, _json: *const std::ffi::c_char) {}

#[cfg(not(target_os = "macos"))]
unsafe extern "C" fn nt_set_frame(
    _handle: *mut c_void,
    _x: f64,
    _y: f64,
    _w: f64,
    _h: f64,
) {
}

#[cfg(not(target_os = "macos"))]
unsafe extern "C" fn nt_set_hidden(_handle: *mut c_void, _hidden: bool) {}

#[cfg(not(target_os = "macos"))]
unsafe extern "C" fn nt_toggle_detach(_handle: *mut c_void) {}

#[cfg(not(target_os = "macos"))]
unsafe extern "C" fn nt_focus(_handle: *mut c_void) {}

#[cfg(not(target_os = "macos"))]
unsafe extern "C" fn nt_capture(_handle: *mut c_void) -> *mut std::ffi::c_char {
    std::ptr::null_mut()
}

#[cfg(not(target_os = "macos"))]
unsafe extern "C" fn nt_view_state(_handle: *mut c_void) -> i64 {
    -1
}

#[cfg(not(target_os = "macos"))]
unsafe extern "C" fn nt_render_html_jpeg(
    _html: *const std::ffi::c_char,
    _width: f64,
) -> *mut std::ffi::c_char {
    std::ptr::null_mut()
}

#[cfg(not(target_os = "macos"))]
unsafe extern "C" fn nt_activate_app() {}

#[cfg(not(target_os = "macos"))]
unsafe extern "C" fn nt_free_string(_ptr: *mut std::ffi::c_char) {}

#[cfg(not(target_os = "macos"))]
unsafe extern "C" fn nt_destroy(_handle: *mut c_void) {}

/// One embedded terminal view.
///
/// `handle` is the opaque bridge pointer stored as a `usize` so the struct stays
/// `Send` — the pointer is only ever dereferenced by the Swift side, and every
/// `nt_*` entry point marshals to the main thread itself.
struct NativeView {
    /// Handed to Swift as `ctx`, so a callback can say which view it came from.
    /// A monotonic counter rather than the handle: a destroyed view's id simply
    /// misses the lookup, where a recycled address would hit the wrong pane.
    id: u64,
    handle: usize,
    session: String,
    /// Emitting to the renderer needs an AppHandle, and a C callback only
    /// carries `ctx` (the id), so each view keeps its own.
    app: tauri::AppHandle,
    /// A rebind is building its replay. Live chunks are buffered into `pending`
    /// rather than fed, so a chunk can never be dropped in the snapshot window
    /// (a dropped escape sequence desyncs the TUI's parser permanently; a
    /// duplicate is merely redrawn).
    rebinding: bool,
    pending: Vec<String>,
}

/// Every live view. A `Vec` with linear scans rather than a map: N is the number
/// of visible panes, and both lookups that matter (by session for feeds, by id
/// for callbacks) are one-liners over it.
fn views() -> &'static Mutex<Vec<NativeView>> {
    static V: OnceLock<Mutex<Vec<NativeView>>> = OnceLock::new();
    V.get_or_init(|| Mutex::new(Vec::new()))
}

static NEXT_ID: AtomicU64 = AtomicU64::new(1);

/// Session that owns the view a callback fired from.
fn app_for_ctx(ctx: *mut c_void) -> Option<tauri::AppHandle> {
    let id = ctx as u64;
    let guard = views().lock().ok()?;
    guard.iter().find(|v| v.id == id).map(|v| v.app.clone())
}

fn session_for_ctx(ctx: *mut c_void) -> Option<String> {
    let id = ctx as u64;
    let guard = views().lock().ok()?;
    guard
        .iter()
        .find(|v| v.id == id)
        .map(|v| v.session.clone())
}

/// Called from the pump for every output chunk. Cheap no-op unless some view is
/// bound to this session.
pub fn feed_if_active(session_id: &str, chunk: &str) {
    if chunk.is_empty() {
        return;
    }
    // Hold the lock across nt_feed. `native_term_show` binds and feeds the replay
    // under the same lock, so neither can interleave with a live chunk.
    let Ok(mut guard) = views().lock() else { return };
    let Some(view) = guard.iter_mut().find(|v| v.session == session_id) else {
        return;
    };
    if view.rebinding {
        view.pending.push(chunk.to_string());
        return;
    }
    unsafe { nt_feed(view.handle as *mut c_void, chunk.as_ptr(), chunk.len()) }
}

fn write_to_session(sid: String, text: Vec<u8>) {
    if sid.is_empty() || text.is_empty() {
        return;
    }
    let Some(store) = crate::ws_hub::global_store() else {
        return;
    };
    tauri::async_runtime::spawn(async move {
        if let Some(rec) = store.find(&sid).await {
            rec.pty.mark_seen();
            let _ = rec.pty.write_bytes(&text).await;
        }
    });
}

extern "C" fn on_input(ctx: *mut c_void, ptr: *const u8, len: usize) {
    if ptr.is_null() || len == 0 {
        return;
    }
    // Keep the raw bytes: SwiftTerm hands us an ArraySlice<UInt8> and it is not
    // guaranteed to be valid UTF-8 (a multi-byte glyph can span two callbacks,
    // 8-bit Option+key, some IMEs). Lossy conversion would inject U+FFFD.
    let data = unsafe { std::slice::from_raw_parts(ptr, len) }.to_vec();
    let Some(sid) = session_for_ctx(ctx) else { return };
    write_to_session(sid, data);
}

/// Cmd+Shift+V: reuse the app's paste-image-as-path flow (writes the clipboard
/// image to ~/.koolo-deck/paste and converts to JPEG), then drop `@path ` into
/// that view's PTY — same behaviour as the webview's key handler.
extern "C" fn on_paste_image(ctx: *mut c_void) {
    let Some(sid) = session_for_ctx(ctx) else { return };
    tauri::async_runtime::spawn(async move {
        let path = match crate::commands_spawn::paste_image_as_path() {
            Ok(v) if v.get("ok").and_then(|b| b.as_bool()) == Some(true) => {
                v.get("path").and_then(|p| p.as_str()).map(|s| s.to_string())
            }
            _ => None,
        };
        let Some(path) = path else { return };
        let Some(store) = crate::ws_hub::global_store() else {
            return;
        };
        if let Some(rec) = store.find(&sid).await {
            // Trailing space so Claude Code treats it as a complete @-attachment.
            rec.pty.mark_seen();
            let _ = rec.pty.write(&format!("@{path} ")).await;
        }
    });
}

fn cstr_to_string(p: *const std::ffi::c_char) -> String {
    if p.is_null() {
        return String::new();
    }
    unsafe { std::ffi::CStr::from_ptr(p) }
        .to_string_lossy()
        .into_owned()
}

/// Mirrors the webview's shellQuotePath: single-quote wrap, `'` → `'\''`.
fn shell_quote(path: &str) -> String {
    format!("'{}'", path.replace('\'', "'\\''"))
}

/// Files dropped on a native view → shell-quoted, bracketed-pasted into that
/// view's PTY, exactly like the webview's drop handler.
extern "C" fn on_drop_files(ctx: *mut c_void, ptr: *const std::ffi::c_char) {
    let raw = cstr_to_string(ptr);
    if raw.is_empty() {
        return;
    }
    // A sidebar role card, not files: the webview's own drop listener on the
    // pane is under the native view and never fires, so the card arrives here
    // as a pasteboard string instead. Which slot it lands in is renderer state,
    // so forward it rather than deciding here. Dropped paths are absolute, so
    // the prefix can't collide.
    if raw.starts_with("crew:") {
        let Some(app) = app_for_ctx(ctx) else { return };
        let Some(sid) = session_for_ctx(ctx) else { return };
        // Forwarded verbatim so the renderer parses the card payload with the
        // one regex it already uses for the webview drop path.
        let _ = app.emit(
            "native-role-drop",
            serde_json::json!({ "sessionId": sid, "payload": raw }),
        );
        return;
    }
    let quoted: Vec<String> = raw
        .split('\n')
        .filter(|s| !s.is_empty())
        .map(shell_quote)
        .collect();
    if quoted.is_empty() {
        return;
    }
    let Some(sid) = session_for_ctx(ctx) else { return };
    let text = format!("\x1b[200~{}\x1b[201~", quoted.join(" "));
    write_to_session(sid, text.into_bytes());
}

/// OSC-8 / detected link clicks → the app's open_external, not NSWorkspace.
extern "C" fn on_open_link(_ctx: *mut c_void, ptr: *const std::ffi::c_char) {
    let url = cstr_to_string(ptr);
    if url.is_empty() {
        return;
    }
    // Not `let _ =`: this is the end of a user-visible gesture, so a failure
    // here is the difference between "the click did nothing" and a diagnosable
    // error. Swallowing it is what made this untraceable the first time.
    if let Err(e) = crate::commands_misc::open_external(serde_json::json!({ "url": url })) {
        log::warn!("[native-term] open link failed: {e}");
    } else {
        log::info!("[native-term] opened link {url}");
    }
}

/// Font zoom from the terminal's key handler. The renderer owns the size — it
/// persists it and pushes it back to every view — so this only reports the
/// delta instead of resizing here, which would be reverted on the next poll.
extern "C" fn on_zoom(ctx: *mut c_void, delta: i32) {
    let Some(app) = app_for_ctx(ctx) else { return };
    let _ = app.emit("native-zoom", serde_json::json!({ "delta": delta }));
}

/// The pane's grid-zoom button was clicked. Which pane is zoomed is renderer
/// state (it hides the other tiles), so report the pane and let it decide.
extern "C" fn on_pane_zoom(ctx: *mut c_void) {
    let Some(app) = app_for_ctx(ctx) else { return };
    let Some(sid) = session_for_ctx(ctx) else { return };
    let _ = app.emit("native-pane-zoom", serde_json::json!({ "sessionId": sid }));
}

/// A metadata tap from the native view — the facts an OSC sequence carries but
/// paints nothing for. Both end up on the pane card, which the renderer owns,
/// so this only forwards them.
///
/// These are the two things the hidden webview terminal was still being kept
/// alive to parse: with the native view reporting them, it is no longer the
/// only thing reading the byte stream for anything but pixels.
extern "C" fn on_meta(ctx: *mut c_void, kind: i32, value: *const std::ffi::c_char) {
    let kind = match kind {
        0 => "title",
        1 => "cwd",
        // A click: the view took first responder. Carries no value — it is the
        // arrival that matters — so it is the one kind allowed to be empty.
        2 => "focused",
        // A detached pane's window was closed and the view is back in the main
        // window; the renderer takes its geometry over again.
        3 => "reattached",
        // The pane's preset button: the renderer parks the views and opens the
        // quick-actions menu for this session.
        4 => "presets",
        other => {
            log::warn!("[native-term] unknown meta kind {other}");
            return;
        }
    };
    // Copy the string out before returning: it belongs to the Swift frame that
    // called us and is gone the moment this function does.
    let value = cstr_to_string(value);
    if value.is_empty() && kind != "focused" && kind != "reattached" {
        return;
    }
    // Deferred because of which thread this is, not because of any lock we
    // hold. `nt_feed` dispatches onto the main queue, so the parse that found
    // this OSC is running there — the same serial queue that delivers
    // keystrokes and drives every redraw. A title is rewritten as often as the
    // agent changes what it is doing, and doing a global-mutex acquire plus a
    // Tauri emit on the main queue at that rate piles work onto the exact path
    // that makes a busy pane feel slow.
    let id = ctx as u64;
    tauri::async_runtime::spawn(async move {
        let ctx = id as *mut c_void;
        let Some(app) = app_for_ctx(ctx) else { return };
        let Some(sid) = session_for_ctx(ctx) else { return };
        let _ = app.emit(
            "native-term-meta",
            serde_json::json!({ "sessionId": sid, "kind": kind, "value": value }),
        );
    });
}

/// What a pane's view last asked for, and what its PTY was last told.
///
/// Dragging the window edge emits one size change per frame. Every one of them
/// used to spawn a task that resized the PTY immediately, which is wrong twice
/// over. The tasks race, so the last `TIOCSWINSZ` to land is not necessarily
/// the final size — and `Pty::resize` uses `try_lock`, so any of them can be
/// dropped outright while a read holds the master, leaving the CLI rendering
/// for a width the terminal no longer has. And each one raises SIGWINCH, so a
/// full-screen TUI repaints its whole static region once per frame of the drag.
struct ResizeState {
    want: (u16, u16),
    sent: Option<(u16, u16)>,
    /// Bumped by every event. A task holding a stale generation has been
    /// superseded by a later size and does nothing, which is what collapses a
    /// drag into the single resize the user actually stopped on.
    generation: u64,
}

fn resize_states() -> &'static Mutex<std::collections::HashMap<String, ResizeState>> {
    static R: OnceLock<Mutex<std::collections::HashMap<String, ResizeState>>> = OnceLock::new();
    R.get_or_init(|| Mutex::new(std::collections::HashMap::new()))
}

/// How long a pane must hold one size before the PTY hears about it. Long
/// enough to swallow a drag, short enough that letting go feels immediate —
/// the view itself reflows at once either way, since it owns the screen model.
const RESIZE_SETTLE_MS: u64 = 80;

extern "C" fn on_resize(ctx: *mut c_void, cols: i32, rows: i32) {
    if cols <= 0 || rows <= 0 {
        return;
    }
    let Some(sid) = session_for_ctx(ctx) else { return };
    let Some(store) = crate::ws_hub::global_store() else {
        return;
    };
    let want = (cols as u16, rows as u16);
    let generation = {
        let Ok(mut states) = resize_states().lock() else { return };
        let st = states.entry(sid.clone()).or_insert(ResizeState {
            want,
            sent: None,
            generation: 0,
        });
        st.want = want;
        st.generation += 1;
        st.generation
    };
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(RESIZE_SETTLE_MS)).await;
        let target = {
            let Ok(mut states) = resize_states().lock() else { return };
            let Some(st) = states.get_mut(&sid) else { return };
            if st.generation != generation {
                return;
            }
            if st.sent == Some(st.want) {
                return;
            }
            st.sent = Some(st.want);
            st.want
        };
        let Some(rec) = store.find(&sid).await else { return };
        // Retry rather than drop: the master is only ever briefly unavailable
        // (a read in flight), and a lost resize is not a cosmetic miss — the
        // CLI keeps drawing for the old width until something else moves.
        let mut last_err = None;
        for _ in 0..5 {
            match rec.pty.resize(target.0, target.1) {
                Ok(()) => {
                    log::info!("[resize] session={sid} {}x{}", target.0, target.1);
                    return;
                }
                Err(e) => last_err = Some(e),
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        if let Ok(mut states) = resize_states().lock() {
            if let Some(st) = states.get_mut(&sid) {
                st.sent = None;
            }
        }
        log::warn!(
            "[resize] session={sid} {}x{} gave up: {}",
            target.0,
            target.1,
            last_err.map(|e| e.to_string()).unwrap_or_default()
        );
    });
}

/// `mask`: bit 0 = top-left, bit 1 = bottom-left — which of the container's
/// rounded corners this particular pane sits in. The renderer works it out from
/// the DOM, since only it knows where each tile landed.
fn apply_corner(handle: usize, radius: f64, mask: i32) {
    if handle == 0 {
        return;
    }
    unsafe { nt_set_corner(handle as *mut c_void, radius.max(0.0), mask) };
}

fn apply_opacity(handle: usize, alpha: f64) {
    if handle == 0 {
        return;
    }
    unsafe { nt_set_opacity(handle as *mut c_void, alpha.clamp(0.0, 1.0)) };
}

fn apply_font(handle: usize, size: f64, family: &str) {
    if handle == 0 {
        return;
    }
    let c = std::ffi::CString::new(family).ok();
    let ptr = c.as_ref().map(|s| s.as_ptr()).unwrap_or(std::ptr::null());
    unsafe { nt_set_font(handle as *mut c_void, size, ptr) };
}

/// The handle bound to `session`, or 0. Used by the one-shot setters, which have
/// nothing to do when the pane they name has no view (yet).
fn handle_for(session: &str) -> usize {
    views()
        .lock()
        .ok()
        .and_then(|g| g.iter().find(|v| v.session == session).map(|v| v.handle))
        .unwrap_or(0)
}

/// Bring the app to the front. The renderer builds the panes, and a
/// backgrounded WebKit process runs its timers slowly enough that waiting for
/// one can time out.
pub fn activate_app() {
    unsafe { nt_activate_app() }
}

/// Whether this session currently has a view on screen. Used to wait for a
/// pane that was just asked to come forward, rather than guessing at a delay.
pub fn session_has_view(session: &str) -> bool {
    handle_for(session) != 0
}

/// A JPEG of just this session's pane, base64, or None when it has no view.
///
/// The lock is dropped before the FFI hop: `nt_capture` has to marshal to the
/// main thread synchronously (it returns a value), and holding the registry
/// across that is the same deadlock shape `native_term_show` documents.
pub fn capture_session_jpeg_base64(session: &str) -> Option<String> {
    let handle = handle_for(session);
    if handle == 0 {
        return None;
    }
    let raw = unsafe { nt_capture(handle as *mut c_void) };
    if raw.is_null() {
        return None;
    }
    let encoded = cstr_to_string(raw);
    unsafe { nt_free_string(raw) };
    if encoded.is_empty() {
        None
    } else {
        Some(encoded)
    }
}

/// A page of HTML laid out `width` CSS px wide and photographed at its full
/// height, as a base64 JPEG. Blocks until WebKit has painted (seconds), so
/// call it from a blocking thread, never from the main one.
pub fn render_html_jpeg_base64(html: &str, width: f64) -> Option<String> {
    let html = std::ffi::CString::new(html).ok()?;
    let raw = unsafe { nt_render_html_jpeg(html.as_ptr(), width) };
    if raw.is_null() {
        return None;
    }
    let encoded = cstr_to_string(raw);
    unsafe { nt_free_string(raw) };
    Some(encoded).filter(|s| !s.is_empty())
}

/// Width, height, hidden, attached-to-a-window — what the pane looked like at
/// the moment a capture came back empty. Only meaningful next to that failure:
/// a view that exists but has not been laid out has nothing to draw, and the
/// null `nt_capture` returns cannot say which guard declined.
pub fn session_view_state(session: &str) -> Option<(u32, u32, bool, bool)> {
    let handle = handle_for(session);
    if handle == 0 {
        return None;
    }
    let packed = unsafe { nt_view_state(handle as *mut c_void) };
    if packed < 0 {
        return None;
    }
    Some((
        ((packed >> 48) & 0xffff) as u32,
        ((packed >> 32) & 0xffff) as u32,
        packed & 1 != 0,
        packed & 2 != 0,
    ))
}

fn arg_session(args: &serde_json::Value) -> String {
    args.get("session_id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string()
}

/// Create (or reposition) this session's view over a CSS-pixel rect.
///
/// The rect arrives already flipped into AppKit's bottom-left origin — the
/// renderer does it with `window.innerHeight` so both ends share one coordinate
/// space and neither has to know the other's.
#[tauri::command]
pub async fn native_term_show(window: tauri::Window, args: serde_json::Value) -> Result<(), String> {
    // Renderer goes through the ipc shim, which wraps payloads as { args: {...} }.
    let session_id = arg_session(&args);
    let f = |k: &str| args.get(k).and_then(|v| v.as_f64()).unwrap_or(0.0);
    let (x, y, w, h) = (f("x"), f("y"), f("w"), f("h"));
    let font_size = args.get("font_size").and_then(|v| v.as_f64()).unwrap_or(12.0);
    let font_family = args
        .get("font_family")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let opacity = args.get("opacity").and_then(|v| v.as_f64()).unwrap_or(1.0);
    let corner = args.get("corner").and_then(|v| v.as_f64()).unwrap_or(0.0);
    let corner_mask = args
        .get("corner_mask")
        .and_then(|v| v.as_i64())
        .unwrap_or(0) as i32;
    if session_id.is_empty() || w < 2.0 || h < 2.0 {
        log::warn!("[native-term] show rejected: session={session_id:?} rect={w}x{h}");
        return Err("native_term_show: bad session_id/rect".into());
    }

    #[cfg(not(target_os = "macos"))]
    {
        let _ = (window, x, y, w, h, font_size, font_family, opacity, corner, corner_mask);
        return Err("native terminal is macOS-only".into());
    }

    #[cfg(target_os = "macos")]
    {
        // The renderer measures in webview CSS pixels; AppKit places the view in
        // the window's content view. If those two boxes are not the same size,
        // every rect is short by the difference and the uncovered strip shows
        // straight through the transparent window.
        if let (Ok(size), Ok(scale)) = (window.inner_size(), window.scale_factor()) {
            log::info!(
                "[native-term] window inner={}x{} scale={scale} logical={}x{}",
                size.width,
                size.height,
                size.width as f64 / scale,
                size.height as f64 / scale
            );
        }
        // A view that already exists keeps its screen: it has been parsing this
        // session's stream all along, so there is nothing to replay and nothing
        // to reset. Only a freshly created one needs the buffered tail.
        let mut created = false;
        let handle;
        // --- sync section: no raw pointer may live across the await below ---
        {
            let win_ptr = window.ns_window().map_err(|e| {
                log::warn!("[native-term] ns_window failed: {e}");
                e.to_string()
            })?;
            // Look the view up, then let the lock go. `nt_create` blocks on the
            // main thread (it has to: it returns a handle), and holding the
            // registry across it parks every `feed_if_active` on the pump thread
            // behind a call that is itself waiting for AppKit. Nothing good
            // comes of a lock held across a blocking FFI hop.
            let existing = {
                let Ok(guard) = views().lock() else {
                    return Err("native_term_show: view registry poisoned".into());
                };
                guard
                    .iter()
                    .find(|v| v.session == session_id)
                    .map(|v| v.handle)
            };
            match existing {
                Some(existing_handle) => {
                    handle = existing_handle;
                    unsafe {
                        nt_set_hidden(handle as *mut c_void, false);
                        nt_set_frame(handle as *mut c_void, x, y, w, h);
                    }
                }
                None => {
                    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
                    let hnd = unsafe {
                        nt_create(
                            x,
                            y,
                            w,
                            h,
                            win_ptr,
                            on_input,
                            on_resize,
                            on_paste_image,
                            on_drop_files,
                            on_open_link,
                            on_zoom,
                            on_pane_zoom,
                            on_meta,
                            id as *mut c_void,
                        )
                    };
                    if hnd.is_null() {
                        log::warn!("[native-term] nt_create returned null for {session_id}");
                        return Err("nt_create returned null".into());
                    }
                    log::info!(
                        "[native-term] created view id={id} session={session_id} \
                         x={x} y={y} w={w} h={h} right={} top={}",
                        x + w,
                        y + h
                    );
                    handle = hnd as usize;
                    created = true;
                    let Ok(mut guard) = views().lock() else {
                        return Err("native_term_show: view registry poisoned".into());
                    };
                    // Another call may have registered this session while the
                    // lock was down. Keep the first one and drop ours rather
                    // than leaving two views stacked on the same pane.
                    if guard.iter().any(|v| v.session == session_id) {
                        log::info!("[native-term] duplicate create for {session_id}, dropping id={id}");
                        unsafe { nt_destroy(handle as *mut c_void) };
                        return Ok(());
                    }
                    guard.push(NativeView {
                        id,
                        handle,
                        session: session_id.clone(),
                        app: window.app_handle().clone(),
                        // Buffer live chunks until the replay below has landed.
                        rebinding: true,
                        pending: Vec::new(),
                    });
                }
            }
            apply_font(handle, font_size, &font_family);
            apply_opacity(handle, opacity);
            apply_corner(handle, corner, corner_mask);
        }

        if !created {
            // Repositioning an existing view. Re-assert geometry: an identical
            // frame is a no-op for AppKit, so nothing would re-derive cols/rows.
            unsafe { nt_refresh(handle as *mut c_void) };
            return Ok(());
        }

        // --- await: snapshot the tail (no pointers, no lock held) ---
        let mut replay = String::new();
        if let Some(store) = crate::ws_hub::global_store() {
            if let Some(rec) = store.find(&session_id).await {
                let buf = rec.output_buffer.lock().await;
                let take = buf.len().saturating_sub(300);
                replay = buf.range(take..).cloned().collect::<String>();
            }
        }

        // --- sync: feed the replay, then drain whatever arrived meanwhile. All
        // under the lock that feed_if_active also takes, so a live chunk cannot
        // interleave with the replay. A chunk caught by both the snapshot and
        // `pending` is fed twice — a benign redraw, and strictly better than
        // dropping bytes mid-escape-sequence.
        if let Ok(mut guard) = views().lock() {
            if let Some(view) = guard.iter_mut().find(|v| v.session == session_id) {
                unsafe {
                    if !replay.is_empty() {
                        nt_feed(view.handle as *mut c_void, replay.as_ptr(), replay.len());
                    }
                    for c in view.pending.drain(..) {
                        nt_feed(view.handle as *mut c_void, c.as_ptr(), c.len());
                    }
                    nt_refresh(view.handle as *mut c_void);
                }
                view.rebinding = false;
            }
        }
        Ok(())
    }
}

#[tauri::command]
pub async fn native_term_set_rect(args: serde_json::Value) -> Result<(), String> {
    let handle = handle_for(&arg_session(&args));
    if handle == 0 {
        return Ok(());
    }
    let f = |k: &str| args.get(k).and_then(|v| v.as_f64()).unwrap_or(0.0);
    let (x, y, w, h) = (f("x"), f("y"), f("w"), f("h"));
    // Which corners the container rounds depends on where the tile landed, so a
    // relayout can move the curve from one pane to another without any view
    // being created or destroyed. Re-apply it with the geometry it belongs to.
    if let Some(radius) = args.get("corner").and_then(|v| v.as_f64()) {
        let mask = args
            .get("corner_mask")
            .and_then(|v| v.as_i64())
            .unwrap_or(0) as i32;
        apply_corner(handle, radius, mask);
    }
    // Y is already in AppKit's bottom-left origin (renderer flips it).
    unsafe {
        nt_set_frame(handle as *mut c_void, x, y, w, h);
        // An identical frame is a no-op for AppKit, so re-asserting the same
        // rect wouldn't re-derive geometry — force it every time.
        nt_refresh(handle as *mut c_void);
    }
    Ok(())
}

/// Take a pane off screen without destroying it. The view keeps parsing its
/// session, so showing it again is a frame change rather than a replay.
#[tauri::command]
pub async fn native_term_hide(args: serde_json::Value) -> Result<(), String> {
    let handle = handle_for(&arg_session(&args));
    if handle != 0 {
        unsafe { nt_set_hidden(handle as *mut c_void, true) };
    }
    Ok(())
}

#[tauri::command]
pub async fn native_term_set_font(args: serde_json::Value) -> Result<(), String> {
    let handle = handle_for(&arg_session(&args));
    if handle == 0 {
        return Ok(());
    }
    let size = args.get("font_size").and_then(|v| v.as_f64()).unwrap_or(12.0);
    let family = args
        .get("font_family")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    apply_font(handle, size, family);
    Ok(())
}

/// Mirror the webview's `.pane-card` text into the native top-right HUD. The
/// renderer sends what its own card already renders, so the two can't drift.
#[tauri::command]
pub async fn native_term_set_hud(args: serde_json::Value) -> Result<(), String> {
    let handle = handle_for(&arg_session(&args));
    if handle == 0 {
        return Ok(());
    }
    // Passed through as JSON so richer card content (per-span colours, the team
    // accent) survives the FFI without a growing parameter list.
    let json = serde_json::to_string(&args).unwrap_or_default();
    match std::ffi::CString::new(json) {
        Ok(c) => unsafe { nt_set_hud(handle as *mut c_void, c.as_ptr()) },
        Err(_) => return Ok(()),
    }
    Ok(())
}

/// Move the pane into a window of its own, or put it back. Focus stays shared
/// (the renderer still owns which pane is active), which is what makes this
/// cheap: only the view's parent changes.
#[tauri::command]
pub async fn native_term_detach(args: serde_json::Value) -> Result<(), String> {
    let handle = handle_for(&arg_session(&args));
    if handle == 0 {
        return Ok(());
    }
    unsafe { nt_toggle_detach(handle as *mut c_void) };
    Ok(())
}

#[tauri::command]
pub async fn native_term_set_opacity(args: serde_json::Value) -> Result<(), String> {
    let handle = handle_for(&arg_session(&args));
    if handle == 0 {
        return Ok(());
    }
    let alpha = args.get("opacity").and_then(|v| v.as_f64()).unwrap_or(1.0);
    apply_opacity(handle, alpha);
    Ok(())
}

#[tauri::command]
pub async fn native_term_focus(args: serde_json::Value) -> Result<(), String> {
    let handle = handle_for(&arg_session(&args));
    if handle != 0 {
        unsafe { nt_focus(handle as *mut c_void) };
    }
    Ok(())
}

/// Tear down one pane's view, or every view when `session_id` is absent.
///
/// Removing the entry first is what makes a late callback safe: `session_for_ctx`
/// and `feed_if_active` both look the view up by id or session, so anything
/// still in flight from the Swift side lands on an empty lookup instead of a
/// freed handle.
#[tauri::command]
pub async fn native_term_destroy(args: serde_json::Value) -> Result<(), String> {
    let session = arg_session(&args);
    if let Ok(mut states) = resize_states().lock() {
        if session.is_empty() {
            states.clear();
        } else {
            states.remove(&session);
        }
    }
    let doomed: Vec<usize> = {
        let Ok(mut guard) = views().lock() else {
            return Ok(());
        };
        if session.is_empty() {
            guard.drain(..).map(|v| v.handle).collect()
        } else {
            let mut out = Vec::new();
            guard.retain(|v| {
                if v.session == session {
                    out.push(v.handle);
                    false
                } else {
                    true
                }
            });
            out
        }
    };
    for h in doomed {
        unsafe { nt_destroy(h as *mut c_void) };
    }
    Ok(())
}
