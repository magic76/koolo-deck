// Tool definitions for tools/list + dispatch scaffolding.
//
// 47 tools total, grouped to mirror the TS bridge:
//   crew-core (6), crew-messaging (3), crew-coord (8), plans (3),
//   browser (22), companion (1), crew-consensus (4).
//
// inputSchema is hand-written JSON Schema (the TS side used zod; we serialize
// the equivalent static schema). Descriptions are copied verbatim from the TS
// source so agent-visible behavior does not change.

use serde_json::Value;

pub mod tools_browser;
pub mod tools_companion;
pub mod tools_consensus;
pub mod tools_coord;
pub mod tools_core;
pub mod tools_extra;
pub mod tools_messaging;
pub mod tools_plans;

#[derive(Clone)]
pub enum Content {
    Text(String),
    Image { data: String, mime: &'static str },
}

#[derive(Default)]
pub struct ToolOutput {
    pub content: Vec<Content>,
    pub is_error: bool,
}

pub struct ToolDef {
    pub name: &'static str,
    pub description: &'static str,
    pub input_schema: Value,
}

// Helper constructors used by dispatch.rs
pub fn text_out(v: Value) -> ToolOutput {
    let s = match &v {
        Value::String(s) => s.clone(),
        _ => serde_json::to_string_pretty(&v).unwrap_or_else(|_| v.to_string()),
    };
    ToolOutput {
        content: vec![Content::Text(s)],
        is_error: false,
    }
}

pub fn text_out_str(s: String) -> ToolOutput {
    ToolOutput {
        content: vec![Content::Text(s)],
        is_error: false,
    }
}

pub fn error_out(msg: String) -> ToolOutput {
    ToolOutput {
        content: vec![Content::Text(format!("Error: {msg}"))],
        is_error: true,
    }
}

/// Hidden from agent tool list (still callable, just not advertised).
/// Reduces tool tokens by ~434. Rationale:
/// - Destructive/cleanup: agent shouldn't delete plans/consensus
/// - send_message_and_wait: agent shouldn't block
/// - wait_for_marker(s): unused
/// - retro_generate: admin workflow
/// - get_plan: list_plans covers it
/// - consensus_check: topic_board_get covers it
/// - get_peers/list_terminals: merged into list_agents conceptually
const HIDDEN_TOOLS: &[&str] = &[
    "abort_plan",
    "clear_finished_plans",
    "delete_plan",
    "purge_deleted_plan",
    "undelete_plan",
    "consensus_clear",
    "consensus_reset",
    "consensus_unselect",
    "wait_for_many_markers",
    "wait_for_marker",
    "send_message_and_wait",
    "retro_generate",
    "get_plan",
    "consensus_check",
    "get_peers",
    "list_terminals",
];

const BROWSER_TOOLS: &[&str] = &[
    "get_current_page",
    "get_page_content",
    "get_console_errors",
    "take_screenshot",
    "query_selector",
    "get_open_tabs",
    "use_tab",
    "get_api_requests",
    "fill_input",
    "click_element",
    "navigate_to",
    "evaluate_script",
    "inspect_react",
    "mock_api",
    "mutate_react",
    "capture_api_response",
    "extract_browser_auth",
    "highlight_component",
    "inspect_source",
    "select_option",
    "browser_call",
    "companion_guide",
    "triage",
    "debug_origin",
    "qa_use_headers",
];

pub fn all_tools() -> Vec<ToolDef> {
    let mut v = Vec::with_capacity(80);
    v.extend(tools_core::tools());
    v.extend(tools_messaging::tools());
    v.extend(tools_coord::tools());
    v.extend(tools_plans::tools());
    v.extend(tools_browser::tools());
    v.extend(tools_companion::tools());
    v.extend(tools_consensus::tools());
    v.extend(tools_extra::tools());
    v.retain(|t| !HIDDEN_TOOLS.contains(&t.name));
    v
}

pub fn all_tools_filtered(has_companion: bool) -> Vec<ToolDef> {
    let mut v = all_tools();
    if !has_companion {
        v.retain(|t| !BROWSER_TOOLS.contains(&t.name));
    }
    v
}
