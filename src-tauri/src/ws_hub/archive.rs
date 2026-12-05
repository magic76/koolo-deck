// Per-session output archive: the cold tier of the output memory system.
//
// Hot tier  — TerminalRecord.output_buffer (last MAX_BUFFER_CHUNKS chunks, RAM).
// Cold tier — ~/.koolo-deck/archive/<sessionId>.jsonl (evicted chunks, JSON-line).
//
// When push_output evicts chunks from the hot ring, archive_chunks appends them
// here so the full history stays recoverable without unbounded memory growth.
// read_session_archive concatenates cold + hot for MCP consumers.
//
// File IO is synchronous (std::fs) and the writes are tiny, but it is on the
// path that drains a program's stdout — so the handle is kept open rather than
// reopened per call, and push_output releases the buffer locks before getting
// here.

use std::collections::hash_map::Entry;
use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

/// 24h — mirrors pty-server/archive.ts sweepStaleArchives default.
const STALE_AGE: Duration = Duration::from_secs(24 * 60 * 60 * 1000);

/// Resolve ~/.koolo-deck/archive/, creating it (and the parent) if missing.
/// Returns None only when the home directory itself cannot be determined.
pub fn archive_dir() -> Option<PathBuf> {
    let home = dirs::home_dir()?;
    let dir = home.join(".koolo-deck").join("archive");
    if let Err(e) = fs::create_dir_all(&dir) {
        eprintln!("[archive] create_dir_all failed for {:?}: {e}", dir);
        // Still return the path — callers will gracefully no-op on write failure.
    }
    Some(dir)
}

/// Filesystem-safe session id (mirror of pty-server/archive.ts archivePath).
fn archive_path(session_id: &str) -> Option<PathBuf> {
    let dir = archive_dir()?;
    let safe: String = session_id
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect();
    Some(dir.join(format!("{safe}.jsonl")))
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

/// Append handles, kept open per session.
///
/// This is called once per evicted chunk, which in steady state is once per
/// chunk of pty output. Opening the file each time made that a syscall per
/// spinner frame; a program that animates while it thinks produces hundreds a
/// second, all of them on the path that drains its stdout.
fn archive_files() -> &'static Mutex<HashMap<String, File>> {
    static F: OnceLock<Mutex<HashMap<String, File>>> = OnceLock::new();
    F.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Append evicted chunks to ~/.koolo-deck/archive/<session_id>.jsonl, one JSON
/// line each: `{"ts":<ms>,"chunk":"<text>"}`. Silently no-ops on IO failure —
/// eviction must never break the hot path.
pub fn archive_chunks(session_id: &str, chunks: &[String]) {
    let mut serialized = String::new();
    for chunk in chunks {
        if chunk.is_empty() {
            continue;
        }
        match serde_json::to_string(&json!({ "ts": now_ms(), "chunk": chunk })) {
            Ok(s) => {
                serialized.push_str(&s);
                serialized.push('\n');
            }
            Err(e) => eprintln!("[archive] serialize failed for {session_id}: {e}"),
        }
    }
    if serialized.is_empty() {
        return;
    }
    let Some(path) = archive_path(session_id) else {
        return;
    };
    let Ok(mut files) = archive_files().lock() else {
        return;
    };
    let file = match files.entry(session_id.to_string()) {
        Entry::Occupied(e) => e.into_mut(),
        Entry::Vacant(e) => {
            match OpenOptions::new().create(true).append(true).open(&path) {
                Ok(f) => e.insert(f),
                Err(err) => {
                    eprintln!("[archive] open failed for {session_id} ({path:?}): {err}");
                    return;
                }
            }
        }
    };
    let res = file.write_all(serialized.as_bytes());
    if let Err(e) = res {
        eprintln!("[archive] append failed for {session_id} ({path:?}): {e}");
    }
}

/// Drop a session's append handle. Without this the map only ever grows, and
/// what it holds are file descriptors — a process that opens terminals all day
/// would run out. Called from `unregister`; reopening on the next write is
/// harmless if anything arrives afterwards.
pub fn close_archive(session_id: &str) {
    if let Ok(mut files) = archive_files().lock() {
        files.remove(session_id);
    }
}

/// Read all chunk strings from <session_id>.jsonl, in order. Skips lines that
/// fail to parse or lack a `chunk` field. Returns empty vec when the file is
/// missing — never errors.
pub fn read_archive(session_id: &str) -> Vec<String> {
    let Some(path) = archive_path(session_id) else {
        return Vec::new();
    };
    let file = match fs::File::open(&path) {
        Ok(f) => f,
        Err(_) => return Vec::new(),
    };
    let reader = BufReader::new(file);
    let mut out = Vec::new();
    for line in reader.lines() {
        let Ok(line) = line else { continue };
        if line.is_empty() {
            continue;
        }
        match serde_json::from_str::<Value>(&line) {
            Ok(v) => {
                if let Some(s) = v.get("chunk").and_then(|c| c.as_str()) {
                    out.push(s.to_string());
                }
            }
            Err(_) => continue,
        }
    }
    out
}

/// Delete archive files whose mtime is older than STALE_AGE. Called once at
/// boot so long-dead session archives don't accumulate across restarts.
/// Mirrors pty-server/archive.ts sweepStaleArchives.
pub fn sweep_stale_archives() {
    let Some(dir) = archive_dir() else { return };
    let entries = match fs::read_dir(&dir) {
        Ok(e) => e,
        Err(_) => return, // dir missing is fine — nothing to sweep
    };
    let now = SystemTime::now();
    let mut removed = 0usize;
    for entry in entries.flatten() {
        let path = entry.path();
        // Only consider *.jsonl files; ignore rotated .old or other artifacts.
        if path.extension().and_then(|e| e.to_str()) != Some("jsonl") {
            continue;
        }
        let meta = match entry.metadata() {
            Ok(m) => m,
            Err(_) => continue,
        };
        let mtime = match meta.modified() {
            Ok(t) => t,
            Err(_) => continue,
        };
        let age = match now.duration_since(mtime) {
            Ok(d) => d,
            Err(_) => continue, // clock skew — leave it alone
        };
        if age > STALE_AGE {
            if let Err(e) = fs::remove_file(&path) {
                eprintln!("[archive] sweep remove failed ({path:?}): {e}");
            } else {
                removed += 1;
            }
        }
    }
    if removed > 0 {
        eprintln!(
            "[archive] swept {removed} stale file(s) older than {}s",
            STALE_AGE.as_secs()
        );
    }
}
