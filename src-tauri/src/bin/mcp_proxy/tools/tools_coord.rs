use serde_json::json;

use crate::tools::ToolDef;

pub fn tools() -> Vec<ToolDef> {
    vec![
        ToolDef {
            name: "handoff",
            description: "Dispatch a structured task to another agent. Fire-and-forget — receiver calls report_done when finished. Use instead of write_to_terminal for task dispatch; use send_message_and_wait for blocking replies.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "to": { "type": "string", "description": "Target role. Must match a running terminal." },
                    "summary": { "type": "string", "description": "One-to-two sentence summary of what was just completed." },
                    "nextSteps": { "type": "array", "items": { "type": "string" }, "description": "Ordered next steps for the receiver." },
                    "blockers": { "type": "string", "description": "Anything blocking progress." },
                    "context": { "type": "string", "description": "Extra background (file paths, API contracts, decisions)." },
                    "planId": { "type": "string", "description": "Plan id to link this dispatch to. Pair with stepId. Infra auto-updates step status (pending→dispatched→running→done)." },
                    "stepId": { "type": "string", "description": "Step id inside the plan." },
                    "meta": {
                        "type": "object",
                        "description": "Structured context so receiver doesn't re-derive from prose.",
                        "properties": {
                            "repo": { "type": "string", "description": "Repo name (e.g. \"crew-deck\")." },
                            "branch": { "type": "string", "description": "Branch name." },
                            "filesChanged": { "type": "array", "items": { "type": "string" }, "description": "Files modified." },
                            "decisions": { "type": "array", "items": { "type": "string" }, "description": "Architecture decisions made." }
                        }
                    }
                },
                "required": ["to", "summary"]
            }),
        },
        ToolDef {
            name: "remember",
            description: "Append a durable fact/decision/gotcha to long-term memory. Auto-loaded by next `recall()`. Save tech choices, gotchas, patterns — NOT in-progress state or secrets.\n\nScopes: `role` (default, per-project role private), `crew-shared` (crew global, all roles read it).",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "content": { "type": "string", "description": "1-3 sentence fact, markdown allowed." },
                    "category": { "type": "string", "enum": ["rule", "decision", "fact", "gotcha", "milestone", "pattern"], "description": "Optional tag for filtering." },
                    "scope": { "type": "string", "enum": ["role", "shared", "crew-shared", "crew-role"], "description": "Default \"role\". \"crew-shared\" = crew global." }
                },
                "required": ["content"]
            }),
        },
        ToolDef {
            name: "recall",
            description: "Read long-term memory. Omit `query` to load your persona (everything for your role). Pass `query` to look something up mid-task: it searches this project plus every other role's and project's memory, returns the best local match in full and the rest as one-line index entries (score, text, path) — open a path if it looks useful.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "keyword": { "type": "string", "description": "Case-insensitive line-substring filter applied AFTER file selection. Narrow within results." },
                    "query": { "type": "string", "description": "Topic to find (e.g. \"force push policy\", \"handoff protocol\"). Searches this project and all other roles/projects. Only the strongest local hit comes back in full; other hits are index lines. Persona files are not repeated. Empty string or omitted → load the full persona." },
                    "topK": { "type": "number", "description": "Max hits per source (this project, other roles/projects) when `query` is set. Default 5. Range 1–20." }
                }
            }),
        },
        ToolDef {
            name: "load_my_persona",
            description: "Load your role's persona, behavior rules, prior decisions, and team context from long-term memory. MANDATORY first action every session, and again after /clear or /compact — without it you act as vanilla Claude Code, ignoring your assigned role. One call per session; equivalent to recall() with no filter.",
            input_schema: json!({ "type": "object", "properties": {} }),
        },
        ToolDef {
            name: "memory_audit",
            description: "Audit all memory files across all roles and projects. Returns: total count, never-hit files (never loaded by recall), duplicates, age distribution, top-hit ranking. Use to identify dead-weight memories that should be cleaned up.",
            input_schema: json!({ "type": "object", "properties": {} }),
        },
        ToolDef {
            name: "get_peers",
            description: "List online agents (role-assigned terminals except your own). Returns role, tag, cwd, presence (idleSeconds, dispatchStatus, contextPercent), memorySnippet. For real-time busyness use idleSeconds (PTY activity), NOT dispatchStatus — the latter only tracks crew-deck's own dispatch lifecycle and stays \"idle\" whenever the user drives the agent manually.",
            input_schema: json!({ "type": "object", "properties": {} }),
        },
        ToolDef {
            name: "get_dispatches",
            description: "Dispatch dashboard — tracked dispatches with worker state (taskSummary, workerStatus, idleSeconds, replied, injected, lastProgress). Hides fully-completed-and-delivered entries unless `includeCompleted: true`.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "includeCompleted": { "type": "boolean", "description": "Include done+delivered dispatches. Default false." }
                }
            }),
        },
        ToolDef {
            name: "report_done",
            description: "Workers call this at the end of a dispatched task to push a completion event into the manager's inbox. This is the ONLY completion signal. Pass `status: \"failed\"` + `error` if the task could not finish. `taskId` defaults to the last dispatched taskId; same-`{taskId,attempt}` calls are idempotent.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "role": { "type": "string", "description": "Your own role name. Must match this terminal's role." },
                    "summary": { "type": "string", "description": "1-3 sentence summary of what you did." },
                    "taskId": { "type": "string", "description": "Optional correlation id. Defaults to last dispatched taskId." },
                    "status": { "type": "string", "enum": ["done", "failed"], "description": "Default \"done\"." },
                    "error": { "type": "string", "description": "Error message when status=\"failed\"." },
                    "artifacts": { "type": "array", "items": { "type": "string" }, "description": "Files / urls produced." },
                    "attempt": { "type": "number", "description": "Attempt number for idempotency. Usually omit." },
                    "card": { "type": "string", "description": "One-page report for the user, kept on your role's card in the sidebar (📄). Write it when the work changed something the user should understand or act on; skip it for trivial tasks. Markdown draft: optional `---` frontmatter (title:, template: doc); `## Heading` starts a panel; tables may use ok / no / warn cells for ✓ ✗ ! badges. Diagram fences, laid out for you, one item per line: ```flow TB — `A -> B: label`, `{Decision?}`, `[(DB)]`, `*X` highlights; ```kv — `key: value`; ```callout ok|warn|err Title — body text; ```sequence — `A -> B: message` (`-->` for a reply); ```tree — indent two spaces per level; ```timeline — `when | title | note`, separated by pipes, not colons. A fence that breaks its syntax shows as raw text. Cover: what changed, why, risk, and what the user must do. Write in the user's language." }
                },
                "required": ["role", "summary"]
            }),
        },
        ToolDef {
            name: "introspect_deck",
            description: "Read Koolo Deck's own live state, for debugging the app itself. `hub`: every terminal's role / session / dispatch status / context % / start + launch command, plus `input` — what was written into its PTY, oldest first, each with `src` (the source file:line that wrote it; `ws_hub.rs:N` = sent by the renderer, `native_term.rs:N` = the native view) and an escaped preview (⏎ = Enter, ␛ = Esc; keystrokes are `redacted`, length only). `renderer`: layout mode, grid slots, active pane, whether native views are parked, and per pane hasLaunchedCli / inGrid / display / ws state.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "role": { "type": "string", "description": "Only this role's terminal in `hub`. Renderer state is always whole." },
                    "inputLimit": { "type": "number", "description": "Newest input entries kept per terminal. Default 40, max held 200." }
                }
            }),
        },
    ]
}
