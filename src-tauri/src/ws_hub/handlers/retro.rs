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

pub async fn handle_retro_generate(params: &Value, _store: &SessionStore) -> Result<Value, String> {
    let days = params
        .get("days")
        .and_then(|v| v.as_u64())
        .unwrap_or(DEFAULT_DAYS)
        .max(1);
    let now = now_ms();
    let window_ms = days * 86_400_000;
    let cutoff = now.saturating_sub(window_ms);

    // ---- dispatches ----
    let dispatch_path = home().join(".crew-deck/dispatches.jsonl");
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
    let plans_dir = home().join(".crew-deck/plans");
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
    let msgs_dir = home().join(".crew-deck/messages");
    let mut total_msgs = 0u64;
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
    // Compute cutoff date key for filtering.
    let cutoff_days = (cutoff / 1000) as i64 / 86400;
    let cutoff_key = days_to_date_key(cutoff_days);
    for name in &msg_files {
        if name[..10] < cutoff_key[..] {
            continue;
        }
        let path = msgs_dir.join(name);
        for msg in read_jsonl(&path) {
            let ts = msg.get("timestamp").and_then(|v| v.as_u64()).unwrap_or(0);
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
    let legacy = home().join(".crew-deck/messages.jsonl");
    if legacy.is_file() {
        for msg in read_jsonl(&legacy) {
            let ts = msg.get("timestamp").and_then(|v| v.as_u64()).unwrap_or(0);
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
    out.push_str(&format!("# Crew Deck retro — {date}\n\n"));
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
    out.push_str("I'm sharing a Crew Deck retrospective. Read carefully, then:\n");
    out.push_str("1. Identify the top 3 friction patterns the data hints at.\n");
    out.push_str("2. For each, propose a concrete change — code, config, or workflow.\n");
    out.push_str(
        "3. Surface any single dispatch / failed task that looks like the worst offender.\n",
    );
    out.push_str("4. Be honest if a signal is too noisy to draw a conclusion.\n\n");
    out.push_str("Retro follows:\n```\n");

    let retro_dir = home().join(".crew-deck/retro");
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
