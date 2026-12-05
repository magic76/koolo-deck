// Plans handlers — replaces pty-server/handlers/plans.ts + plans.ts.
//
// Plan lifecycle: create → approve → executing (steps dispatch) → completed/failed
// File persistence: ~/.koolo-deck/plans/<planId>.json
// In-memory cache: store.plans (HashMap<String, Value>)
// Broadcast: { "type": "plan_update", "plan": <Plan> } to all WS clients

use std::collections::HashSet;
use std::fs;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

use crate::ws_hub::session::SessionStore;

fn home() -> PathBuf {
    dirs::home_dir().unwrap_or_else(|| PathBuf::from("/tmp"))
}

fn plans_dir() -> PathBuf {
    home().join(".koolo-deck/plans")
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn gen_plan_id() -> String {
    let now = now_ms();
    let rand = (now as u32).wrapping_mul(2654435761);
    format!("plan-{:08x}-{:02x}", rand, (now % 1296) as u32)
}

fn write_plan_to_disk(plan_id: &str, plan: &Value) {
    let dir = plans_dir();
    let _ = fs::create_dir_all(&dir);
    let path = dir.join(format!("{plan_id}.json"));
    if let Ok(json_str) = serde_json::to_string_pretty(plan) {
        let _ = fs::write(path, json_str);
    }
}

pub async fn persist_plans(store: &SessionStore) {
    let dir = plans_dir();
    if let Err(error) = fs::create_dir_all(&dir) {
        eprintln!("[plans] persist: mkdir {} failed: {error}", dir.display());
        return;
    }

    let plans: Vec<(String, Value)> = {
        let plans = store.plans.lock().await;
        plans
            .iter()
            .filter(|(_, plan)| plan.get("status").and_then(|s| s.as_str()) != Some("deleted"))
            .map(|(plan_id, plan)| (plan_id.clone(), plan.clone()))
            .collect()
    };
    let active_ids: HashSet<&str> = plans.iter().map(|(plan_id, _)| plan_id.as_str()).collect();

    match fs::read_dir(&dir) {
        Ok(entries) => {
            for entry in entries.flatten() {
                let path = entry.path();
                if path.extension().and_then(|ext| ext.to_str()) != Some("json") {
                    continue;
                }
                let Some(stem) = path.file_stem().and_then(|name| name.to_str()) else {
                    continue;
                };
                if !active_ids.contains(stem) {
                    let _ = fs::remove_file(&path);
                }
            }
        }
        Err(error) => {
            eprintln!(
                "[plans] persist: read_dir {} failed: {error}",
                dir.display()
            );
            return;
        }
    }

    for (plan_id, plan) in plans {
        let path = dir.join(format!("{plan_id}.json"));
        match serde_json::to_string_pretty(&plan) {
            Ok(json_str) => {
                if let Err(error) = fs::write(&path, json_str) {
                    eprintln!("[plans] persist: write {} failed: {error}", path.display());
                }
            }
            Err(error) => {
                eprintln!("[plans] persist: serialize {plan_id} failed: {error}");
            }
        }
    }
}

pub async fn load_all_plans_from_disk(store: &SessionStore) {
    let dir = plans_dir();
    let entries = match fs::read_dir(&dir) {
        Ok(e) => e,
        Err(_) => {
            // read_dir failed (missing dir on first boot) — create it so the
            // first plan_create doesn't pay the mkdir on the hot path.
            let _ = fs::create_dir_all(&dir);
            return;
        }
    };
    let mut loaded = 0usize;
    let mut skipped = 0usize;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let fname = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("?")
            .to_string();
        let text = match fs::read_to_string(&path) {
            Ok(t) => t,
            Err(e) => {
                eprintln!("[plans] skip {fname}: read error: {e}");
                skipped += 1;
                continue;
            }
        };
        let plan: Value = match serde_json::from_str(&text) {
            Ok(v) => v,
            Err(e) => {
                eprintln!("[plans] skip {fname}: parse error: {e}");
                skipped += 1;
                continue;
            }
        };
        let id = plan
            .get("id")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        if id.is_empty()
            || plan.get("goal").and_then(|v| v.as_str()).is_none()
            || !plan.get("steps").map(|v| v.is_array()).unwrap_or(false)
        {
            eprintln!("[plans] skip {fname}: missing id/goal or steps not an array");
            skipped += 1;
            continue;
        }
        let mut plans = store.plans.lock().await;
        plans.insert(id, plan);
        loaded += 1;
    }
    eprintln!(
        "[plans] boot load: {loaded} loaded, {skipped} skipped from {}",
        dir.display()
    );
}

/// Send every cached plan as a `plan_update` frame to a single sink (the
/// renderer's per-terminal WS on connect). Mirrors TS server.ts
/// sendAllPlansTo(ws) — without this the plan sidebar stays empty until
/// the next mutation broadcasts.
pub async fn hydrate_to_sink(
    store: &SessionStore,
    sink: &std::sync::Arc<tokio::sync::Mutex<Option<crate::ws_hub::session::WsSink>>>,
) {
    use futures_util::SinkExt;
    use tokio_tungstenite::tungstenite::Message;
    let plans: Vec<Value> = {
        let plans = store.plans.lock().await;
        plans.values().cloned().collect()
    };
    let mut guard = sink.lock().await;
    let Some(s) = guard.as_mut() else { return };
    for plan in plans {
        let frame = json!({ "type": "plan_update", "plan": plan });
        let text = serde_json::to_string(&frame).unwrap_or_default();
        let _ = s.send(Message::Text(text)).await;
    }
}

pub async fn handle(
    type_: &str,
    params: &Value,
    caller_session: &str,
    store: &SessionStore,
) -> Result<Value, String> {
    match type_ {
        "plan" => handle_plan(params, caller_session, store).await,
        "list_plans" => handle_list_plans(store).await,
        "get_plan" => handle_get_plan(params, store).await,
        "approve_plan" => handle_approve_plan(params, store).await,
        "abort_plan" => handle_abort_plan(params, store).await,
        "append_plan_step" => handle_append_plan_step(params, caller_session, store).await,
        "delete_plan" => handle_delete_plan(params, store).await,
        "undelete_plan" => handle_undelete_plan(params, store).await,
        "purge_deleted_plan" => handle_purge_deleted_plan(params, store).await,
        "mark_step_done" => handle_mark_step_done(params, store).await,
        "clear_finished_plans" => handle_clear_finished_plans(store).await,
        "edit_plan_draft" => handle_edit_plan_draft(params, store).await,
        "plan_from_user" => handle_plan_from_user(params, caller_session, store).await,
        _ => Err(format!("plans: unknown type {type_}")),
    }
}

async fn handle_plan(
    params: &Value,
    caller_session: &str,
    store: &SessionStore,
) -> Result<Value, String> {
    let goal = params.get("goal").and_then(|v| v.as_str()).unwrap_or("");
    if goal.is_empty() {
        return Err("goal is required".into());
    }
    let steps = params.get("steps").cloned().unwrap_or(json!([]));
    let owner_role = {
        let rec = store.find(caller_session).await;
        rec.and_then(|r| r.role.try_lock().ok().map(|g| g.clone()))
            .unwrap_or_default()
    };

    let plan_id = gen_plan_id();
    let now = now_ms();
    let plan = json!({
        "id": plan_id,
        "goal": goal,
        "ownerRole": owner_role,
        "steps": enrich_steps(&steps),
        "status": "pending",
        "createdAt": now,
    });

    write_plan_to_disk(&plan_id, &plan);
    {
        let mut plans = store.plans.lock().await;
        plans.insert(plan_id.clone(), plan.clone());
    }
    crate::ws_hub::emit_to_renderers(store, "plan_update", json!({ "plan": plan })).await;

    Ok(json!({ "ok": true, "planId": plan_id }))
}

fn enrich_steps(steps: &Value) -> Value {
    if let Some(arr) = steps.as_array() {
        let enriched: Vec<Value> = arr
            .iter()
            .map(|s| {
                let mut step = s.clone();
                if step.get("status").is_none() {
                    step["status"] = json!("pending");
                }
                step
            })
            .collect();
        json!(enriched)
    } else {
        json!([])
    }
}

async fn handle_list_plans(store: &SessionStore) -> Result<Value, String> {
    let plans = store.plans.lock().await;
    let mut list: Vec<Value> = plans
        .values()
        .filter(|p| p.get("status").and_then(|s| s.as_str()) != Some("deleted"))
        .cloned()
        .collect();
    list.sort_by(|a, b| {
        let a_t = a.get("createdAt").and_then(|v| v.as_u64()).unwrap_or(0);
        let b_t = b.get("createdAt").and_then(|v| v.as_u64()).unwrap_or(0);
        b_t.cmp(&a_t)
    });
    Ok(json!({ "plans": list }))
}

async fn handle_get_plan(params: &Value, store: &SessionStore) -> Result<Value, String> {
    let plan_id = params.get("planId").and_then(|v| v.as_str()).unwrap_or("");
    if plan_id.is_empty() {
        return Err("planId is required".into());
    }
    let plans = store.plans.lock().await;
    plans
        .get(plan_id)
        .cloned()
        .map(|p| json!({ "plan": p }))
        .ok_or_else(|| format!("plan not found: {plan_id}"))
}

async fn handle_approve_plan(params: &Value, store: &SessionStore) -> Result<Value, String> {
    update_plan_status(params, store, "approved", "approvedAt").await
}

async fn handle_abort_plan(params: &Value, store: &SessionStore) -> Result<Value, String> {
    let plan_id = params.get("planId").and_then(|v| v.as_str()).unwrap_or("");
    let reason = params.get("reason").and_then(|v| v.as_str()).unwrap_or("");
    if plan_id.is_empty() {
        return Err("planId is required".into());
    }
    let mut plans = store.plans.lock().await;
    let plan = plans
        .get_mut(plan_id)
        .ok_or_else(|| format!("plan not found: {plan_id}"))?;
    plan["status"] = json!("aborted");
    if !reason.is_empty() {
        plan["abortReason"] = json!(reason);
    }
    let plan_clone = plan.clone();
    drop(plans);
    write_plan_to_disk(plan_id, &plan_clone);
    crate::ws_hub::emit_to_renderers(store, "plan_update", json!({ "plan": plan_clone })).await;
    Ok(json!({ "ok": true, "planId": plan_id }))
}

async fn handle_append_plan_step(
    params: &Value,
    caller_session: &str,
    store: &SessionStore,
) -> Result<Value, String> {
    let plan_id = params.get("planId").and_then(|v| v.as_str()).unwrap_or("");
    let assignee = params
        .get("assignee")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let summary = params.get("summary").and_then(|v| v.as_str()).unwrap_or("");
    if plan_id.is_empty() || assignee.is_empty() || summary.is_empty() {
        return Err("planId, assignee, summary are required".into());
    }
    let created_by = resolve_caller_role(caller_session, store).await;
    let mut plans = store.plans.lock().await;
    let plan = plans
        .get_mut(plan_id)
        .ok_or_else(|| format!("plan not found: {plan_id}"))?;
    let status = plan
        .get("status")
        .and_then(|s| s.as_str())
        .unwrap_or("")
        .to_string();
    if status != "approved" && status != "executing" && status != "completed" {
        return Err(format!(
            "plan '{plan_id}' is '{status}' — can only append steps while approved, executing, or completed"
        ));
    }
    let steps = plan
        .get_mut("steps")
        .and_then(|s| s.as_array_mut())
        .ok_or("plan has no steps array")?;
    let existing_ids: std::collections::HashSet<String> = steps
        .iter()
        .filter_map(|s| {
            s.get("id")
                .and_then(|v| v.as_str())
                .map(ToString::to_string)
        })
        .collect();
    let mut step_id = format!("s{}", steps.len() + 1);
    let mut suffix = 0usize;
    while existing_ids.contains(&step_id) {
        suffix += 1;
        step_id = format!("s{}-{suffix}", steps.len() + 1);
    }
    let depends_on = params
        .get("depends_on")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(ToString::to_string))
                .collect::<Vec<String>>()
        })
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| {
            steps
                .last()
                .and_then(|s| s.get("id").and_then(|v| v.as_str()))
                .map(|id| vec![id.to_string()])
                .unwrap_or_default()
        });
    for dep in &depends_on {
        if !existing_ids.contains(dep) {
            return Err(format!("depends_on refers to unknown step '{dep}'"));
        }
    }
    let mut new_step = json!({
        "id": step_id,
        "assignee": assignee,
        "summary": summary,
        "status": "pending",
        "depends_on": if depends_on.is_empty() { Value::Null } else { json!(depends_on) },
        "verify": params.get("verify").cloned().unwrap_or(Value::Null),
        "appendedAt": now_ms(),
    });
    if !created_by.is_empty() {
        new_step["createdBy"] = json!(created_by);
    }
    steps.push(new_step);
    if status == "completed" {
        plan["status"] = json!("executing");
        plan["completedAt"] = Value::Null;
    }
    let plan_clone = plan.clone();
    drop(plans);
    write_plan_to_disk(plan_id, &plan_clone);
    crate::ws_hub::emit_to_renderers(store, "plan_update", json!({ "plan": plan_clone })).await;
    let should_dispatch = params
        .get("dispatch")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    if !should_dispatch {
        return Ok(
            json!({ "ok": true, "plan": plan_clone, "stepId": step_id, "dispatched": false }),
        );
    }

    let handoff = json!({
        "type": "handoff",
        "to": assignee,
        "summary": summary,
        "context": params.get("context").cloned().unwrap_or(Value::Null),
        "nextSteps": params.get("nextSteps").cloned().unwrap_or(Value::Null),
        "planId": plan_id,
        "stepId": step_id,
    });
    match crate::ws_hub::handlers::dispatch::handle("handoff", &handoff, caller_session, store)
        .await
    {
        Ok(handoff_result) => {
            let task_id = handoff_result.get("taskId").cloned().unwrap_or(Value::Null);
            let updated_plan = mark_step_dispatched(&handoff, task_id.clone(), store).await?;
            Ok(json!({
                "ok": true,
                "plan": updated_plan,
                "stepId": step_id,
                "dispatched": true,
                "taskId": task_id,
            }))
        }
        Err(error) => Ok(json!({
            "ok": true,
            "plan": plan_clone,
            "stepId": step_id,
            "dispatched": false,
            "dispatchError": error,
        })),
    }
}

async fn handle_delete_plan(params: &Value, store: &SessionStore) -> Result<Value, String> {
    let plan_id = params.get("planId").and_then(|v| v.as_str()).unwrap_or("");
    if plan_id.is_empty() {
        return Err("planId is required".into());
    }
    let mut plans = store.plans.lock().await;
    let plan = plans
        .get_mut(plan_id)
        .ok_or_else(|| format!("plan not found: {plan_id}"))?;
    let prev = plan
        .get("status")
        .and_then(|s| s.as_str())
        .unwrap_or("")
        .to_string();
    plan["statusBeforeDelete"] = json!(prev);
    plan["status"] = json!("deleted");
    plan["deletedAt"] = json!(now_ms());
    let plan_clone = plan.clone();
    drop(plans);
    write_plan_to_disk(plan_id, &plan_clone);
    crate::ws_hub::emit_to_renderers(store, "plan_delete", json!({ "planId": plan_id })).await;
    Ok(json!({ "ok": true, "planId": plan_id }))
}

async fn update_plan_status(
    params: &Value,
    store: &SessionStore,
    status: &str,
    ts_field: &str,
) -> Result<Value, String> {
    let plan_id = params.get("planId").and_then(|v| v.as_str()).unwrap_or("");
    if plan_id.is_empty() {
        return Err("planId is required".into());
    }
    let mut plans = store.plans.lock().await;
    let plan = plans
        .get_mut(plan_id)
        .ok_or_else(|| format!("plan not found: {plan_id}"))?;
    plan["status"] = json!(status);
    plan[ts_field] = json!(now_ms());
    let plan_clone = plan.clone();
    drop(plans);
    write_plan_to_disk(plan_id, &plan_clone);
    crate::ws_hub::emit_to_renderers(store, "plan_update", json!({ "plan": plan_clone })).await;
    Ok(json!({ "ok": true, "planId": plan_id, "status": status }))
}

async fn handle_undelete_plan(params: &Value, store: &SessionStore) -> Result<Value, String> {
    let plan_id = params.get("planId").and_then(|v| v.as_str()).unwrap_or("");
    if plan_id.is_empty() {
        return Err("undelete_plan.planId is required".into());
    }
    let mut plans = store.plans.lock().await;
    let plan = plans
        .get_mut(plan_id)
        .ok_or_else(|| format!("no plan with id '{plan_id}'"))?;
    if plan.get("status").and_then(|s| s.as_str()) != Some("deleted") {
        let plan_clone = plan.clone();
        return Ok(json!({ "ok": true, "plan": plan_clone }));
    }
    let restore = plan
        .get("statusBeforeDelete")
        .and_then(|s| s.as_str())
        .unwrap_or("aborted")
        .to_string();
    plan["status"] = json!(restore);
    plan["statusBeforeDelete"] = Value::Null;
    plan["deletedAt"] = Value::Null;
    let plan_clone = plan.clone();
    drop(plans);
    write_plan_to_disk(plan_id, &plan_clone);
    crate::ws_hub::emit_to_renderers(store, "plan_update", json!({ "plan": plan_clone })).await;
    Ok(json!({ "ok": true, "plan": plan_clone }))
}

async fn handle_purge_deleted_plan(params: &Value, store: &SessionStore) -> Result<Value, String> {
    let plan_id = params.get("planId").and_then(|v| v.as_str()).unwrap_or("");
    if plan_id.is_empty() {
        return Err("purge_deleted_plan.planId is required".into());
    }
    let plans = store.plans.lock().await;
    let plan = plans
        .get(plan_id)
        .ok_or_else(|| format!("no plan with id '{plan_id}'"))?;
    if plan.get("status").and_then(|s| s.as_str()) != Some("deleted") {
        return Err(format!(
            "plan '{plan_id}' is not soft-deleted — call delete_plan first"
        ));
    }
    drop(plans);
    let path = plans_dir().join(format!("{plan_id}.json"));
    let _ = fs::remove_file(&path);
    crate::ws_hub::emit_to_renderers(store, "plan_delete", json!({ "planId": plan_id })).await;
    let mut plans = store.plans.lock().await;
    plans.remove(plan_id);
    Ok(json!({ "ok": true, "planId": plan_id }))
}

async fn handle_mark_step_done(params: &Value, store: &SessionStore) -> Result<Value, String> {
    let plan_id = params.get("planId").and_then(|v| v.as_str()).unwrap_or("");
    let step_id = params.get("stepId").and_then(|v| v.as_str()).unwrap_or("");
    if plan_id.is_empty() {
        return Err("mark_step_done.planId is required".into());
    }
    if step_id.is_empty() {
        return Err("mark_step_done.stepId is required".into());
    }
    let mut plans = store.plans.lock().await;
    let plan = plans
        .get_mut(plan_id)
        .ok_or_else(|| format!("no plan with id '{plan_id}'"))?;
    let status = plan
        .get("status")
        .and_then(|s| s.as_str())
        .unwrap_or("")
        .to_string();
    if status != "approved" && status != "executing" && status != "completed" {
        return Err(format!(
            "plan '{plan_id}' is '{status}' — can only mark steps done while approved, executing, or completed"
        ));
    }
    let steps = plan
        .get_mut("steps")
        .and_then(|s| s.as_array_mut())
        .ok_or("plan has no steps array")?;
    let step = steps
        .iter_mut()
        .find(|s| s.get("id").and_then(|v| v.as_str()) == Some(step_id))
        .ok_or_else(|| format!("plan '{plan_id}' has no step '{step_id}'"))?;
    let step_status = step
        .get("status")
        .and_then(|s| s.as_str())
        .unwrap_or("")
        .to_string();
    if step_status == "done" || step_status == "failed" || step_status == "skipped" {
        return Err(format!(
            "step '{step_id}' is already '{step_status}' — no action taken"
        ));
    }
    step["status"] = json!("done");
    step["finishedAt"] = json!(now_ms());

    rollup_plan_status(plan);
    let plan_clone = plan.clone();
    drop(plans);
    write_plan_to_disk(plan_id, &plan_clone);
    crate::ws_hub::emit_to_renderers(store, "plan_update", json!({ "plan": plan_clone })).await;
    Ok(json!({ "ok": true, "plan": plan_clone }))
}

async fn handle_clear_finished_plans(store: &SessionStore) -> Result<Value, String> {
    let to_delete: Vec<String> = {
        let plans = store.plans.lock().await;
        plans
            .iter()
            .filter(|(_, p)| {
                let s = p.get("status").and_then(|v| v.as_str()).unwrap_or("");
                s != "approved" && s != "executing" && s != "deleted"
            })
            .map(|(id, _)| id.clone())
            .collect()
    };
    let mut deleted_ids = Vec::with_capacity(to_delete.len());
    for plan_id in &to_delete {
        let mut plans = store.plans.lock().await;
        let Some(plan) = plans.get_mut(plan_id) else {
            continue;
        };
        let prev = plan
            .get("status")
            .and_then(|s| s.as_str())
            .unwrap_or("")
            .to_string();
        plan["statusBeforeDelete"] = json!(prev);
        plan["status"] = json!("deleted");
        plan["deletedAt"] = json!(now_ms());
        let plan_clone = plan.clone();
        drop(plans);
        write_plan_to_disk(plan_id, &plan_clone);
        crate::ws_hub::emit_to_renderers(store, "plan_update", json!({ "plan": plan_clone })).await;
        deleted_ids.push(plan_id.clone());
    }
    Ok(json!({ "ok": true, "deletedCount": deleted_ids.len(), "deletedIds": deleted_ids }))
}

async fn handle_edit_plan_draft(params: &Value, store: &SessionStore) -> Result<Value, String> {
    let plan_id = params.get("planId").and_then(|v| v.as_str()).unwrap_or("");
    if plan_id.is_empty() {
        return Err("edit_plan_draft.planId is required".into());
    }
    let goal = params
        .get("goal")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let assignee = params
        .get("assignee")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if goal.is_empty() {
        return Err("goal must not be empty".into());
    }
    if assignee.is_empty() {
        return Err("assignee must not be empty".into());
    }
    let context = params
        .get("context")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string());
    let next_steps = params.get("nextSteps").cloned().unwrap_or(json!([]));
    let user_description = params
        .get("userDescription")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string());
    let workflow_selections = params.get("workflowSelections").cloned();

    let mut plans = store.plans.lock().await;
    let plan = plans
        .get_mut(plan_id)
        .ok_or_else(|| format!("no plan with id '{plan_id}'"))?;
    if plan.get("status").and_then(|s| s.as_str()) != Some("pending") {
        let s = plan.get("status").and_then(|v| v.as_str()).unwrap_or("");
        return Err(format!(
            "plan '{plan_id}' is '{s}', can only edit while pending"
        ));
    }
    plan["goal"] = json!(goal);
    if let Some(step) = plan
        .get_mut("steps")
        .and_then(|s| s.as_array_mut())
        .and_then(|a| a.get_mut(0))
    {
        step["summary"] = json!(goal);
        step["assignee"] = json!(assignee);
    }
    if let Some(ud) = user_description {
        plan["userDescription"] = json!(ud);
    }
    if let Some(ws) = workflow_selections {
        plan["workflowSelections"] = ws;
    }
    if let Some(pd) = plan.get_mut("pendingDispatch").as_deref_mut() {
        if let Some(ctx) = context {
            pd["context"] = if ctx.is_empty() {
                Value::Null
            } else {
                json!(ctx)
            };
        }
        if next_steps
            .as_array()
            .map(|a| !a.is_empty())
            .unwrap_or(false)
        {
            pd["nextSteps"] = next_steps;
        } else {
            pd["nextSteps"] = Value::Null;
        }
    }
    let plan_clone = plan.clone();
    drop(plans);
    write_plan_to_disk(plan_id, &plan_clone);
    crate::ws_hub::emit_to_renderers(store, "plan_update", json!({ "plan": plan_clone })).await;
    Ok(json!({ "ok": true, "plan": plan_clone }))
}

async fn handle_plan_from_user(
    params: &Value,
    _caller_session: &str,
    store: &SessionStore,
) -> Result<Value, String> {
    let goal = params
        .get("goal")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let assignee = params
        .get("assignee")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    if goal.is_empty() {
        return Err("goal is required".into());
    }
    if assignee.is_empty() {
        return Err("assignee is required".into());
    }
    let context = params
        .get("context")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string());
    let next_steps = params.get("nextSteps").cloned().unwrap_or(json!([]));
    let user_description = params
        .get("userDescription")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string());
    let workflow_selections = params.get("workflowSelections").cloned();

    let plan_id = gen_plan_id();
    let now = now_ms();
    let mut pending_dispatch = json!({
        "stepId": "s1",
        "fromRole": "user",
    });
    if let Some(ctx) = context {
        pending_dispatch["context"] = if ctx.is_empty() {
            Value::Null
        } else {
            json!(ctx)
        };
    }
    if next_steps
        .as_array()
        .map(|a| !a.is_empty())
        .unwrap_or(false)
    {
        pending_dispatch["nextSteps"] = next_steps;
    }
    let mut plan = json!({
        "id": plan_id,
        "goal": goal,
        "ownerRole": "user",
        "steps": [{
            "id": "s1",
            "assignee": assignee,
            "summary": goal,
            "status": "pending",
            "createdBy": "user",
        }],
        "status": "pending",
        "createdAt": now,
        "pendingDispatch": pending_dispatch,
    });
    if let Some(ud) = user_description {
        plan["userDescription"] = json!(ud);
    }
    if let Some(ws) = workflow_selections {
        plan["workflowSelections"] = ws;
    }
    write_plan_to_disk(&plan_id, &plan);
    {
        let mut plans = store.plans.lock().await;
        plans.insert(plan_id.clone(), plan.clone());
    }
    crate::ws_hub::emit_to_renderers(store, "plan_update", json!({ "plan": plan })).await;
    Ok(json!({ "ok": true, "planId": plan_id, "stepId": "s1", "draft": true }))
}

fn rollup_plan_status(plan: &mut Value) {
    let status = plan
        .get("status")
        .and_then(|s| s.as_str())
        .unwrap_or("")
        .to_string();
    if status == "deleted" {
        return;
    }
    let steps = match plan.get("steps").and_then(|s| s.as_array()) {
        Some(a) => a,
        None => return,
    };
    let any_active = steps
        .iter()
        .any(|s| s.get("status").and_then(|v| v.as_str()) != Some("pending"));
    let all_terminal = steps.iter().all(|s| {
        matches!(
            s.get("status").and_then(|v| v.as_str()),
            Some("done") | Some("failed") | Some("skipped")
        )
    });
    let any_failed = steps
        .iter()
        .any(|s| s.get("status").and_then(|v| v.as_str()) == Some("failed"));
    if status == "approved" && any_active {
        plan["status"] = json!("executing");
    }
    if plan.get("status").and_then(|s| s.as_str()) == Some("executing") && all_terminal {
        plan["status"] = json!(if any_failed { "failed" } else { "completed" });
        plan["completedAt"] = json!(now_ms());
    }
}

async fn mark_step_dispatched(
    handoff: &Value,
    task_id: Value,
    store: &SessionStore,
) -> Result<Value, String> {
    let plan_id = handoff.get("planId").and_then(|v| v.as_str()).unwrap_or("");
    let step_id = handoff.get("stepId").and_then(|v| v.as_str()).unwrap_or("");
    let summary = handoff
        .get("summary")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let mut plans = store.plans.lock().await;
    let plan = plans
        .get_mut(plan_id)
        .ok_or_else(|| format!("plan not found: {plan_id}"))?;
    let steps = plan
        .get_mut("steps")
        .and_then(|s| s.as_array_mut())
        .ok_or("plan has no steps array")?;
    let step = steps
        .iter_mut()
        .find(|s| s.get("id").and_then(|v| v.as_str()) == Some(step_id))
        .ok_or_else(|| format!("plan '{plan_id}' has no step '{step_id}'"))?;
    step["status"] = json!("dispatched");
    step["dispatchedAt"] = json!(now_ms());
    step["taskId"] = task_id;
    step["dispatchSummary"] = json!(summary.split_whitespace().collect::<Vec<_>>().join(" "));
    if plan.get("status").and_then(|s| s.as_str()) == Some("approved") {
        plan["status"] = json!("executing");
    }
    let plan_clone = plan.clone();
    drop(plans);
    write_plan_to_disk(plan_id, &plan_clone);
    crate::ws_hub::emit_to_renderers(store, "plan_update", json!({ "plan": plan_clone })).await;
    Ok(plan_clone)
}

async fn resolve_caller_role(caller_session: &str, store: &SessionStore) -> String {
    if caller_session.is_empty() {
        return String::new();
    }
    match store.find(caller_session).await {
        Some(rec) => rec.role.lock().await.clone(),
        None => String::new(),
    }
}
