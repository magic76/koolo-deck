use serde_json::{json, Value};

use crate::tools::ToolDef;

pub fn tools() -> Vec<ToolDef> {
    vec![
        ToolDef {
            name: "send_message",
            description: "Fire-and-forget to `to`: an agent role, `user`, `tag:<name>`, or `*` (broadcast). Messages to `user` are recorded in the app and sent through the configured Telegram bot when enabled; there is no inbound Telegram chat routing. 30s dedup. Blocking replies → send_message_and_wait. Task dispatch → handoff.\n\nFor `user` messages, keep text concise and readable on a phone. Use `card` as the alternate text body for a non-trivial message; Telegram displays it as plain text. For long code, diffs, or tables, upload an image with `image` and give it a short `content` caption. Large captions are sent as follow-up text. If Telegram is disabled, the message remains in the app log and `delivered` is 0.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "to": { "type": "string", "description": "Agent role, `user`, `tag:<name>`, or `*`. User notifications use Telegram when enabled." },
                    "content": { "type": "string", "description": "Message body — required even when card/image is set. Telegram displays plain text. When `image` is set, this is the caption." },
                    "priority": { "type": "string", "enum": ["normal", "urgent"], "description": "\"urgent\" flags the log entry." },
                    "replyTo": { "type": "number", "description": "Optional message id to include in the app message log and agent-to-agent framing. Telegram does not thread incoming replies." },
                    "card": { "type": "string", "description": "Optional alternate text body for non-trivial user notifications. If omitted, `content` is sent. Markdown is delivered as plain text. Ignored when `image` is also set." },
                    "image": { "type": "string", "description": "Optional absolute path to a PNG/JPG. When `to:\"user\"`, uploads the image through Telegram with `content` as the caption. Use for long code, diffs, ANSI output, or tables that are hard to read on a phone. For example, write output to a terminal and capture it, or use an existing image. Takes precedence over `card`." }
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
                    "to": { "type": "string", "description": "Role, \"tag:<name>\", or \"*\"." },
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
