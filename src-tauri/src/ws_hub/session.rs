// Session map + orphan reclaim — replaces state.ts allTerminals + orphanedShells.
//
// Reader-pool design (A3): the PTY reader thread pushes to an mpsc channel;
// a per-session pump task (tied to PTY lifetime, NOT connection lifetime)
// forwards chunks to `ws_sink` (an Arc<Mutex<Option<WsSink>>>) + the hot
// buffer. Connections come and go by swapping that Option; the pump and
// reader never restart. Adopt = set ws_sink = Some(new_sink) + replay
// recent_output. No clearCallbacks/re-thread needed.

use std::collections::HashMap;
use std::collections::VecDeque;
use std::sync::Arc;
use std::time::{Duration, Instant};

use futures_util::SinkExt;
use serde_json::json;
use tokio::sync::Mutex;
use tokio::task::JoinHandle;
use tokio_tungstenite::tungstenite::Message;

use crate::ws_hub::pty::Pty;

pub const GRACE_PERIOD: Duration = Duration::from_secs(60);
pub const MAX_REPLAY_LINES: usize = 2000;
pub const MAX_BUFFER_CHUNKS: usize = 2000;
pub const MAX_BUFFER_BYTES: usize = 50 * 1024 * 1024;
const ROLE_BIND_TIMEOUT_MS: u64 = 5_000;
const ROLE_BIND_POLL: Duration = Duration::from_millis(50);

fn role_bind_timeout() -> Duration {
    let ms = std::env::var("CREW_DECK_ROLE_BIND_TIMEOUT_MS")
        .ok()
        .and_then(|value| value.parse::<u64>().ok())
        .filter(|ms| *ms > 0)
        .unwrap_or(ROLE_BIND_TIMEOUT_MS);
    Duration::from_millis(ms.min(60_000))
}

pub const TERM_RESET: &str =
    "\x1b[?1049l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1015l\x1b[0m";

pub type WsSink = futures_util::stream::SplitSink<
    tokio_tungstenite::WebSocketStream<tokio::net::TcpStream>,
    Message,
>;

type SinkArc = Arc<Mutex<Option<WsSink>>>;

#[derive(Default)]
pub struct PersonaLaunchState {
    pub generation: u64,
    pub launched: bool,
    pub cli: Option<&'static str>,
    pub initial_prompt: bool,
    pub resumed: bool,
    pub confirmed: bool,
    mcp_connections: usize,
    injected_at: Option<Instant>,
}

impl PersonaLaunchState {
    /// Identical launch frames are retransmissions, not new CLI processes.
    /// On the first frame an already-connected proxy belongs to this PTY.
    /// A different subsequent command invalidates the old Persona generation,
    /// not the PTY's live MCP connections. Only connect/disconnect owns ready.
    pub fn begin(&mut self, initial_prompt: bool, resumed: bool, duplicate: bool) -> bool {
        if self.launched && duplicate { return false; }
        if self.launched {
            self.generation = self.generation.wrapping_add(1);
            self.confirmed = false;
            self.injected_at = None;
        }
        self.launched = true;
        self.initial_prompt = initial_prompt;
        self.resumed = resumed;
        true
    }

    pub fn attach_mcp(&mut self) {
        self.mcp_connections += 1;
    }

    pub fn detach_mcp(&mut self) {
        self.mcp_connections = self.mcp_connections.saturating_sub(1);
    }

    pub fn mcp_ready(&self) -> bool { self.mcp_connections > 0 }

    pub fn needs_reload(&self) -> bool {
        self.launched && !self.resumed && !self.confirmed
    }

    pub fn allows_startup_injection(&self) -> bool {
        !self.initial_prompt && !self.resumed && !self.confirmed
    }

    fn allows_injection(&self, source: &str) -> bool {
        match source {
            "clear" => true,
            "reload" => self.mcp_ready() && self.needs_reload(),
            "startup" | "" => self.allows_startup_injection(),
            _ => true, // retain explicit legacy/manual requests
        }
    }

    pub fn clear_context(&mut self) {
        // /clear is a fresh context, including in a resumed CLI.
        self.launched = true;
        self.resumed = false;
        self.confirmed = false;
    }

    pub fn confirm(&mut self, generation: u64) -> bool {
        if self.generation != generation { return false; }
        self.confirmed = true;
        true
    }
}

pub struct TerminalRecord {
    pub session_id: String,
    pub pty: Arc<Pty>,
    pub role: Mutex<String>,
    pub cwd: Mutex<String>,
    pub ws_sink: SinkArc,
    pub output_buffer: Mutex<VecDeque<String>>,
    pub output_start_chunk: Mutex<usize>,
    pub output_buffer_bytes: Mutex<usize>,
    pub killed_by_user: Mutex<bool>,
    pub _pump: Mutex<Option<JoinHandle<()>>>,
    pub progress_log: Mutex<Vec<String>>,
    pub last_progress_at: Mutex<u64>,
    pub current_task_id: Mutex<String>,
    pub dispatch_status: Mutex<String>,
    pub task_attempt: Mutex<u32>,
    pub last_task: Mutex<String>,
    // P0 hook receiver fields
    pub last_user_prompt: Mutex<String>,
    pub current_tool: Mutex<String>,
    pub tool_input: Mutex<serde_json::Value>,
    pub last_stop_at: Mutex<u64>,
    pub last_assistant_message: Mutex<String>,
    pub last_input_at: Mutex<u64>,
    // lastActivityAt — bumped on every PTY output chunk (pump) and every
    // hook event. Observers read this via agent_update to decide
    // idle/active; mirrors TS state.ts lastActivityAt.
    pub last_activity_at: Mutex<u64>,
    // Throttle for lastActivityAt broadcasts in the pump (2s per role,
    // matching TS server.ts:439). Stored on the record so the pump can
    // compare without an extra map.
    pub last_activity_broadcast: Mutex<u64>,
    // P3 context-tracker fields
    pub context_percent: Mutex<u8>,
    pub context_scan_carry: Mutex<String>,
    pub has_crew_statusline: Mutex<bool>,
    pub claude_transcript_path: Mutex<Option<String>>,
    pub transcript_size_bytes: Mutex<u64>,
    pub codex_session_id: Mutex<Option<String>>,
    pub open_code_session_id: Mutex<Option<String>>,
    pub start_command: Mutex<String>,
    pub launch_command: Mutex<String>,
    // Legacy flag: command offered/injected, not proof of a successful MCP call.
    pub persona_loaded: Mutex<bool>,
    pub persona: Mutex<PersonaLaunchState>,
    /// When the persona prompt was last written into this PTY. Cleared-then-typed
    /// again is the point of the feature; twice in a row is a bug in whoever
    /// asked for it.
    pub persona_injected_at: Mutex<Option<Instant>>,
}

impl TerminalRecord {
    /// Type `load_my_persona()` into this session's PTY, at most once per window.
    ///
    /// Several things ask for this — the SessionStart hook, a fresh codex launch,
    /// the renderer — and more than one can fire for the same context: an install
    /// that left a duplicate hook entry, a terminal that keeps respawning, a
    /// shortcut pressed twice. The persona is one call per fresh context, and a
    /// second one seconds later only makes the user watch the same line get typed
    /// again. `/clear` resets the context on purpose, so it is never debounced.
    pub async fn inject_persona(self: &Arc<Self>, delay: Duration, source: &str) {
        const WINDOW: Duration = Duration::from_secs(60);
        let generation;
        {
            let mut persona = self.persona.lock().await;
            if !persona.allows_injection(source) { return; }
            if source == "clear" {
                persona.clear_context();
            }
            let mut last = self.persona_injected_at.lock().await;
            if source != "clear" && source != "reload" {
                if last.is_some_and(|at| at.elapsed() < WINDOW) { return; }
            }
            if source == "reload" && persona.injected_at.is_some_and(|at| at.elapsed() < Duration::from_secs(2)) {
                return;
            }
            *last = Some(Instant::now());
            persona.injected_at = Some(Instant::now());
            generation = persona.generation;
        }
        *self.persona_loaded.lock().await = true;
        let rec = self.clone();
        let source = source.to_string();
        tokio::spawn(async move {
            tokio::time::sleep(delay).await;
            let persona = rec.persona.lock().await;
            // A new launch, confirmed MCP result, or changed strategy
            // invalidates an already scheduled startup injection.
            if persona.generation != generation || persona.confirmed
                || !persona.allows_injection(&source) || *rec.killed_by_user.lock().await {
                return;
            }
            if let Err(e) = rec.pty.write("load_my_persona()\r").await {
                log::warn!("[persona] inject write failed: {e}");
            } else {
                log::info!("[persona] injected load_my_persona() (source='{source}')");
            }
        });
    }

    /// Explicit reload only. The caller has checked the live role binding and
    /// holds the lifecycle lock. Do not schedule a delayed write that could
    /// outlive the checked session. MCP connectivity is necessary, not a
    /// guarantee of CLI input readiness: this remains a user-initiated fallback.
    pub async fn reload_persona(&self) {
        let mut persona = self.persona.lock().await;
        if !persona.allows_injection("reload") || *self.killed_by_user.lock().await {
            return;
        }
        if persona.injected_at.is_some_and(|at| at.elapsed() < Duration::from_secs(2)) {
            return;
        }
        if let Err(e) = self.pty.write("load_my_persona()\r").await {
            log::warn!("[persona] reload write failed: {e}");
            return;
        }
        persona.injected_at = Some(Instant::now());
        *self.persona_injected_at.lock().await = persona.injected_at;
        *self.persona_loaded.lock().await = true;
    }

    pub async fn persona_update(&self) -> serde_json::Value {
        let p = self.persona.lock().await;
        json!({"type":"persona_update", "sessionId":self.session_id,
            "confirmed":p.confirmed, "mcpReady":p.mcp_ready(),
            "launched":p.launched, "resumed":p.resumed, "cli":p.cli})
    }

}

pub struct OrphanedShell {
    pub record: Arc<TerminalRecord>,
    pub killed_at: Instant,
}

pub struct SessionStore {
    // Serializes terminal initialization and disconnect/adoption. Never
    // let a late disconnect remove a newly adopted connection.
    pub terminal_lifecycle: Mutex<()>,
    pub live: Mutex<HashMap<String, Arc<TerminalRecord>>>,
    // Current role reservation, which can point to an unbound session
    // until that session's explicit set_terminal_role arrives.
    pub by_role: Mutex<HashMap<String, String>>,
    pub orphans: Mutex<Vec<OrphanedShell>>,
    pub msg_state: Arc<MessageState>,
    pub dispatch_map: Mutex<HashMap<String, DispatchEntry>>,
    pub broadcast_sinks: Mutex<Vec<Arc<Mutex<Option<WsSink>>>>>,
    pub companion_clients: Mutex<Vec<Arc<Mutex<Option<WsSink>>>>>,
    pub pending_mcp_requests:
        Mutex<HashMap<String, tokio::sync::oneshot::Sender<serde_json::Value>>>,
    /// Which browser tab each agent is working in, keyed by caller session.
    ///
    /// Without this every browser tool call re-resolved to whatever tab was
    /// active at that instant, so the agent followed the user around the
    /// browser instead of staying on the page it was handed. The companion
    /// already honours `__watched_tab` on the way in and reports the tab it
    /// used as `__resolved_tab` on the way out — this is the memory between
    /// the two. A closed tab resolves stale on the companion side, which falls
    /// back to the active tab and re-binds on the next response.
    pub browser_tab_bindings: Mutex<HashMap<String, i64>>,
    // P2: blocking send_message_and_wait waiters. Each waiter stores the
    // role of the agent that called send_message_and_wait (the sender /
    // original `from_role`). Resolved by check_pending_replies when a new
    // send_message arrives addressed TO that role (message.to == for_role).
    pub pending_replies: Mutex<Vec<PendingReply>>,
    // P5: blocking wait_for_marker waiters, keyed by terminal session_id.
    // The pump task scans each new chunk via check_pending_markers.
    pub pending_markers: Mutex<HashMap<String, Vec<MarkerWaiter>>>,
    pub active_role: Mutex<String>,
    pub observer_sinks: Mutex<Vec<Arc<Mutex<Option<WsSink>>>>>,
}

pub struct PendingReply {
    pub for_role: String,
    pub tx: tokio::sync::oneshot::Sender<serde_json::Value>,
}

pub struct MarkerWaiter {
    pub marker: String,
    pub from_chunk: usize,
    pub tx: tokio::sync::oneshot::Sender<String>,
}

#[derive(Clone)]
pub struct DispatchEntry {
    pub dispatcher_role: String,
    pub worker_role: String,
    pub task_id: String,
    pub attempt: u32,
    pub dispatched_at: u64,
    pub task_summary: String,
    pub replied: bool,
    pub injected: bool,
    pub stop_notified: bool,
}

pub struct MessageState {
    pub seq: Mutex<u64>,
    pub recent_sends: Mutex<HashMap<String, Instant>>,
    pub inbox: Mutex<Vec<serde_json::Value>>,
}

impl MessageState {
    pub fn new() -> Self {
        MessageState {
            seq: Mutex::new(0),
            recent_sends: Mutex::new(HashMap::new()),
            inbox: Mutex::new(Vec::new()),
        }
    }

    pub async fn next_id(&self) -> u64 {
        let mut s = self.seq.lock().await;
        *s += 1;
        *s
    }

    pub async fn check_dedup(&self, key: &str) -> bool {
        const TTL: Duration = Duration::from_secs(30);
        const CAP: usize = 5000;
        let mut map = self.recent_sends.lock().await;
        let now = Instant::now();
        map.retain(|_, ts| now.duration_since(*ts) < TTL);
        if map.len() > CAP {
            let oldest = map.iter().min_by_key(|(_, ts)| *ts).map(|(k, _)| k.clone());
            if let Some(k) = oldest {
                map.remove(&k);
            }
        }
        if map.contains_key(key) {
            return true;
        }
        map.insert(key.to_string(), now);
        false
    }
}

impl SessionStore {
    pub fn new() -> Self {
        SessionStore {
            terminal_lifecycle: Mutex::new(()),
            live: Mutex::new(HashMap::new()),
            by_role: Mutex::new(HashMap::new()),
            orphans: Mutex::new(Vec::new()),
            msg_state: Arc::new(MessageState::new()),
            dispatch_map: Mutex::new(HashMap::new()),
            broadcast_sinks: Mutex::new(Vec::new()),
            companion_clients: Mutex::new(Vec::new()),
            pending_mcp_requests: Mutex::new(HashMap::new()),
            browser_tab_bindings: Mutex::new(HashMap::new()),
            pending_replies: Mutex::new(Vec::new()),
            pending_markers: Mutex::new(HashMap::new()),
            active_role: Mutex::new(String::new()),
            observer_sinks: Mutex::new(Vec::new()),
        }
    }

    // Caller holds terminal_lifecycle. Reserve a new role at terminal_init,
    // but do not bind it until the actual session's role frame arrives.
    pub async fn register(&self, rec: Arc<TerminalRecord>, intended_role: &str, adopted: bool) {
        let sid = rec.session_id.clone();
        let mut index = self.by_role.lock().await;
        let mut live = self.live.lock().await;
        index.retain(|_, owner| owner != &sid);
        if !intended_role.is_empty() {
            // An old orphan reconnecting must not reclaim a replacement.
            if !adopted || !index.contains_key(intended_role) {
                index.insert(intended_role.to_string(), sid.clone());
            }
        }
        live.insert(sid, rec);
    }

    // Background config refreshes are not new role assignments. A displaced
    // session cannot reclaim the role reserved by a newer terminal.
    pub async fn bind_role(&self, rec: &Arc<TerminalRecord>, role: &str, explicit: bool) -> bool {
        let mut actual = rec.role.lock().await;
        let mut index = self.by_role.lock().await;
        let live = self.live.lock().await;
        if !live
            .get(&rec.session_id)
            .is_some_and(|current| Arc::ptr_eq(current, rec))
        {
            return false;
        }
        if !role.is_empty()
            && !explicit
            && index.get(role).is_some_and(|owner| owner != &rec.session_id)
        {
            return false;
        }
        index.retain(|_, owner| owner != &rec.session_id);
        if !role.is_empty() {
            index.insert(role.to_string(), rec.session_id.clone());
        }
        *actual = role.to_string();
        true
    }

    // Caller holds terminal_lifecycle. Remove all routable state before
    // putting the shell into the separate orphan grace-period collection.
    pub async fn unregister(&self, rec: &Arc<TerminalRecord>) -> bool {
        let mut actual = rec.role.lock().await;
        let mut index = self.by_role.lock().await;
        let mut live = self.live.lock().await;
        if !live
            .get(&rec.session_id)
            .is_some_and(|current| Arc::ptr_eq(current, rec))
        {
            return false;
        }
        index.retain(|_, owner| owner != &rec.session_id);
        live.remove(&rec.session_id);
        actual.clear();
        drop(live);
        drop(index);
        drop(actual);
        crate::ws_hub::archive::close_archive(&rec.session_id);
        true
    }

    pub async fn register_broadcast_sink(&self, sink: Arc<Mutex<Option<WsSink>>>) {
        let mut sinks = self.broadcast_sinks.lock().await;
        if !sinks.iter().any(|s| Arc::ptr_eq(s, &sink)) {
            sinks.push(sink);
        }
    }

    pub async fn unregister_broadcast_sink(&self, sink: &Arc<Mutex<Option<WsSink>>>) {
        let mut bs = self.broadcast_sinks.lock().await;
        bs.retain(|s| !Arc::ptr_eq(s, sink));
    }

    pub async fn register_companion(&self, sink: Arc<Mutex<Option<WsSink>>>) {
        let mut cs = self.companion_clients.lock().await;
        cs.retain(|s| !Arc::ptr_eq(s, &sink));
        cs.push(sink);
    }

    pub async fn unregister_companion(&self, sink: &Arc<Mutex<Option<WsSink>>>) {
        let mut cs = self.companion_clients.lock().await;
        cs.retain(|s| !Arc::ptr_eq(s, sink));
    }

    pub async fn register_observer(&self, sink: Arc<Mutex<Option<WsSink>>>) {
        self.observer_sinks.lock().await.push(sink);
    }

    pub async fn unregister_observer(&self, sink: &Arc<Mutex<Option<WsSink>>>) {
        let mut obs = self.observer_sinks.lock().await;
        obs.retain(|s| !Arc::ptr_eq(s, sink));
    }

    pub async fn has_companion(&self) -> bool {
        let cs = self.companion_clients.lock().await;
        !cs.is_empty()
    }

    pub async fn broadcast_json(&self, msg: &serde_json::Value) {
        use futures_util::SinkExt;
        let text = serde_json::to_string(msg).unwrap_or_default();
        // Send to broadcast sinks (renderer terminals) AND observer sinks.
        let sinks = self.broadcast_sinks.lock().await.clone();
        let observers = self.observer_sinks.lock().await.clone();
        for sink in sinks.iter().chain(observers.iter()) {
            let mut guard = sink.lock().await;
            if let Some(s) = guard.as_mut() {
                // Bound each send so one wedged/backpressured local client (an
                // App-Napped background webview, a stalled observer,
                // a suspended proxy) can't stall the whole fan-out or hold this
                // sink lock long enough to block MCP reads (get_dispatches).
                let _ =
                    tokio::time::timeout(Duration::from_secs(2), s.send(Message::Text(text.clone())))
                        .await;
            }
        }
    }

    // A disconnected shell can be adopted by session ID during the grace
    // period, but is never a live sender or recipient.
    pub async fn orphan(&self, rec: Arc<TerminalRecord>) {
        if !self.unregister(&rec).await {
            return;
        }
        *rec.ws_sink.lock().await = None;
        self.orphans.lock().await.push(OrphanedShell {
            record: rec,
            killed_at: Instant::now(),
        });
    }

    pub async fn adopt(&self, session_id: &str) -> Option<OrphanedShell> {
        let mut orphans = self.orphans.lock().await;
        let idx = orphans.iter().position(|o| o.record.session_id == session_id)?;
        Some(orphans.swap_remove(idx))
    }

    pub async fn sweep_expired(&self) {
        let expired = {
            let mut orphans = self.orphans.lock().await;
            let mut expired = Vec::new();
            let mut keep = Vec::new();
            for orphan in orphans.drain(..) {
                if orphan.killed_at.elapsed() >= GRACE_PERIOD {
                    expired.push(orphan);
                } else {
                    keep.push(orphan);
                }
            }
            *orphans = keep;
            expired
        };
        for orphan in expired {
            if let Some(pump) = orphan.record._pump.lock().await.take() {
                pump.abort();
            }
            let _ = orphan.record.pty.kill().await;
        }
    }

    pub async fn find_by_role(&self, role: &str) -> Option<Arc<TerminalRecord>> {
        let sid = self.by_role.lock().await.get(role).cloned()?;
        let rec = self.find(&sid).await?;
        let actual = rec.role.lock().await;
        let index = self.by_role.lock().await;
        let live = self.live.lock().await;
        let valid = actual.as_str() == role
            && index.get(role) == Some(&sid)
            && live
                .get(&sid)
                .is_some_and(|current| Arc::ptr_eq(current, &rec));
        if !valid {
            return None;
        }
        drop(live);
        drop(index);
        drop(actual);
        Some(rec)
    }

    pub async fn find(&self, session_id: &str) -> Option<Arc<TerminalRecord>> {
        self.live.lock().await.get(session_id).cloned()
    }

    // terminal_init and set_terminal_role are separate WS frames. MCP can
    // connect from the fresh shell before the latter frame has been handled.
    // Wait only for the actual session identity; never infer a sender from
    // the active role, destination or caller-supplied role.
    pub async fn wait_for_bound_role(&self, session_id: &str) -> Result<String, String> {
        if session_id.is_empty() {
            return Err("sender has no session ID".into());
        }
        let timeout = role_bind_timeout();
        tokio::time::timeout(timeout, async {
            loop {
                if let Some(rec) = self.find(session_id).await {
                    let role = rec.role.lock().await.clone();
                    if !role.is_empty()
                        && self
                            .find_by_role(&role)
                            .await
                            .is_some_and(|current| Arc::ptr_eq(&current, &rec))
                    {
                        return role;
                    }
                }
                tokio::time::sleep(ROLE_BIND_POLL).await;
            }
        })
        .await
        .map_err(|_| {
            format!(
                "sender role binding timed out ({}ms); verify the session is live",
                timeout.as_millis()
            )
        })
    }

    pub async fn wait_for_live_role(&self, role: &str) -> Result<Arc<TerminalRecord>, String> {
        if role.is_empty() {
            return Err("recipient role is required".into());
        }
        // A fresh budget begins here, independently of the sender wait.
        let timeout = role_bind_timeout();
        tokio::time::timeout(timeout, async {
            loop {
                if let Some(rec) = self.find_by_role(role).await {
                    return rec;
                }
                tokio::time::sleep(ROLE_BIND_POLL).await;
            }
        })
        .await
        .map_err(|_| {
            format!(
                "recipient role '{role}' binding timed out ({}ms)",
                timeout.as_millis()
            )
        })
    }

    // Hot buffer push with eviction: drop oldest chunks until BOTH
    // chunk count and byte size are under their caps. Mirrors TS
    // server.ts:409 eviction loop. Evicted chunks are archived to
    // ~/.koolo-deck/archive/<sessionId>.jsonl (P10 cold storage).
    pub async fn push_output(&self, session_id: &str, chunk: String) {
        // Preserve output during the orphan grace period without making
        // that shell routable by role or by MCP sender session.
        let rec = match self.find(session_id).await {
            Some(rec) => Some(rec),
            None => self
                .orphans
                .lock()
                .await
                .iter()
                .find(|orphan| orphan.record.session_id == session_id)
                .map(|orphan| orphan.record.clone()),
        };
        let Some(rec) = rec else { return };
        let chunk_bytes = chunk.len();
        // Evicted chunks are archived *after* the locks are dropped. This runs
        // once per chunk of pty output — a spinner frame counts the same as a
        // page of text — so anything left inside the lock is paid by every
        // byte the program writes, and a program that writes faster than we
        // drain ends up blocked on its own stdout.
        let mut evicted: Vec<String> = Vec::new();
        {
            let mut buf = rec.output_buffer.lock().await;
            let mut bytes = rec.output_buffer_bytes.lock().await;
            buf.push_back(chunk);
            *bytes += chunk_bytes;
            while buf.len() > MAX_BUFFER_CHUNKS || (*bytes > MAX_BUFFER_BYTES && buf.len() > 1) {
                // pop_front, not remove(0): the buffer holds MAX_BUFFER_CHUNKS
                // entries, so removing from the front of a Vec shifted every
                // one of the others on every single chunk once the cap was
                // reached. A deque makes it a pointer move.
                let Some(gone) = buf.pop_front() else { break };
                *bytes -= gone.len();
                *rec.output_start_chunk.lock().await += 1;
                evicted.push(gone);
            }
        }
        if !evicted.is_empty() {
            crate::ws_hub::archive::archive_chunks(session_id, &evicted);
        }
    }

    // P2: resolve the oldest send_message_and_wait waiter whose for_role
    // matches the incoming message's `to` field. Mirrors TS
    // messaging.ts:checkPendingReplies — `forRole === message.to`.
    pub async fn check_pending_replies(&self, to_role: &str, message: &serde_json::Value) {
        if to_role.is_empty() {
            return;
        }
        let mut waiters = self.pending_replies.lock().await;
        if let Some(idx) = waiters.iter().position(|w| w.for_role == to_role) {
            let waiter = waiters.remove(idx);
            let _ = waiter.tx.send(message.clone());
        }
    }

    // P5: resolve any wait_for_marker waiters on `session_id` whose
    // marker substring appears in `chunk`. Called from the pump task
    // after each new chunk is pushed to the hot buffer.
    pub async fn check_pending_markers(&self, session_id: &str, chunk: &str) {
        let chunk_index = match self.find(session_id).await {
            Some(rec) => {
                let (start, len) = {
                    let buf = rec.output_buffer.lock().await;
                    let start = *rec.output_start_chunk.lock().await;
                    (start, buf.len())
                };
                start.saturating_add(len.saturating_sub(1))
            }
            None => 0,
        };
        let mut map = self.pending_markers.lock().await;
        let Some(waiters) = map.get_mut(session_id) else {
            return;
        };
        let mut resolved: Vec<usize> = Vec::new();
        for (i, w) in waiters.iter().enumerate() {
            if chunk_index >= w.from_chunk && chunk.contains(w.marker.as_str()) {
                resolved.push(i);
            }
        }
        for i in resolved.into_iter().rev() {
            let w = waiters.remove(i);
            let _ = w.tx.send(chunk.to_string());
        }
        if waiters.is_empty() {
            map.remove(session_id);
        }
    }

    // P5: resolve all wait_for_marker waiters on `session_id` with
    // TERMINAL_CLOSED — called when the WS connection drops or the
    // terminal is killed so blocked callers don't hang forever.
    pub async fn fail_pending_markers(&self, session_id: &str, reason: &str) {
        let mut map = self.pending_markers.lock().await;
        if let Some(waiters) = map.remove(session_id) {
            for w in waiters {
                let _ = w.tx.send(reason.to_string());
            }
        }
    }
}

fn chunk_has_visible_input(chunk: &str) -> bool {
    let mut in_escape = false;
    for ch in chunk.chars() {
        if in_escape {
            if ch.is_ascii_alphabetic() || matches!(ch, '~' | '\\') {
                in_escape = false;
            }
            continue;
        }
        if ch == '\u{1b}' {
            in_escape = true;
            continue;
        }
        if !ch.is_control() && !ch.is_whitespace() {
            return true;
        }
    }
    false
}

// Spawn the per-session pump: drains the PTY output channel, pushes each
// chunk to the hot buffer and (if a sink is attached) forwards it as a raw
// WS text frame. Returns the JoinHandle so the caller can abort on kill.
// The pump lives as long as the PTY reader keeps sending; sink swaps are
// invisible to it (it just sees Option<WsSink> under the mutex).
pub fn spawn_pump(
    mut rx: tokio::sync::mpsc::UnboundedReceiver<String>,
    session_id: String,
    ws_sink: SinkArc,
    store: Arc<SessionStore>,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        while let Some(chunk) = rx.recv().await {
            store.push_output(&session_id, chunk.clone()).await;
            crate::native_term::feed_if_active(&session_id, &chunk);
            store.check_pending_markers(&session_id, &chunk).await;
            // P3 Layer 1: scan PTY output for context % statusline markers.
            // Locks carry+percent+role in a scope, then releases before
            // locking has_crew_statusline — avoids lock-order deadlock with
            // the Layer 2 poller (context.rs) which locks in the opposite
            // order.
            {
                if let Some(rec) = store.find(&session_id).await {
                    let now = {
                        use std::time::{SystemTime, UNIX_EPOCH};
                        SystemTime::now()
                            .duration_since(UNIX_EPOCH)
                            .unwrap_or_default()
                            .as_millis() as u64
                    };
                    // Only bump last_activity_at if the chunk has visible
                    // content after stripping ANSI/OSC/control sequences.
                    // Cursor blink, OSC title updates, screen-clear escapes
                    // were keeping idle agents pinned at "working" forever.
                    let stripped = crate::ws_hub::context::strip_ansi(&chunk);
                    let has_visible = stripped.chars().any(|c| !c.is_whitespace());
                    if has_visible {
                        *rec.last_activity_at.lock().await = now;
                    }
                    let (found, percent_val, role) = {
                        let mut carry = rec.context_scan_carry.lock().await;
                        let mut percent = rec.context_percent.lock().await;
                        let role = rec.role.lock().await.clone();
                        let found = crate::ws_hub::context::scan_chunk_for_context(
                            &chunk,
                            &mut carry,
                            &mut percent,
                        );
                        (found, *percent, role)
                    };
                    if found {
                        *rec.has_crew_statusline.lock().await = true;
                        crate::ws_hub::emit_to_renderers(
                            &store,
                            "agent_update",
                            json!({
                                "role": role,
                                "sessionId": &session_id,
                                "contextPercent": percent_val,
                            }),
                        )
                        .await;
                    }

                    // Bind the Claude transcript path via the statusline
                    // sidecar so the renderer can persist `roleClaudeSessions`
                    // for resume. The TS→Rust migration replaced the old
                    // sidecar reader with `discover_transcript_path` (lsof),
                    // which fails on Claude 2.1.x (claude no longer holds the
                    // transcript fd open) AND Layer 2 is gated off once
                    // has_crew_statusline is set — so statusline-emitting
                    // roles (crew-dev et al) never get bound and
                    // `autoLaunchTerminal` cannot inject `--resume <id>` on
                    // restart → fresh session every time. Restoring the
                    // sidecar read (crew-statusline.cjs writes
                    // /tmp/koolo-deck/sessions/<PTY-session>.json) fixes this.
                    // Decoupled from `found` so adopt (no new marker) still
                    // binds once the statusline is already true. Read is a
                    // single small file — synchronous, no spawn needed.
                    let needs_bind = *rec.has_crew_statusline.lock().await
                        && rec.claude_transcript_path.lock().await.is_none();
                    if needs_bind {
                        if let Some(bind) = crate::ws_hub::context::read_sidecar_binding(
                            &session_id,
                            5 * 60_000,
                        ) {
                            let path = bind.transcript_path;
                            if let Some(stem) = std::path::Path::new(&path)
                                .file_stem()
                                .and_then(|s| s.to_str())
                            {
                                *rec.claude_transcript_path.lock().await = Some(path.clone());
                                let role = rec.role.lock().await.clone();
                                crate::ws_hub::emit_to_renderers(
                                    &store,
                                    "agent_update",
                                    json!({
                                        "role": role,
                                        "sessionId": &session_id,
                                        "claudeSessionId": stem,
                                        "claudeTranscriptPath": path,
                                    }),
                                )
                                .await;
                            }
                        }
                    }
                    // Throttled lastActivityAt + dispatchStatus broadcast so
                    // observers see idle/active state (matches TS
                    // server.ts:439 2s throttle). Fires at most once per 2s.
                    let should_broadcast = {
                        let mut last = rec.last_activity_broadcast.lock().await;
                        if now.saturating_sub(*last) >= 2000 {
                            *last = now;
                            true
                        } else {
                            false
                        }
                    };
                    if should_broadcast {
                        let dispatch_status = rec.dispatch_status.lock().await.clone();
                        crate::ws_hub::emit_to_renderers(
                            &store,
                            "agent_update",
                            json!({
                                "role": role,
                                "sessionId": &session_id,
                                "lastActivityAt": now,
                                "dispatchStatus": dispatch_status,
                            }),
                        )
                        .await;
                    }
                    if chunk_has_visible_input(&chunk) {
                        crate::ws_hub::context::try_rebind_opencode_session(&rec, &store).await;
                    }
                }
            }
            let mut sink_guard = ws_sink.lock().await;
            if let Some(sink) = sink_guard.as_mut() {
                let _ = sink.send(Message::Text(chunk)).await;
            }
        }
    })
}

#[cfg(test)]
mod persona_launch_tests {
    use super::*;

    #[test]
    fn startup_and_clear_follow_launch_strategy() {
        let mut state = PersonaLaunchState::default();
        state.begin(true, false, false);
        assert!(!state.allows_injection("startup"));
        assert!(state.allows_injection("clear"));
        assert!(!state.allows_injection("reload"));
        state.attach_mcp();
        assert!(state.allows_injection("reload"));
        let generation = state.generation;
        assert!(state.confirm(generation));
        assert!(!state.allows_injection("reload"));
        state.begin(false, false, false);
        assert!(state.allows_injection("startup"));
        assert!(!state.confirm(generation));
        state.begin(false, true, false);
        assert!(!state.allows_injection("startup"));
        assert!(state.allows_injection("clear"));
    }

    #[test]
    fn duplicate_launch_preserves_proxy_and_confirmation() {
        let mut state = PersonaLaunchState::default();
        state.attach_mcp();
        let generation = state.generation;
        assert!(!state.needs_reload());
        assert!(state.begin(true, false, false));
        assert!(state.mcp_ready());
        assert_eq!(state.generation, generation);
        assert!(state.needs_reload());
        assert!(!state.begin(true, false, true));
        assert!(state.confirm(generation));
        assert!(!state.begin(true, false, true));
        assert!(state.confirmed);
        assert!(state.mcp_ready());
        state.attach_mcp();
        state.detach_mcp();
        assert!(state.mcp_ready());
        state.detach_mcp();
        assert!(!state.mcp_ready());
        state.begin(true, false, false);
        assert!(!state.confirm(generation));
        assert!(!state.confirmed);
        assert!(!state.mcp_ready());
        state.attach_mcp();
        assert!(state.mcp_ready());
        assert!(state.confirm(state.generation));
    }

    #[test]
    fn different_launch_preserves_live_mcp_and_rejects_old_requests() {
        let mut state = PersonaLaunchState::default();
        state.begin(true, false, false);
        state.attach_mcp();
        state.attach_mcp();
        let old_request = state.generation;
        assert!(state.confirm(old_request));
        state.injected_at = Some(Instant::now());

        assert!(state.begin(true, false, false));
        assert_ne!(state.generation, old_request);
        assert!(state.mcp_ready());
        assert_eq!(state.mcp_connections, 2);
        assert!(!state.confirmed);
        assert!(state.injected_at.is_none());
        assert!(state.allows_injection("reload"));
        assert!(!state.confirm(old_request));
        assert!(!state.confirmed);
        // A NEW request on either still-connected proxy can confirm.
        let new_request = state.generation;
        assert!(state.confirm(new_request));
        state.detach_mcp();
        assert!(state.mcp_ready());
        state.detach_mcp();
        assert!(!state.mcp_ready());
        assert!(state.confirmed);
    }

    #[test]
    fn resume_and_unlaunched_have_no_warning_but_clear_does() {
        let mut state = PersonaLaunchState::default();
        state.attach_mcp();
        assert!(!state.needs_reload());
        assert!(!state.allows_injection("reload"));
        state.begin(false, true, false);
        assert!(!state.confirmed); // resumed is NOT proof of a tool call
        assert!(!state.needs_reload());
        assert!(!state.allows_injection("reload"));
        state.clear_context();
        assert!(state.needs_reload());
        assert!(state.allows_injection("clear"));
        assert!(state.allows_injection("reload"));
    }
}
