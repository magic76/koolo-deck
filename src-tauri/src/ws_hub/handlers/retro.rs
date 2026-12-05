// retro_generate — replaces pty-server/handlers/retro.ts.
//
// Aggregates stats from the local logs (dispatches.jsonl, plans/*.json,
// messages/*.jsonl) for the past N days and renders a markdown report.
// Pure stats — no LLM call. Condensed from the 1100-line TS version to
// the core surfaces: headline counts, plan stats, roles table, failed
// tasks, in-flight dispatches, top message pairs, observations.

use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

use crate::ws_hub::session::SessionStore;

fn home() -> PathBuf {
    dirs::home_dir().unwrap_or_else(|| PathBuf::from("/tmp"))
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn read_jsonl(path: &PathBuf) -> Vec<Value> {
    let mut out = Vec::new();
    let Ok(raw) = fs::read_to_string(path) else {
        return out;
    };
    for line in raw.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        if let Ok(v) = serde_json::from_str::<Value>(line) {
            out.push(v);
        }
    }
    out
}

fn fmt_dur(ms: u64) -> String {
    if ms < 60_000 {
        return format!("{}s", ms / 1000);
    }
    if ms < 3_600_000 {
        return format!("{:.1}m", ms as f64 / 60_000.0);
    }
    if ms < 86_400_000 {
        return format!("{:.1}h", ms as f64 / 3_600_000.0);
    }
    format!("{:.1}d", ms as f64 / 86_400_000.0)
}

fn median(vals: &[u64]) -> Option<u64> {
    if vals.is_empty() {
        return None;
    }
    let mut s = vals.to_vec();
    s.sort_unstable();
    let mid = s.len() / 2;
    if s.len() % 2 == 1 {
        Some(s[mid])
    } else {
        Some((s[mid - 1] + s[mid]) / 2)
    }
}

struct RoleStats {
    dispatches_received: u64,
    reported_done: u64,
    reported_failed: u64,
    replied_not_reported: u64,
    silent_old: u64,
    in_flight: u64,
    durations_ms: Vec<u64>,
    msgs_sent: u64,
}

impl RoleStats {
    fn new() -> Self {
        RoleStats {
            dispatches_received: 0,
            reported_done: 0,
            reported_failed: 0,
            replied_not_reported: 0,
            silent_old: 0,
            in_flight: 0,
            durations_ms: Vec::new(),
            msgs_sent: 0,
        }
    }
}

const IN_FLIGHT_HORIZON_MS: u64 = 4 * 3_600_000;
const DEFAULT_DAYS: u64 = 7;

/// Columns of the multi-window snapshot, in days. A single window's numbers
/// say nothing about direction — 12 handoffs is busy or idle depending on
/// what the month looked like.
const SNAPSHOT_WINDOWS: [u64; 3] = [7, 30, 60];

/// Two identical tool calls (same tool, same arguments) within this gap read
/// as a retry rather than as two separate pieces of work.
const RETRY_GAP_MS: u64 = 30_000;

/// dispatched / done / failed inside `window_ms`, counted the same way the
/// main pass does so a snapshot column can't disagree with the headline.
fn window_task_counts(
    by_task: &HashMap<String, (Option<&Value>, Option<&Value>, Option<&Value>)>,
    now: u64,
    window_ms: u64,
) -> (u64, u64, u64) {
    let cutoff = now.saturating_sub(window_ms);
    let (mut dispatched, mut done, mut failed) = (0u64, 0u64, 0u64);
    for (disp, replied, reported) in by_task.values() {
        let Some(disp_ev) = disp else { continue };
        let ts = disp_ev
            .get("dispatched_at")
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        if ts < cutoff {
            continue;
        }
        let dispatcher = disp_ev
            .get("dispatcher_role")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if dispatcher == "companion" || dispatcher == "user" || dispatcher.is_empty() {
            continue;
        }
        dispatched += 1;
        if let Some(rep) = reported {
            if rep.get("status").and_then(|v| v.as_str()) == Some("failed") {
                failed += 1;
            } else {
                done += 1;
            }
        } else if replied.is_some() || now.saturating_sub(ts) > IN_FLIGHT_HORIZON_MS {
            done += 1;
        }
    }
    (dispatched, done, failed)
}

struct CwdFriction {
    calls: u64,
    errors: u64,
    retries: u64,
}

impl CwdFriction {
    fn new() -> Self {
        CwdFriction {
            calls: 0,
            errors: 0,
            retries: 0,
        }
    }

    fn pct(&self) -> u64 {
        if self.calls == 0 {
            return 0;
        }
        (self.errors + self.retries) * 100 / self.calls
    }
}

/// Days since the Unix epoch for a civil date (Howard Hinnant's
/// days_from_civil — the inverse of `days_to_ymd` below).
fn ymd_to_days(y: i64, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = ((m + 9) % 12) as i64;
    let doy = (153 * mp + 2) / 5 + d as i64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

/// `2026-09-09T04:04:03.972Z` → epoch ms. Transcript timestamps are always
/// this shape; anything else is skipped rather than guessed at.
fn parse_iso_ms(s: &str) -> Option<u64> {
    let b = s.as_bytes();
    if b.len() < 19 || b[4] != b'-' || b[7] != b'-' || b[10] != b'T' || b[13] != b':' {
        return None;
    }
    let num = |a: usize, z: usize| -> Option<i64> { s.get(a..z)?.parse::<i64>().ok() };
    let days = ymd_to_days(num(0, 4)?, num(5, 7)? as u32, num(8, 10)? as u32);
    let secs = days * 86_400 + num(11, 13)? * 3600 + num(14, 16)? * 60 + num(17, 19)?;
    if secs < 0 {
        return None;
    }
    Some(secs as u64 * 1000)
}

/// Nearest ancestor holding a `.git`. Agents start in whatever subdirectory
/// suits them, so without this one repo fans out into a dozen rows and no
/// row has enough calls to mean anything.
fn repo_root_of(path: &str) -> String {
    let mut dir = PathBuf::from(path);
    loop {
        if dir.join(".git").exists() {
            return dir.display().to_string();
        }
        if !dir.pop() || dir.parent().is_none() {
            return path.to_string();
        }
    }
}

/// Identity of a tool call: the tool plus its arguments. Same tool with
/// different arguments is more work, not a retry — reading three files in a
/// row must not read as two retries.
fn call_key(name: &str, input: Option<&Value>) -> u64 {
    use std::collections::hash_map::DefaultHasher;
    use std::hash::{Hash, Hasher};
    let mut hasher = DefaultHasher::new();
    name.hash(&mut hasher);
    if let Some(value) = input {
        value.to_string().hash(&mut hasher);
    }
    hasher.finish()
}

/// Per-repo tool volume, hard errors and retries, read from the Claude Code
/// session transcripts. Streams line by line — one transcript can be tens of
/// MB and only a handful of its lines are tool traffic.
fn scan_transcript_friction(cutoff: u64) -> HashMap<String, CwdFriction> {
    use std::io::{BufRead, BufReader};
    let mut out: HashMap<String, CwdFriction> = HashMap::new();
    // cwd → repo root. Resolving walks the filesystem, and a transcript
    // repeats the same cwd on every line.
    let mut root_cache: HashMap<String, String> = HashMap::new();
    let Ok(project_dirs) = fs::read_dir(home().join(".claude/projects")) else {
        return out;
    };
    for project in project_dirs.flatten() {
        let Ok(files) = fs::read_dir(project.path()) else {
            continue;
        };
        for file in files.flatten() {
            let path = file.path();
            if path.extension().and_then(|e| e.to_str()) != Some("jsonl") {
                continue;
            }
            // A transcript last written before the window opened cannot hold
            // an in-window entry — skip it without parsing a single line.
            let in_window = fs::metadata(&path)
                .and_then(|m| m.modified())
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as u64 >= cutoff)
                .unwrap_or(true);
            if !in_window {
                continue;
            }
            let Ok(handle) = fs::File::open(&path) else {
                continue;
            };
            // Per transcript: call identity → when it last ran, for retry
            // detection.
            let mut last_call: HashMap<u64, u64> = HashMap::new();
            for line in BufReader::new(handle).lines().map_while(Result::ok) {
                let Ok(record) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
                let Some(ts) = record
                    .get("timestamp")
                    .and_then(Value::as_str)
                    .and_then(parse_iso_ms)
                else {
                    continue;
                };
                if ts < cutoff {
                    continue;
                }
                let cwd = record.get("cwd").and_then(Value::as_str).unwrap_or("");
                if cwd.is_empty() {
                    continue;
                }
                let repo = root_cache
                    .entry(cwd.to_string())
                    .or_insert_with(|| repo_root_of(cwd))
                    .clone();
                let Some(blocks) = record
                    .get("message")
                    .and_then(|m| m.get("content"))
                    .and_then(Value::as_array)
                else {
                    continue;
                };
                for block in blocks {
                    match block.get("type").and_then(Value::as_str) {
                        Some("tool_use") => {
                            let key = call_key(
                                block.get("name").and_then(Value::as_str).unwrap_or(""),
                                block.get("input"),
                            );
                            let entry =
                                out.entry(repo.clone()).or_insert_with(CwdFriction::new);
                            entry.calls += 1;
                            if let Some(prev) = last_call.get(&key) {
                                if ts.saturating_sub(*prev) <= RETRY_GAP_MS {
                                    entry.retries += 1;
                                }
                            }
                            last_call.insert(key, ts);
                        }
                        Some("tool_result") => {
                            if block.get("is_error").and_then(Value::as_bool) == Some(true) {
                                out.entry(repo.clone())
                                    .or_insert_with(CwdFriction::new)
                                    .errors += 1;
                            }
                        }
                        _ => {}
                    }
                }
            }
        }
    }
    out
}

/// `/Users/me/git/x` → `~/git/x`, so the table stays readable.
fn tilde(path: &str) -> String {
    let home = home().display().to_string();
    match path.strip_prefix(&home) {
        Some(rest) if rest.is_empty() => "~".to_string(),
        Some(rest) => format!("~{rest}"),
        None => path.to_string(),
    }
}

pub async fn handle_retro_generate(params: &Value, store: &SessionStore) -> Result<Value, String> {
    let days = params
        .get("days")
        .and_then(|v| v.as_u64())
        .unwrap_or(DEFAULT_DAYS)
        .max(1);
    let now = now_ms();
    let window_ms = days * 86_400_000;
    let cutoff = now.saturating_sub(window_ms);

    // ---- dispatches ----
    let dispatch_path = home().join(".koolo-deck/dispatches.jsonl");
    let dispatch_events = read_jsonl(&dispatch_path);
    let mut by_task: HashMap<String, (Option<&Value>, Option<&Value>, Option<&Value>)> =
        HashMap::new();
    for ev in &dispatch_events {
        let Some(task_id) = ev.get("task_id").and_then(|v| v.as_str()) else {
            continue;
        };
        let ts = ev.get("timestamp").and_then(|v| v.as_u64())
            .or_else(|| ev.get("dispatched_at").and_then(|v| v.as_u64()))
            .unwrap_or(0);
        if ts < cutoff.saturating_sub(60 * 86_400_000) {
            continue;
        }
        let entry = by_task
            .entry(task_id.to_string())
            .or_insert((None, None, None));
        let t = ev.get("type").and_then(|v| v.as_str()).unwrap_or("");
        match t {
            "Dispatched" => entry.0 = Some(ev),
            "Replied" => entry.1 = Some(ev),
            "Reported" => entry.2 = Some(ev),
            _ => {}
        }
    }

    let mut tasks_dispatched = 0u64;
    let mut tasks_done = 0u64;
    let mut tasks_failed = 0u64;
    let mut tasks_in_flight = 0u64;
    let mut tasks_silent_old = 0u64;
    let mut roles: HashMap<String, RoleStats> = HashMap::new();
    let mut failed_tasks: Vec<(u64, String, String, String, Option<String>)> = Vec::new();
    let mut in_flight_list: Vec<(u64, String, String, Option<String>)> = Vec::new();

    for (_task_id, (disp, replied, reported)) in &by_task {
        let Some(disp_ev) = disp else {
            continue;
        };
        let ts = disp_ev
            .get("dispatched_at")
            .and_then(|v| v.as_u64())
            .unwrap_or(0);
        if ts < cutoff {
            continue;
        }
        let dispatcher = disp_ev
            .get("dispatcher_role")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        if dispatcher == "companion" || dispatcher == "user" || dispatcher.is_empty() {
            continue;
        }
        tasks_dispatched += 1;
        let worker = disp_ev
            .get("worker_role")
            .and_then(|v| v.as_str())
            .unwrap_or("unknown")
            .to_string();
        let summary = disp_ev
            .get("task_summary")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let stats = roles.entry(worker.clone()).or_insert_with(RoleStats::new);
        stats.dispatches_received += 1;

        if let Some(rep) = reported {
            let dur = rep
                .get("timestamp")
                .and_then(|v| v.as_u64())
                .unwrap_or(ts)
                .saturating_sub(ts);
            stats.durations_ms.push(dur);
            let status = rep.get("status").and_then(|v| v.as_str()).unwrap_or("");
            if status == "failed" {
                tasks_failed += 1;
                stats.reported_failed += 1;
                let error = rep
                    .get("error")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string());
                failed_tasks.push((ts, dispatcher, worker.clone(), summary.clone(), error));
            } else {
                tasks_done += 1;
                stats.reported_done += 1;
            }
        } else if replied.is_some() {
            tasks_done += 1;
            stats.replied_not_reported += 1;
        } else {
            let age = now.saturating_sub(ts);
            if age <= IN_FLIGHT_HORIZON_MS {
                tasks_in_flight += 1;
                stats.in_flight += 1;
                in_flight_list.push((
                    age,
                    worker.clone(),
                    dispatcher.clone(),
                    Some(summary.clone()),
                ));
            } else {
                tasks_done += 1;
                tasks_silent_old += 1;
                stats.silent_old += 1;
            }
        }
    }

    // ---- plans ----
    let plans_dir = home().join(".koolo-deck/plans");
    let mut plan_status_counts: HashMap<String, u64> = HashMap::new();
    let mut total_plans = 0u64;
    if let Ok(entries) = fs::read_dir(&plans_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("json") {
                continue;
            }
            if let Ok(raw) = fs::read_to_string(&path) {
                if let Ok(plan) = serde_json::from_str::<Value>(&raw) {
                    total_plans += 1;
                    let status = plan
                        .get("status")
                        .and_then(|v| v.as_str())
                        .unwrap_or("unknown")
                        .to_string();
                    *plan_status_counts.entry(status).or_insert(0) += 1;
                }
            }
        }
    }

    // ---- messages ----
    let msgs_dir = home().join(".koolo-deck/messages");
    let mut total_msgs = 0u64;
    let mut msgs_by_window = [0u64; SNAPSHOT_WINDOWS.len()];
    let mut pair_counter: HashMap<String, u64> = HashMap::new();
    let mut msg_files: Vec<String> = Vec::new();
    if let Ok(rd) = fs::read_dir(&msgs_dir) {
        for entry in rd.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.len() == 16 && name.ends_with(".jsonl") {
                msg_files.push(name);
            }
        }
    }
    msg_files.sort();
    // Widen the file filter to the longest snapshot column so the 30d/60d
    // numbers see their own history. Every row is still bucketed by its own
    // timestamp below, so the reported window is unaffected.
    let widest_ms = window_ms.max(SNAPSHOT_WINDOWS[SNAPSHOT_WINDOWS.len() - 1] * 86_400_000);
    let cutoff_days = (now.saturating_sub(widest_ms) / 1000) as i64 / 86400;
    let cutoff_key = days_to_date_key(cutoff_days);
    for name in &msg_files {
        if name[..10] < cutoff_key[..] {
            continue;
        }
        let path = msgs_dir.join(name);
        for msg in read_jsonl(&path) {
            let ts = msg.get("timestamp").and_then(|v| v.as_u64()).unwrap_or(0);
            for (i, w) in SNAPSHOT_WINDOWS.iter().enumerate() {
                if ts >= now.saturating_sub(w * 86_400_000) {
                    msgs_by_window[i] += 1;
                }
            }
            if ts < cutoff {
                continue;
            }
            total_msgs += 1;
            let from = msg.get("from").and_then(|v| v.as_str()).unwrap_or("");
            let to = msg.get("to").and_then(|v| v.as_str()).unwrap_or("");
            if !from.is_empty() && from != "user" {
                if let Some(s) = roles.get_mut(from) {
                    s.msgs_sent += 1;
                }
            }
            let pair = format!("{from} → {to}");
            *pair_counter.entry(pair).or_insert(0) += 1;
        }
    }
    // Legacy single-file log.
    let legacy = home().join(".koolo-deck/messages.jsonl");
    if legacy.is_file() {
        for msg in read_jsonl(&legacy) {
            let ts = msg.get("timestamp").and_then(|v| v.as_u64()).unwrap_or(0);
            for (i, w) in SNAPSHOT_WINDOWS.iter().enumerate() {
                if ts >= now.saturating_sub(w * 86_400_000) {
                    msgs_by_window[i] += 1;
                }
            }
            if ts < cutoff {
                continue;
            }
            total_msgs += 1;
            let from = msg.get("from").and_then(|v| v.as_str()).unwrap_or("");
            let to = msg.get("to").and_then(|v| v.as_str()).unwrap_or("");
            if !from.is_empty() && from != "user" {
                if let Some(s) = roles.get_mut(from) {
                    s.msgs_sent += 1;
                }
            }
            let pair = format!("{from} → {to}");
            *pair_counter.entry(pair).or_insert(0) += 1;
        }
    }

    // ---- render markdown ----
    let date = {
        let secs = (now / 1000) as i64;
        let days = secs / 86400;
        let (y, m, d) = days_to_ymd(days);
        format!("{y:04}-{m:02}-{d:02}")
    };
    let mut out = String::new();
    out.push_str(&format!("# Koolo Deck retro — {date}\n\n"));
    out.push_str(&format!(
        "_Window: last **{days} days** · generated locally · no LLM calls._\n\n"
    ));
    out.push_str("## Headline\n\n");
    out.push_str(&format!(
        "- **Task handoffs:** {tasks_dispatched}  ·  done {tasks_done}  ·  failed {tasks_failed}  ·  in-flight {tasks_in_flight}  ·  silent(>4h) {tasks_silent_old}\n"
    ));
    out.push_str(&format!("- **Messages logged:** {total_msgs}\n"));
    out.push_str(&format!(
        "- **Plans on disk:** {total_plans} ({})\n\n",
        plan_status_counts
            .iter()
            .map(|(k, v)| format!("{k} {v}"))
            .collect::<Vec<_>>()
            .join(" · ")
    ));

    // Multi-window snapshot — one window's counts carry no direction. Same
    // counting rules as the headline, three horizons side by side.
    out.push_str("### Multi-window snapshot\n\n");
    out.push_str("| Metric | ");
    for w in SNAPSHOT_WINDOWS {
        out.push_str(&format!("Last {w}d | "));
    }
    out.push_str("\n|---|");
    for _ in SNAPSHOT_WINDOWS {
        out.push_str("---:|");
    }
    out.push('\n');
    let snapshots: Vec<(u64, u64, u64)> = SNAPSHOT_WINDOWS
        .iter()
        .map(|w| window_task_counts(&by_task, now, w * 86_400_000))
        .collect();
    for (label, pick) in [
        ("Tasks dispatched", 0usize),
        ("Tasks done", 1),
        ("Tasks failed", 2),
    ] {
        out.push_str(&format!("| {label} | "));
        for s in &snapshots {
            let v = match pick {
                0 => s.0,
                1 => s.1,
                _ => s.2,
            };
            out.push_str(&format!("{v} | "));
        }
        out.push('\n');
    }
    out.push_str("| Messages | ");
    for count in msgs_by_window {
        out.push_str(&format!("{count} | "));
    }
    out.push_str("\n\n");

    // Roles table
    if !roles.is_empty() {
        let mut roles_sorted: Vec<(&String, &RoleStats)> = roles.iter().collect();
        roles_sorted.sort_by(|a, b| {
            (b.1.dispatches_received + b.1.msgs_sent)
                .cmp(&(a.1.dispatches_received + a.1.msgs_sent))
        });
        out.push_str("## Roles by activity\n\n");
        out.push_str("| Role | Tasks | Done | _reported_ | _replied_ | _silent_ | Failed | In-flight | Median dur | Msgs |\n");
        out.push_str("|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|\n");
        for (role, s) in roles_sorted.iter().take(15) {
            let med = median(&s.durations_ms)
                .map(fmt_dur)
                .unwrap_or_else(|| "—".into());
            let total_done = s.reported_done + s.replied_not_reported + s.silent_old;
            out.push_str(&format!(
                "| `{role}` | {} | {} | {} | {} | {} | {} | {} | {med} | {} |\n",
                s.dispatches_received,
                total_done,
                s.reported_done,
                s.replied_not_reported,
                s.silent_old,
                s.reported_failed,
                s.in_flight,
                s.msgs_sent
            ));
        }
        out.push_str("\n");
    }

    // Failed tasks
    if !failed_tasks.is_empty() {
        failed_tasks.sort_by(|a, b| b.0.cmp(&a.0));
        out.push_str("## Failed tasks\n\n");
        for (ts, dispatcher, worker, summary, error) in failed_tasks.iter().take(20) {
            let when = format_ts(*ts);
            out.push_str(&format!("### `{when}` {dispatcher} → {worker}\n\n"));
            out.push_str(&format!(
                "**Subject:** {}\n\n",
                summary.chars().take(600).collect::<String>()
            ));
            if let Some(err) = error {
                out.push_str("**Error:**\n```\n");
                out.push_str(&err.chars().take(800).collect::<String>());
                out.push_str("\n```\n\n");
            } else {
                out.push_str("_No error message captured._\n\n");
            }
        }
    }

    // In-flight
    if !in_flight_list.is_empty() {
        in_flight_list.sort_by(|a, b| b.0.cmp(&a.0));
        out.push_str("## In-flight task handoffs (≤4h, no `report_done` yet)\n\n");
        out.push_str("| Age | Worker | Dispatcher | Summary |\n");
        out.push_str("|---:|---|---|---|\n");
        for (age, worker, dispatcher, summary) in in_flight_list.iter().take(10) {
            let s = summary.as_deref().unwrap_or("").replace('|', "\\|");
            let s: String = s.chars().take(80).collect();
            out.push_str(&format!(
                "| {} | `{worker}` | `{dispatcher}` | {s} |\n",
                fmt_dur(*age)
            ));
        }
        out.push_str("\n");
    }

    // Friction analysis — the handoff counts say whether work finished, not
    // how hard it was. This is the only section that reads the agents' own
    // tool traffic.
    let friction = scan_transcript_friction(cutoff);
    let mut friction_rows: Vec<(&String, &CwdFriction)> = friction
        .iter()
        // Under ~10 calls a single retry reads as 50% friction. Noise, not signal.
        .filter(|(_, f)| f.calls >= 10)
        .collect();
    if !friction_rows.is_empty() {
        // Absolute count, not percentage: 3% of 2300 calls is 70 real
        // stumbles, while 5% of 39 is two and tells you nothing.
        friction_rows.sort_by(|a, b| {
            (b.1.errors + b.1.retries)
                .cmp(&(a.1.errors + a.1.retries))
                .then(b.1.calls.cmp(&a.1.calls))
        });
        out.push_str("## Friction analysis (tool errors + retries)\n\n");
        out.push_str("| Repo | Errors | Retries | Total calls | Friction % |\n");
        out.push_str("|---|---:|---:|---:|---:|\n");
        for (cwd, f) in friction_rows.iter().take(12) {
            out.push_str(&format!(
                "| `{}` | {} | {} | {} | {}% |\n",
                tilde(cwd),
                f.errors,
                f.retries,
                f.calls,
                f.pct()
            ));
        }
        out.push_str(
            "\n_Errors = a `tool_result` the system rejected (`is_error:true`). Retries = the same tool fired again with the **same arguments** within 30s — a repeat, not three files read in a row. Rows are ranked by errors + retries rather than by percentage, since a small percentage of a large call volume is the bigger pile. A repo near the top is one where agents fought the environment: a missing binary, a stale cache, a wrong path._\n\n",
        );
    }

    // Top message pairs
    let mut pairs: Vec<(&String, &u64)> = pair_counter.iter().collect();
    pairs.sort_by(|a, b| b.1.cmp(a.1));
    if !pairs.is_empty() {
        out.push_str("## Top message pairs\n\n");
        out.push_str("| Pair | Messages |\n");
        out.push_str("|---|---:|\n");
        for (pair, count) in pairs.iter().take(10) {
            out.push_str(&format!("| {pair} | {count} |\n"));
        }
        out.push_str("\n");
    }

    // Observations
    out.push_str("## Observations\n\n");
    let mut observations: Vec<String> = Vec::new();
    let high_fail: Vec<String> = roles
        .iter()
        .filter(|(_, s)| {
            s.dispatches_received >= 3 && s.reported_failed * 100 >= s.dispatches_received * 40
        })
        .map(|(r, s)| format!("`{r}` ({}/{})", s.reported_failed, s.dispatches_received))
        .collect();
    if !high_fail.is_empty() {
        observations.push(format!(
            "High failure rate on: {}. See Failed tasks section.",
            high_fail.join(", ")
        ));
    }
    let fully_silent: Vec<String> = roles
        .iter()
        .filter(|(_, s)| s.dispatches_received >= 3 && s.silent_old == s.dispatches_received)
        .map(|(r, s)| format!("`{r}` ({}/{})", s.silent_old, s.dispatches_received))
        .collect();
    if !fully_silent.is_empty() {
        observations.push(format!(
            "No response of any kind on every task: {}. Likely the worker terminal wasn't running.",
            fully_silent.join(", ")
        ));
    }
    if observations.is_empty() {
        observations.push("Nothing alarming this window. Either the system is humming or signals are too sparse to call.".into());
    }
    for o in &observations {
        out.push_str(&format!("- {o}\n"));
    }
    out.push('\n');

    out.push_str("## Want narrative insight? Paste this into Claude\n\n```\n");
    out.push_str("I'm sharing a Koolo Deck retrospective. Read carefully, then:\n");
    out.push_str("1. Identify the top 3 friction patterns the data hints at.\n");
    out.push_str("2. For each, propose a concrete change — code, config, or workflow.\n");
    out.push_str(
        "3. Surface any single dispatch / failed task that looks like the worst offender.\n",
    );
    out.push_str("4. Be honest if a signal is too noisy to draw a conclusion.\n\n");
    out.push_str("Retro follows:\n```\n");

    let retro_dir = home().join(".koolo-deck/retro");
    let _ = fs::create_dir_all(&retro_dir);
    let out_path = retro_dir.join(format!("{date}.md"));
    if let Err(e) = fs::write(&out_path, &out) {
        eprintln!("[retro] write {out_path:?} failed: {e}");
    }

    // Generate HTML wrapper + user-page shortcut so retro appears in MyPages.
    let html = format!(
        "<!DOCTYPE html><html><head><meta charset=\"utf-8\"><style>\
        body{{font:13px -apple-system,BlinkMacSystemFont,sans-serif;color:#e0e0e0;background:#1a1a2e;padding:16px;}}\
        h1{{font-size:16px;color:#fff;}}\
        h2{{font-size:14px;color:#8b9dc3;margin-top:16px;}}\
        table{{border-collapse:collapse;width:100%;margin:8px 0;}}\
        td,th{{border:1px solid #333;padding:4px 8px;}}\
        code{{background:#2a2a4a;padding:1px 4px;border-radius:3px;font-size:12px;}}\
        pre{{background:#2a2a4a;padding:12px;border-radius:6px;overflow-x:auto;}}\
        </style></head><body><pre style=\"white-space:pre-wrap;font:inherit;background:none;padding:0\">{}</pre></body></html>",
        html_escape(&out)
    );
    let html_path = retro_dir.join(format!("{date}.html"));
    let _ = fs::write(&html_path, &html);

    // User-page shortcut: ~/.config/crew-deck/user-pages/retro-<date>/
    let window_start_days = ((now - window_ms) / 1000) as i64 / 86400;
    let (_, wm, wd) = days_to_ymd(window_start_days);
    let (_, nm, nd) = days_to_ymd((now / 1000) as i64 / 86400);
    let page_name = format!("\u{1F4CA} Retro {:02}/{:.0}-{:02}/{:.0} ({}d)", wm, wd, nm, nd, days);
    let page_slug = format!("retro-{date}");
    let pages_dir = home().join(".config/crew-deck/user-pages").join(&page_slug);
    let _ = fs::create_dir_all(&pages_dir);
    let config = json!({
        "name": page_name,
        "icon": "\u{1F4CA}",
        "type": "html",
        "file": "report.html"
    });
    let _ = fs::write(
        pages_dir.join("config.json"),
        serde_json::to_string_pretty(&config).unwrap_or_default(),
    );
    let _ = fs::copy(&html_path, pages_dir.join("report.html"));

    // The sidebar list is only rebuilt on mount and on the Tauri
    // `user-pages-updated` event, which only user_pages_delete emits. Writing
    // the directory is invisible to a running app without this — the retro
    // page shows up on the next restart and looks like /retro did nothing.
    // Carries no payload; the renderer rescans through user_pages_list().
    store
        .broadcast_json(&json!({ "type": "user_pages_updated" }))
        .await;

    Ok(json!({ "report": out, "path": out_path.to_string_lossy() }))
}

fn html_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

fn days_to_date_key(days: i64) -> String {
    let (y, m, d) = days_to_ymd(days);
    format!("{y:04}-{m:02}-{d:02}")
}

fn days_to_ymd(days: i64) -> (i64, u32, u32) {
    // Civil-from-days algorithm (Howard Hinnant). days = days since 1970-01-01.
    let z = days + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = (z - era * 146097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (doy * 5 + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

fn format_ts(ms: u64) -> String {
    let secs = (ms / 1000) as i64;
    let days = secs / 86400;
    let (y, m, d) = days_to_ymd(days);
    let h = (secs % 86400) / 3600;
    let mi = (secs % 3600) / 60;
    format!("{y:04}-{m:02}-{d:02} {h:02}:{mi:02}")
}
