// Dispatch event persistence — append-only JSONL at ~/.koolo-deck/dispatches.jsonl.
//
// Mirrors pty-server/dispatch-persistence.ts. On boot, replay the file into
// dispatch_map so dispatch state survives ws_hub restart.
// Rotation: >20MB → rename to .old; entries >90d skipped on load.

use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use crate::ws_hub::session::{DispatchEntry, SessionStore};

const ROTATE_BYTES: u64 = 20 * 1024 * 1024;
const ENTRY_TTL_MS: u64 = 90 * 24 * 60 * 60 * 1000;

#[derive(serde::Serialize, serde::Deserialize, Debug)]
#[serde(tag = "type")]
pub enum PersistEvent {
    Dispatched {
        dispatcher_role: String,
        worker_role: String,
        task_id: String,
        attempt: u32,
        dispatched_at: u64,
        task_summary: String,
    },
    Progress {
        task_id: String,
        progress: String,
        timestamp: u64,
    },
    Reported {
        task_id: String,
        role: String,
        timestamp: u64,
        #[serde(skip_serializing_if = "Option::is_none")]
        status: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        error: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        summary: Option<String>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        artifacts: Vec<String>,
    },
    Replied {
        task_id: String,
        timestamp: u64,
    },
}

pub fn dispatches_file() -> Option<PathBuf> {
    let home = dirs::home_dir()?;
    Some(home.join(".koolo-deck").join("dispatches.jsonl"))
}

pub fn persist_event(event: &PersistEvent) {
    let Some(path) = dispatches_file() else {
        return;
    };
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    // Rotate if file exceeds 20MB.
    if let Ok(meta) = fs::metadata(&path) {
        if meta.len() > ROTATE_BYTES {
            let old = path.with_extension("jsonl.old");
            let _ = fs::rename(&path, &old);
        }
    }
    let json = match serde_json::to_string(event) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("[dispatch_persist] serialize error: {e}");
            return;
        }
    };
    match OpenOptions::new().create(true).append(true).open(&path) {
        Ok(mut f) => {
            if let Err(e) = writeln!(f, "{json}") {
                eprintln!("[dispatch_persist] write error: {e}");
            }
        }
        Err(e) => eprintln!("[dispatch_persist] open error: {e}"),
    }
}

pub async fn load_persisted(store: &SessionStore) {
    let path = match dispatches_file() {
        Some(p) => p,
        None => return,
    };
    let file = match fs::File::open(&path) {
        Ok(f) => f,
        Err(_) => return, // missing file on first boot — fine
    };
    let reader = BufReader::new(file);
    let now = now_ms();
    let mut loaded = 0usize;
    let mut skipped = 0usize;
    for (i, line) in reader.lines().enumerate() {
        let line = match line {
            Ok(l) => l,
            Err(e) => {
                eprintln!("[dispatch_persist] line {} read error: {e}", i + 1);
                skipped += 1;
                continue;
            }
        };
        if line.trim().is_empty() {
            continue;
        }
        let event: PersistEvent = match serde_json::from_str(&line) {
            Ok(e) => e,
            Err(e) => {
                eprintln!("[dispatch_persist] line {} parse error: {e}", i + 1);
                skipped += 1;
                continue;
            }
        };
        match &event {
            PersistEvent::Dispatched {
                dispatcher_role,
                worker_role,
                task_id,
                attempt,
                dispatched_at,
                task_summary,
            } => {
                // Skip entries older than 90 days.
                if now.saturating_sub(*dispatched_at) > ENTRY_TTL_MS {
                    skipped += 1;
                    continue;
                }
                store.dispatch_map.lock().await.insert(
                    task_id.clone(),
                    DispatchEntry {
                        dispatcher_role: dispatcher_role.clone(),
                        worker_role: worker_role.clone(),
                        task_id: task_id.clone(),
                        attempt: *attempt,
                        dispatched_at: *dispatched_at,
                        task_summary: task_summary.clone(),
                        replied: false,
                        injected: false,
                        stop_notified: false,
                    },
                );
                loaded += 1;
            }
            PersistEvent::Reported { task_id, .. } => {
                let mut dmap = store.dispatch_map.lock().await;
                if let Some(entry) = dmap.get_mut(task_id) {
                    entry.injected = true;
                    entry.replied = true;
                }
                loaded += 1;
            }
            PersistEvent::Replied { task_id, .. } => {
                let mut dmap = store.dispatch_map.lock().await;
                if let Some(entry) = dmap.get_mut(task_id) {
                    entry.replied = true;
                }
                loaded += 1;
            }
            PersistEvent::Progress { .. } => {
                // Informational — no dispatch_map change. Progress log is
                // per-terminal and not replayed (terminals don't persist).
                loaded += 1;
            }
        }
    }
    eprintln!("[dispatch_persist] loaded {loaded} events, skipped {skipped}");
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
