// Dispatch + terminal-ops handlers — replaces pty-server/handlers/dispatch.ts.
//
// write_to_terminal: raw PTY stdin write with bracketed-paste framing.
// handoff: structured task dispatch → PTY inject + dispatch_map record.
// report_done: worker completion → inbox push + dispatch_map mark.
// get_dispatches: read dispatch_map snapshots.
// emit_progress: push to caller's progress_log.
// get_progress: read target's progress_log.

use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

use crate::ws_hub::dispatch_persist::{persist_event, PersistEvent};
use crate::ws_hub::session::{DispatchEntry, SessionStore};

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

const PASTE_BEGIN: &str = "\x1b[200~";
const PASTE_END: &str = "\x1b[201~";

pub async fn handle(
    type_: &str,
    params: &Value,
    caller_session: &str,
    store: &SessionStore,
) -> Result<Value, String> {
    match type_ {
        "write_to_terminal" => handle_write_to_terminal(params, store).await,
        "handoff" => handle_handoff(params, caller_session, store).await,
        "report_done" => handle_report_done(params, caller_session, store).await,
        "get_dispatches" => handle_get_dispatches(params, store).await,
        "emit_progress" => handle_emit_progress(params, caller_session, store).await,
        "get_progress" => handle_get_progress(params, store).await,
        _ => Err(format!("dispatch: unknown type {type_}")),
    }
}

async fn handle_write_to_terminal(params: &Value, store: &SessionStore) -> Result<Value, String> {
    let role = params.get("role").and_then(|v| v.as_str()).unwrap_or("");
    let text = params.get("text").and_then(|v| v.as_str()).unwrap_or("");
    if role.is_empty() {
        return Err("role is required".into());
    }
    if text.is_empty() {
        return Err("text is required".into());
    }
    let rec = store
        .find_by_role(role)
        .await
        .ok_or_else(|| format!("no terminal with role '{role}'"))?;
    let paste = format!("{PASTE_BEGIN}{text}{PASTE_END}");
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64;
    *rec.last_input_at.lock().await = now;
    rec.pty.write(&paste).await.map_err(|e| e.to_string())?;
    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    let _ = rec.pty.write("\r").await;
    Ok(json!({ "ok": true, "role": role, "bytes": text.len() }))
}

async fn handle_handoff(
    params: &Value,
    caller_session: &str,
    store: &SessionStore,
) -> Result<Value, String> {
    let to_role = params
        .get("to")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    let summary = params
        .get("summary")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    if to_role.is_empty() {
        return Err("to (target role) is required".into());
    }
    if summary.is_empty() {
        return Err("summary is required".into());
    }
    let next_steps: Vec<String> = params
        .get("nextSteps")
        .and_then(|v| v.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default();
    let blockers = params
        .get("blockers")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    let context = params
        .get("context")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    let plan_id = params
        .get("planId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    let step_id = params
        .get("stepId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    let meta = params.get("meta").and_then(Value::as_object);

    // A live binding also counts: renderer persistence can lag behind
    // role assignment, and ad-hoc roles may never be persisted.
    if crate::ws_hub::role_config(to_role).is_none() && store.find_by_role(to_role).await.is_none()
    {
        return Err(format!("recipient role '{to_role}' is not configured"));
    }
    let from_role = store.wait_for_bound_role(caller_session).await?;
    if from_role == to_role {
        return Err("cannot handoff to yourself".into());
    }

    let target_rec = store.wait_for_live_role(to_role).await?;

    let mut lines: Vec<String> = Vec::new();
    lines.push(format!("📨 Handoff from {from_role} → {to_role}"));
    if let Some(meta) = meta {
        let mut meta_parts = Vec::new();
        if let Some(repo) = meta
            .get("repo")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            meta_parts.push(format!("repo={repo}"));
        }
        if let Some(branch) = meta
            .get("branch")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
        {
            meta_parts.push(format!("branch={branch}"));
        }
        if let Some(files) = meta.get("filesChanged").and_then(Value::as_array) {
            let values = files.iter().filter_map(Value::as_str).collect::<Vec<_>>();
            if !values.is_empty() {
                meta_parts.push(format!("files={}", values.join(",")));
            }
        }
        if let Some(decisions) = meta.get("decisions").and_then(Value::as_array) {
            let values = decisions
                .iter()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>();
            if !values.is_empty() {
                meta_parts.push(format!("decisions={}", values.join("; ")));
            }
        }
        if !meta_parts.is_empty() {
            lines.push(format!("📦 {}", meta_parts.join(" ")));
        }
    }
    lines.push(String::new());
    lines.push(format!("📍 Done: {summary}"));
    if !next_steps.is_empty() {
        lines.push(String::new());
        lines.push("➡️ Next:".into());
        for s in &next_steps {
            lines.push(format!("- {s}"));
        }
    }
    if !blockers.is_empty() {
        lines.push(String::new());
        lines.push(format!("⚠️ Blockers: {blockers}"));
    }
    if !context.is_empty() {
        lines.push(String::new());
        lines.push(format!("🧭 Context: {context}"));
    }
    if !plan_id.is_empty() && !step_id.is_empty() {
        lines.push(String::new());
        lines.push(format!("📋 Plan: {plan_id} step {step_id}. When you need formal sub-work from other roles, call append_plan_step({{planId:\"{plan_id}\", assignee, summary, context?, nextSteps?}}) — it appends the step AND dispatches the handoff in one call (default dispatch:true). Bare handoff to other roles leaves the plan tree incomplete. Informal mentions (send_message, quick FYI) are exempt."));
    }
    lines.push(String::new());
    lines.push("When done, call report_done() to signal completion.".into());
    let text = lines
        .join(" ")
        .replace('\u{0}', "")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");

    let payload_text = lines
        .iter()
        .skip(1)
        .cloned()
        .collect::<Vec<_>>()
        .join(" ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let dedup_key = format!(
        "handoff|{from_role}|{to_role}|{}|{}",
        target_rec.session_id,
        stable_hash(&payload_text)
    );
    if store.msg_state.check_dedup(&dedup_key).await {
        let echoed_task_id = latest_dispatch_task(&from_role, to_role, store).await;
        if echoed_task_id.is_null() {
            return Err(format!(
                "handoff to '{to_role}' session '{}' is still pending",
                target_rec.session_id
            ));
        }
        return Ok(
            json!({ "ok": true, "deduplicated": true, "to": to_role, "from": from_role, "taskId": echoed_task_id, "bytes": text.len() }),
        );
    }

    let session_id = target_rec.session_id.clone();
    eprintln!("[handoff] writing role={to_role} session={session_id}");
    if let Err(error) = idle_gated_write(store, &target_rec, to_role, &text).await {
        // Failed delivery must not poison the dedup window.
        store.msg_state.recent_sends.lock().await.remove(&dedup_key);
        eprintln!("[handoff] delivery failed role={to_role} session={session_id}: {error}");
        return Err(format!(
            "handoff to '{to_role}' session '{session_id}' failed: {error}"
        ));
    }
    eprintln!("[handoff] wrote role={to_role} session={session_id}");
    // No speculative resend based on unrelated/no output: the original
    // write may have succeeded. Browser mode additionally verifies receipt.

    let task_id = format!("handoff-{}-{:04}", now_ms(), rand_suffix());
    // By characters: a byte cut inside a CJK character panics, and the panic
    // took the caller's whole MCP channel down with it.
    let task_preview = match text.char_indices().nth(80) {
        Some((end, _)) => &text[..end],
        None => &text,
    };
    *target_rec.last_task.lock().await = task_preview.to_string();
    *target_rec.current_task_id.lock().await = task_id.clone();
    *target_rec.dispatch_status.lock().await = "dispatched".into();
    *target_rec.task_attempt.lock().await += 1;
    let attempt = *target_rec.task_attempt.lock().await;

    store.dispatch_map.lock().await.insert(
        task_id.clone(),
        DispatchEntry {
            dispatcher_role: from_role.clone(),
            worker_role: to_role.to_string(),
            task_id: task_id.clone(),
            attempt,
            dispatched_at: now_ms(),
            task_summary: task_preview.to_string(),
            replied: false,
            injected: false,
            stop_notified: false,
        },
    );

    persist_event(&PersistEvent::Dispatched {
        dispatcher_role: from_role.clone(),
        worker_role: to_role.to_string(),
        task_id: task_id.clone(),
        attempt,
        dispatched_at: now_ms(),
        task_summary: task_preview.to_string(),
    });

    if !plan_id.is_empty() && !step_id.is_empty() {
        update_plan_step(
            store,
            plan_id,
            step_id,
            json!({ "status": "dispatched", "taskId": task_id, "dispatchSummary": summary }),
        )
        .await;
    }

    let handoff_msg = json!({
        "id": store.msg_state.next_id().await,
        "from": from_role,
        "to": to_role,
        "content": summary,
        "rawContent": text,
        "priority": "normal",
        "timestamp": now_ms(),
        "delivered": 1,
        "kind": "handoff",
        "taskId": task_id,
    });
    let history_warning = super::messaging::publish_message(store, &handoff_msg).await?;

    crate::ws_hub::emit_to_renderers(
        store,
        "agent_update",
        json!({
            "role": to_role,
            "incomingFrom": from_role,
            "dispatched": summary,
            "dispatchedFrom": from_role,
        }),
    )
    .await;

    Ok(super::messaging::with_history_warning(
        json!({ "ok": true, "to": to_role, "from": from_role, "taskId": task_id, "bytes": text.len(), "retried": false, "targetSessionId": session_id }),
        history_warning,
    ))
}

async fn handle_report_done(
    params: &Value,
    caller_session: &str,
    store: &SessionStore,
) -> Result<Value, String> {
    let role = params.get("role").and_then(|v| v.as_str()).unwrap_or("");
    let mut summary = params
        .get("summary")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let mut status = params
        .get("status")
        .and_then(|v| v.as_str())
        .unwrap_or("done")
        .to_string();
    let mut error = params
        .get("error")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let task_id = params.get("taskId").and_then(|v| v.as_str()).unwrap_or("");
    let artifacts: Vec<String> = params
        .get("artifacts")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(ToOwned::to_owned)
                .collect()
        })
        .unwrap_or_default();

    if role.is_empty() {
        return Err("role is required".into());
    }
    let caller_role = store.wait_for_bound_role(caller_session).await?;
    if caller_role != role {
        return Err(format!(
            "role mismatch: caller is '{caller_role}' but report_done says '{role}'"
        ));
    }

    let resolved_task_id = {
        if !task_id.is_empty() {
            task_id.to_string()
        } else {
            let rec = store.find(caller_session).await;
            match rec {
                Some(r) => r.current_task_id.lock().await.clone(),
                None => String::new(),
            }
        }
    };

    // Resolve and validate before dedup, verification, dispatch mutations or inbox writes.
    // Preserve the existing unsolicited-report behavior only when no task ID exists.
    let dispatcher = if resolved_task_id.is_empty() {
        "crew".to_string()
    } else {
        let entries = store.dispatch_map.lock().await;
        let entry = entries
            .get(&resolved_task_id)
            .ok_or_else(|| format!("unknown taskId '{resolved_task_id}'"))?;
        if entry.worker_role != role {
            return Err(format!(
                "taskId '{resolved_task_id}' is not assigned to role '{role}'"
            ));
        }
        entry.dispatcher_role.clone()
    };
    let test_target = if std::env::var_os("CREW_DECK_BROWSER_TEST").is_some() {
        Some(
            store
                .find_by_role(&dispatcher)
                .await
                .ok_or("report dispatcher has no live terminal")?,
        )
    } else {
        None
    };

    let attempt = match params.get("attempt").and_then(Value::as_u64) {
        Some(value) => value as u32,
        None => match store.find(caller_session).await {
            Some(rec) => *rec.task_attempt.lock().await,
            None => 0,
        },
    };
    if !resolved_task_id.is_empty() && attempt > 0 {
        let completion_key = format!("{}:{attempt}:report", resolved_task_id);
        if store.msg_state.check_dedup(&completion_key).await {
            return Ok(
                json!({ "ok": true, "role": role, "queued": false, "idempotentNoop": true, "taskId": resolved_task_id }),
            );
        }
    }

    // The report's card: a one-page summary for the user, kept on the role.
    // Saved after the dedup above so a repeated report leaves one card.
    if let Some(markdown) = params.get("card").and_then(Value::as_str).filter(|m| !m.trim().is_empty()) {
        let title = if summary.is_empty() { "report" } else { summary.as_str() };
        match crate::cards::save(role, title, "report_done", markdown) {
            Ok(card) => {
                store
                    .broadcast_json(&json!({ "type": "card_new", "card": card }))
                    .await;
            }
            Err(e) => log::warn!("[cards] report_done card for {role} not saved: {e}"),
        }
    }

    if status == "done" {
        if let Some((plan_id, step_id, verify)) =
            find_verify_command(store, &resolved_task_id).await
        {
            if !verify.is_empty() {
                let mut command = tokio::process::Command::new("sh");
                command.arg("-c").arg(&verify).kill_on_drop(true);
                match tokio::time::timeout(Duration::from_secs(60), command.output()).await {
                    Ok(Ok(output)) if output.status.success() => {
                        summary = if summary.is_empty() {
                            "verify ✓".to_string()
                        } else {
                            format!("{summary} [verify ✓]")
                        };
                        update_plan_step(
                            store,
                            &plan_id,
                            &step_id,
                            json!({ "verifyStatus": "pass" }),
                        )
                        .await;
                    }
                    Ok(Ok(output)) => {
                        let tail =
                            String::from_utf8_lossy(&[output.stdout, output.stderr].concat())
                                .lines()
                                .rev()
                                .take(25)
                                .collect::<Vec<_>>()
                                .into_iter()
                                .rev()
                                .collect::<Vec<_>>()
                                .join("\n");
                        status = "failed".to_string();
                        error = format!(
                            "verify failed (exit {:?}): {verify}\n{tail}",
                            output.status.code()
                        );
                        summary = if summary.is_empty() {
                            "verify FAILED".to_string()
                        } else {
                            format!("{summary} [verify FAILED]")
                        };
                        update_plan_step(
                            store,
                            &plan_id,
                            &step_id,
                            json!({ "verifyStatus": "fail", "verifyOutput": tail }),
                        )
                        .await;
                    }
                    Ok(Err(err)) => {
                        status = "failed".to_string();
                        error = format!("verify threw: {err}");
                        summary = if summary.is_empty() {
                            "verify ERROR".to_string()
                        } else {
                            format!("{summary} [verify ERROR]")
                        };
                        update_plan_step(
                            store,
                            &plan_id,
                            &step_id,
                            json!({ "verifyStatus": "error", "verifyOutput": error }),
                        )
                        .await;
                    }
                    Err(_) => {
                        status = "failed".to_string();
                        error = format!("verify timeout (>60s): {verify}");
                        summary = if summary.is_empty() {
                            "verify TIMEOUT".to_string()
                        } else {
                            format!("{summary} [verify TIMEOUT]")
                        };
                        update_plan_step(
                            store,
                            &plan_id,
                            &step_id,
                            json!({ "verifyStatus": "timeout" }),
                        )
                        .await;
                    }
                }
            }
        }
    }

    // The browser test uses a real PTY. Do not enqueue a failed delivery.
    if let Some(target) = test_target {
        target
            .pty
            .write_test_message(&format!("[report from {role}] {summary}"))
            .await
            .map_err(|e| e.to_string())?;
    }

    if !resolved_task_id.is_empty() {
        let mut dmap = store.dispatch_map.lock().await;
        if let Some(entry) = dmap.get_mut(&resolved_task_id) {
            entry.injected = true;
            entry.replied = true;
        }
        persist_event(&PersistEvent::Reported {
            task_id: resolved_task_id.clone(),
            role: role.to_string(),
            timestamp: now_ms(),
            status: Some(status.clone()),
            error: if error.is_empty() { None } else { Some(error.clone()) },
        });
    }

    if let Some(rec) = store.find(caller_session).await {
        *rec.dispatch_status.lock().await = if status == "failed" {
            "failed".into()
        } else {
            "done".into()
        };
    }

    let event = json!({
        "id": store.msg_state.next_id().await,
        "type": "report",
        "role": role,
        "timestamp": now_ms(),
        "status": if status == "failed" { "failed" } else { "done" },
        "summary": if summary.is_empty() { "(no summary provided)" } else { &summary },
        "artifacts": if artifacts.is_empty() { Value::Null } else { json!(artifacts) },
        "error": if error.is_empty() { Value::Null } else { json!(error) },
        "taskId": if resolved_task_id.is_empty() { Value::Null } else { json!(resolved_task_id) },
    });
    store.msg_state.inbox.lock().await.push(event.clone());
    let report_msg = json!({
        "id": store.msg_state.next_id().await,
        "from": role,
        "to": dispatcher,
        "content": if summary.is_empty() { "(no summary)" } else { &summary },
        "rawContent": if error.is_empty() { summary.clone() } else { format!("{summary}\n\n{error}") },
        "priority": "normal",
        "timestamp": now_ms(),
        "delivered": 1,
        "kind": "report",
        "taskId": if resolved_task_id.is_empty() { Value::Null } else { json!(resolved_task_id) },
        "status": if status == "failed" { "failed" } else { "done" },
    });
    let history_warning = super::messaging::publish_message(store, &report_msg).await?;
    store.broadcast_json(&json!({
        "type": "task_completion",
        "taskId": if resolved_task_id.is_empty() { Value::Null } else { json!(resolved_task_id) },
        "worker": role,
        "status": if status == "failed" { "failed" } else { "done" },
        "summary": if summary.is_empty() { Value::Null } else { json!(summary) },
        "error": if error.is_empty() { Value::Null } else { json!(error) },
        "artifacts": if artifacts.is_empty() { Value::Null } else { json!(artifacts) },
        "timestamp": now_ms(),
    })).await;

    if !resolved_task_id.is_empty() {
        update_plan_by_task(
            store,
            &resolved_task_id,
            json!({
                "status": if status == "failed" { "failed" } else { "done" },
                "replySummary": if summary.is_empty() { Value::Null } else { json!(summary) },
                "error": if error.is_empty() { Value::Null } else { json!(error) },
            }),
        )
        .await;
    }

    Ok(super::messaging::with_history_warning(
        json!({ "ok": true, "role": role, "queued": true, "taskId": if resolved_task_id.is_empty() { Value::Null } else { json!(resolved_task_id) }, "status": status, "attempt": attempt }),
        history_warning,
    ))
}

async fn handle_get_dispatches(params: &Value, store: &SessionStore) -> Result<Value, String> {
    let include_completed = params
        .get("includeCompleted")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let entries = store.dispatch_map.lock().await.clone();
    let mut snapshots: Vec<Value> = Vec::new();
    for (key, entry) in entries {
        let worker_rec = store.find_by_role(&entry.worker_role).await;
        let worker_status = match &worker_rec {
            Some(rec) => rec.dispatch_status.lock().await.clone(),
            None => "idle".to_string(),
        };
        let completed = matches!(worker_status.as_str(), "done" | "failed")
            && (entry.replied || entry.injected);
        if !include_completed && completed {
            continue;
        }
        let now = now_ms();
        let (worker_idle_seconds, worker_alive, last_progress, last_progress_at) = match worker_rec
        {
            Some(rec) => {
                let last_activity = *rec.last_activity_at.lock().await;
                let log = rec.progress_log.lock().await.clone();
                (
                    if last_activity > 0 {
                        (now.saturating_sub(last_activity) / 1000) as i64
                    } else {
                        -1
                    },
                    // Liveness check must never BLOCK on the sink: a broadcast
                    // holding this lock across a slow send (a backpressured local
                    // client that stopped draining) would otherwise stall
                    // get_dispatches for every caller. try_lock → if it's locked,
                    // it's busy sending, i.e. alive.
                    rec.ws_sink.try_lock().map(|g| g.is_some()).unwrap_or(true),
                    log.last().cloned(),
                    *rec.last_progress_at.lock().await,
                )
            }
            None => (-1, false, None, 0),
        };
        snapshots.push(json!({
            "key": key,
            "taskId": if entry.task_id.is_empty() { Value::Null } else { json!(entry.task_id) },
            "taskSummary": entry.task_summary,
            "dispatcher": entry.dispatcher_role,
            "worker": entry.worker_role,
            "dispatchedAt": entry.dispatched_at,
            "attempt": entry.attempt,
            "workerStatus": worker_status,
            "workerIdleSeconds": worker_idle_seconds,
            "workerAlive": worker_alive,
            "replied": entry.replied,
            "injected": entry.injected,
            "lastProgress": last_progress,
            "lastProgressAt": last_progress_at,
        }));
    }
    Ok(json!({ "count": snapshots.len(), "dispatches": snapshots }))
}

async fn handle_emit_progress(
    params: &Value,
    caller_session: &str,
    store: &SessionStore,
) -> Result<Value, String> {
    let status = params
        .get("status")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    if status.is_empty() {
        return Err("status string is required".into());
    }
    let rec = store
        .find(caller_session)
        .await
        .ok_or("caller terminal not found")?;
    let log_length = {
        let mut log = rec.progress_log.lock().await;
        log.push(status.to_string());
        if log.len() > 10 {
            log.remove(0);
        }
        log.len()
    };
    *rec.last_progress_at.lock().await = now_ms();
    let task_id = rec.current_task_id.lock().await.clone();
    if !task_id.is_empty() {
        persist_event(&PersistEvent::Progress {
            task_id: task_id.clone(),
            progress: status.to_string(),
            timestamp: now_ms(),
        });
        update_plan_by_task(store, &task_id, json!({ "status": "running" })).await;
    }
    let role = rec.role.lock().await.clone();
    Ok(json!({ "ok": true, "role": role, "status": status, "logLength": log_length }))
}

async fn handle_get_progress(params: &Value, store: &SessionStore) -> Result<Value, String> {
    let role = params.get("role").and_then(|v| v.as_str()).unwrap_or("");
    if role.is_empty() {
        return Err("role is required".into());
    }
    let rec = store
        .find_by_role(role)
        .await
        .ok_or_else(|| format!("no terminal with role '{role}'"))?;
    let log = rec.progress_log.lock().await.clone();
    let last = *rec.last_progress_at.lock().await;
    Ok(json!({ "role": role, "progressLog": log, "lastProgressAt": last }))
}

async fn idle_gated_write(
    store: &SessionStore,
    rec: &std::sync::Arc<crate::ws_hub::session::TerminalRecord>,
    role: &str,
    text: &str,
) -> Result<(), String> {
    let start = now_ms();
    loop {
        let now = now_ms();
        let last_activity = *rec.last_activity_at.lock().await;
        let last_input = *rec.last_input_at.lock().await;
        if now.saturating_sub(last_activity) >= 2000 && now.saturating_sub(last_input) >= 2000 {
            break;
        }
        if now.saturating_sub(start) >= 30_000 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    *rec.last_input_at.lock().await = now_ms();
    // Recheck after the idle gate, not only when the target is resolved.
    // Keep role/index/live stable across the actual write (the test receipt
    // is read directly from the PTY reader, not the hub pump).
    let actual_role = rec.role.lock().await;
    let index = store.by_role.lock().await;
    let live = store.live.lock().await;
    if actual_role.as_str() != role
        || index.get(role).map(String::as_str) != Some(rec.session_id.as_str())
        || !live
            .get(&rec.session_id)
            .is_some_and(|current| std::sync::Arc::ptr_eq(current, rec))
    {
        return Err("recipient binding changed before PTY write".into());
    }
    if std::env::var_os("CREW_DECK_BROWSER_TEST").is_some() {
        return rec
            .pty
            .write_test_message(text)
            .await
            .map_err(|e| e.to_string());
    }
    let paste = format!("{PASTE_BEGIN}{text}{PASTE_END}");
    rec.pty.write(&paste).await.map_err(|e| e.to_string())?;
    tokio::time::sleep(Duration::from_millis(150)).await;
    rec.pty.write("\r").await.map_err(|e| e.to_string())?;
    Ok(())
}

fn stable_hash(input: &str) -> String {
    let mut hash: u64 = 0xcbf29ce484222325;
    for &b in input.as_bytes() {
        hash ^= b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("{hash:016x}")
}

async fn latest_dispatch_task(from_role: &str, to_role: &str, store: &SessionStore) -> Value {
    let dmap = store.dispatch_map.lock().await;
    let mut latest_at = 0;
    let mut task_id = Value::Null;
    for entry in dmap.values() {
        if entry.dispatcher_role == from_role
            && entry.worker_role == to_role
            && entry.dispatched_at > latest_at
        {
            latest_at = entry.dispatched_at;
            task_id = json!(entry.task_id);
        }
    }
    task_id
}

async fn update_plan_step(store: &SessionStore, plan_id: &str, step_id: &str, patch: Value) {
    let mut plans = store.plans.lock().await;
    let Some(plan) = plans.get_mut(plan_id) else {
        return;
    };
    let Some(steps) = plan.get_mut("steps").and_then(Value::as_array_mut) else {
        return;
    };
    let Some(step) = steps
        .iter_mut()
        .find(|step| step.get("id").and_then(Value::as_str) == Some(step_id))
    else {
        return;
    };
    if let Some(obj) = patch.as_object() {
        for (key, value) in obj {
            if !value.is_null() {
                step[key] = value.clone();
            }
        }
    }
    rollup_plan(plan);
    let plan_clone = plan.clone();
    drop(plans);
    crate::ws_hub::emit_to_renderers(store, "plan_update", json!({ "plan": plan_clone })).await;
}

async fn update_plan_by_task(store: &SessionStore, task_id: &str, patch: Value) {
    if task_id.is_empty() {
        return;
    }
    let target = {
        let plans = store.plans.lock().await;
        plans.iter().find_map(|(plan_id, plan)| {
            plan.get("steps")
                .and_then(Value::as_array)
                .and_then(|steps| {
                    steps.iter().find_map(|step| {
                        let matches = step.get("taskId").and_then(Value::as_str) == Some(task_id);
                        if matches {
                            step.get("id")
                                .and_then(Value::as_str)
                                .map(|step_id| (plan_id.clone(), step_id.to_string()))
                        } else {
                            None
                        }
                    })
                })
        })
    };
    if let Some((plan_id, step_id)) = target {
        update_plan_step(store, &plan_id, &step_id, patch).await;
    }
}

async fn find_verify_command(
    store: &SessionStore,
    task_id: &str,
) -> Option<(String, String, String)> {
    if task_id.is_empty() {
        return None;
    }
    let plans = store.plans.lock().await;
    plans.iter().find_map(|(plan_id, plan)| {
        plan.get("steps")
            .and_then(Value::as_array)
            .and_then(|steps| {
                steps.iter().find_map(|step| {
                    let matches = step.get("taskId").and_then(Value::as_str) == Some(task_id);
                    if matches {
                        Some((
                            plan_id.clone(),
                            step.get("id")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string(),
                            step.get("verify")
                                .and_then(Value::as_str)
                                .unwrap_or("")
                                .to_string(),
                        ))
                    } else {
                        None
                    }
                })
            })
    })
}

fn rollup_plan(plan: &mut Value) {
    if plan.get("status").and_then(Value::as_str) == Some("deleted") {
        return;
    }
    let Some(steps) = plan.get("steps").and_then(Value::as_array) else {
        return;
    };
    let any_active = steps
        .iter()
        .any(|step| step.get("status").and_then(Value::as_str) != Some("pending"));
    let all_terminal = steps.iter().all(|step| {
        matches!(
            step.get("status").and_then(Value::as_str),
            Some("done") | Some("failed") | Some("skipped")
        )
    });
    let any_failed = steps
        .iter()
        .any(|step| step.get("status").and_then(Value::as_str) == Some("failed"));
    if plan.get("status").and_then(Value::as_str) == Some("approved") && any_active {
        plan["status"] = json!("executing");
    }
    if plan.get("status").and_then(Value::as_str) == Some("executing") && all_terminal {
        plan["status"] = json!(if any_failed { "failed" } else { "completed" });
        plan["completedAt"] = json!(now_ms());
    }
}

fn rand_suffix() -> u32 {
    use std::collections::hash_map::DefaultHasher;
    use std::hash::{Hash, Hasher};
    let mut h = DefaultHasher::new();
    now_ms().hash(&mut h);
    (h.finish() as u32) % 0x10000
}
