// PTY lifecycle — replaces pty.ts + pty-bridge.py.
//
// portable-pty gives us native fork without the python bridge. We keep the
// env-injection logic (CREW_DECK_SESSION_ID / TERM / COLUMNS / LINES / PATH
// prefix / CLAUDE_CODE_CHILD_SESSION) from spawnPty so AI CLIs still bind.

use std::path::PathBuf;
use std::sync::Arc;

use anyhow::Result;
use portable_pty::{CommandBuilder, NativePtySystem, PtySize, PtySystem};
use tokio::sync::mpsc;
use tokio::sync::Mutex;

pub struct Pty {
    pub writer: Arc<Mutex<Box<dyn std::io::Write + Send>>>,
    pub child: Arc<Mutex<Box<dyn portable_pty::Child + Send + Sync>>>,
    pub master: Mutex<Box<dyn portable_pty::MasterPty + Send>>,
    pub pid: Option<u32>,
    session_id: String,
    // Browser-test only: raw output from this exact PTY, independent of
    // renderer layout, WebSocket adoption or the hub's output buffer.
    test_output: Option<tokio::sync::watch::Receiver<Vec<u8>>>,
}

fn home_bin_prefix() -> Option<String> {
    let home = dirs::home_dir()?;
    let bin = home.join(".crew-deck/bin");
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
        if !browser_test { cmd.arg("-l"); }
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
                        if let Some(tx) = &test_tx {
                            tx.send_modify(|tail| {
                                tail.extend_from_slice(&buf[..n]);
                                let excess = tail.len().saturating_sub(16 * 1024);
                                if excess > 0 { tail.drain(..excess); }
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
                session_id: session_id.to_string(),
                test_output,
            },
            rx,
        ))
    }

    // Fail closed unless the foreground process is a supported AI CLI.
    // This is a best-effort guard, not a security sandbox.
    pub async fn has_foreground_agent(&self) -> bool {
        #[cfg(unix)]
        {
            let group = self.master.lock().await.process_group_leader();
            let Some(pid) = group.filter(|pid| *pid > 0) else { return false; };
            if self.pid.is_none() || Some(pid as u32) == self.pid { return false; }
            let result = tokio::task::spawn_blocking(move || {
                let output = std::process::Command::new("ps")
                    .args(["-p", &pid.to_string(), "-o", "comm=", "-o", "args="])
                    .output().ok()?;
                if !output.status.success() { return None; }
                let line = String::from_utf8(output.stdout).ok()?;
                let mut fields = line.split_whitespace();
                let comm = fields.next()?;
                let name = std::path::Path::new(comm).file_name()?.to_str()?;
                if matches!(name, "claude" | "codex" | "opencode") { return Some(true); }
                if name != "node" { return Some(false); }
                // npm launcher: node executable followed by a known CLI script.
                let _argv0 = fields.next()?;
                let script = fields.next()?;
                let script_name = std::path::Path::new(script).file_name()?.to_str()?;
                Some(matches!(script_name, "claude" | "codex" | "opencode")
                    || (script_name == "cli.js" && script.contains("/@anthropic-ai/claude-code/"))
                    || (script_name == "codex.js" && script.contains("/@openai/codex/")))
            }).await;
            return matches!(result, Ok(Some(true)));
        }
        #[cfg(not(unix))]
        { false }
    }

    /// Test shells are not AI CLIs. Print the message as literal text,
    /// then acknowledge successful stdout output from the actual shell.
    /// The nonce and session ID are assembled by printf, so echoed input
    /// cannot satisfy the receipt. Never resend on a missing receipt.
    pub async fn write_test_message(&self, text: &str) -> std::io::Result<()> {
        let mut output = self.test_output.clone().ok_or_else(||
            std::io::Error::new(std::io::ErrorKind::Unsupported, "not a browser-test PTY"))?;
        let clean: String = text.chars().filter(|c| !c.is_control() || *c == '\n' || *c == '\t').collect();
        let quoted = clean.replace('\'', "'\\''");
        let nonce = uuid::Uuid::new_v4().simple().to_string();
        let receipt = format!("DECK_PTY_ACK_{nonce}:{}", self.session_id);
        let command = format!("printf '\\n%s\\n' '{quoted}' && printf '%s%s:%s\\n' 'DECK_PTY_ACK_' '{nonce}' \"$CREW_DECK_SESSION_ID\"\r");
        self.write(&command).await?;
        let result = tokio::time::timeout(std::time::Duration::from_secs(5), async {
            loop {
                if output.borrow_and_update().windows(receipt.len()).any(|part| part == receipt.as_bytes()) {
                    return Ok(());
                }
                output.changed().await.map_err(|_| std::io::Error::new(
                    std::io::ErrorKind::BrokenPipe, format!("PTY session {} exited before delivery receipt", self.session_id)))?;
            }
        }).await;
        match result {
            Ok(result) => result,
            Err(_) => Err(std::io::Error::new(std::io::ErrorKind::TimedOut,
                format!("PTY session {} did not acknowledge message output", self.session_id))),
        }
    }

    pub async fn write(&self, data: &str) -> std::io::Result<()> {
        use std::io::Write;
        let mut w = self.writer.lock().await;
        w.write_all(data.as_bytes())?;
        w.flush()?;
        Ok(())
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
            })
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
