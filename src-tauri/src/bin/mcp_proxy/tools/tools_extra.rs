use serde_json::json;

use crate::tools::ToolDef;

pub fn tools() -> Vec<ToolDef> {
    vec![
        ToolDef {
            name: "list_terminals",
            description: "List all active terminals with their role, sessionId, and status.",
            input_schema: json!({ "type": "object", "properties": {} }),
        },
        ToolDef {
            name: "read_terminal_output",
            description: "Read recent output from a terminal by role. Returns last N lines.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "role": { "type": "string", "description": "Role to read from." },
                    "lines": { "type": "number", "description": "Number of recent lines. Default 50." }
                },
                "required": ["role"]
            }),
        },
        ToolDef {
            name: "write_to_terminal",
            description: "Write text to a terminal's PTY stdin (fire-and-forget). Use for raw PTY injection; prefer send_message for agent-to-agent messaging.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "role": { "type": "string" },
                    "text": { "type": "string" }
                },
                "required": ["role", "text"]
            }),
        },
        ToolDef {
            name: "list_plans",
            description: "List all plans (active + deleted). Returns id, goal, status, ownerRole.",
            input_schema: json!({ "type": "object", "properties": {} }),
        },
        ToolDef {
            name: "get_plan",
            description: "Get a single plan by id. Returns full plan object with steps.",
            input_schema: json!({
                "type": "object",
                "properties": { "planId": { "type": "string" } },
                "required": ["planId"]
            }),
        },
        ToolDef {
            name: "approve_plan",
            description: "Approve a pending plan. Transitions status pending → approved.",
            input_schema: json!({
                "type": "object",
                "properties": { "planId": { "type": "string" } },
                "required": ["planId"]
            }),
        },
        ToolDef {
            name: "delete_plan",
            description: "Soft-delete a plan (status → deleted). Can be undone with undelete_plan.",
            input_schema: json!({
                "type": "object",
                "properties": { "planId": { "type": "string" } },
                "required": ["planId"]
            }),
        },
        ToolDef {
            name: "undelete_plan",
            description: "Restore a soft-deleted plan.",
            input_schema: json!({
                "type": "object",
                "properties": { "planId": { "type": "string" } },
                "required": ["planId"]
            }),
        },
        ToolDef {
            name: "purge_deleted_plan",
            description: "Permanently delete a soft-deleted plan (removes file + memory).",
            input_schema: json!({
                "type": "object",
                "properties": { "planId": { "type": "string" } },
                "required": ["planId"]
            }),
        },
        ToolDef {
            name: "mark_step_done",
            description: "Mark a plan step as done. Auto-rollups plan status (all done → completed, any failed → failed).",
            input_schema: json!({
                "type": "object",
                "properties": { "planId": { "type": "string" }, "stepId": { "type": "string" } },
                "required": ["planId", "stepId"]
            }),
        },
        ToolDef {
            name: "clear_finished_plans",
            description: "Soft-delete all plans with status completed, failed, or aborted.",
            input_schema: json!({ "type": "object", "properties": {} }),
        },
        ToolDef {
            name: "edit_plan_draft",
            description: "Edit a pending plan's goal/steps. Only works on status=pending plans.",
            input_schema: json!({
                "type": "object",
                "properties": { "planId": { "type": "string" }, "goal": { "type": "string" }, "steps": { "type": "array" } },
                "required": ["planId"]
            }),
        },
        ToolDef {
            name: "plan_from_user",
            description: "Create a draft plan from user input. Owner defaults to 'user'. Does not auto-approve.",
            input_schema: json!({
                "type": "object",
                "properties": { "goal": { "type": "string" }, "steps": { "type": "array" } },
                "required": ["goal"]
            }),
        },
        ToolDef {
            name: "read_thread",
            description: "Read message thread history. Filter by participants (from/to), since timestamp, limit.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "from": { "type": "string" },
                    "to": { "type": "string" },
                    "since": { "type": "number", "description": "Unix ms timestamp." },
                    "limit": { "type": "number", "description": "Default 200." }
                }
            }),
        },
        ToolDef {
            name: "search_messages",
            description: "Full-text search message log (content + rawContent). Case-insensitive.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "query": { "type": "string" },
                    "limit": { "type": "number", "description": "Default 50." }
                },
                "required": ["query"]
            }),
        },
        ToolDef {
            name: "search_archive",
            description: "Full-text search archived messages (wider window than search_messages).",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "query": { "type": "string" },
                    "limit": { "type": "number" }
                },
                "required": ["query"]
            }),
        },
        ToolDef {
            name: "read_session_archive",
            description: "Read cold-tier archived output + hot buffer for a terminal by role.",
            input_schema: json!({
                "type": "object",
                "properties": { "role": { "type": "string" } },
                "required": ["role"]
            }),
        },
        ToolDef {
            name: "retro_generate",
            description: "Generate a retrospective report: plan/dispatch/message stats + markdown summary.",
            input_schema: json!({ "type": "object", "properties": {} }),
        },
        ToolDef {
            name: "wait_for_marker",
            description: "Block until a terminal outputs a marker string, or timeout. Returns OK or TIMEOUT.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "role": { "type": "string" },
                    "marker": { "type": "string" },
                    "timeoutSeconds": { "type": "number", "description": "Default 600. Clamp 1-3600." }
                },
                "required": ["role", "marker"]
            }),
        },
        ToolDef {
            name: "wait_for_many_markers",
            description: "Wait for multiple markers across terminals. mode: 'all' (wait all) or 'any' (wait first).",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "markers": { "type": "array", "items": { "type": "object", "properties": { "role": { "type": "string" }, "marker": { "type": "string" } } } },
                    "mode": { "type": "string", "enum": ["all", "any"] },
                    "timeoutSeconds": { "type": "number" }
                },
                "required": ["markers"]
            }),
        },
        ToolDef {
            name: "emit_progress",
            description: "Heartbeat for a long-running task. Updates progress ring on the terminal card.",
            input_schema: json!({
                "type": "object",
                "properties": { "status": { "type": "string" } },
                "required": ["status"]
            }),
        },
        ToolDef {
            name: "get_progress",
            description: "Read another agent's progress ring.",
            input_schema: json!({
                "type": "object",
                "properties": { "role": { "type": "string" } },
                "required": ["role"]
            }),
        },
        ToolDef {
            name: "spawn_adhoc_worker",
            description: "Spawn an ephemeral worker terminal without pre-configuring a role.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "roleName": { "type": "string" },
                    "cwd": { "type": "string" },
                    "startCommand": { "type": "string" },
                    "systemContext": { "type": "string" }
                },
                "required": ["roleName"]
            }),
        },
        ToolDef {
            name: "topic_board_user_propose",
            description: "Add a user-proposed option to a topic board decision.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "decisionId": { "type": "string" },
                    "text": { "type": "string" }
                },
                "required": ["decisionId", "text"]
            }),
        },
        ToolDef {
            name: "consensus_select",
            description: "Select an option in a consensus decision.",
            input_schema: json!({
                "type": "object",
                "properties": { "decisionId": { "type": "string" }, "optionId": { "type": "string" } },
                "required": ["decisionId", "optionId"]
            }),
        },
        ToolDef {
            name: "consensus_unselect",
            description: "Clear selection in a consensus decision.",
            input_schema: json!({
                "type": "object",
                "properties": { "decisionId": { "type": "string" } },
                "required": ["decisionId"]
            }),
        },
        ToolDef {
            name: "consensus_discuss",
            description: "Add a discussion entry to a consensus decision.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "decisionId": { "type": "string" },
                    "text": { "type": "string" },
                    "kind": { "type": "string", "enum": ["rebut", "ask", "requestDemo"] },
                    "optionId": { "type": "string" },
                    "img": { "type": "string" }
                },
                "required": ["decisionId", "text", "kind"]
            }),
        },
        ToolDef {
            name: "consensus_clear",
            description: "Remove a consensus decision entirely.",
            input_schema: json!({
                "type": "object",
                "properties": { "decisionId": { "type": "string" } },
                "required": ["decisionId"]
            }),
        },
        ToolDef {
            name: "consensus_check",
            description: "Request a consensus check on a decision (stamps checkRequestedAt).",
            input_schema: json!({
                "type": "object",
                "properties": { "decisionId": { "type": "string" } },
                "required": ["decisionId"]
            }),
        },
        ToolDef {
            name: "consensus_reset",
            description: "Reset all consensus state to default (clears all decisions).",
            input_schema: json!({ "type": "object", "properties": {} }),
        },
    ]
}
