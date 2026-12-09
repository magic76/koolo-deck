// Consensus handlers — replaces pty-server/handlers/consensus.ts + consensus.ts.
//
// Single state file: ~/.koolo-deck/consensus-state.json
// No in-memory cache — read on every mutation (mirrors TS).
// Broadcast: { "type": "consensus_update", "state": <State> }

use std::fs;
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

use crate::ws_hub::session::SessionStore;

fn home() -> PathBuf {
    dirs::home_dir().unwrap_or_else(|| PathBuf::from("/tmp"))
}

fn state_path() -> PathBuf {
    home().join(".koolo-deck/consensus-state.json")
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn read_state() -> Value {
    let p = state_path();
    match fs::read_to_string(&p) {
        Ok(s) => serde_json::from_str(&s).unwrap_or_else(|_| default_state()),
        Err(_) => default_state(),
    }
}

/// Send the current consensus state as a `consensus_update` frame to a single
/// sink on connect. Mirrors TS server.ts sendConsensusTo(ws) — without this
/// the topic board panel stays empty until an agent pushes a new decision.
pub async fn hydrate_to_sink(
    sink: &std::sync::Arc<tokio::sync::Mutex<Option<crate::ws_hub::session::WsSink>>>,
) {
    use futures_util::SinkExt;
    use tokio_tungstenite::tungstenite::Message;
    let frame = json!({ "type": "consensus_update", "state": read_state(), "hydrate": true });
    let text = serde_json::to_string(&frame).unwrap_or_default();
    let mut guard = sink.lock().await;
    if let Some(s) = guard.as_mut() {
        let _ = s.send(Message::Text(text)).await;
    }
}

fn default_state() -> Value {
    json!({ "decisions": [], "status": "pending" })
}

fn write_state(state: &Value) {
    let p = state_path();
    if let Some(parent) = p.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(s) = serde_json::to_string_pretty(state) {
        let _ = fs::write(p, s);
    }
}

fn recompute_status(state: &mut Value) {
    let all_selected = state
        .get("decisions")
        .and_then(|d| d.as_array())
        .map(|arr| {
            !arr.is_empty()
                && arr
                    .iter()
                    .all(|d| d.get("selected").and_then(|s| s.as_str()).is_some())
        })
        .unwrap_or(false);
    state["status"] = json!(if all_selected { "reached" } else { "pending" });
}

pub async fn handle(
    type_: &str,
    params: &Value,
    caller_session: &str,
    store: &SessionStore,
) -> Result<Value, String> {
    match type_ {
        "topic_board_push" => handle_push(params, caller_session, store).await,
        "topic_board_answer" => handle_answer(params, store).await,
        "topic_board_revise" => handle_revise(params, store).await,
        "topic_board_get" => handle_get(store).await,
        "topic_board_user_propose" => handle_user_propose(params, store).await,
        "consensus_select" => handle_select(params, store).await,
        "consensus_unselect" => handle_unselect(params, store).await,
        "consensus_discuss" => handle_discuss(params, store).await,
        "consensus_clear" => handle_clear(params, store).await,
        "consensus_check" => handle_check(params, store).await,
        "consensus_reset" => handle_reset(store).await,
        _ => Err(format!("consensus: unknown type {type_}")),
    }
}

async fn handle_push(
    params: &Value,
    caller_session: &str,
    store: &SessionStore,
) -> Result<Value, String> {
    let question = params
        .get("question")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if question.is_empty() {
        return Err("question is required".into());
    }
    let options = params.get("options").cloned().unwrap_or(json!([]));
    if options.as_array().map(|a| a.len()).unwrap_or(0) < 2 {
        return Err("at least 2 options are required".into());
    }
    let mut state = read_state();
    let decisions = state
        .get_mut("decisions")
        .and_then(|d| d.as_array_mut())
        .ok_or("state has no decisions array")?;
    let decision_id = format!("d{}_{}", decisions.len() + 1, now_ms());
    let enriched_opts = normalize_options(&options, None);
    let owner_role = resolve_caller_role(caller_session, store).await;
    let decision = json!({
        "id": decision_id,
        "ownerRole": if owner_role.is_empty() { Value::Null } else { json!(owner_role) },
        "question": question,
        "options": enriched_opts,
        "selected": null,
        "discussion": [],
    });
    decisions.push(decision.clone());
    recompute_status(&mut state);
    write_state(&state);
    crate::ws_hub::emit_to_renderers(store, "consensus_update", json!({ "state": state })).await;
    Ok(json!({ "ok": true, "decision": decision }))
}

async fn handle_answer(params: &Value, store: &SessionStore) -> Result<Value, String> {
    let decision_id = params
        .get("decisionId")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let text = params.get("text").and_then(|v| v.as_str()).unwrap_or("");
    if decision_id.is_empty() || text.is_empty() {
        return Err("decisionId and text are required".into());
    }
    let mut state = read_state();
    let decisions = state
        .get_mut("decisions")
        .and_then(|d| d.as_array_mut())
        .ok_or("state has no decisions array")?;
    let decision = {
        let decision = decisions
            .iter_mut()
            .find(|d| d.get("id").and_then(|v| v.as_str()) == Some(decision_id))
            .ok_or_else(|| format!("decision not found: {decision_id}"))?;
        let discussion = decision
            .get_mut("discussion")
            .and_then(|d| d.as_array_mut())
            .ok_or("decision has no discussion array")?;
        discussion.push(json!({
            "from": "agent",
            "kind": "answer",
            "text": text,
        }));
        decision.clone()
    };
    write_state(&state);
    crate::ws_hub::emit_to_renderers(store, "consensus_update", json!({ "state": state })).await;
    Ok(json!({ "ok": true, "decision": decision }))
}

async fn handle_revise(params: &Value, store: &SessionStore) -> Result<Value, String> {
    let decision_id = params
        .get("decisionId")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let options = params.get("options").cloned().unwrap_or(json!([]));
    if decision_id.is_empty() {
        return Err("decisionId is required".into());
    }
    let mut state = read_state();
    let decisions = state
        .get_mut("decisions")
        .and_then(|d| d.as_array_mut())
        .ok_or("state has no decisions array")?;
    let decision = {
        let decision = decisions
            .iter_mut()
            .find(|d| d.get("id").and_then(|v| v.as_str()) == Some(decision_id))
            .ok_or_else(|| format!("decision not found: {decision_id}"))?;
        let previous_options = decision.get("options").cloned();
        decision["options"] = normalize_options(&options, previous_options.as_ref());
        decision["selected"] = Value::Null;
        decision.clone()
    };
    recompute_status(&mut state);
    write_state(&state);
    crate::ws_hub::emit_to_renderers(store, "consensus_update", json!({ "state": state })).await;
    Ok(json!({ "ok": true, "decision": decision }))
}

async fn handle_get(_store: &SessionStore) -> Result<Value, String> {
    Ok(json!({ "ok": true, "state": read_state() }))
}

async fn handle_select(params: &Value, store: &SessionStore) -> Result<Value, String> {
    let decision_id = params
        .get("decisionId")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let option_id = params
        .get("optionId")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if decision_id.is_empty() {
        return Err("consensus_select.decisionId is required".into());
    }
    if option_id.is_empty() {
        return Err("consensus_select.optionId is required".into());
    }
    let mut state = read_state();
    let decisions = state
        .get_mut("decisions")
        .and_then(|d| d.as_array_mut())
        .ok_or("state has no decisions array")?;
    let decision = decisions
        .iter_mut()
        .find(|d| d.get("id").and_then(|v| v.as_str()) == Some(decision_id))
        .ok_or_else(|| format!("decision not found: {decision_id}"))?;
    decision["selected"] = json!(option_id);
    recompute_status(&mut state);
    write_state(&state);
    crate::ws_hub::emit_to_renderers(store, "consensus_update", json!({ "state": state })).await;
    Ok(json!({ "ok": true, "state": state }))
}

async fn handle_unselect(params: &Value, store: &SessionStore) -> Result<Value, String> {
    let decision_id = params
        .get("decisionId")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if decision_id.is_empty() {
        return Err("consensus_unselect.decisionId is required".into());
    }
    let mut state = read_state();
    let decisions = state
        .get_mut("decisions")
        .and_then(|d| d.as_array_mut())
        .ok_or("state has no decisions array")?;
    let decision = decisions
        .iter_mut()
        .find(|d| d.get("id").and_then(|v| v.as_str()) == Some(decision_id))
        .ok_or_else(|| format!("decision not found: {decision_id}"))?;
    decision["selected"] = Value::Null;
    recompute_status(&mut state);
    write_state(&state);
    crate::ws_hub::emit_to_renderers(store, "consensus_update", json!({ "state": state })).await;
    Ok(json!({ "ok": true, "state": state }))
}

async fn handle_discuss(params: &Value, store: &SessionStore) -> Result<Value, String> {
    let decision_id = params
        .get("decisionId")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let kind = params.get("kind").and_then(|v| v.as_str()).unwrap_or("ask");
    let text = params.get("text").and_then(|v| v.as_str()).unwrap_or("");
    let option_id = params.get("optionId").and_then(|v| v.as_str());
    let img = params.get("img").and_then(|v| v.as_str());
    if decision_id.is_empty() {
        return Err("consensus_discuss.decisionId is required".into());
    }
    if text.is_empty() && img.is_none() {
        return Err("consensus_discuss.text or img is required".into());
    }
    let mut state = read_state();
    let decision_idx = state
        .get("decisions")
        .and_then(|d| d.as_array())
        .ok_or("state has no decisions array")?
        .iter()
        .position(|d| d.get("id").and_then(|v| v.as_str()) == Some(decision_id))
        .ok_or_else(|| format!("decision not found: {decision_id}"))?;

    let opt_text = option_id.and_then(|oid| {
        state
            .get("decisions")
            .and_then(|d| d.as_array())
            .and_then(|arr| arr.get(decision_idx))
            .and_then(|d| d.get("options").and_then(|o| o.as_array()))
            .and_then(|opts| {
                opts.iter()
                    .find(|o| o.get("id").and_then(|v| v.as_str()) == Some(oid))
                    .and_then(|o| {
                        o.get("text")
                            .and_then(|v| v.as_str())
                            .map(|s| s.to_string())
                    })
            })
    });

    {
        let decisions = state
            .get_mut("decisions")
            .and_then(|d| d.as_array_mut())
            .ok_or("state has no decisions array")?;
        let decision = &mut decisions[decision_idx];
        if kind == "requestDemo" {
            if let Some(oid) = option_id {
                if let Some(opts) = decision.get_mut("options").and_then(|o| o.as_array_mut()) {
                    for opt in opts.iter_mut() {
                        if opt.get("id").and_then(|v| v.as_str()) == Some(oid) {
                            opt["demoRequested"] = json!(true);
                        }
                    }
                }
            }
        } else {
            let discussion = decision
                .get_mut("discussion")
                .and_then(|d| d.as_array_mut())
                .ok_or("decision has no discussion array")?;
            let mut entry = json!({
                "from": "user",
                "kind": kind,
                "text": text,
            });
            if let Some(ot) = opt_text.clone() {
                entry["option"] = json!(ot);
            } else {
                entry["option"] = Value::Null;
            }
            if let Some(i) = img {
                entry["img"] = json!(i);
            } else {
                entry["img"] = Value::Null;
            }
            discussion.push(entry);
        }
    }

    write_state(&state);
    let decision = state
        .get("decisions")
        .and_then(|d| d.as_array())
        .and_then(|arr| arr.get(decision_idx))
        .cloned()
        .ok_or("decision disappeared")?;
    let message = if kind == "requestDemo" {
        format!(
            "[Topic Board Request] 請提供示意：{}",
            opt_text.unwrap_or_else(|| text.to_string())
        )
    } else {
        format!("[Topic Board {kind}] {text}")
    };
    if let Some(owner_role) = decision.get("ownerRole").and_then(|v| v.as_str()) {
        notify_role(owner_role, &message, store).await;
    }
    crate::ws_hub::emit_to_renderers(store, "consensus_update", json!({ "state": state })).await;
    Ok(json!({ "ok": true, "state": state }))
}

async fn handle_clear(params: &Value, store: &SessionStore) -> Result<Value, String> {
    let decision_id = params
        .get("decisionId")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if decision_id.is_empty() {
        return Err("consensus_clear.decisionId is required".into());
    }
    let mut state = read_state();
    if let Some(decisions) = state.get_mut("decisions").and_then(|d| d.as_array_mut()) {
        decisions.retain(|d| d.get("id").and_then(|v| v.as_str()) != Some(decision_id));
    }
    recompute_status(&mut state);
    write_state(&state);
    crate::ws_hub::emit_to_renderers(store, "consensus_update", json!({ "state": state })).await;
    Ok(json!({ "ok": true, "state": state }))
}

async fn handle_check(params: &Value, store: &SessionStore) -> Result<Value, String> {
    let target_id = params.get("decisionId").and_then(|v| v.as_str());
    let mut state = read_state();
    state["checkRequestedAt"] = json!(now_ms());
    let mut notifications: Vec<(String, String)> = Vec::new();
    if let Some(decisions) = state.get_mut("decisions").and_then(|d| d.as_array_mut()) {
        for d in decisions.iter_mut() {
            if let Some(id) = target_id {
                if d.get("id").and_then(|v| v.as_str()) != Some(id) {
                    continue;
                }
            }
            let question = d
                .get("question")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let pending_demos = d
                .get("options")
                .and_then(|v| v.as_array())
                .map(|options| {
                    options
                        .iter()
                        .filter(|opt| {
                            opt.get("demoRequested").and_then(|v| v.as_bool()) == Some(true)
                        })
                        .filter_map(|opt| opt.get("text").and_then(|v| v.as_str()))
                        .map(|text| format!("請提供示意「{text}」"))
                        .collect::<Vec<_>>()
                        .join("；")
                })
                .unwrap_or_default();
            let pending_rebuttals = d
                .get("discussion")
                .and_then(|v| v.as_array())
                .map(|discussion| {
                    discussion
                        .iter()
                        .filter(|entry| {
                            entry.get("from").and_then(|v| v.as_str()) == Some("user")
                                && matches!(
                                    entry.get("kind").and_then(|v| v.as_str()),
                                    Some("rebut") | Some("ask")
                                )
                        })
                        .map(|entry| {
                            let text = entry.get("text").and_then(|v| v.as_str()).unwrap_or("");
                            match entry.get("option").and_then(|v| v.as_str()) {
                                Some(option) if !option.is_empty() => format!("[{option}] {text}"),
                                Some(_) | None => text.to_string(),
                            }
                        })
                        .collect::<Vec<_>>()
                        .join("；")
                })
                .unwrap_or_default();
            let pending = [pending_demos, pending_rebuttals]
                .into_iter()
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join("；");
            let message = if pending.is_empty() {
                format!("[Topic Board Check] 請檢查：{question}")
            } else {
                format!("[Topic Board Check] 請檢查：{question}；待處理：{pending}")
            };
            if let Some(owner_role) = d.get("ownerRole").and_then(|v| v.as_str()) {
                notifications.push((owner_role.to_string(), message.clone()));
            }
            if let Some(disc) = d.get_mut("discussion").and_then(|x| x.as_array_mut()) {
                disc.push(json!({ "from": "user", "kind": "check", "text": message }));
            }
        }
    }
    write_state(&state);
    crate::ws_hub::emit_to_renderers(store, "consensus_update", json!({ "state": state })).await;
    for (role, message) in notifications {
        notify_role(&role, &message, store).await;
    }
    Ok(json!({ "ok": true, "state": state }))
}

async fn handle_reset(store: &SessionStore) -> Result<Value, String> {
    let state = default_state();
    write_state(&state);
    crate::ws_hub::emit_to_renderers(store, "consensus_update", json!({ "state": state })).await;
    Ok(json!({ "ok": true, "state": state }))
}

async fn handle_user_propose(params: &Value, store: &SessionStore) -> Result<Value, String> {
    let question = params
        .get("question")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let owner_role = params
        .get("ownerRole")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if question.is_empty() {
        return Err("topic_board_user_propose.question is required".into());
    }
    if owner_role.is_empty() {
        return Err("topic_board_user_propose.ownerRole is required".into());
    }
    let mut state = read_state();
    let decisions = state
        .get_mut("decisions")
        .and_then(|d| d.as_array_mut())
        .ok_or("state has no decisions array")?;
    let decision_id = format!("d{}_{}", decisions.len() + 1, now_ms());
    let decision = json!({
        "id": decision_id,
        "ownerRole": owner_role,
        "question": question,
        "options": [],
        "selected": null,
        "discussion": [],
        "userProposed": true,
    });
    decisions.push(decision.clone());
    recompute_status(&mut state);
    write_state(&state);
    crate::ws_hub::emit_to_renderers(store, "consensus_update", json!({ "state": state })).await;
    let message = format!("[Topic Board] 新議題：{question}\n請使用 topic_board_revise：\ndecisionId: {decision_id}\n先提出 2–4 個可選方案，再等待使用者選擇。");
    notify_role(owner_role, &message, store).await;
    Ok(json!({ "ok": true, "decision": decision }))
}

fn normalize_options(options: &Value, previous_options: Option<&Value>) -> Value {
    let normalized: Vec<Value> = options
        .as_array()
        .map(|arr| {
            arr.iter()
                .enumerate()
                .map(|(i, opt)| {
                    let text = opt.get("text").and_then(|v| v.as_str()).unwrap_or("");
                    let demo = opt
                        .get("demo")
                        .and_then(|v| v.as_str())
                        .map_or(Value::Null, |s| json!(s));
                    let demo_requested = if demo.is_null() {
                        previous_demo_requested(previous_options, text)
                    } else {
                        false
                    };
                    let mut normalized = json!({
                        "id": opt
                            .get("id")
                            .and_then(|v| v.as_str())
                            .map_or_else(|| format!("o{}", i + 1), ToString::to_string),
                        "text": text,
                        "demo": demo,
                        "recommended": opt
                            .get("recommended")
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false),
                    });
                    if demo_requested {
                        normalized["demoRequested"] = json!(true);
                    }
                    normalized
                })
                .collect()
        })
        .unwrap_or_default();
    json!(normalized)
}

fn previous_demo_requested(previous_options: Option<&Value>, text: &str) -> bool {
    previous_options
        .and_then(|v| v.as_array())
        .and_then(|arr| {
            arr.iter()
                .find(|opt| opt.get("text").and_then(|v| v.as_str()) == Some(text))
        })
        .and_then(|opt| opt.get("demoRequested"))
        .and_then(|v| v.as_bool())
        .unwrap_or(false)
}

async fn notify_role(role: &str, message: &str, store: &SessionStore) {
    let Some(rec) = store.find_by_role(role).await else {
        return;
    };
    let paste = format!("\x1b[200~{message}\x1b[201~");
    let result: Result<(), String> = async {
        rec.agent_write(&paste).await?;
        tokio::time::sleep(std::time::Duration::from_millis(150)).await;
        rec.agent_write("\r").await.map_err(|e| super::super::agent_detection::after_paste(e, false))
    }.await;
    if let Err(error) = result {
        if super::super::agent_detection::is_after_paste(&error) {
            log::warn!("[consensus] role={role}; text pasted but submission failed; inspect residual input before retry");
        } else if super::messaging::is_agent_blocked(&error) {
            log::warn!("[consensus] agent_blocked: role={role}; notification not submitted");
        } else {
            log::warn!("[consensus] role={role}; notification write failed");
        }
    }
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
