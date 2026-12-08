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


### A1 互動式 Persona 啟動（過渡期）

受管理的 fresh launch 依 CLI 使用 `claude "load_my_persona()"`、`codex "load_my_persona()"`、`opencode --prompt "load_my_persona()"`、`agy -i "load_my_persona()"`。保留使用者 argv，resume 與自訂 prompt 不加。未知或不安全解析的 shell 語法保守維持原命令。既有 overrideCommand 仍逐字執行。

Hub 由實際 launch argv 區分 initial、resume、legacy fallback。初始 prompt 只代表已提供指令，不代表 MCP 成功。proxy 的 load_my_persona 仍送 recall，只新增相容的 __deckLoadPersona: true 標記；Hub 成功回傳有同一 role 的 content 且對應當前 session/launch generation 才確認。一般 recall 不確認。persona_update 以精確 sessionId 更新角色卡；重新載入需同一 live session、目前 role 綁定及 MCP handshake，不依 Claude 畫面字樣或 readiness timeout 自動貼入。

Initial prompt 與 resume 抑制 startup hook / Codex 舊盲貼，clear 仍可重新注入。無初始 prompt 的 legacy 命令保留舊路徑；Codex 未經真實 CLI 驗證時，避免對已帶 prompt 的 session 再盲貼（可能重複或落在 trust dialog），保留手動 reload 與實際可用的 build-time 回退：以 `VITE_DECK_PERSONA_LEGACY=1` 建置 renderer，所有共用 builder 呼叫會對 Claude/Codex 恢復舊命令（既有 hook／10 秒注入），OpenCode 與 agy 不變；移除環境變數重建即可回復初始 prompt。已安裝的 app 無法即時切換，需重新建置並安裝／更新；這不是永久設定。MCP handshake 只能證明連線，不能證明輸入列已 ready；使用者應在 CLI 可接受輸入時按重新載入。A2 之前不移除 hook。

同一 PTY 的相同 launch_command（忽略首尾空白）視為重複記錄，不清除 MCP ready／確認、不換 generation、不重排舊注入；第一個 launch 允許已連線 proxy 保持有效。不同命令才重置 Persona generation、確認和注入去重狀態，保留同一 PTY 的 MCP 連線數；ready 只隨 connect/disconnect 更新。每次 marked recall 在請求開始時擷取 generation，舊 in-flight 回應不得確認新 launch，仍連線的 proxy 發出新請求則可確認。確認還驗證 TerminalRecord 實體，防止同 sessionId 的新 PTY 被舊 proxy 確認。相同命令在同 PTY 重啟仍視為重複，真正重啟需使用新 PTY lifecycle。角色卡優先使用實際 launch 的 CLI 標記，無法辨識時才回退到設定中的 startCommand。resume 不顯示未載入（不冒充 MCP 成功），未 launch 也不顯示，/clear 重新開啟未確認狀態。角色卡細節與既有 status 同一行，窄版以圖示／title 顯示，不新增狀態或額外列。spawn_adhoc_worker 也使用共用 builder；spawn_worker 的明確 overrideCommand 維持逐字執行。複雜 shell 命令不加入新的初始 prompt；原 Codex/OpenCode 分類和舊 resume/model 注入 fallback 保留。
