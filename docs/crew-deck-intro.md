# Koolo Deck — 產品介紹與架構

---

## 目錄

1. [Overview — Koolo Deck 是什麼](#1-overview)
2. [為什麼要做這個](#2-motivation)
3. [整體架構](#3-architecture)
4. [核心機制](#4-mechanisms)
5. [功能清單](#5-features)
6. [適用情境](#6-scenarios)
7. [附錄:MCP 工具總表](#7-mcp-tools)
8. [附錄:名詞表](#8-glossary)

---

<a id="1-overview"></a>
## 1. Overview — Koolo Deck 是什麼

Koolo Deck 是一個 **桌面版多 agent 終端工作台**(macOS Tauri app)。一句話說:

> 把 Claude Code、Codex CLI、一般 shell 開在同一個視窗,讓它們像真人同事一樣互相派任務、互相發訊息、共用記憶。

具體來說它做三件事:

1. **多終端管理** — 同時開十幾個 CLI session,每個 session 綁一個「角色」(manager / dev / reviewer / qa …),有獨立的 cwd、system context、啟動指令。側邊欄以 Team 分組,可以拖曳排序、標 leader、顯示狀態。

2. **Agent 之間互通** — 透過 `crew` MCP server,一個 agent 可以 `spawn_worker("dev")` 開出新 worker、`send_message(to:"dev", ...)` 把訊息寫到對方 shell 的 stdin、`check_inbox()` 接收 worker 完工時用 `report_done()` 推上來的結構化事件。訊息流會以 Slack 風格的 Message Log 面板即時顯示。

3. **長期記憶共享** — `remember()` / `recall()` 把決定、踩坑、角色說明寫進專案目錄底下的 `AGENTS.md`(共享)跟 `.claude/memory/<role>.md`(私有)。跨 session、跨重啟都還在,而且這些檔案就是 markdown,`git` 本身就是稽核紀錄。

另外有一個 **選配的 Chrome companion** extension,掛上去就多出一組「瀏覽器系」MCP 工具 — agent 可以直接抓當前頁面、截圖、點元素、填表單、抓 console error、看 fetch/XHR。瀏覽器跟終端在同一個 agent 的同一個對話裡輪流用。

---

<a id="2-motivation"></a>
## 2. 為什麼要做這個

目前主流 AI coding CLI(Claude Code / Codex / …)都是**單人工作的工具**:一個終端、一個對話、一份上下文。遇到稍大一點的任務就會撞到:

| 痛點 | 現況 | Koolo Deck 的解法 |
|---|---|---|
| 一個 agent 什麼都自己做,context 容易爆 | 只能自己拆任務、自己切 sub-agent | Manager 派任務給 worker,每個 worker 自己的 context |
| 並行工作沒辦法協調 | 開多個視窗,靠人肉複製貼上通訊 | `send_message` / `handoff` 走 MCP,agent 之間直接互通 |
| 對話結束就忘光 | 每次重開從零開始 | `AGENTS.md` + `.claude/memory/`,跨 session 共享 |
| AI 沒辦法看真的瀏覽器畫面 | 只能用截圖或爬文 HTML | Chrome companion 提供 `take_screenshot` / `query_selector` / `click_element` 等原生 API |
| 每個 CLI 的 MCP 要分開設定 | 裝到處都要重弄 | 安裝時自動寫進 `~/.claude.json` 跟 `~/.codex/config.toml` |

Koolo Deck 的核心假設是:**多個 AI agent 分工 + 穩定的共享通道,才能讓 AI 從「個人助理」變成「一個團隊」。**

---

<a id="3-architecture"></a>
## 3. 整體架構

Koolo Deck 的整個系統圍繞一個 **單一 WebSocket hub(`localhost:18316`)** 運作。`ws_hub` 是 hub,其他所有東西(Tauri webview renderer、`mcp_proxy`、Chrome companion)都是 client。

### Diagram 3.1: 系統總覽(High-level)

```mermaid
flowchart LR
    subgraph CLIs["AI CLI"]
      C1[Claude Code]
      C2[Codex CLI]
    end

    MB["mcp_proxy<br/>(stdio → ws)"]

    subgraph Tauri["Tauri app (src-tauri/)"]
      direction TB
      PS["ws_hub<br/>(Rust, in-process)"]
      RE["Webview Renderer<br/>(多終端 UI / Msg Log / Office)"]
      PS <-->|ws:18316| RE
    end

    subgraph Chrome["Chrome Companion(選配)"]
      direction TB
      OS["offscreen.html<br/>(常駐 ws)"]
      SW["service-worker<br/>chrome.tabs / scripting"]
      CP["Content Script<br/>Shadow DOM 浮動面板"]
      OS <--> SW
      SW --> CP
    end

    C1 -->|stdio| MB
    C2 -->|stdio| MB
    MB -->|ws:18316| PS
    OS -->|ws:18316| PS
```

**節點說明:**

- 左邊:AI CLI(Claude Code / Codex)透過 stdio 連 `mcp_proxy`。
- 中間上:`mcp_proxy` 是 thin proxy,它接 stdio、連 `ws:18316`、轉發 MCP tool call。以 Tauri sidecar(`externalBin`)形式跟 app 一起打包。
- 中間下:Tauri app 內部,**`ws_hub` 是在 tokio runtime 上 in-process 的 Rust 模組,不是子程序**。Webview renderer 跟 `ws_hub` 用 ws 溝通(雖然在同一個 process,但走 ws 保持協議單一)。
- 右邊:Chrome 擴充功能有三塊 — offscreen document 用來掛常駐 ws(避開 MV3 service worker 30 秒睡眠問題),service worker 負責有 chrome.tabs / scripting 權限的操作,content script 注入頁面呈現浮動面板。
- 箭頭:所有跨元件的實線都是 `ws:18316` 單一連線。

### Diagram 3.2: 終端 I/O 資料流

```mermaid
sequenceDiagram
    participant User as 使用者
    participant R as Renderer(xterm.js)
    participant P as ws_hub
    participant S as shell(zsh / claude / codex)

    User->>R: 鍵盤輸入
    R->>P: ws: {type:"input", data}
    P->>S: PTY write
    S-->>P: stdout chunk
    P-->>R: ws: {type:"output", data}
    R-->>User: xterm.js render
    Note over P,S: 斷線時 PTY 被 orphan 60s<br/>重連後自動 adopt + replay 最後 200 行
```

**重點:**
- 每個 `TerminalInstance` 有一個 stable 的 `sessionId`,重連會拿同一個 PTY。
- Buffer 有 hot(記憶體 ring,2000 chunks)+ cold(磁碟 archive),cold-tier 可透過 `read_session_archive` 讀舊資料。

### Diagram 3.3: Agent 之間訊息傳遞

```mermaid
sequenceDiagram
    participant WA as Worker A(manager)
    participant MB as mcp_proxy
    participant P as ws_hub
    participant WB as Worker B(dev)
    participant UI as Message Log(所有 renderer)

    WA->>MB: send_message(to:"dev", "do X")
    MB->>P: ws: MCP request
    P->>P: 寫入 messages.jsonl
    par 多路投遞
      P->>WB: PTY stdin:<br/>"[from manager | id:42] do X"
    and
      P-->>UI: broadcast agent_message
    end
    WB->>WB: CLI 當成新的 user turn 開始回應
```

**為什麼這樣設計:**
- 沒有另外的 message bus — 直接寫到對方 shell stdin,對方 CLI 自然當成新的 prompt 處理。
- `[from X | id:N]` 的前綴是整個協議,agent 讀到就知道是來自誰、可以用 id 引用回覆。
- 同一則訊息也會廣播給所有 renderer,讓 Message Log 面板即時顯示。

### Diagram 3.4: Browser MCP 呼叫鏈(Companion 特有)

```mermaid
sequenceDiagram
    participant A as Agent(Claude/Codex)
    participant MB as mcp_proxy
    participant P as ws_hub
    participant OS as offscreen.html
    participant SW as service-worker
    participant B as Chrome Tab

    A->>MB: take_screenshot()
    MB->>P: ws: MCP req
    P->>P: is_browser_tool()<br/>BROWSER_TOOLS → 選 companion ws
    P->>OS: ws: {__mcp, id, type, ...}
    OS->>SW: chrome.runtime.sendMessage<br/>{type:"mcp_request", req}
    SW->>B: chrome.tabs.captureVisibleTab
    B-->>SW: dataUrl
    SW-->>OS: {ok, data}
    OS-->>P: ws: {__mcp, id, data}
    P-->>MB: ws: reply
    MB-->>A: tool result
```

**關鍵設計點:**
- **為什麼需要 offscreen document** — MV3 service worker 閒置 30 秒會被殺,掛在 SW 上的 ws 會一直斷。offscreen page 只要 `WORKERS` reason 成立就會被 Chrome 保留,ws 穩定。
- **為什麼 offscreen 不直接打 chrome.tabs** — offscreen context 沒有那些權限,要透過 `chrome.runtime.sendMessage` 跳到 SW 執行再把結果回傳。
- **is_browser_tool / forward_to_companion** — `ws_hub` 裡的路由函式,看 MCP tool 類型:瀏覽器系工具(`BROWSER_TOOLS`)優先送到 companion ws,其他留在 caller 自己的 ws。

### Diagram 3.5: Tab 綁定機制(避免 "No active tab" 陷阱)

```mermaid
flowchart TB
    U[使用者在 Chrome 分頁 X 上<br/>點擊浮動面板的 Share 按鈕]
    --> C[Content script 送 annotation]
    --> SW[service-worker 讀 sender.tab.id]
    --> PS["ws_hub:<br/>sessionAutoTab.set(sessionId, tabId)"]
    --> OK["之後該 session 的 MCP 呼叫<br/>ws_hub 會注入 __watched_tab<br/>resolveTabId() 直接用這個 tabId"]

    classDef note fill:#fef3c7,stroke:#d97706
    class OK note
```

**為什麼要這個:**
- `chrome.tabs.query({active:true, currentWindow:true})` 在 Chrome 視窗失焦(使用者在看 Koolo Deck)時會回空陣列。
- 顯式綁定一次之後,不用再靠 "哪個視窗在前面" 的猜測。

---

<a id="4-mechanisms"></a>
## 4. 核心機制

### 4.1 單一 WebSocket hub

所有協議走同一個 port(`:18316`),同一個 JSON 格式,同一個 `ws_hub`。換句話說:
- 不需要開第二個 port,不需要處理跨 process 的生命週期。
- `is_browser_tool` / `forward_to_companion` 是 hub 裡的路由,看 MCP tool 類型決定該給誰處理。
- `ws_hub` 以 **in-process 模組**形式跑在 Tauri app 內(tokio runtime),不是另外 spawn 的子程序 — 少一層 orphan 風險。

### 4.2 Agent 身分(CREW_DECK_SESSION_ID)

每個 PTY 啟動時 ws_hub 會塞 `CREW_DECK_SESSION_ID=<uuid>` 進 env。這個 env 會從 shell 傳到 CLI(claude / codex)再傳到 mcp_proxy stdio child。mcp_proxy 在 `mcp_init` 回報這個 id,ws_hub 就知道:這個 MCP 連線來自哪個 role 的哪個 session。

這是 `send_message("dev", ...)` 能辨識「誰發的、誰收」的根基。

> Codex 額外要在 `~/.codex/config.toml` 裡 whitelist `env_vars = ["CREW_DECK_SESSION_ID"]`,否則 MCP child 收不到。安裝程式會自動處理。

### 4.3 完成訊號(`report_done`)

Worker 完成任務時呼叫 `report_done(summary, status, artifacts?, error?)`,ws_hub 把事件寫進 inbox,並把一行摘要注入 dispatcher 的 PTY。Manager 用 `check_inbox(cursor)` 拉結構化事件,不需要掃 terminal output。

- **為什麼換成 MCP tool:** 所有 crew worker 都是 Claude CLI,能直接 call MCP。早期的 `🏁🏁🏁` / `AGENT_DONE:` 是為 shell-only worker 設計的 fallback,實際上用不到;scanner 留著只是維護 AUTO_MARKER_RE + ZWSP 防 echo 一整類 false-positive 的問題。
- `wait_for_marker` 還在,但用途變成通用 substring sync(例如等 build log 某行),不再是完工訊號。
- `taskId` 在 `write_to_terminal` 帶下去,worker 的 `report_done` 可以帶同一個 id 做關聯,`check_inbox` 依此過濾。

### 4.4 記憶體系統(File-based)

兩層分工:**專案內的記憶**跟**跨專案的個人 / 團隊知識**。

```
<role.cwd>/                                 # ← 專案層（會跟著 git repo 走）
├── AGENTS.md                                # scope:"shared" — 同 cwd 所有 agent 共讀
└── .claude/memory/
    ├── manager.md                           # scope:"role" — manager 的私有記憶
    ├── dev.md                               # scope:"role" — dev 的私有記憶
    └── ...

~/.claude/crew/                             # ← 跨專案層（跟你這台電腦綁）
├── shared/
│   ├── <project-a>.md                       # scope:"crew-shared" — 各專案晉升上來的共享記憶
│   ├── <project-b>.md
│   └── ...
└── roles/
    ├── manager.md                           # scope:"crew-role" — manager 累積的跨專案經驗
    └── ...
```

四個 `remember` scope,從最局部到最全域:

| scope | 寫到哪 | 誰讀得到 | 典型內容 |
|---|---|---|---|
| `role` | `<cwd>/.claude/memory/<role>.md` | 只有這個 role 自己 | 個人筆記、本專案的個人 workflow |
| `shared` | `<cwd>/AGENTS.md` | 同 cwd 所有 agent | 本專案的團隊規範、API 契約、踩坑 |
| `crew-role` | `~/.claude/crew/roles/<role>.md` | 這個 role 在任何專案 | 這個 role 的跨專案個人經驗 |
| `crew-shared` | `~/.claude/crew/shared/<slug>.md`（slug = 當前 cwd 的 basename） | 所有專案的所有 agent 都讀得到整個 `shared/` | 「mono 的 snake_case 規範」「crew 的完成 marker」等各專案晉升到跨專案層的知識 |

`recall()` **四層一次全讀**,結果按來源分段標頭,agent 一次拿到完整 picture。

---

- 全部都是 markdown 檔案,`git log` 就是稽核紀錄(前提是該檔案在 git repo 裡被追蹤)
- Memory Viewer(sidebar 🧠 按鈕)可以瀏覽 / 編輯 / 刪除 / 跨 scope 搬移
- Claude Code 原生 `~/.claude/memory/` 跟 `~/.claude/projects/<slug>/memory/` 也一併顯示(標為 🌍 / 📋),不跟 Crew 混

### 4.5 隱式協調（Stigmergy）— 為什麼 agent 之間會有「默契」

常被問到的一句話:「這些 agent 怎麼知道彼此在做什麼?是你一個一個教嗎?」答案是沒有直接教,他們**透過共享環境間接協調** — 就是螞蟻靠費洛蒙蓋巢穴的那套機制(stigmergy)。

Koolo Deck 裡這個現象由五件事疊加產生:

1. **同一套 onboarding protocol** — 每個 role 的 `systemContext` 都套用同一份 recall / replyTo / remember / get_peers 規範。等於全組 agent 受過同一套訓練,語言風格和行為模式天然對齊。

2. **共享白板 (`AGENTS.md`)** — 任何 agent 做了決策、踩了坑,`remember()` 寫進去;後續 agent 開工前 `recall()` 就接得上。不需要直接對話,也能繼承前人判斷。

3. **永久聊天紀錄 (`messages.jsonl`)** — 所有 `send_message` 都有紀錄、可 `search_messages` 回查。新 agent 能看到前幾輪誰跟誰吵過什麼結論。

4. **同一個 ground truth** — 同一個 cwd、同一份 git log、同一份 CLAUDE.md。真相源頭一致,不會出現「你版本的 main 跟我版本的 main 不同」這種協調災難。

5. **Peer awareness (`get_peers`)** — 回傳的每個 peer 附 `memorySnippet`(前 500 字該 role 的私有記憶)。manager 派工前看一下就知道誰擅長什麼,不用盲目廣播。

**合在一起的效果:** agent 不需要任何中央協調者(也不需要你在每個 prompt 裡重新說明團隊規範),彼此的動作自然趨同。這不是魔法,是**把蟻巢的間接協調機制搬進多 agent 系統**。

> 給觀眾的一句話:"Agents develop implicit coordination — not by magic, but because every agent shares the same onboarding protocol, reads the same shared memory on each task start, and leaves persistent traces future agents can build on."

---

<a id="5-features"></a>
## 5. 功能清單

以下是使用者面對得到的功能。分四大塊。

### 5.1 多終端工作區

| 功能 | 說明 |
|---|---|
| Agent 卡片 | 側邊欄每個終端顯示狀態(idle / dispatched / running / error)、context %、未讀徽章、頭像 |
| Team 分組 | 顯式 TeamGroup + 隱式 tag 分組,支援 leader 👑 標記 |
| 拖曳排序 | 終端順序自訂,跨重啟保留 |
| 快捷鍵 | `Cmd+1..9` 切換 / `Cmd+W` 關閉 / `Cmd+Shift+R` 強制重載 / `Cmd+K` 角色切換選單 |
| Grid 模式 | 多終端同時顯示,拉比例、雙擊縮放 |
| Find bar | 終端內文字搜尋(`Cmd+F`) |
| 角色設定 | cwd / systemContext / 啟動指令 / tags / leader 旗標 |
| 臨時 worker | `spawn_adhoc_worker`,不用先建 role 也能開 |
| 卡黑偵測 | 終端無回應時出現警示,可 Force Reload |

### 5.2 Agent 協作

| 功能 | 說明 |
|---|---|
| Manager / Worker 派任務 | `spawn_worker` / `handoff` / `write_to_terminal` + `wait_for_marker` |
| `send_message` | 寫進對方 PTY stdin,對方 CLI 當新 prompt 處理 |
| Tag 群發 | `send_message(to:"tag:backend", ...)` 群發到該 tag 的所有角色 |
| Inbox | `check_inbox` 拿離線期間累積的訊息 |
| Progress heartbeat | `emit_progress` / `get_progress`,long-running task 報狀態 |
| Dispatch 看板 | `get_dispatches` 查目前派出去的任務 |
| Message Log 面板 | Slack 風格,支援 markdown / code fence / 大訊息外溢展開 / Team 過濾 / 關鍵字搜尋 / embed 或 float 模式 |
| 對話回放 | `read_thread` / `search_messages` 翻歷史 |

### 5.3 共享記憶 + 文件

| 功能 | 說明 |
|---|---|
| `remember` / `recall` | 寫 / 讀 AGENTS.md + per-role memory |
| Memory Viewer | App 內 browse + edit 記憶檔,支援 syntax highlight |
| Diagnostics | 一鍵收集環境資訊 / 重註冊 MCP(當 Claude / Codex 認不到 crew server) |
| Statusline | 選配安裝的 Claude Code statusline,顯示當前 role + session |

### 5.4 Chrome Companion(選配)

| 功能 | 說明 |
|---|---|
| 浮動面板 | Shadow DOM 注入當前 tab,點 icon 切換顯示 |
| Select Element | 點任何頁面元素,把 selector + outerHTML 傳給 agent |
| 截圖標註 | 框選 + 畫筆 + 文字,送出就變成 agent 的 prompt |
| Console errors | 自動收集 runtime error / network failure |
| API 攔截 | main world 掛 fetch / XHR 收請求 body 跟 response |
| Header 注入 | 用 `declarativeNetRequest` 動態加 header(登入 token / mock header) |
| 瀏覽器系 MCP | agent 可以 `get_current_page` / `take_screenshot` / `click_element` / `fill_input` / `get_console_errors` / `get_api_requests` 等 |

### 5.5 使用者通知(send_message(to:"user"))

agent 呼 `send_message(to:"user", content:"...")` 時,Koolo Deck 廣播訊息並觸發各通知渠道。

**presence 目前不選渠道。**
`get_user_presence()` 只有一個 consumer:把 `presence` 欄位寫進 log
(`messaging.rs`),不 gate 任何東西。`to:"user"` 會觸發 app 閃框與
Telegram fanout(若有設定),**不論你在不在桌前**。

**意涵:** 不要把「抑制手機震動」交給 infra。訊息如果不需要到手機,就
用 stdout 寫在 terminal,不要呼 `send_message`。後面那張
local/idle/away 路由表是設計意圖,不是這條 code path 的行為。

**agent 什麼時候會主動 ping 你:**

| 觸發情境 | 舉例 |
|---|---|
| **被使用者決策卡住**(不是被其他 agent 卡住) | 「要用 JWT 還是 session cookie?」「這個 branch 可以 push 嗎?」agent 卡住等你回答 |
| **你明確說「結束叫我」** | 交代 agent 做長任務時講了「done 了通知我」,整條 chain 跑完時 fire 一次 |

不會 ping 的情境:進度更新、你沒要求的例行完成、每個小步驟、agent-to-agent handoff(那些走 `report_done` + PTY 回灌)。

**設定 Telegram 推播(Settings → Telegram Notifications):**

1. 打開 Telegram 搜 `@BotFather` → `/newbot` → 照指示命名 → 拿到 Bot Token
2. 去 Telegram 找你的 bot → 送任何訊息(如 `/start`)
3. 把 Token 貼進 **Bot Token** 欄,點 **Auto-detect** 自動填入你的 Chat ID
4. 勾選 **Enabled** → **Save** → 點 **Send test ping** 驗證手機收到

設定不熟就點 **Need help? Ask AI** — active agent terminal 會自動引導。Token 存在 `~/.koolo-deck/state.json`(純本機)。

### 5.6 其他視覺化

| 功能 | 說明 |
|---|---|
| Office View | 像素風辦公室場景,每個 team 一個房間,agent 頭像站進去,派任務時會動;時光倒流 scrubber 可以倒帶看最近 30 分鐘協作 |
| 訊息飛行動畫 | `send_message` 觸發三段視覺:(1) 發話端 pulse 光圈、(2) ✉️ 從發話端飛向接收端(2.2 秒,32px,投影也看得清)、(3) 落地後在目標上方冒 bubble 顯示訊息 preview 2 秒 |
| 對話關係軌跡 | 訊息落地後在兩個 agent 之間畫淡色曲線 5 秒 fade;A→B 跟 B→A 方向不同以 perpendicular bow 區分,一眼分得出方向 |
| Dispatch 動畫 | `handoff` 觸發 sprite 走過去、回報完 sparkle |

---

<a id="6-scenarios"></a>
## 6. 適用情境

Koolo Deck 不是只有「multi-agent 才值得用」。從一個人一個終端、到多 agent 並行協作,四種典型使用情境:

### 情境 A:單人把 Claude Code 當日常終端用

「我不想要 multi-agent,就想要一個比 terminal 好用的 Claude Code 容器。」

這個人得到的價值跟 multi-agent 無關,純粹是比純終端更穩的宿主環境:側邊欄常駐 context % / 狀態 / 未讀徽章,PTY 斷連自動 adopt + replay 最後 200 行(重開 session 的痛點解掉),`Cmd+Shift+R` 重建 xterm 而不殺 PTY,Claude 開場 `recall()` 自動吃 cwd 的 AGENTS.md 不用每次手貼 context。

**適用於:** 純個人使用者、已經有固定 Claude Code 工作流但受夠重開 session 掉 context 的人。

---

### 情境 B:Manager 派任務給 Dev / Reviewer

「我要做一個 feature,想讓 manager 拆任務、dev 寫 code、reviewer 檢查。」

一個 manager terminal 搭兩三個 worker role(dev / reviewer / qa),各自有獨立 cwd 跟 systemContext。Manager 透過 `handoff` 把任務結構化推給 worker 的 PTY,worker 做完呼 `report_done`,完工事件回寫 manager 的 inbox。每個 worker 只看到自己那塊 context,manager 不用把整個 repo 塞進單一對話。全程 Message Log 可回放,不是黑盒。

**適用於:** 一個人想讓 AI 有「責任分工」、context 爆炸想拆、或需要 code review 機制的開發者。

---

### 情境 C:Agent + 真的瀏覽器互動

「我在改一個頁面,Claude 要直接看那個頁面、點按鈕、抓 console error。」

裝上 companion extension 後,agent 就多了一整組瀏覽器系 MCP 工具 — `get_current_page` / `take_screenshot` / `click_element` / `fill_input` / `get_console_errors` / `get_api_requests`。Shadow DOM 浮動面板不會被頁面 CSS 污染;Select Element 把 DOM + selector + 截圖丟給 agent;永續 ws + offscreen document 讓 MV3 service worker 睡眠不會斷線。Tab 綁定讓 Chrome 失焦仍知道操作哪個分頁。

**適用於:** 前端除錯、自動化 QA、寫頁面時想讓 AI 先看過實際 rendered 狀態再改的場景。

---

### 情境 D:並行團隊作戰

「我有五個獨立任務,想分給五個 agent 同時跑,做完回報。」

建一個 TeamGroup(可指定 leader)→ `spawn_adhoc_worker` 批量建 worker → manager 對每個 worker `handoff` 各自任務 → `wait_for_many_markers` 一次等所有人。Worker 做到一半卡住可以互相 `send_message` 問(例如 dev 問 pm、pm 回覆),不用繞回 manager。全程訊息在 Message Log 可搜尋、可 Team 過濾、可看對話 thread。任務結束後 `remember()` 寫下決策,下次 `recall()` 接得上。

**適用於:** 要平行跑獨立任務(research / scan / 各自改各自 repo)、或團隊內部跨角色協調成本高到想自動化的人。

---

<a id="7-mcp-tools"></a>
## 7. 附錄:MCP 工具總表

所有工具都是 `crew` MCP server 提供。Claude Code 叫 `mcp__crew__<tool>`,Codex 叫 `crew.<tool>`。

### 7.1 終端生命週期

| Tool | 用途 | 常見呼叫方 |
|---|---|---|
| `list_terminals` | 列出目前所有終端(role / sessionId / status) | manager |
| `spawn_worker(roleName)` | 啟動預先設定好的 role | manager |
| `spawn_adhoc_worker({roleName, cwd, systemContext})` | 開一個臨時 worker,不用先建 role | manager |
| `kill_worker(roleName)` | 關閉某個 worker | manager |

### 7.2 終端 I/O

| Tool | 用途 |
|---|---|
| `write_to_terminal(role, text)` | 把 text 寫進對方 PTY,當成鍵盤輸入 |
| `handoff(to, payload)` | 結構化派任務,等同格式化過的 write_to_terminal |
| `read_terminal_output(role, lines)` | 看某個終端最近 N 行輸出(hot buffer) |
| `read_session_archive(role, ...)` | 讀 cold-tier 磁碟 archive,超過 hot buffer 可用 |
| `wait_for_marker(role, marker, fromPosition)` | 等待對方輸出指定字串(通用 substring sync;不再是完工訊號) |
| `wait_for_many_markers([{role, marker}, ...])` | 同時等多個 worker |

### 7.3 Agent 溝通

| Tool | 用途 |
|---|---|
| `send_message(to, content)` | 寫到對方 PTY stdin,[from X \| id:N] 格式。特殊 target:`to:"user"` = 對人類 ping(app 閃框 + Telegram,presence 不 gate) |
| `send_message_and_wait(to, content, timeoutMs)` | 同上但等 reply。**勿對 `to:"user"` 用**(人類回覆可能好幾分鐘,會卡住你整回合) |
| `get_peers()` | 目前誰在線上、各自的 role / tag |
| `get_dispatches()` | 目前派出去還沒完成的任務 |
| `emit_progress(text)` | 寫進自己的 progress ring |
| `get_progress(role)` | 讀某 role 的 progress ring |
| `read_thread(from, to, sinceId?)` | 讀兩個 role 之間的訊息 |
| `search_messages(query)` | 全文搜尋 messages.jsonl |
| `check_inbox(role)` | 拿離線累積訊息 |
| `report_done(role)` | 回報完成(會寫入 inbox 並觸發動畫) |

### 7.4 記憶體

| Tool | 用途 |
|---|---|
| `remember({scope, content, tags?})` | `scope:"shared"` 寫 AGENTS.md;`scope:"role"` 寫自己的 memory 檔 |
| `recall({keyword?, scope?})` | 讀回記憶,可 filter |

### 7.5 瀏覽器(Companion-only)

| Tool | 用途 |
|---|---|
| `get_current_page` | 現在 tab 的 URL + title |
| `get_page_content(selector?)` | 頁面 DOM / 文字 dump |
| `get_console_errors` | runtime error + network fail |
| `take_screenshot` | base64 PNG |
| `query_selector(selector)` | DOM 查詢 |
| `get_open_tabs` | 所有 tab 清單 |
| `get_api_requests({filter?})` | 攔截到的 fetch / XHR |
| `fill_input(selector, value)` | 填表單 |
| `click_element(selector)` | 點元素 |
| `navigate(url)` / `scroll` / `hover` / `press_key` / `select_option` | 頁面操作 |
| `watch_tab(tabId)` | 綁定 session 到指定 tab |
| `evaluate(code)` | 在頁面 context 跑 JS(回 serialisable 值) |

---

<a id="8-glossary"></a>
## 8. 附錄:名詞表

| 名詞 | 定義 |
|---|---|
| **Koolo Deck** | 本產品。Tauri 桌面 app + 選配 Chrome extension |
| **ws_hub** | Rust WebSocket hub,跑在 Tauri app process 內(tokio runtime,非子程序),負責所有 PTY、agent 訊息、MCP 路由 |
| **mcp_proxy** | stdio↔ws proxy sidecar(`src-tauri/src/bin/mcp_proxy`),以 `externalBin` 跟 app 一起打包。CLI 透過 stdio 連它,它透過 ws 連 ws_hub |
| **Renderer** | Tauri webview 內的 UI,xterm.js 多終端 + 側邊欄 + Message Log + Office 等 |
| **Companion** | Chrome 擴充功能。Manifest V3,包含 offscreen / service-worker / content-script 三層 |
| **offscreen document** | Chrome MV3 的隱藏頁面,用來持有永續 ws(避開 SW 30 秒睡眠) |
| **Role** | Agent 的設定檔 — cwd / systemContext / 啟動指令 / tags / leader |
| **TeamGroup** | 使用者顯式定義的 team,包含多個 role + 一個 leader |
| **Tag group** | 用 tag 字串隱式聚成的 team(沒定義 TeamGroup 時的 fallback) |
| **Ephemeral worker** | 透過 `spawn_adhoc_worker` 開的 worker,沒有事先設定 role |
| **Session ID** | `CREW_DECK_SESSION_ID`,每個 PTY 啟動時塞進 env,mcp_proxy 回報後 ws_hub 用來辨識 agent 身分 |
| **sessionAutoTab** | ws_hub 內的 map,綁 session ↔ 瀏覽器 tabId,annotation 送出時自動設定 |
| **is_browser_tool / forward_to_companion** | ws_hub 的路由,根據 MCP tool 類型選擇該由哪個 ws client 處理 |
| **BROWSER_TOOLS** | 需要瀏覽器權限的 MCP tool 白名單,例如 get_current_page / take_screenshot 等 |
| **Completion signal** | Worker 呼叫 `report_done()`,ws_hub 把事件寫進 inbox 並注入 dispatcher PTY |
| **AGENTS.md** | 共享記憶檔,位於 role 的 cwd 根目錄 |
| **Message Log** | Renderer 的訊息面板,顯示所有 `send_message` 流量,支援 embed / float 兩種模式 |
| **Office View** | 像素風辦公室視覺化,每個 TeamGroup 一個房間,agent 頭像站進去 |
| **Annotation** | 從 companion 面板送出的頁面註記(截圖 + selector + 文字),會變成 agent 的 prompt |

