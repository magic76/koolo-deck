//! Persistent task bulletin built from the Hub's append-only dispatch event log.
//! It deliberately renders recorded events as-is; no model summarizes or infers status.

use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder};

const RETENTION_MS: u64 = 90 * 24 * 60 * 60 * 1000;
const MAX_TASKS: usize = 500;
const MAX_UPDATES_PER_TASK: usize = 100;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BulletinUpdate {
    pub timestamp: u64,
    pub kind: String,
    pub text: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BulletinTask {
    pub task_id: String,
    pub dispatcher: String,
    pub worker: String,
    pub task_summary: String,
    pub dispatched_at: u64,
    pub attempt: u32,
    pub status: String,
    pub updated_at: u64,
    pub report_summary: Option<String>,
    pub error: Option<String>,
    pub artifacts: Vec<String>,
    pub updates: Vec<BulletinUpdate>,
}

fn string_field<'a>(value: &'a Value, snake: &str, camel: &str) -> Option<&'a str> {
    value
        .get(snake)
        .or_else(|| value.get(camel))
        .and_then(Value::as_str)
}

fn number_field(value: &Value, snake: &str, camel: &str) -> u64 {
    value
        .get(snake)
        .or_else(|| value.get(camel))
        .and_then(Value::as_u64)
        .unwrap_or_default()
}

fn append_update(task: &mut BulletinTask, timestamp: u64, kind: &str, text: String) {
    task.updates.push(BulletinUpdate {
        timestamp,
        kind: kind.to_string(),
        text,
    });
    if task.updates.len() > MAX_UPDATES_PER_TASK {
        let excess = task.updates.len() - MAX_UPDATES_PER_TASK;
        task.updates.drain(..excess);
    }
}

fn project_events(events: impl IntoIterator<Item = Value>, now: u64) -> Vec<BulletinTask> {
    let mut tasks: HashMap<String, BulletinTask> = HashMap::new();

    for event in events {
        let Some(event_type) = event.get("type").and_then(Value::as_str) else {
            continue;
        };
        let event_type = event_type.to_ascii_lowercase();
        let task_id = string_field(&event, "task_id", "taskId")
            .unwrap_or_default()
            .to_string();
        if task_id.is_empty() {
            continue;
        }
        let timestamp = if event_type == "dispatched" {
            number_field(&event, "dispatched_at", "dispatchedAt")
        } else {
            number_field(&event, "timestamp", "timestamp")
        };
        if timestamp > 0 && now.saturating_sub(timestamp) > RETENTION_MS {
            continue;
        }

        match event_type.as_str() {
            "dispatched" => {
                let dispatcher = string_field(&event, "dispatcher_role", "dispatcher")
                    .unwrap_or_default()
                    .to_string();
                let worker = string_field(&event, "worker_role", "worker")
                    .unwrap_or_default()
                    .to_string();
                let task_summary = string_field(&event, "task_summary", "taskSummary")
                    .unwrap_or_default()
                    .to_string();
                let attempt = number_field(&event, "attempt", "attempt").min(u32::MAX as u64) as u32;
                let task = tasks.entry(task_id.clone()).or_insert_with(|| BulletinTask {
                    task_id: task_id.clone(),
                    dispatcher: String::new(),
                    worker: String::new(),
                    task_summary: String::new(),
                    dispatched_at: timestamp,
                    attempt,
                    status: "dispatched".into(),
                    updated_at: timestamp,
                    report_summary: None,
                    error: None,
                    artifacts: Vec::new(),
                    updates: Vec::new(),
                });
                task.dispatcher = dispatcher;
                task.worker = worker;
                task.task_summary = task_summary.clone();
                task.dispatched_at = timestamp;
                task.attempt = attempt;
                task.status = "dispatched".into();
                task.updated_at = task.updated_at.max(timestamp);
                task.report_summary = None;
                task.error = None;
                task.artifacts.clear();
                append_update(task, timestamp, "dispatched", task_summary);
            }
            "progress" => {
                let progress = string_field(&event, "progress", "progress")
                    .unwrap_or_default()
                    .to_string();
                if let Some(task) = tasks.get_mut(&task_id) {
                    if task.status != "done" && task.status != "failed" {
                        task.status = "running".into();
                    }
                    task.updated_at = task.updated_at.max(timestamp);
                    append_update(task, timestamp, "progress", progress);
                }
            }
            "reported" => {
                if let Some(task) = tasks.get_mut(&task_id) {
                    let status = string_field(&event, "status", "status")
                        .unwrap_or("done")
                        .to_ascii_lowercase();
                    task.status = if status == "failed" { "failed" } else { "done" }.into();
                    task.updated_at = task.updated_at.max(timestamp);
                    if let Some(worker) = string_field(&event, "role", "role") {
                        task.worker = worker.to_string();
                    }
                    task.report_summary = string_field(&event, "summary", "summary")
                        .filter(|summary| !summary.trim().is_empty())
                        .map(ToOwned::to_owned);
                    task.error = string_field(&event, "error", "error")
                        .filter(|error| !error.trim().is_empty())
                        .map(ToOwned::to_owned);
                    task.artifacts = event
                        .get("artifacts")
                        .and_then(Value::as_array)
                        .map(|items| {
                            items
                                .iter()
                                .filter_map(Value::as_str)
                                .map(ToOwned::to_owned)
                                .collect()
                        })
                        .unwrap_or_default();
                    let text = task
                        .report_summary
                        .clone()
                        .or_else(|| task.error.clone())
                        .unwrap_or_else(|| task.status.clone());
                    append_update(task, timestamp, "reported", text);
                }
            }
            _ => {}
        }
    }

    let mut out: Vec<BulletinTask> = tasks.into_values().collect();
    out.sort_by(|a, b| b.updated_at.cmp(&a.updated_at).then_with(|| b.task_id.cmp(&a.task_id)));
    out.truncate(MAX_TASKS);
    out
}

fn read_jsonl(path: &Path, events: &mut Vec<Value>) {
    let Ok(contents) = std::fs::read_to_string(path) else {
        return;
    };
    events.extend(
        contents
            .lines()
            .filter_map(|line| serde_json::from_str::<Value>(line).ok()),
    );
}

fn read_snapshot() -> Vec<BulletinTask> {
    let Some(home) = dirs::home_dir() else {
        return Vec::new();
    };
    let path = home.join(".koolo-deck").join("dispatches.jsonl");
    let mut events = Vec::new();
    // The Hub keeps one rotated segment. Read it first so the current segment
    // applies later updates to the same task.
    read_jsonl(&path.with_extension("jsonl.old"), &mut events);
    read_jsonl(&path, &mut events);
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;
    project_events(events, now)
}

#[tauri::command]
pub fn bulletin_snapshot() -> Vec<BulletinTask> {
    read_snapshot()
}

#[tauri::command]
pub async fn open_bulletin_window(app: AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("bulletin") {
        window.show().map_err(|error| error.to_string())?;
        window.set_focus().map_err(|error| error.to_string())?;
        return Ok(());
    }

    WebviewWindowBuilder::new(
        &app,
        "bulletin",
        WebviewUrl::App("bulletin.html".into()),
    )
    .title("Koolo Deck — 工作公告欄")
    .inner_size(940.0, 760.0)
    .min_inner_size(520.0, 420.0)
    .resizable(true)
    .focused(true)
    .build()
    .map(|_| ())
    .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn keeps_task_text_and_reports_as_separate_infra_events() {
        let tasks = project_events(
            vec![
                json!({
                    "type": "Dispatched",
                    "dispatcher_role": "lead",
                    "worker_role": "worker",
                    "task_id": "task-1",
                    "attempt": 1,
                    "dispatched_at": 1000,
                    "task_summary": "Implement the bulletin"
                }),
                json!({
                    "type": "Progress",
                    "task_id": "task-1",
                    "progress": "UI is in place",
                    "timestamp": 2000
                }),
                json!({
                    "type": "Reported",
                    "task_id": "task-1",
                    "role": "worker",
                    "timestamp": 3000,
                    "status": "done",
                    "summary": "Opened PR #42",
                    "artifacts": ["https://github.com/example/repo/pull/42"]
                }),
            ],
            4000,
        );

        assert_eq!(tasks.len(), 1);
        assert_eq!(tasks[0].task_summary, "Implement the bulletin");
        assert_eq!(tasks[0].status, "done");
        assert_eq!(tasks[0].report_summary.as_deref(), Some("Opened PR #42"));
        assert_eq!(tasks[0].artifacts.len(), 1);
        assert_eq!(tasks[0].updates.len(), 3);
    }

    #[test]
    fn a_completion_event_cannot_replace_another_task() {
        let tasks = project_events(
            vec![
                json!({
                    "type": "Dispatched",
                    "dispatcher_role": "lead",
                    "worker_role": "worker-a",
                    "task_id": "task-a",
                    "attempt": 1,
                    "dispatched_at": 1000,
                    "task_summary": "First task"
                }),
                json!({
                    "type": "Dispatched",
                    "dispatcher_role": "lead",
                    "worker_role": "worker-b",
                    "task_id": "task-b",
                    "attempt": 1,
                    "dispatched_at": 1100,
                    "task_summary": "Second task"
                }),
                json!({
                    "type": "Reported",
                    "task_id": "task-a",
                    "role": "worker-a",
                    "timestamp": 1200,
                    "status": "failed",
                    "error": "blocked"
                }),
            ],
            2000,
        );

        assert_eq!(tasks.len(), 2);
        let first = tasks.iter().find(|task| task.task_id == "task-a").unwrap();
        let second = tasks.iter().find(|task| task.task_id == "task-b").unwrap();
        assert_eq!(first.status, "failed");
        assert_eq!(first.task_summary, "First task");
        assert_eq!(second.status, "dispatched");
        assert_eq!(second.task_summary, "Second task");
    }
}
