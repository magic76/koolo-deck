// stdio MCP server for ChatGPT desktop — bidirectional messaging bridge to
// crew-deck agents. Subset of mcp_proxy: send_message + read_terminal +
// check_inbox + list_roles. No spawn_worker, no handoff, no browser tools —
// ChatGPT cannot mutate crew state beyond sending messages and reading
// terminal output.
//
// Reuses the WS RPC protocol from mcp_proxy (ws.rs is copied verbatim so
// pty-server/ws_hub needs no changes):
//   connect → {"type":"mcp_init","sessionId":"chatgpt-bridge"}
//   request:  {"__mcp":true,"id":"<uuid>","type":"<tool>", ...params}
//   response: {"__mcp":true,"id":"<uuid>","data":...} | {"error":"..."}
//
// Env: CREW_DECK_SESSION_ID (default "chatgpt-bridge"), CREW_DECK_WS_URL
// (default ws://127.0.0.1:${CREW_DECK_PORT||18316}).
//
// register into ChatGPT desktop MCP config:
//   command: <this binary>
//   env: { CREW_DECK_WS_URL: "ws://127.0.0.1:18316" }

mod ws;

use std::io::Write;

use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, BufReader};

fn session_id() -> String {
    // Fixed virtual session id. Deliberately do NOT inherit
    // CREW_DECK_SESSION_ID from the environment — if this binary is launched
    // from inside an existing crew-deck terminal (e.g. during testing), the
    // env carries that terminal's real sessionId and the WS hub would treat
    // this bridge AS that role, breaking send_message (to==from_role) and
    // leaking the caller's identity. A constant id keeps the bridge a
    // distinct, role-less MCP client.
    "chatgpt-bridge".into()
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

fn is_notification(msg: &Value) -> bool {
    msg.get("method")
        .and_then(|m| m.as_str())
        .map(|m| m.starts_with("notifications/"))
        .unwrap_or(false)
}

// Tool list — four tools. Hand-written so we don't pull in the full
// 47-tool surface (and so descriptions can be tailored for an external
// ChatGPT user, not an in-terminal agent).
fn tool_list() -> Vec<Value> {
    vec![
        json!({
            "name": "send_message",
            "description": "Send a message to a crew-deck agent role (fire-and-forget). The agent receives it like an inbound chat message on its terminal. Use `to` = the role name (e.g. \"crew\", \"crew-dev\", \"be\"). Do NOT use `to:\"user\"` — that pings the human's phone; you ARE the human side here. Replies come back as inbox events — poll `check_inbox` to see them, or `read_terminal` to see what the agent is actually doing.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "to": { "type": "string", "description": "Agent role name to address (NOT \"user\")." },
                    "content": { "type": "string", "description": "Message body (plain text)." }
                },
                "required": ["to", "content"]
            }
        }),
        json!({
            "name": "read_terminal",
            "description": "Read the latest N lines of a crew-deck agent's terminal output. This shows what the agent is ACTUALLY doing right now — tool calls, code output, progress, errors — not just conversation messages. Use this after send_message to check if the agent received your message and what it's doing about it. Returns plain text (ANSI stripped). Default 50 lines, max 500.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "role": { "type": "string", "description": "Agent role name to read terminal output from." },
                    "lines": { "type": "number", "description": "Number of recent lines to return. Default 50, max 500." }
                },
                "required": ["role"]
            }
        }),
        json!({
            "name": "list_roles",
            "description": "List currently online crew-deck agent roles with their live status. Call this BEFORE send_message to confirm the exact role name (avoids speech-recognition mishearing the role). Returns a compact list: one line per role with name, online flag, idle seconds, and dispatch status. Use the `role` value verbatim in send_message `to`. Online = wsConnected true; a role present here but wsConnected false means its terminal exists but the WS dropped (likely restarting).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "include_memory": { "type": "boolean", "description": "If true, include a short memory snippet per role (what it does). Default false — keep output short for voice." }
                }
            }
        }),
        json!({
            "name": "check_inbox",
            "description": "Pull agent task-completion events (report_done). Use after asking an agent to do something — returns {id, role, status, summary, artifacts, error} entries. Pass `cursor` (start 0) for incremental polling; reuse the returned cursor.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "cursor": { "type": "number", "description": "Last event id seen. Start at 0. Omit for legacy drain." }
                }
            }
        }),
    ]
}

/// Compact the get_peers result into a voice-friendly text block: one line
/// per role. ChatGPT reads this aloud, so keep it short and put the role name
/// first (the part that matters for send_message `to`). Online status =
/// wsConnected; idle/dispatch fields help judge whether the role is busy.
fn format_roles(peers_resp: &Value, include_memory: bool) -> Value {
    let peers = match peers_resp.get("peers").and_then(|v| v.as_array()) {
        Some(a) => a,
        None => return serde_json::json!(peers_resp),
    };
    let mut lines: Vec<String> = Vec::with_capacity(peers.len());
    lines.push(format!("{} role(s) online:", peers.len()));
    for p in peers {
        let role = p.get("role").and_then(|v| v.as_str()).unwrap_or("?");
        let online = p.get("wsConnected").and_then(|v| v.as_bool()).unwrap_or(false);
        let idle = p.get("idleSeconds").and_then(|v| v.as_u64()).unwrap_or(0);
        let disp = p.get("dispatchStatus").and_then(|v| v.as_str()).unwrap_or("?");
        let status = if online { "online" } else { "ws-down" };
        let mut line = format!("- {role}: {status}, idle {idle}s, dispatch {disp}");
        if include_memory {
            if let Some(snip) = p.get("memorySnippet").and_then(|v| v.as_str()) {
                if !snip.is_empty() {
                    let snip = snip.chars().take(140).collect::<String>();
                    line.push_str(&format!(" — {snip}"));
                }
            }
        }
        lines.push(line);
    }
    Value::String(lines.join("\n"))
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let sid = session_id();
    eprintln!("[mcp_proxy_chatgpt] starting (session={sid})");
    let ws = ws::WsClient::spawn(sid.clone());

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
                write_response(
                    &id,
                    json!({
                        "protocolVersion": "2024-11-05",
                        "capabilities": { "tools": {} },
                        "serverInfo": { "name": "crew-chatgpt", "version": "1.0.0" }
                    }),
                );
            }
            "notifications/initialized" => {}
            "tools/list" => {
                write_response(&id, json!({ "tools": tool_list() }));
            }
            "tools/call" => {
                let params = msg.get("params").cloned().unwrap_or(Value::Null);
                let name = params
                    .get("name")
                    .and_then(|n| n.as_str())
                    .unwrap_or("")
                    .to_string();
                let args = params.get("arguments").cloned().unwrap_or(Value::Null);

                if name.is_empty() {
                    write_error(&id, -32602, "tools/call requires 'name'");
                    continue;
                }

                // Whitelist — any other tool name is rejected so ChatGPT
                // cannot reach spawn_worker / handoff / browser tools even
                // if it invents the name.
                let result: Result<Value, String> = match name.as_str() {
                    "send_message" => ws.request("send_message", args).await,
                    "read_terminal" => ws.request("read_terminal_output", args).await,
                    "check_inbox" => ws.request("check_inbox", args).await,
                    "list_roles" => {
                        let include_memory = args
                            .get("include_memory")
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false);
                        let req = json!({ "include_memory": include_memory });
                        match ws.request("get_peers", req).await {
                            Ok(d) => Ok(format_roles(&d, include_memory)),
                            Err(e) => Err(e),
                        }
                    }
                    other => Err(format!("tool not allowed: {other}")),
                };

                match result {
                    Ok(d) => {
                        let text = match &d {
                            Value::String(s) => s.clone(),
                            _ => serde_json::to_string_pretty(&d)
                                .unwrap_or_else(|_| d.to_string()),
                        };
                        write_response(
                            &id,
                            json!({ "content": [{ "type": "text", "text": text }] }),
                        );
                    }
                    Err(e) => write_error(&id, -32603, &e),
                }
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
