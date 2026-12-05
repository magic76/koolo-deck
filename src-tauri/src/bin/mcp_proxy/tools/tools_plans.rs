use serde_json::{json, Value};

use crate::tools::ToolDef;

pub fn tools() -> Vec<ToolDef> {
    vec![
        ToolDef {
            name: "plan",
            description: "Declare a multi-step, multi-agent plan. Writes a persistent JSON artifact (~/.koolo-deck/plans/<id>.json) + shows the plan tree in the app sidebar for the human to approve before any dispatch fires. Each step names an assignee (another role) and an optional depends_on. Use for tasks that span 3+ agents or 3+ days — not for single-agent work (use TaskCreate for that). Returns the planId; pass it as planId+stepId on subsequent handoff() calls so infra auto-updates step status as workers dispatch/run/finish.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "goal": { "type": "string", "description": "One-sentence description of the overall goal." },
                    "steps": {
                        "type": "array",
                        "description": "Ordered list of steps. Order is just for display; execution order comes from depends_on + when dispatchers fire handoff.",
                        "items": {
                            "type": "object",
                            "properties": {
                                "id": { "type": "string", "description": "Short id you'll reference from handoff (e.g. \"be-api\")." },
                                "assignee": { "type": "string", "description": "Role name that will execute this step." },
                                "summary": { "type": "string", "description": "One-line description of the step." },
                                "depends_on": { "type": "array", "items": { "type": "string" }, "description": "Step ids that must complete first." },
                                "verify": { "type": "string", "description": "Optional shell command run server-side in the assignee's cwd at report_done. Non-zero exit (or 60s timeout) overrides the worker's \"done\" verdict to \"failed\". Use to plug self-report blind spots — e.g. `tsc --noEmit`, `npm run build`, `pytest -q tests/foo`. Skipped when worker already reported failed." }
                            },
                            "required": ["id", "assignee", "summary"]
                        }
                    }
                },
                "required": ["goal", "steps"]
            }),
        },
        ToolDef {
            name: "append_plan_step",
            description: "Append a sub-step to an existing plan and dispatch it (default). Primary way to decompose received work — pass `dispatch:false` to pre-declare without dispatching. Default depends_on is the last existing step. Allowed on approved/executing/completed plans; rejected on pending/aborted/failed/deleted (create a fresh plan instead).",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "planId": { "type": "string", "description": "Plan to append into." },
                    "assignee": { "type": "string", "description": "Role responsible for the new step." },
                    "summary": { "type": "string", "description": "One-line description of what the new step covers. Also used as the handoff summary when dispatched." },
                    "depends_on": { "type": "array", "items": { "type": "string" }, "description": "Step ids this new step depends on. Defaults to the last existing step." },
                    "dispatch": { "type": "boolean", "description": "Default true — fires handoff(planId, stepId, to: assignee, summary, context, nextSteps) right after creating the step so the sub-work begins immediately. Set to false only if you want to pre-declare the step and dispatch later." },
                    "context": { "type": "string", "description": "Extra background passed on the dispatched handoff (file paths, API contracts, decisions). Only used when dispatch is true." },
                    "nextSteps": { "type": "array", "items": { "type": "string" }, "description": "Ordered next steps for the receiver. Only used when dispatch is true." },
                    "verify": { "type": "string", "description": "Optional shell command run server-side in the assignee's cwd at report_done. Non-zero exit (or 60s timeout) overrides the worker's \"done\" verdict to \"failed\". Same semantics as plan() step.verify." }
                },
                "required": ["planId", "assignee", "summary"]
            }),
        },
        ToolDef {
            name: "abort_plan",
            description: "Cancel a plan. Any in-flight steps keep their status (so the audit trail survives); pending/dispatched/running steps are marked skipped. Use when the goal is no longer relevant or the plan is blocked.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "planId": { "type": "string", "description": "Plan id to abort." },
                    "reason": { "type": "string", "description": "Free-form reason shown in logs." }
                },
                "required": ["planId"]
            }),
        },
    ]
}

pub fn append_plan_step_payload(args: &Value) -> Value {
    let dispatch = args
        .get("dispatch")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    json!({
        "planId": args.get("planId").cloned().unwrap_or(Value::Null),
        "assignee": args.get("assignee").cloned().unwrap_or(Value::Null),
        "summary": args.get("summary").cloned().unwrap_or(Value::Null),
        "depends_on": args.get("depends_on").cloned().unwrap_or(Value::Null),
        "dispatch": dispatch,
        "context": args.get("context").cloned().unwrap_or(Value::Null),
        "nextSteps": args.get("nextSteps").cloned().unwrap_or(Value::Null),
        "verify": args.get("verify").cloned().unwrap_or(Value::Null),
    })
}
