# Agent Protocol Conventions

Baked into the default `systemContext` of every newly created role (see
`app/renderer/roles.ts` → `DEFAULT_PROTOCOL`). Existing roles keep whatever
was snapshotted at creation; rebuild the role (or manually edit the prompt)
to pick up revisions.

## Core rules

| Condition | Action |
|-----------|--------|
| boot | `recall()` — load prior shared/role memory |
| inbound `[from X \| id:N] <text>` | `send_message({to:X, replyTo:N, content:"done: <summary>"})` |
| finished dispatched task | `report_done({status, summary})` |
| long task (>2 min) | `emit_progress({status})` per step |
| delegating sub-task | `handoff({to, summary, nextSteps})` |
| learned pattern / gotcha | `remember({category:"gotcha"\|"pattern"})` |
| need info | `get_peers()` + `send_message` |
| **blocked, need user decision** | **`send_message({to:"user", content})` then END TURN** |
| urgent | `priority: "urgent"` |

## Waiting on the human — fire-and-forget

**Never** use `send_message_and_wait({to:"user", …})`. The human may take
minutes or hours to reply; blocking your turn wastes context and looks
frozen to the user.

Correct pattern:

```
agent work …
→ need user decision
→ send_message({ to: "user", content: "should I delete X?" })
→ END TURN
```

When the user replies (Telegram or in-app), the reply is routed back as
a framed inbound message and appears at the start of your *next* turn.
Your prior reasoning is already in conversation context, so you can
continue from where you paused without explicit checkpointing.

`to:"user"` is the only outbound shape for reaching the human.

## Inter-agent messaging

Agent-to-agent dispatches (`send_message({to:"<role>"})` or `handoff`) do
*not* need the fire-and-forget discipline — peers respond in seconds and
`send_message_and_wait` is fine for short blocking asks. The rule is only
strict against `to:"user"` because humans are the slow path.
