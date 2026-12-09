// PTY lifecycle — replaces pty.ts + pty-bridge.py.
//
// portable-pty gives us native fork without the python bridge. We keep the
// env-injection logic (CREW_DECK_SESSION_ID / TERM / COLUMNS / LINES / PATH
// prefix / CLAUDE_CODE_CHILD_SESSION) from spawnPty so AI CLIs still bind.

use std::collections::VecDeque;
use std::panic::Location;
use std::path::PathBuf;
use std::sync::Arc;

use anyhow::Result;
use portable_pty::{CommandBuilder, NativePtySystem, PtySize, PtySystem};
use tokio::sync::mpsc;
use tokio::sync::Mutex;
use super::agent_detection::{self, Explanation, Model, Rules};

pub struct Pty {
    pub writer: Arc<Mutex<Box<dyn std::io::Write + Send>>>,
    pub child: Arc<Mutex<Box<dyn portable_pty::Child + Send + Sync>>>,
    pub master: Mutex<Box<dyn portable_pty::MasterPty + Send>>,
    pub pid: Option<u32>,
    screen: Arc<std::sync::Mutex<Model>>,
    /// What went into this PTY and which line of code sent it. Every writer
    /// goes through `write` / `write_bytes`, so recording here covers all of
    /// them without each call site having to say who it is — the caller's
    /// file:line comes from `#[track_caller]`. In memory only, and it travels
    /// with the `Arc<Pty>` through orphan adoption.
    journal: std::sync::Mutex<VecDeque<InputEntry>>,
    session_id: String,
    // Browser-test only: raw output from this exact PTY, independent of
    // renderer layout, WebSocket adoption or the hub's output buffer.
    test_output: Option<tokio::sync::watch::Receiver<Vec<u8>>>,
}

/// One write, or a run of writes from the same place close together.
#[derive(Clone, serde::Serialize)]
pub struct InputEntry {
    /// Unix ms of the first write in the run.
    pub at: u64,
    /// Source location relative to `src/`, e.g. `ws_hub/handlers/messaging.rs:368`.
    pub src: String,
    pub len: usize,
    /// Escaped preview. Empty when `redacted`.
    pub text: String,
    /// Keystrokes: only the length is kept, so a password typed into a pane
    /// never ends up readable through `introspect_deck`.
    pub redacted: bool,
    #[serde(skip)]
    last: u64,
}

const JOURNAL_CAP: usize = 200;
const JOURNAL_TEXT_CAP: usize = 300;
const JOURNAL_MERGE_MS: u64 = 1000;
const REDACTED_MERGE_LOOKBACK: usize = 4;
/// The renderer's WS forwards both programmatic sends (launch commands,
/// pastes) and keystrokes from the webview xterm while the native views are
/// parked, through the same line. A keystroke or escape sequence is a handful
/// of bytes; anything a program sends is longer. A password *pasted* into a
/// parked pane would still be recorded — there is no telling it apart here.
const KEYSTROKE_MAX_BYTES: usize = 8;

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn escape_preview(data: &[u8], out: &mut String) {
    for ch in String::from_utf8_lossy(data).chars() {
        if out.chars().count() >= JOURNAL_TEXT_CAP {
            out.push('…');
            return;
        }
        match ch {
            '\r' => out.push('⏎'),
            '\n' => out.push('↵'),
            '\t' => out.push('⇥'),
            '\x1b' => out.push('␛'),
            '\x7f' => out.push('⌫'),
            c if (c as u32) < 0x20 => {
                out.push('^');
                out.push((b'@' + c as u8) as char);
            }
            c => out.push(c),
        }
    }
}

fn home_bin_prefix() -> Option<String> {
    let home = dirs::home_dir()?;
    let bin = home.join(".koolo-deck/bin");
    let path = std::env::var_os("PATH")
        .map(PathBuf::from)
        .unwrap_or_default();
    let mut joined = bin.display().to_string();
    joined.push(':');
    joined.push_str(&path.display().to_string());
    Some(joined)
}

impl Pty {
    // spawn: returns (Pty, receiver of PTY output chunks). The reader thread
    // owns the blocking std::io::Read and pushes decoded UTF-8 chunks to the
    // channel; the caller owns the per-session pump task that forwards them
    // to the live WS sink + output buffer. Decoupling reader from sink lets
    // adopt re-point the sink without re-threading the reader.
    pub fn spawn(
        cols: u16,
        rows: u16,
        cwd: &str,
        session_id: &str,
    ) -> Result<(Pty, mpsc::UnboundedReceiver<String>)> {
        let (tx, rx) = mpsc::unbounded_channel::<String>();
        let system = NativePtySystem::default();
        let pair = system.openpty(PtySize {
            rows,
            cols,
            pixel_width: 0,
            pixel_height: 0,
        })?;

        let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
        let mut cmd = CommandBuilder::new(&shell);
        let browser_test = std::env::var_os("CREW_DECK_BROWSER_TEST").is_some();
        if !browser_test {
            cmd.arg("-l");
        }
        cmd.arg("-i");

        let resolved_cwd = if browser_test || cwd.is_empty() {
            dirs::home_dir()
                .map(|h| h.display().to_string())
                .unwrap_or_default()
        } else {
            let expanded = if let Some(rest) = cwd.strip_prefix("~/") {
                dirs::home_dir()
                    .map(|h| h.join(rest).display().to_string())
                    .unwrap_or_else(|| cwd.to_string())
            } else {
                cwd.to_string()
            };
            let p = std::path::Path::new(&expanded);
            if !p.exists() {
                let _ = std::fs::create_dir_all(p);
            }
            if p.exists() {
                expanded
            } else {
                dirs::home_dir()
                    .map(|h| h.display().to_string())
                    .unwrap_or(expanded)
            }
        };
        cmd.cwd(resolved_cwd);

        cmd.env("TERM", "xterm-256color");
        cmd.env("COLUMNS", cols.to_string());
        cmd.env("LINES", rows.to_string());
        cmd.env("CLAUDE_CODE_CHILD_SESSION", "");

        // Force a UTF-8 locale so multi-byte input (CJK paste, emoji, etc.)
        // survives the PTY. macOS GUI apps launched via Finder/LaunchServices
        // inherit a minimal env with no LANG — the shell then defaults to the
        // C locale and treats non-ASCII bytes as raw, garbling Chinese paste.
        let cur_lang = std::env::var("LANG").unwrap_or_default();
        let cur_ctype = std::env::var("LC_CTYPE").unwrap_or_default();
        let is_utf8 = |s: &str| s.ends_with(".UTF-8") || s.ends_with(".utf8");
        if !is_utf8(&cur_lang) {
            cmd.env("LANG", "en_US.UTF-8");
        }
        if !is_utf8(&cur_ctype) {
            cmd.env("LC_CTYPE", "en_US.UTF-8");
        }

        if !session_id.is_empty() {
            cmd.env("CREW_DECK_SESSION_ID", session_id);
            cmd.env("CLAUDE_SESSION_ID", session_id);
        }
        // Inject the ws_hub port so mcp_proxy / crew-cli / any bridge spawned
        // inside this PTY connects to the right port. Without this, bridges
        // fall back to the old hardcoded 9316 default and can't reach the
        // current pty-server on 18316. Both vars are set because different
        // bridges read different ones (CREW_DECK_WS_URL takes priority).
        let port = if browser_test { "18318" } else { "18316" };
        cmd.env("CREW_DECK_PORT", port);
        cmd.env("CREW_DECK_WS_URL", format!("ws://127.0.0.1:{port}"));
        // Put `~/.koolo-deck/bin` ahead of the inherited PATH so the `crew` CLI
        // resolves inside every pane. This was written when the hub moved to
        // Rust but never called, so `crew thread` / `crew archive` /
        // `crew output` / `crew terminals` — the cold-path coordination
        // commands the project documents — have all been "command not found".
        //
        // Exported here rather than left to the user's shell rc: the binary is
        // ours and ships with the app, so requiring people to add it to their
        // own PATH makes the app's own tooling their problem. A login shell's
        // rc still runs after this and can override it.
        if let Some(path) = home_bin_prefix() {
            cmd.env("PATH", path);
        }

        let child = pair.slave.spawn_command(cmd)?;
        drop(pair.slave);

        let reader = pair.master.try_clone_reader()?;
        let writer = pair.master.take_writer()?;
        let master = pair.master;
        let pid = child.process_id();
        let (test_tx, test_output) = if browser_test {
            let (tx, rx) = tokio::sync::watch::channel(Vec::<u8>::new());
            (Some(tx), Some(rx))
        } else {
            (None, None)
        };

        let screen = Arc::new(std::sync::Mutex::new(Model::new(rows, cols)));
        let reader_screen = screen.clone();
        // Blocking reader on a dedicated thread. Accumulates incomplete
        // UTF-8 across chunks (mirrors TS StringDecoder) so multi-byte glyphs
        // split across read() boundaries still decode.
        tokio::task::spawn_blocking(move || {
            let mut buf = [0u8; 4096];
            let mut pending: Vec<u8> = Vec::new();
            let mut reader = reader;
            loop {
                match reader.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        // Model raw bytes before forwarding to the hub; no rule matching here.
                        reader_screen.lock().unwrap_or_else(|e| e.into_inner()).feed(&buf[..n]);
                        if let Some(tx) = &test_tx {
                            tx.send_modify(|tail| {
                                tail.extend_from_slice(&buf[..n]);
                                let excess = tail.len().saturating_sub(16 * 1024);
                                if excess > 0 {
                                    tail.drain(..excess);
                                }
                            });
                        }
                        pending.extend_from_slice(&buf[..n]);
                        let mut idx = 0;
                        loop {
                            match std::str::from_utf8(&pending[idx..]) {
                                Ok(s) => {
                                    if !s.is_empty() {
                                        let _ = tx.send(s.to_string());
                                    }
                                    pending.clear();
                                    break;
                                }
                                Err(e) => {
                                    let safe = idx + e.valid_up_to();
                                    if safe > idx {
                                        let s =
                                            std::str::from_utf8(&pending[idx..safe]).unwrap_or("");
                                        if !s.is_empty() {
                                            let _ = tx.send(s.to_string());
                                        }
                                    }
                                    if e.error_len().is_some() {
                                        idx = safe + 1;
                                        if idx >= pending.len() {
                                            pending.clear();
                                            break;
                                        }
                                    } else {
                                        pending = pending[safe..].to_vec();
                                        break;
                                    }
                                }
                            }
                        }
                    }
                    Err(_) => break,
                }
            }
        });

        Ok((
            Pty {
                writer: Arc::new(Mutex::new(writer)),
                child: Arc::new(Mutex::new(child)),
                master: Mutex::new(master),
                pid,
                screen,
                journal: std::sync::Mutex::new(VecDeque::new()),
                session_id: session_id.to_string(),
                test_output,
            },
            rx,
        ))
    }

    // Fail closed unless the foreground process is a supported AI CLI.
    // This is a best-effort guard, not a security sandbox.
    pub async fn has_foreground_agent(&self) -> bool {
        self.foreground_name().await.is_some_and(|name| !matches!(name.as_str(),
            "sh" | "zsh" | "bash" | "fish" | "dash" | "csh" | "tcsh" | "ksh" | "login"))
    }

    async fn foreground_name(&self) -> Option<String> {
        #[cfg(unix)]
        {
            let group = self.master.lock().await.process_group_leader();
            let pid = group.filter(|pid| *pid > 0)?;
            if self.pid.is_none() { return None; }
            if Some(pid as u32) == self.pid { return Some("sh".into()); }
            tokio::task::spawn_blocking(move || {
                let output = std::process::Command::new("ps")
                    .args(["-p", &pid.to_string(), "-o", "comm="])
                    .output().ok()?;
                if !output.status.success() { return None; }
                let comm = String::from_utf8(output.stdout).ok()?;
                let name = std::path::Path::new(comm.trim()).file_name()?.to_str()?;
                Some(name.trim_start_matches('-').to_owned())
            }).await.ok().flatten()
        }
        #[cfg(not(unix))]
        { None }
    }

    async fn detection_rules(&self, launch: &str) -> (&'static str, &'static str, Rules) {
        let foreground = self.foreground_name().await;
        let (agent, source) = agent_detection::identify(foreground.as_deref(), launch);
        let rules = Rules::load(agent, dirs::home_dir().as_deref());
        (agent, source, rules)
    }

    pub fn screen_dirty(&self) -> bool {
        self.screen.lock().unwrap_or_else(|e| e.into_inner()).dirty()
    }
    pub fn mark_seen(&self) {
        self.screen.lock().unwrap_or_else(|e| e.into_inner()).seen();
    }
    pub fn set_screen_active(&self, active: bool) {
        self.screen.lock().unwrap_or_else(|e| e.into_inner()).set_active(active);
    }
    pub async fn explain_screen(&self, role: &str, launch: &str, sample: Option<&str>) -> Explanation {
        let (agent, source, rules) = self.detection_rules(launch).await;
        let mut model = self.screen.lock().unwrap_or_else(|e| e.into_inner());
        let active = model.active();
        model.evaluate(role, agent, source, &rules, active, sample)
    }
    pub async fn check_agent_guard(&self, role: &str, launch: &str) -> Result<(), String> {
        match self.explain_screen(role, launch, None).await.blocked_error() {
            Some(error) => Err(error),
            None => Ok(()),
        }
    }

    /// Automated text only. Explicit user keys must use write/write_bytes.
    /// Resolve rules before taking writer lock, then inspect the latest screen
    /// and write under the same screen lock as the raw output reader.
    pub async fn write_guarded(&self, role: &str, launch: &str, data: &str) -> Result<(), String> {
        let (agent, source, rules) = self.detection_rules(launch).await;
        let mut writer = self.writer.lock().await;
        let mut model = self.screen.lock().unwrap_or_else(|e| e.into_inner());
        model.guarded_write(role, agent, source, &rules, &mut **writer, data.as_bytes())?;
        self.record("ws_hub/pty.rs", 0, data.as_bytes(), false);
        Ok(())
    }

    /// Test shells are not AI CLIs. Print the message as literal text,
    /// then acknowledge successful stdout output from the actual shell.
    /// The nonce and session ID are assembled by printf, so echoed input
    /// cannot satisfy the receipt. Never resend on a missing receipt.
    pub async fn write_test_message(&self, text: &str, role: &str, launch: &str) -> std::io::Result<()> {
        let mut output = self.test_output.clone().ok_or_else(|| {
            std::io::Error::new(std::io::ErrorKind::Unsupported, "not a browser-test PTY")
        })?;
        let clean: String = text
            .chars()
            .filter(|c| !c.is_control() || *c == '\n' || *c == '\t')
            .collect();
        let quoted = clean.replace('\'', "'\\''");
        let nonce = uuid::Uuid::new_v4().simple().to_string();
        let receipt = format!("DECK_PTY_ACK_{nonce}:{}", self.session_id);
        let command = format!(
            "printf '\\n%s\\n' '{quoted}' && printf '%s%s:%s\\n' 'DECK_PTY_ACK_' '{nonce}' \"$CREW_DECK_SESSION_ID\"\r"
        );
        self.write_guarded(role, launch, &command).await.map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
        let result = tokio::time::timeout(std::time::Duration::from_secs(5), async {
            loop {
                if output
                    .borrow_and_update()
                    .windows(receipt.len())
                    .any(|part| part == receipt.as_bytes())
                {
                    return Ok(());
                }
                output.changed().await.map_err(|_| {
                    std::io::Error::new(
                        std::io::ErrorKind::BrokenPipe,
                        format!("PTY session {} exited before delivery receipt", self.session_id),
                    )
                })?;
            }
        })
        .await;
        match result {
            Ok(result) => result,
            Err(_) => Err(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                format!("PTY session {} did not acknowledge message output", self.session_id),
            )),
        }
    }

    // Not `async fn`: `#[track_caller]` only reaches the caller from a plain
    // fn, so these record synchronously and hand back the write as a future.
    // Call sites still read `pty.write(x).await`.
    #[track_caller]
    pub fn write<'a>(
        &'a self,
        data: &'a str,
    ) -> impl std::future::Future<Output = std::io::Result<()>> + 'a {
        let loc = Location::caller();
        self.record(loc.file(), loc.line(), data.as_bytes(), false);
        self.write_raw(data.as_bytes())
    }

    /// Raw bytes — keyboard input from the native view is not necessarily valid
    /// UTF-8 (multi-byte chars split across callbacks, 8-bit Option+key, IME),
    /// so it must not round-trip through String::from_utf8_lossy.
    #[track_caller]
    pub fn write_bytes<'a>(
        &'a self,
        data: &'a [u8],
    ) -> impl std::future::Future<Output = std::io::Result<()>> + 'a {
        let loc = Location::caller();
        self.record(loc.file(), loc.line(), data, true);
        self.write_raw(data)
    }

    async fn write_raw(&self, data: &[u8]) -> std::io::Result<()> {
        use std::io::Write;
        let mut w = self.writer.lock().await;
        w.write_all(data)?;
        w.flush()?;
        Ok(())
    }

    fn record(&self, file: &str, line: u32, data: &[u8], raw_bytes: bool) {
        if data.is_empty() {
            return;
        }
        let file = file.split_once("src/").map(|(_, rest)| rest).unwrap_or(file);
        let src = format!("{file}:{line}");
        // The native view sends keys as raw bytes (its file drop goes through
        // `write`); the renderer WS line carries keystrokes only while the
        // views are parked (see KEYSTROKE_MAX_BYTES).
        let redacted = (raw_bytes && file.ends_with("native_term.rs"))
            || (file == "ws_hub.rs" && data.len() <= KEYSTROKE_MAX_BYTES);
        let now = now_ms();
        let Ok(mut j) = self.journal.lock() else { return };
        // Redacted runs may fold into any of the last few entries, not just the
        // newest. A pane with a native view gets a reply from each of its two
        // terminal emulators every 200ms, interleaved; merging only with the
        // newest entry kept those as separate entries and flushed the whole
        // journal in ~20s. Readable text still only extends the newest entry,
        // so two senders' commands never splice into one preview.
        let lookback = if redacted { REDACTED_MERGE_LOOKBACK } else { 1 };
        if let Some(prev) = j.iter_mut().rev().take(lookback).find(|e| {
            e.src == src && e.redacted == redacted && now.saturating_sub(e.last) <= JOURNAL_MERGE_MS
        }) {
            prev.len += data.len();
            prev.last = now;
            if !redacted {
                escape_preview(data, &mut prev.text);
            }
            return;
        }
        let mut text = String::new();
        if !redacted {
            escape_preview(data, &mut text);
        }
        j.push_back(InputEntry { at: now, src, len: data.len(), text, redacted, last: now });
        while j.len() > JOURNAL_CAP {
            j.pop_front();
        }
    }

    /// Oldest first.
    pub fn input_journal(&self) -> Vec<InputEntry> {
        self.journal.lock().map(|j| j.iter().cloned().collect()).unwrap_or_default()
    }

    pub fn resize(&self, cols: u16, rows: u16) -> Result<()> {
        self.master
            .try_lock()
            .map_err(|_| anyhow::anyhow!("master locked"))?
            .resize(PtySize {
                rows,
                cols,
                pixel_width: 0,
                pixel_height: 0,
            })?;
        self.screen.lock().unwrap_or_else(|e| e.into_inner()).resize(rows, cols);
        Ok(())
    }

    pub async fn kill(&self) -> std::io::Result<()> {
        let mut c = self.child.lock().await;
        c.kill()
    }

    pub async fn try_wait(&self) -> std::io::Result<Option<portable_pty::ExitStatus>> {
        let mut c = self.child.lock().await;
        c.try_wait()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn journal_records_caller_merges_runs_and_escapes() {
        let (pty, _rx) = Pty::spawn(80, 24, "", "").expect("spawn");
        let line = line!() + 1;
        pty.write("echo hi\r").await.unwrap();
        pty.write("\x1b").await.unwrap(); // different line → new entry
        let j = pty.input_journal();
        assert_eq!(j.len(), 2, "{:?}", j.iter().map(|e| &e.src).collect::<Vec<_>>());
        assert_eq!(j[0].src, format!("ws_hub/pty.rs:{line}"));
        assert_eq!(j[0].text, "echo hi⏎");
        assert!(!j[0].redacted);
        assert_eq!(j[1].text, "␛");

        // Same call site inside the merge window folds into one entry.
        for _ in 0..3 {
            pty.write("ab").await.unwrap();
        }
        let j = pty.input_journal();
        assert_eq!(j.len(), 3);
        assert_eq!(j[2].text, "ababab");
        assert_eq!(j[2].len, 6);
        let _ = pty.kill().await;
    }

    #[tokio::test]
    async fn interleaved_keystroke_sources_fold_instead_of_flooding() {
        let (pty, _rx) = Pty::spawn(80, 24, "", "").expect("spawn");
        // Two emulators answering the same query, alternately, many times.
        let (webview, native): (&[u8], &[u8]) = (b"\x1b[5;12R", b"\x1b[25;120R");
        for _ in 0..50 {
            pty.record("src/ws_hub.rs", 375, webview, false);
            pty.record("src/native_term.rs", 143, native, true);
        }
        let j = pty.input_journal();
        assert_eq!(j.len(), 2, "{:?}", j.iter().map(|e| (&e.src, e.len)).collect::<Vec<_>>());
        assert!(j.iter().all(|e| e.redacted && e.text.is_empty()));
        assert_eq!(j[0].len + j[1].len, 50 * (webview.len() + native.len()));

        // A readable send between them is kept as its own entry, and the
        // runs on either side of it still fold.
        pty.record("src/ws_hub.rs", 375, b"claude --resume x\r", false);
        pty.record("src/native_term.rs", 143, b"\x1b[25;120R", true);
        let j = pty.input_journal();
        assert_eq!(j.len(), 3);
        assert_eq!(j[2].text, "claude --resume x⏎");
        let _ = pty.kill().await;
    }
}
