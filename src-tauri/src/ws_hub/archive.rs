// Per-session output archive: the cold tier of the output memory system.
//
// Hot tier  — TerminalRecord.output_buffer (last MAX_BUFFER_CHUNKS chunks, RAM).
// Cold tier — ~/.crew-deck/archive/<sessionId>.jsonl (evicted chunks, JSON-line).
//
// When push_output evicts a chunk from the hot ring, archive_chunk appends it
// here so the full history stays recoverable without unbounded memory growth.
// read_session_archive concatenates cold + hot for MCP consumers.
//
// File IO is synchronous (std::fs) — writes are tiny (sub-kB chunks) and the
// eviction path is already behind a tokio Mutex; matches pty-server/archive.ts
// which uses appendFileSync on the same hot path.

use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

/// 24h — mirrors pty-server/archive.ts sweepStaleArchives default.
const STALE_AGE: Duration = Duration::from_secs(24 * 60 * 60 * 1000);

/// Resolve ~/.crew-deck/archive/, creating it (and the parent) if missing.
/// Returns None only when the home directory itself cannot be determined.
pub fn archive_dir() -> Option<PathBuf> {
    let home = dirs::home_dir()?;
    let dir = home.join(".crew-deck").join("archive");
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

/// Append an evicted chunk to ~/.crew-deck/archive/<session_id>.jsonl as a
/// JSON line `{"ts":<ms>,"chunk":"<text>"}`. Silently no-ops on IO failure
/// (eviction must never break the hot path).
pub fn archive_chunk(session_id: &str, chunk: &str) {
    if chunk.is_empty() {
        return;
    }
    let Some(path) = archive_path(session_id) else {
        return;
    };
    let line = json!({ "ts": now_ms(), "chunk": chunk });
    let mut serialized = match serde_json::to_string(&line) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("[archive] serialize failed for {session_id}: {e}");
            return;
        }
    };
    serialized.push('\n');
    let res = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .and_then(|mut f| f.write_all(serialized.as_bytes()));
    if let Err(e) = res {
        eprintln!("[archive] append failed for {session_id} ({path:?}): {e}");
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
