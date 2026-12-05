// tools/call dispatch — 47 arms, mirroring the TS bridge handlers.

use serde_json::{json, Value};

use crate::tools::{error_out, text_out, text_out_str, Content, ToolOutput};
use crate::ws::WsClient;

pub async fn dispatch_tool(name: &str, args: Value, ws: &WsClient) -> ToolOutput {
    match name {
        "spawn_worker" => {
            let (op, payload) = crate::tools::tools_core::spawn_worker_payload(&args);
            match ws.request(&op, payload).await {
                Ok(d) => text_out(d),
                Err(e) => error_out(e),
            }
        }
        "kill_worker" => {
            let p = json!({ "roleName": args.get("roleName").cloned().unwrap_or(Value::Null) });
            match ws.request("kill_worker", p).await {
                Ok(d) => text_out(d),
                Err(e) => error_out(e),
            }
        }
        "update_role_config" => {
            let p = if let Some(o) = args.as_object() {
                Value::Object(o.clone())
            } else {
                json!({})
            };
            match ws.request("update_role_config", p).await {
                Ok(d) => text_out(d),
                Err(e) => error_out(e),
            }
        }
        "debug_origin" => match ws.request("debug_origin", json!({})).await {
            Ok(d) => text_out(d),
            Err(e) => error_out(e),
        },
        "introspect_deck" => match ws.request("introspect_deck", args.clone()).await {
            Ok(d) => text_out(d),
            Err(e) => error_out(e),
        },
        "screenshot" => {
            let target = args.get("target").and_then(|v| v.as_str()).unwrap_or("");
            let res = if target == "desktop" {
                ws.request("capture_desktop", json!({})).await
            } else {
                ws.request("capture_region", json!({})).await
            };
            match res {
                Ok(d) => image_out(
                    d,
                    "image/png",
                    if target == "desktop" {
                        "No image returned (Screen Recording permission?)"
                    } else {
                        "No region set or screenshot failed. Ask the user to click ✏️ and drag a box."
                    },
                ),
                Err(e) => error_out(e),
            }
        }
        "show_card" => {
            let component = args.get("component").and_then(|v| v.as_str()).is_some();
            let html = args.get("html").and_then(|v| v.as_str()).is_some();
            let markdown = args.get("markdown").and_then(|v| v.as_str()).is_some_and(|m| !m.trim().is_empty());
            if !component && !html && !markdown {
                return ToolOutput {
                    content: vec![Content::Text(
                        "Error: pass `markdown`, or `component` + `props`, or `html`".into(),
                    )],
                    is_error: true,
                };
            }
            let p = json!({
                "component": args.get("component").cloned().unwrap_or(Value::Null),
                "props": args.get("props").cloned().unwrap_or(Value::Null),
                "html": args.get("html").cloned().unwrap_or(Value::Null),
                "markdown": args.get("markdown").cloned().unwrap_or(Value::Null),
                "title": args.get("title").and_then(|v| v.as_str()).unwrap_or("").to_string(),
            });
            match ws.request("show_card", p).await {
                Ok(_) if markdown => text_out_str("Card saved on your role and opened for the user.".into()),
                Ok(_) => text_out_str("Card shown.".into()),
                Err(e) => error_out(e),
            }
        }

        "send_message" => match ws.request("send_message", args).await {
            Ok(d) => text_out(d),
            Err(e) => error_out(e),
        },
        "send_message_and_wait" => match ws.request("send_message_and_wait", args).await {
            Ok(d) => text_out(d),
            Err(e) => error_out(e),
        },
        "check_inbox" => {
            let p = crate::tools::tools_messaging::check_inbox_payload(&args);
            match ws.request("check_inbox", p).await {
                Ok(d) => text_out(d),
                Err(e) => error_out(e),
            }
        }

        "handoff" => match ws.request("handoff", args).await {
            Ok(d) => text_out(d),
            Err(e) => error_out(e),
        },
        "remember" => match ws.request("remember", args).await {
            Ok(d) => text_out(d),
            Err(e) => error_out(e),
        },
        "recall" => match ws.request("recall", args).await {
            Ok(d) => text_out(d),
            Err(e) => error_out(e),
        },
        "load_my_persona" => match ws.request("recall", json!({})).await {
            Ok(d) => text_out(d),
            Err(e) => error_out(e),
        },
        "memory_audit" => match ws.request("memory_audit", json!({})).await {
            Ok(d) => text_out(d),
            Err(e) => error_out(e),
        },
        "get_peers" => match ws.request("get_peers", json!({})).await {
            Ok(d) => text_out(d),
            Err(e) => error_out(e),
        },
        "get_dispatches" => {
            let p = json!({ "includeCompleted": args.get("includeCompleted").cloned().unwrap_or(Value::Null) });
            match ws.request("get_dispatches", p).await {
                Ok(d) => text_out(d),
                Err(e) => error_out(e),
            }
        }
        "report_done" => match ws.request("report_done", args).await {
            Ok(d) => text_out(d),
            Err(e) => error_out(e),
        },

        "plan" => {
            let p = json!({ "goal": args.get("goal").cloned().unwrap_or(Value::Null), "steps": args.get("steps").cloned().unwrap_or(Value::Null) });
            match ws.request("plan", p).await {
                Ok(d) => text_out(d),
                Err(e) => error_out(e),
            }
        }
        "append_plan_step" => {
            let p = crate::tools::tools_plans::append_plan_step_payload(&args);
            match ws.request("append_plan_step", p).await {
                Ok(d) => text_out(d),
                Err(e) => error_out(e),
            }
        }
        "abort_plan" => {
            let p = json!({ "planId": args.get("planId").cloned().unwrap_or(Value::Null), "reason": args.get("reason").cloned().unwrap_or(Value::Null) });
            match ws.request("abort_plan", p).await {
                Ok(d) => text_out(d),
                Err(e) => error_out(e),
            }
        }

        "highlight_component" => {
            let p = crate::tools::tools_browser::highlight_payload(&args);
            match ws.request("evaluate_script", p).await {
                Ok(d) => text_out(d),
                Err(e) => error_out(e),
            }
        }
        "mock_api" => match crate::tools::tools_browser::mock_api_payload(&args) {
            Some((t, p)) => match ws.request(&t, p).await {
                Ok(d) => text_out(d),
                Err(e) => error_out(e),
            },
            None => ToolOutput {
                content: vec![Content::Text("Error: pass pattern OR regex".into())],
                is_error: true,
            },
        },
        "triage" => {
            let page = ws.request("get_current_page", json!({}));
            let console = ws.request("get_console_errors", json!({}));
            let api = ws.request(
                "get_api_requests",
                json!({ "statusFilter": "error", "limit": 10 }),
            );
            let snippet = ws.request("get_page_content", json!({}));
            let (r_page, r_console, r_api, r_snip) = tokio::join!(page, console, api, snippet);
            let mut errors = serde_json::Map::new();
            let page_v = wrap_err(r_page, "get_current_page", &mut errors);
            let console_v = wrap_err(r_console, "get_console_errors", &mut errors);
            let api_v = wrap_err(r_api, "get_api_requests", &mut errors);
            let snip_v = wrap_err(r_snip, "get_page_content", &mut errors);
            let mut out = json!({ "page": page_v, "consoleErrors": console_v, "apiErrors": api_v });
            if let Value::String(s) = &snip_v {
                if s.len() > 2048 {
                    let head = s.chars().take(2048).collect::<String>();
                    out["pageSnippet"] = json!(format!(
                        "{}\n\n... (+{} bytes, use get_page_content for full)",
                        head,
                        s.len() - 2048
                    ));
                } else {
                    out["pageSnippet"] = json!(s);
                }
            } else {
                out["pageSnippet"] = snip_v;
            }
            if !errors.is_empty() {
                out["errors"] = Value::Object(errors);
            }
            text_out(out)
        }
        "navigate_to" => {
            let p = json!({ "url": args.get("url").cloned().unwrap_or(Value::Null) });
            match ws.request("navigate_to", p).await {
                Ok(d) => text_out(d),
                Err(e) => error_out(e),
            }
        }
        "get_current_page" => match ws.request("get_current_page", json!({})).await {
            Ok(d) => text_out(d),
            Err(e) => error_out(e),
        },
        "get_page_content" => {
            let p = json!({ "selector": args.get("selector").cloned().unwrap_or(Value::Null) });
            match ws.request("get_page_content", p).await {
                Ok(d) => text_out(d),
                Err(e) => error_out(e),
            }
        }
        "get_console_errors" => match ws.request("get_console_errors", json!({})).await {
            Ok(d) => text_out(d),
            Err(e) => error_out(e),
        },
        "take_screenshot" => match ws.request("take_screenshot", json!({})).await {
            Ok(d) => {
                let (data_url, url, ts) = match &d {
                    Value::String(s) => (s.clone(), String::new(), String::new()),
                    _ => (
                        d.get("dataUrl")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string(),
                        d.get("url")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string(),
                        d.get("timestamp")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string(),
                    ),
                };
                let base64 = if let Some(stripped) = data_url.strip_prefix("data:") {
                    stripped
                        .split_once(',')
                        .map(|(_, b)| b.to_string())
                        .unwrap_or(data_url.clone())
                } else {
                    data_url.clone()
                };
                let meta = if !url.is_empty() || !ts.is_empty() {
                    format!(
                        "Captured from: {}\nAt: {}",
                        if url.is_empty() {
                            "(unknown URL)"
                        } else {
                            &url
                        },
                        if ts.is_empty() { "(no timestamp)" } else { &ts }
                    )
                } else {
                    "Captured (no URL/timestamp — extension may be out of date).".into()
                };
                if base64.is_empty() {
                    error_out("No image returned".into())
                } else {
                    ToolOutput {
                        content: vec![
                            Content::Text(meta),
                            Content::Image {
                                data: base64,
                                mime: "image/jpeg",
                            },
                        ],
                        is_error: false,
                    }
                }
            }
            Err(e) => error_out(e),
        },
        "query_selector" => {
            let p = json!({ "selector": args.get("selector").cloned().unwrap_or(Value::Null) });
            match ws.request("query_selector", p).await {
                Ok(d) => text_out(d),
                Err(e) => error_out(e),
            }
        }
        "get_open_tabs" => match ws.request("get_open_tabs", json!({})).await {
            Ok(d) => text_out(d),
            Err(e) => error_out(e),
        },
        "use_tab" => {
            let p = json!({ "tabId": args.get("tabId").cloned().unwrap_or(Value::Null) });
            match ws.request("use_tab", p).await {
                Ok(d) => text_out(d),
                Err(e) => error_out(e),
            }
        }
        "get_api_requests" => {
            let p = json!({
                "urlPattern": args.get("urlPattern").cloned().unwrap_or(Value::Null),
                "method": args.get("method").cloned().unwrap_or(Value::Null),
                "statusFilter": args.get("statusFilter").cloned().unwrap_or(Value::Null),
                "limit": args.get("limit").cloned().unwrap_or(Value::Null),
            });
            match ws.request("get_api_requests", p).await {
                Ok(d) => text_out(d),
                Err(e) => error_out(e),
            }
        }
        "capture_api_response" => {
            let url_pat = args.get("urlPattern").and_then(|v| v.as_str()).is_some();
            let has_idx = args.get("index").and_then(|v| v.as_f64()).is_some();
            if !url_pat && !has_idx {
                return ToolOutput {
                    content: vec![Content::Text("Error: pass urlPattern or index".into())],
                    is_error: true,
                };
            }
            let p = json!({ "urlPattern": args.get("urlPattern").cloned().unwrap_or(Value::Null), "index": args.get("index").cloned().unwrap_or(Value::Null) });
            match ws.request("capture_api_response", p).await {
                Ok(d) => text_out(d),
                Err(e) => error_out(e),
            }
        }
        "fill_input" => {
            let p = json!({
                "selector": args.get("selector").cloned().unwrap_or(Value::Null),
                "value": args.get("value").cloned().unwrap_or(Value::Null),
                "scope": args.get("scope").cloned().unwrap_or(Value::Null),
            });
            match ws.request("fill_input", p).await {
                Ok(d) => text_out(d),
                Err(e) => error_out(e),
            }
        }
        "click_element" => {
            let p = json!({ "selector": args.get("selector").cloned().unwrap_or(Value::Null) });
            match ws.request("click_element", p).await {
                Ok(d) => text_out(d),
                Err(e) => error_out(e),
            }
        }
        "select_option" => {
            let p = json!({
                "selector": args.get("selector").cloned().unwrap_or(Value::Null),
                "label": args.get("label").cloned().unwrap_or(Value::Null),
                "scope": args.get("scope").cloned().unwrap_or(Value::Null),
                "values": args.get("values").cloned().unwrap_or(Value::Null),
            });
            match ws.request("select_option", p).await {
                Ok(d) => text_out(d),
                Err(e) => error_out(e),
            }
        }
        "qa_use_headers" => {
            let p = json!({
                "profile": args.get("profile").cloned().unwrap_or(Value::Null),
                "headers": args.get("headers").cloned().unwrap_or(Value::Null),
                "replace": args.get("replace").cloned().unwrap_or(Value::Null),
            });
            match ws.request("qa_use_headers", p).await {
                Ok(d) => text_out(d),
                Err(e) => error_out(e),
            }
        }
        "browser_call" => {
            let arr = args.get("args").cloned().unwrap_or_else(|| json!([]));
            let p =
                json!({ "name": args.get("name").cloned().unwrap_or(Value::Null), "args": arr });
            match ws.request("browser_call", p).await {
                Ok(d) => text_out(d),
                Err(e) => error_out(e),
            }
        }
        "inspect_react" => {
            let p = json!({
                "selector": args.get("selector").cloned().unwrap_or(Value::Null),
                "componentName": args.get("componentName").cloned().unwrap_or(Value::Null),
                "handle": args.get("handle").cloned().unwrap_or(Value::Null),
                "depth": args.get("depth").cloned().unwrap_or(Value::Null),
                "returnTrail": args.get("returnTrail").cloned().unwrap_or(Value::Null),
            });
            match ws.request("inspect_react", p).await {
                Ok(d) => text_out(d),
                Err(e) => error_out(e),
            }
        }
        "inspect_source" => {
            let p = json!({ "selector": args.get("selector").cloned().unwrap_or(Value::Null) });
            match ws.request("inspect_source", p).await {
                Ok(d) => text_out(d),
                Err(e) => error_out(e),
            }
        }
        "mutate_react" => {
            let has_handle = args.get("handle").and_then(|v| v.as_str()).is_some();
            let has_sel = args.get("selector").and_then(|v| v.as_str()).is_some();
            if !has_handle && !has_sel {
                return ToolOutput {
                    content: vec![Content::Text("Error: pass handle or selector".into())],
                    is_error: true,
                };
            }
            let has_hook = args.get("hookIndex").and_then(|v| v.as_f64()).is_some();
            let has_key = args.get("stateKey").and_then(|v| v.as_str()).is_some();
            let val_is_obj = args.get("value").map(|v| v.is_object()).unwrap_or(false);
            if !has_hook && !has_key && !val_is_obj {
                return ToolOutput { content: vec![Content::Text("Error: pass hookIndex (function), stateKey (class), or value as object (context provider merge)".into())], is_error: true };
            }
            let p = json!({
                "handle": args.get("handle").cloned().unwrap_or(Value::Null),
                "selector": args.get("selector").cloned().unwrap_or(Value::Null),
                "hookIndex": args.get("hookIndex").cloned().unwrap_or(Value::Null),
                "stateKey": args.get("stateKey").cloned().unwrap_or(Value::Null),
                "value": args.get("value").cloned().unwrap_or(Value::Null),
            });
            match ws.request("mutate_react", p).await {
                Ok(d) => text_out(d),
                Err(e) => error_out(e),
            }
        }
        "evaluate_script" => {
            let arr = args.get("args").cloned().unwrap_or_else(|| json!([]));
            let p = json!({ "function": args.get("function").cloned().unwrap_or(Value::Null), "args": arr });
            match ws.request("evaluate_script", p).await {
                Ok(d) => text_out(d),
                Err(e) => error_out(e),
            }
        }
        "extract_browser_auth" => {
            let p =
                json!({ "extraDomains": args.get("extraDomains").cloned().unwrap_or(Value::Null) });
            match ws.request("extract_browser_auth", p).await {
                Ok(d) => text_out(d),
                Err(e) => error_out(e),
            }
        }
        "browser_help" => {
            let ops = crate::tools::tools_browser::browser_help_ops();
            text_out(json!({ "ops": ops, "total": 22, "requiresCompanion": true }))
        }

        "companion_guide" => text_out_str(crate::tools::tools_companion::guide_text().to_string()),

        "topic_board_push" => {
            let p = json!({ "question": args.get("question").cloned().unwrap_or(Value::Null), "options": args.get("options").cloned().unwrap_or(Value::Null) });
            match ws.request("topic_board_push", p).await {
                Ok(d) => text_out(d),
                Err(e) => error_out(e),
            }
        }
        "topic_board_answer" => {
            let p = json!({ "decisionId": args.get("decisionId").cloned().unwrap_or(Value::Null), "text": args.get("text").cloned().unwrap_or(Value::Null) });
            match ws.request("topic_board_answer", p).await {
                Ok(d) => text_out(d),
                Err(e) => error_out(e),
            }
        }
        "topic_board_revise" => {
            let p = json!({ "decisionId": args.get("decisionId").cloned().unwrap_or(Value::Null), "options": args.get("options").cloned().unwrap_or(Value::Null) });
            match ws.request("topic_board_revise", p).await {
                Ok(d) => text_out(d),
                Err(e) => error_out(e),
            }
        }
        "topic_board_get" => match ws.request("topic_board_get", json!({})).await {
            Ok(d) => text_out(d),
            Err(e) => error_out(e),
        },
        "topic_board_user_propose" => match ws.request("topic_board_user_propose", args).await {
            Ok(d) => text_out(d),
            Err(e) => error_out(e),
        },
        "consensus_select" | "consensus_unselect" | "consensus_discuss" | "consensus_clear"
        | "consensus_check" | "consensus_reset" => match ws.request(name, args).await {
            Ok(d) => text_out(d),
            Err(e) => error_out(e),
        },
        "list_terminals" => match ws.request("list_terminals", json!({})).await {
            Ok(d) => text_out(d),
            Err(e) => error_out(e),
        },
        "read_terminal_output" => match ws.request("read_terminal_output", args).await {
            Ok(d) => text_out(d),
            Err(e) => error_out(e),
        },
        "write_to_terminal" => match ws.request("write_to_terminal", args).await {
            Ok(d) => text_out(d),
            Err(e) => error_out(e),
        },
        "list_plans" => match ws.request("list_plans", json!({})).await {
            Ok(d) => text_out(d),
            Err(e) => error_out(e),
        },
        "get_plan" => match ws.request("get_plan", args).await {
            Ok(d) => text_out(d),
            Err(e) => error_out(e),
        },
        "approve_plan" => match ws.request("approve_plan", args).await {
            Ok(d) => text_out(d),
            Err(e) => error_out(e),
        },
        "delete_plan" => match ws.request("delete_plan", args).await {
            Ok(d) => text_out(d),
            Err(e) => error_out(e),
        },
        "undelete_plan" => match ws.request("undelete_plan", args).await {
            Ok(d) => text_out(d),
            Err(e) => error_out(e),
        },
        "purge_deleted_plan" => match ws.request("purge_deleted_plan", args).await {
            Ok(d) => text_out(d),
            Err(e) => error_out(e),
        },
        "mark_step_done" => match ws.request("mark_step_done", args).await {
            Ok(d) => text_out(d),
            Err(e) => error_out(e),
        },
        "clear_finished_plans" => match ws.request("clear_finished_plans", json!({})).await {
            Ok(d) => text_out(d),
            Err(e) => error_out(e),
        },
        "edit_plan_draft" => match ws.request("edit_plan_draft", args).await {
            Ok(d) => text_out(d),
            Err(e) => error_out(e),
        },
        "plan_from_user" => match ws.request("plan_from_user", args).await {
            Ok(d) => text_out(d),
            Err(e) => error_out(e),
        },
        "read_thread" => match ws.request("read_thread", args).await {
            Ok(d) => text_out(d),
            Err(e) => error_out(e),
        },
        "search_messages" => match ws.request("search_messages", args).await {
            Ok(d) => text_out(d),
            Err(e) => error_out(e),
        },
        "search_archive" => match ws.request("search_archive", args).await {
            Ok(d) => text_out(d),
            Err(e) => error_out(e),
        },
        "read_session_archive" => match ws.request("read_session_archive", args).await {
            Ok(d) => text_out(d),
            Err(e) => error_out(e),
        },
        "retro_generate" => match ws.request("retro_generate", args).await {
            Ok(d) => text_out(d),
            Err(e) => error_out(e),
        },
        "wait_for_marker" => match ws.request("wait_for_marker", args).await {
            Ok(d) => text_out(d),
            Err(e) => error_out(e),
        },
        "wait_for_many_markers" => match ws.request("wait_for_many_markers", args).await {
            Ok(d) => text_out(d),
            Err(e) => error_out(e),
        },
        "emit_progress" => match ws.request("emit_progress", args).await {
            Ok(d) => text_out(d),
            Err(e) => error_out(e),
        },
        "get_progress" => match ws.request("get_progress", args).await {
            Ok(d) => text_out(d),
            Err(e) => error_out(e),
        },
        "spawn_adhoc_worker" => match ws.request("spawn_adhoc_worker", args).await {
            Ok(d) => text_out(d),
            Err(e) => error_out(e),
        },

        _ => error_out(format!("unknown tool: {name}")),
    }
}

fn image_out(data: Value, mime: &'static str, empty_msg: &str) -> ToolOutput {
    let base64 = match &data {
        Value::String(s) => s.clone(),
        _ => data
            .get("base64")
            .or_else(|| data.get("image"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
    };
    if base64.is_empty() {
        return ToolOutput {
            content: vec![Content::Text(format!("Error: {empty_msg}"))],
            is_error: true,
        };
    }
    ToolOutput {
        content: vec![Content::Image { data: base64, mime }],
        is_error: false,
    }
}

fn wrap_err(
    r: Result<Value, String>,
    name: &str,
    errors: &mut serde_json::Map<String, Value>,
) -> Value {
    match r {
        Ok(v) => v,
        Err(e) => {
            errors.insert(name.to_string(), json!(e));
            Value::Null
        }
    }
}
