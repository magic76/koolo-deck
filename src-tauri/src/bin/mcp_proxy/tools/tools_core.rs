use serde_json::{json, Value};

use crate::tools::ToolDef;

pub fn tools() -> Vec<ToolDef> {
    vec![
        ToolDef {
            name: "spawn_worker",
            description: "Open a terminal for a role. Reuses if already running. Ad-hoc mode if `cwd` provided (no role config needed); pre-configured otherwise.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "roleName": { "type": "string", "description": "Role name." },
                    "cwd": { "type": "string", "description": "Absolute cwd. Presence switches to ad-hoc mode." },
                    "systemContext": { "type": "string", "description": "Ad-hoc only: first-prompt injection." },
                    "startCommand": { "type": "string", "description": "Ad-hoc only: default \"claude --continue\". Also \"codex\", \"bash\"." }
                },
                "required": ["roleName"]
            }),
        },
        ToolDef {
            name: "kill_worker",
            description: "Terminate a worker terminal by role. PTY + session killed.",
            input_schema: json!({
                "type": "object",
                "properties": { "roleName": { "type": "string", "description": "Role to kill." } },
                "required": ["roleName"]
            }),
        },
        ToolDef {
            name: "update_role_config",
            description: "Update a role's configuration (systemContext, model, startCommand, cwd, avatar, tag, claudeFlags). Only provided fields are changed; omitted fields stay unchanged. The role must already exist in Agent Roles.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "roleName": { "type": "string", "description": "Role to update. Must match an existing configured role." },
                    "systemContext": { "type": "string", "description": "New system context / persona for the role." },
                    "model": { "type": "string", "description": "Model identifier (e.g. \"sonnet\")." },
                    "startCommand": { "type": "string", "description": "Shell command to launch the agent (e.g. \"claude\")." },
                    "cwd": { "type": "string", "description": "Working directory for the role." },
                    "avatar": { "type": "string", "description": "Emoji or sprite name for sidebar display." },
                    "tag": { "type": "string", "description": "Tag for grouping (e.g. \"worker\")." },
                    "claudeFlags": { "type": "string", "description": "Extra CLI flags appended to the claude invocation." }
                },
                "required": ["roleName"]
            }),
        },
        ToolDef {
            name: "debug_origin",
            description: "Debug browser origin allowlist. Returns state.json origins and current chrome.storage.local state. No browser routing — handled by pty-server directly.",
            input_schema: json!({ "type": "object", "properties": {} }),
        },
        ToolDef {
            name: "screenshot",
            description: "Capture a screenshot of the full desktop or the user-selected monitoring box. For browser tab screenshots, use the browser `take_screenshot` tool instead.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "target": { "type": "string", "enum": ["desktop", "region"], "description": "\"desktop\" = full screen via Electron desktopCapturer; \"region\" = user-selected ✏️ monitoring box." }
                },
                "required": ["target"]
            }),
        },
        ToolDef {
            name: "show_card",
            description: "Display a card in a modal popup. Two paths: (1) `component` + `props` — render a pre-built component (no HTML, no XSS risk); (2) `html` — escape hatch, sandboxed iframe. Pass either one. Image: `component:\"image\"` + `props:{src, alt?, caption?}`. Chart: `component:\"chart\"` + `props:{type:\"bar\"|\"line\"|\"pie\"|\"scatter\", labels?, values?, x?, y?, title?}`.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "component": { "type": "string", "enum": ["image", "chart"], "description": "Pre-built component. Mutually exclusive with `html`. \"image\" = show an image; \"chart\" = render a chart." },
                    "props": { "description": "Component-specific props. image: { src, alt?, caption? }. chart: { type, labels?, values?, x?, y?, title? }." },
                    "html": { "type": "string", "description": "HTML content for the escape-hatch path. Renders in sandboxed iframe (no access to parent app DOM). Use only when no pre-built component fits." },
                    "title": { "type": "string", "description": "Optional modal title text shown in the header." }
                }
            }),
        },
    ]
}

// Per-tool argument extraction used by dispatch.rs (kept here so schema +
// handler stay in sync). Returns the WS request `type` and params for the
// simple 1:1 tools; special-cased tools (screenshot) are handled in dispatch.
pub fn spawn_worker_payload(args: &Value) -> (String, Value) {
    let role = args.get("roleName").and_then(|v| v.as_str()).unwrap_or("");
    let cwd = args.get("cwd").and_then(|v| v.as_str());
    let op = if cwd.is_some() {
        "spawn_adhoc_worker"
    } else {
        "spawn_worker"
    };
    let mut payload = json!({ "roleName": role });
    if let Some(c) = cwd {
        payload["cwd"] = json!(c);
        if let Some(s) = args.get("systemContext") {
            payload["systemContext"] = s.clone();
        }
        if let Some(s) = args.get("startCommand") {
            payload["startCommand"] = s.clone();
        }
    }
    (op.into(), payload)
}
