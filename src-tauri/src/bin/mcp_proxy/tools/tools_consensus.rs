use serde_json::json;

use crate::tools::ToolDef;

pub fn tools() -> Vec<ToolDef> {
    vec![
        ToolDef {
            name: "topic_board_push",
            description: "Push a topic decision to the human for alignment before acting. Use when there are ambiguous choices that need the manager to pick. Each option can include a `demo` field with runnable HTML for visual comparison. Mark one option as `recommended: true` to signal your preference.\n\nUsage: call with { question, options: [{ text, demo?, recommended? }] }. Manager sees it in the Topic Board and can select / rebut / ask. Wait for status=reached before acting on the selected option.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "question": { "type": "string", "description": "Plain-language question about one specific ambiguity. One decision per call." },
                    "options": {
                        "type": "array",
                        "minItems": 2,
                        "description": "2+ options for the manager to choose from.",
                        "items": {
                            "type": "object",
                            "properties": {
                                "text": { "type": "string", "description": "One-sentence option description in plain language (no internal jargon)." },
                                "demo": { "type": "string", "description": "Runnable HTML for visual comparison (can include <script>, interactive). Highly recommended for UI/animation choices." },
                                "recommended": { "type": "boolean", "description": "Mark exactly one option as recommended." }
                            },
                            "required": ["text"]
                        }
                    }
                },
                "required": ["question", "options"]
            }),
        },
        ToolDef {
            name: "topic_board_answer",
            description: "Answer a manager's rebuttal or follow-up question on a decision point. Read the discussion[] on the decision to see what the manager asked, then call this to respond.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "decisionId": { "type": "string", "description": "Decision id from the original topic_board_push response." },
                    "text": { "type": "string", "description": "Your answer to the manager's rebut/ask." }
                },
                "required": ["decisionId", "text"]
            }),
        },
        ToolDef {
            name: "topic_board_revise",
            description: "Re-issue options for a decision after the manager rebutted or asked for changes. Use when your original options need adjustment based on discussion feedback.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "decisionId": { "type": "string", "description": "Decision id to revise." },
                    "options": {
                        "type": "array",
                        "minItems": 2,
                        "items": {
                            "type": "object",
                            "properties": {
                                "text": { "type": "string" },
                                "demo": { "type": "string" },
                                "recommended": { "type": "boolean" }
                            },
                            "required": ["text"]
                        }
                    }
                },
                "required": ["decisionId", "options"]
            }),
        },
        ToolDef {
            name: "topic_board_get",
            description: "Read the current Topic Board state. Use to check if all decisions are resolved (status=reached) before proceeding with implementation. Also use to read manager discussion/rebuttals on pending decisions.",
            input_schema: json!({ "type": "object", "properties": {} }),
        },
    ]
}
