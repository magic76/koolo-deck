use serde_json::{json, Value};

use crate::tools::ToolDef;

pub fn tools() -> Vec<ToolDef> {
    vec![
        ToolDef {
            name: "explain_agent_state",
            description: "Explain screen-only agent state for a role (working, blocked, idle, done, unknown). Includes winning rule, source, region, limited matching text and all evaluated rules. Optional screen sample tests rules without changing the live screen. If blocked, ask the user to answer the prompt; never auto-approve or retry.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "role": {"type": "string"},
                    "screen": {"type": "string", "description": "Optional fixture text instead of live PTY screen."}
                },
                "required": ["role"]
            }),
        },
        ToolDef {
            name: "send_message",
            description: "Fire-and-forget to `to`: agent role, \"user\" (routes to app/Telegram), or \"tag:<name>\". 30s dedup. Blocking replies → send_message_and_wait. Task dispatch → handoff.\n\nNo broadcast: `to:\"*\"` is rejected. To reach several roles, call this once per role — a message every terminal receives pulls in agents the topic doesn't concern, and their replies feed back to you.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "to": { "type": "string", "description": "Role, \"user\", or \"tag:<name>\". \"*\" is rejected — call once per role instead." },
                    "content": { "type": "string", "description": "Message body. Use markdown formatting for readability: ## headings, **bold**, - lists, ```code blocks```." },
                    "priority": { "type": "string", "enum": ["normal", "urgent"], "description": "\"urgent\" flags the log entry." },
                    "replyTo": { "type": "number", "description": "Optional inbound message id you are replying to." },
                    "card": { "type": "string", "description": "Optional markdown card body for non-trivial replies." },
                    "image": { "type": "string", "description": "Optional absolute path to a PNG/JPG (< 8MB, .png/.jpg/.jpeg)." }
                },
                "required": ["to", "content"]
            }),
        },
        ToolDef {
            name: "send_message_and_wait",
            description: "Block until an agent replies or timeout. Returns `{ reply }` or `{ reply: null, timedOut: true }`. Never use with `to:\"user\"` — humans may take hours; use `send_message(to:\"user\")` + end your turn instead.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "to": { "type": "string", "description": "Role, or \"tag:<name>\" (tag targets reject expectCompletion). \"*\" is rejected." },
                    "content": { "type": "string", "description": "Message body." },
                    "priority": { "type": "string", "enum": ["normal", "urgent"] },
                    "replyTo": { "type": "number", "description": "Id of the message being replied to." },
                    "timeoutSeconds": { "type": "number", "description": "Default 300, max 3600." }
                },
                "required": ["to", "content"]
            }),
        },
        ToolDef {
            name: "check_inbox",
            description: "Pull worker completion events from report_done, oldest-first. Pass `cursor` (start 0, reuse returned `cursor`) for non-draining polling; omit cursor for legacy drain mode. Each event: `{ id, type:\"report\", role, status, taskId?, summary?, artifacts?, error? }`.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "cursor": { "type": "number", "description": "Last event id seen. Start at 0. Omit to use legacy drain." }
                }
            }),
        },
    ]
}

pub fn check_inbox_payload(args: &Value) -> Value {
    if args.get("cursor").and_then(|v| v.as_f64()).is_some() {
        json!({ "cursor": args.get("cursor").cloned().unwrap_or(Value::Null) })
    } else {
        json!({})
    }
}
