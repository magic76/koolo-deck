use std::collections::HashSet;
use std::sync::Mutex;
use std::time::Duration;

use crate::ws_hub::session::SessionStore;

const STUCK_AFTER_MS: u64 = 10 * 60 * 1000;
const PTY_QUIET_MS: u64 = 5 * 60 * 1000;
pub(crate) const SWEEP_INTERVAL: Duration = Duration::from_secs(60);
const MAX_ALERT_AGE_MS: u64 = 24 * 60 * 60 * 1000;

static ALERTED: Mutex<Option<HashSet<String>>> = Mutex::new(None);
static STARTUP_TIME: Mutex<u64> = Mutex::new(0);

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub async fn check_stuck(store: &SessionStore) {
    let now = now_ms();
    let startup = *STARTUP_TIME.lock().unwrap();
    if startup == 0 {
        return;
    }

    let dispatches: Vec<(String, crate::ws_hub::session::DispatchEntry)> = {
        let map = store.dispatch_map.lock().await;
        map.iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect::<Vec<_>>()
    };

    for (key, entry) in &dispatches {
        if entry.replied || entry.injected {
            continue;
        }
        if startup > 0 && entry.dispatched_at < startup {
            continue;
        }
        let dispatch_age = now.saturating_sub(entry.dispatched_at);
        if dispatch_age < STUCK_AFTER_MS {
            continue;
        }
        if dispatch_age > MAX_ALERT_AGE_MS {
            continue;
        }

        let session_id = {
            let by_role = store.by_role.lock().await;
            by_role.get(&entry.worker_role).cloned()
        };
        let Some(sid) = session_id else {
            continue;
        };
        let Some(rec) = store.find(&sid).await else {
            continue;
        };

        let last_activity = *rec.last_activity_at.lock().await;
        let pty_quiet = now.saturating_sub(last_activity);
        if pty_quiet < PTY_QUIET_MS {
            continue;
        }

        let last_input = *rec.last_input_at.lock().await;
        let input_quiet = now.saturating_sub(last_input);
        if input_quiet < PTY_QUIET_MS {
            continue;
        }

        let last_stop = *rec.last_stop_at.lock().await;
        if last_stop > 0 && last_stop > entry.dispatched_at {
            store.dispatch_map.lock().await.remove(key);
            if let Ok(mut g) = ALERTED.lock() {
                if let Some(s) = g.as_mut() {
                    s.remove(key);
                }
            }
            continue;
        }

        let already_alerted = {
            let mut g = ALERTED.lock().unwrap();
            let s = g.get_or_insert_with(HashSet::new);
            if s.contains(key) {
                true
            } else {
                s.insert(key.clone());
                false
            }
        };
        if already_alerted {
            continue;
        }

        let dispatch_min = dispatch_age / 60000;
        let quiet_min = pty_quiet / 60000;
        let state = rec.explain_agent(None).await;
        if state.state == super::agent_detection::State::Blocked {
            log::warn!("[stuck-detector] blocked: waiting for approval/input; role={} rule={}", entry.worker_role, state.rule_id.as_deref().unwrap_or("unknown"));
        }
        // Server-side log records the alert for debugging.
        log::warn!(
            "[stuck-detector] alert: {} dispatched {}min ago, PTY quiet {}min",
            entry.worker_role,
            dispatch_min,
            quiet_min
        );
    }
}

pub fn start() {
    *STARTUP_TIME.lock().unwrap() = now_ms();
    let mut g = ALERTED.lock().unwrap();
    let s = g.get_or_insert_with(HashSet::new);
    s.clear();
}
