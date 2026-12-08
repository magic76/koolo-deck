// stdio MCP server — replaces mcp-bridge.cjs.
//
// JSON-RPC 2.0 over stdin/stdout (newline-delimited). Implements the MCP
// methods the TS bridge exposed: initialize, notifications/initialized,
// tools/list, tools/call. No resources/prompts (capabilities not advertised).
//
// When CREW_DECK_SESSION_ID is unset the bridge starts as an EMPTY MCP server
// (tools/list returns []) — matches the TS behavior so Claude Code doesn't
// show a disconnect warning when run outside a Crew Deck terminal.

mod dispatch;
mod tools;
mod ws;

use std::io::Write;

use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, BufReader};

fn session_id() -> String {
    std::env::var("CREW_DECK_SESSION_ID")
        .ok()
        .filter(|s| !s.is_empty())
        .or_else(|| {
            std::env::var("CLAUDE_SESSION_ID")
                .ok()
                .filter(|s| !s.is_empty())
        })
        .unwrap_or_default()
}

fn write_response(id: &Value, result: Value) {
    let resp = json!({ "jsonrpc": "2.0", "id": id, "result": result });
    let s = serde_json::to_string(&resp).unwrap();
    let mut out = std::io::stdout().lock();
    let _ = out.write_all(s.as_bytes());
    let _ = out.write_all(b"\n");
    let _ = out.flush();
}

fn write_error(id: &Value, code: i64, message: &str) {
    let resp = json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } });
    let s = serde_json::to_string(&resp).unwrap();
    let mut out = std::io::stdout().lock();
    let _ = out.write_all(s.as_bytes());
    let _ = out.write_all(b"\n");
    let _ = out.flush();
}

// notifications carry no id and expect no response.
fn is_notification(msg: &Value) -> bool {
    msg.get("method")
        .and_then(|m| m.as_str())
        .map(|m| m.starts_with("notifications/"))
        .unwrap_or(false)
}

// Antigravity >=1.4.4 reports both IDs in params._meta. Do not accept a
// tool argument that merely looks like metadata, or a child conversation.
fn agy_root_conversation(params: &Value) -> Option<String> {
    let meta = params.get("_meta")?;
    let id = meta.get("antigravity.google/conversation_id")?.as_str()?;
    let root = meta.get("antigravity.google/root_conversation_id")?.as_str()?;
    let id = uuid::Uuid::parse_str(id).ok()?;
    let root = uuid::Uuid::parse_str(root).ok()?;
    (id == root && !id.is_nil()).then(|| id.to_string())
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let sid = session_id();
    let ws = if !sid.is_empty() {
        eprintln!("[mcp_proxy] spawning WS client (session={sid})");
        Some(ws::WsClient::spawn(sid))
    } else {
        eprintln!("[mcp_proxy] no CREW_DECK_SESSION_ID; running as empty MCP server");
        None
    };

    let stdin = tokio::io::stdin();
    let mut reader = BufReader::new(stdin);
    let mut line = String::new();

    loop {
        line.clear();
        let n = reader.read_line(&mut line).await?;
        if n == 0 {
            break;
        }
        let trimmed = line.trim_end_matches(['\n', '\r']);
        if trimmed.is_empty() {
            continue;
        }
        let msg: Value = match serde_json::from_str(trimmed) {
            Ok(v) => v,
            Err(_) => continue,
        };
        let id = msg.get("id").cloned().unwrap_or(Value::Null);
        let method = match msg.get("method").and_then(|m| m.as_str()) {
            Some(m) => m.to_string(),
            None => continue,
        };

        match method.as_str() {
            "initialize" => {
                let result = json!({
                    "protocolVersion": "2024-11-05",
                    "capabilities": { "tools": {} },
                    "serverInfo": { "name": "crew", "version": "1.0.0" }
                });
                write_response(&id, result);
            }
            "notifications/initialized" => {
                // no response
            }
            "tools/list" => {
                let has_companion = match &ws {
                    Some(w) => match w.request("has_companion", json!({})).await {
                        Ok(v) => v.get("connected").and_then(|c| c.as_bool()).unwrap_or(false),
                        Err(_) => false,
                    },
                    None => false,
                };
                let tools: Vec<Value> = tools::all_tools_filtered(has_companion)
                    .iter()
                    .map(|t| {
                        json!({
                            "name": t.name,
                            "description": t.description,
                            "inputSchema": t.input_schema,
                        })
                    })
                    .collect();
                write_response(&id, json!({ "tools": tools }));
            }
            "tools/call" => {
                let params = msg.get("params").cloned().unwrap_or(Value::Null);
                let name = params
                    .get("name")
                    .and_then(|n| n.as_str())
                    .unwrap_or("")
                    .to_string();
                let args = params.get("arguments").cloned().unwrap_or(Value::Null);

                // Agy metadata belongs to the JSON-RPC params, not arguments.
                // Missing/child metadata must never clear the saved role ID.
                if let (Some(w), Some(conversation)) = (&ws, agy_root_conversation(&params)) {
                    w.report_agy_conversation(&conversation).await;
                }

                // Forward codex rollout _meta threadId (best-effort, deduped in dispatch).
                if let Some(w) = &ws {
                    if let Some(meta) = args.get("_meta") {
                        let tid = meta.get("threadId").and_then(|v| v.as_str()).or_else(|| {
                            meta.get("x-codex-turn-metadata")
                                .and_then(|v| v.get("thread_id"))
                                .and_then(|v| v.as_str())
                        });
                        if let Some(tid) = tid {
                            w.report_codex_thread(tid).await;
                        }
                    }
                }

                if name.is_empty() {
                    write_error(&id, -32602, "tools/call requires 'name'");
                    continue;
                }
                let ws_ref = match &ws {
                    Some(w) => w,
                    None => {
                        write_error(&id, -32603, "Not connected to pty-server");
                        continue;
                    }
                };
                let out = dispatch::dispatch_tool(&name, args, ws_ref).await;
                let content: Vec<Value> = out
                    .content
                    .iter()
                    .map(|c| match c {
                        tools::Content::Text(t) => json!({ "type": "text", "text": t }),
                        tools::Content::Image { data, mime } => json!({
                            "type": "image",
                            "data": data,
                            "mimeType": mime,
                        }),
                    })
                    .collect();
                let mut result = json!({ "content": content });
                if out.is_error {
                    result["isError"] = json!(true);
                }
                write_response(&id, result);
            }
            _ => {
                if !is_notification(&msg) {
                    write_error(&id, -32601, &format!("method not found: {method}"));
                }
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod agy_tests {
    use super::*;
    const ROOT: &str = "055a398f-db14-4c5f-abbb-1bf03f8120a7";
    const CHILD: &str = "155a398f-db14-4c5f-abbb-1bf03f8120a7";
    fn meta(id: &str, root: &str) -> Value {
        json!({"antigravity.google/conversation_id":id,"antigravity.google/root_conversation_id":root})
    }
    #[test]
    fn binds_only_confirmed_root_metadata() {
        assert_eq!(agy_root_conversation(&json!({"_meta":meta(ROOT,ROOT)})).as_deref(),Some(ROOT));
        assert!(agy_root_conversation(&json!({"_meta":meta(CHILD,ROOT)})).is_none());
        assert!(agy_root_conversation(&json!({"arguments":{"_meta":meta(ROOT,ROOT)}})).is_none());
        assert!(agy_root_conversation(&json!({"_meta":{"antigravity.google/conversation_id":ROOT}})).is_none());
        assert!(agy_root_conversation(&json!({"_meta":meta("deck-session","deck-session")})).is_none());
        assert!(agy_root_conversation(&json!({})).is_none());
    }
}
