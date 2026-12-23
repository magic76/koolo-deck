# Koolo Deck

[English](./README.md) | 繁體中文

*一群 AI agent，就在你的桌邊。*

桌面多 agent 終端機工作台。讓 Claude Code、Codex CLI、OpenCode、
Google Antigravity CLI（agy）和一般 shell 並排跑；agent 之間可以直接
傳訊息、派任務給彼此，跨 session 共用記憶，還能選配 Chrome extension，
讓 agent 操作你的瀏覽器。

## 安裝

### 1. 取得 App

```sh
curl -fsSL https://raw.githubusercontent.com/magic76/koolo-deck/main/scripts/install.sh | sh
```

安裝腳本會偵測你的 Mac 晶片（Apple Silicon arm64 或 Intel x86_64），
下載對應版本，把 **Koolo Deck.app** 放進 `/Applications`；
不需要 Rust 和 Node.js。

也可以手動安裝：到 [GitHub Releases](https://github.com/magic76/koolo-deck/releases)
下載對應晶片的 `.dmg`，打開後把 **Koolo Deck** 拖進 `/Applications`，
再清除下載隔離屬性：

```sh
xattr -cr "/Applications/Koolo Deck.app"
codesign --force --deep --sign - "/Applications/Koolo Deck.app"
```

一行指令安裝會自動清隔離屬性、並在你的 Mac 上做 ad-hoc 簽名。
App 沒有公證；如果 macOS 首次開啟仍擋下，對 App 按右鍵選**打開**。

首次啟動會：

1. 在 `127.0.0.1:18316` 啟動內嵌 WS hub（`ws_hub`）。
2. 把內附的 `mcp_proxy` 註冊為 `crew` MCP server，寫入
   `~/.claude.json`、`~/.codex/config.toml`（有裝 Codex 時）、
   `~/.config/opencode/opencode.jsonc`（有裝 OpenCode 時）、
   `~/.gemini/config/mcp_config.json`（`~/.gemini` 存在時，給 agy 用）。
3. 開出終端機側邊欄視窗。

已在跑的 Claude Code、Codex、OpenCode、agy 請重啟，讓它們讀到新的 MCP 設定。

### 2.（選配）安裝瀏覽器 companion

Companion 提供瀏覽器範圍的 MCP 工具（看即時頁面、截圖、點元素、
填表單、console 錯誤、API 攔截），還有在任何網頁上
「選元素 → 問 Claude」的流程。

1. 開 `chrome://extensions/` → 啟用**開發人員模式**。
2. 點**載入未封裝項目** → 選 `.../Koolo Deck.app/Contents/Resources/extension/dist/`
   （clone repo 的話選 `extension/dist/`）。
3. 在任何頁面點 Koolo Deck 圖示 → 該分頁會出現浮動面板（Shadow DOM）。

Companion 用隱藏的 offscreen 文件保持跟 App 同一個 `:18316` 的
WebSocket 長連線，不受 Manifest V3 service worker 休眠影響。

### 前置需求

你需要**至少一個**以下 CLI。App 是協調它們，不附贈 agent 本身：

- **Claude Code** — [文件](https://docs.anthropic.com/en/docs/claude-code)
- **Codex CLI** — [文件](https://developers.openai.com/codex)
- **OpenCode** — 選配
- **Google Antigravity CLI**（agy）— 選配

## 從原始碼建置

需要 Rust + Tauri CLI（`cargo install tauri-cli`）和 Node。

```bash
git clone https://github.com/magic76/koolo-deck.git
cd koolo-deck
./install.sh                 # 裝依賴、全部建置
bash scripts/dev.sh          # 建 renderer + Rust、啟動 App
```

或直接跑 Tauri dev loop（renderer 熱重載走 `CREW_DECK_DEV_URL`）：

```bash
cd src-tauri && cargo tauri dev
```

在 Apple Silicon macOS 上打包本機 Tauri App 和 bundle ZIP
（需要 Rust、Tauri CLI 和已安裝的依賴；不會發布 release）：

```bash
./pack.sh
# → src-tauri/target/release/bundle/macos/Koolo Deck.app
# → app/release/koolo-deck-<version>-arm64-bundle.zip
```

## Telegram 遠端指令

在 Settings → Notifications → Telegram 設定既有 bot token 和
**私人** chat ID，啟用通知，再開啟遠端指令並儲存。
請用專用 bot：其他 poller 或既有 webhook 會衝突。
不需要雲端服務或額外資料庫。Deck 必須在執行中。

- `/help`（`/h`、`/?`、`/start`）— 在地化指令清單
- `/peers`（`/p`、`/agents`、`/status`）— 線上角色、工作／卡住／閒置狀態、context %、目前任務
- `/list`（`/l`）— 精簡編號角色清單（`[1]..[N]`），方便快速指定
- `/send <角色|#> <訊息>` — 傳使用者訊息給一個已在跑的 AI CLI（也支援 `to <角色|#> <訊息>` 和 `@<角色> <訊息>`）
- `/screenshot [角色]`（`/screen`、`/s`）— 截 agent 終端機畫面傳成照片
- `/dashboard [角色] [寬度]`（`/d`、`/d stop`）— 即時更新的終端機監看（每 2 秒原地編輯訊息，閒置自動停）
- `/check [角色] [行數]`（`/tail`）— 看待決的共識決策或終端機最後 N 行輸出
- `/press [角色] [文字]` — 送文字 + Enter（或純 Enter）給在跑的前景 agent，核准框就這樣放行
- `/explain [角色] [問題]` — 請在跑的 agent 畫一張 Markdown 卡片傳回照片
- `/cancel [角色]`（`/k`）— 送 ESC 中斷 agent 目前生成
- `/model <角色> <模型>`（`/m`）— 要求某角色切換模型
- `/restart [角色]` — 重啟某角色的終端機
- `/sticky [角色|off]` — 設定／查看／清除省略 `[角色]` 時用的預設角色
- `/plans` — 列出進行中與最近的計劃及步驟狀態
- `/retro [天數]` — 產生本機回顧報告（1–90 天，預設 7）

只接受設定好的私人 chat 且 sender ID 相符的訊息（轉發訊息、群組、
過期 backlog 都會被拒）。不以 `/`、`@`、`to ` 開頭的純文字不會被路由。
寫入 PTY 的指令要求已有前景 Claude、Codex、OpenCode 或
Google Antigravity CLI agent 在跑（不支援 raw shell 執行、廣播、群組控制）。
改 bot 設定或用 auto-detect 前，先關掉遠端指令並儲存。
依賴遠端控制前，先用專用 bot 驗證。

## 瀏覽器驗證（僅本機開發）

在 Linux 或 macOS 跑 `bash scripts/browser-test.sh`（Rust 1.88+、Node/npm；
Ubuntu 需要 `libwebkit2gtk-4.1-dev`、`libayatana-appindicator3-dev`、
`librsvg2-dev`、`libxdo-dev`、`libssl-dev`、`build-essential` 和
`pkg-config`）。腳本會裝兩個 npm 專案、建 UI 和 headless Rust 執行檔，
不做桌面 sidecar 打包。用全新瀏覽器 context（例如 Playwright）開
**http://127.0.0.1:5174/sidepanel.html**。這是真的 Svelte renderer、
18318 上的 Rust hub、PTY 和協調協定；瀏覽器設定由暫時測試狀態檔支撐。
原生 Tauri IPC 刻意不可用，所以原生對話框、截圖、檔案工具和 Telegram
不在這裡驗證。Shell 在暫時 HOME 啟動，不繼承 API token 或 login shell 設定。
Deck 沒有 hook listener。Ctrl+C 停止兩個服務並丟棄測試狀態。
這是資料隔離，不是 OS 安全沙盒；只跑可信測試、在 loopback 或
可丟棄的開發機上。不要把任一 port 公開。
真 CLI 認證和 macOS 原生驗收仍需另外測試。

瀏覽器回歸：`node scripts/browser-smoke.mjs` 預設跑十輪全新隔離測試
（快速本機跑用 `DECK_SMOKE_ROUNDS=1`）。CI 要求
`DECK_SMOKE_ROUNDS=10 DECK_SMOKE_BATCHES=2`（連續兩組完整測試）。
第一輪建依賴和執行檔，後續重用建置但重建 HOME、hub 和瀏覽器 context。
每輪驗證唯一的 hub/Vite 身分、空的角色保留、全新 session ID；
前一輪服務沒關乾淨就失敗。它涵蓋斷線孤兒、被取代但仍連線的接收者、
分別延遲 sender/recipient 綁定、真 PTY 傳遞、Handoff 過濾與重載後歷史、
WebSocket 接管後重送 dispatch。替代 session 先保留角色再綁定；
斷線 shell 可在寬限期被接管，但不能接收角色 dispatch。
任一輪失敗整體失敗；不重試。

## 使用重點

**側邊欄**把終端機分成 Team / Ephemeral / Shells。每張 agent 卡顯示
狀態（idle / dispatched / running / error）、未讀徽章、context %。
點角色名換角色；拖曳排序。Cmd+1..9 切換、Cmd+W 關閉、
Cmd+Shift+R 強制重載空白終端機。

**Teams** — 把角色組成明確的 `TeamGroup`（例如 *Alpha Squad =
manager + dev + reviewer*）並指定 leader，或用預設 tag 分組驅動側邊欄標題。

**Agent 角色** — 在 Settings → Agent Roles 設定。每個角色有 cwd、
system context、啟動指令、選配 tags/leader 旗標。
把 manager 放上一個終端機，讓它指揮 workers。

**動態 workers** — manager 呼叫 `spawn_adhoc_worker({ roleName, cwd })`
建立一次性 worker，不用事先設定角色。

**共用記憶** — `remember()` / `recall()` 讀寫 `AGENTS.md`
（共用、依 cwd）和 `.claude/memory/<role>.md`（私人）。
兩者都能在 App 內 memory viewer 瀏覽編輯。

**跨 agent 訊息** — `send_message(to, content)` 把
`[from <role> | id:N] …` 寫進目標 PTY stdin，對方 CLI 當成新的使用者回合。
支援 tag 群組（`tag:<name>`）；廣播（`*`）已移除，改逐一傳。
Message Log 面板重播整個訊息流，支援 markdown、code fence、
spill-file 展開、team 過濾、搜尋。面板可浮動或停靠。

**瀏覽器 companion（選配）** — 載入後同一個 MCP server 提供
`get_current_page`、`take_screenshot`、`query_selector`、
`click_element`、`fill_input`、`get_api_requests` 等。
`ws_hub` 的 `BROWSER_TOOLS` 路由把瀏覽器工具送到 companion WebSocket，
所以呼叫者是沒有真 `chrome.tabs` 的 App 終端機也能用。
原始碼定位（`inspect_source`）在 dev build 回檔案:行號；
正式站或任何框架則回 grep 指紋（selector、文字、class、data-* 屬性），
agent 拿去 codebase 搜一樣找得到。

## Crew MCP 工具

自動註冊給 Claude Code、Codex、OpenCode、Google Antigravity CLI，
名稱 `crew`。agy 的設定存在 `~/.gemini/config/mcp_config.json`。依家族分組：

### 終端機生命週期與 I/O
| 工具 | 用途 |
|---|---|
| `list_terminals` | 列出進行中的終端機 |
| `spawn_worker(role)` | 啟動已設定角色的終端機 |
| `spawn_adhoc_worker(name, cwd, …)` | 啟動未事先設定的臨時 worker |
| `kill_worker(role)` | 關閉 worker 終端機 |
| `write_to_terminal(role, text)` | 派 prompt 給另一個 agent |
| `handoff(to, payload)` | 結構化任務交接 |
| `read_terminal_output(role, lines)` | 看 worker 輸出 |
| `read_session_archive(role, …)` | 讀冷層封存輸出 |
| `wait_for_marker(role, marker, fromPosition)` | 等 worker 輸出標記 |
| `wait_for_many_markers([…])` | 同上、多個 worker |

### Agent 協調
| 工具 | 用途 |
|---|---|
| `send_message(to, content)` | agent 對 agent 訊息（寫進 PTY stdin） |
| `send_message_and_wait(to, content, …)` | 傳送並等回覆 |
| `get_peers()` | 發現其他 agent |
| `get_dispatches()` | 列出目前交接 |
| `emit_progress(text)` | 長任務心跳 |
| `get_progress(role)` | 讀另一個 agent 的進度環 |
| `read_thread(from, to, …)` | 重播對話 |
| `search_messages(query)` | 全文搜尋訊息 log |
| `check_inbox(role)` | 清空排隊訊息 |
| `report_done(role)` | 通知任務完成 |

### 記憶
| 工具 | 用途 |
|---|---|
| `remember(scope, key, value)` | 持久化到 `AGENTS.md` 或 `.claude/memory/<role>.md` |
| `recall(keyword?)` | 載入角色＋共用記憶 |

### 瀏覽器（僅 companion）
| 工具 | 用途 |
|---|---|
| `get_current_page` | 目前分頁 URL＋標題 |
| `get_page_content(selector?)` | 頁面文字／DOM dump |
| `get_console_errors` | 最近 console 錯誤 |
| `take_screenshot` | 目前分頁 Base64 PNG |
| `query_selector(selector)` | DOM 查詢 |
| `get_open_tabs` | 列出所有分頁 |
| `get_api_requests` | 攔截到的 fetch/XHR |
| `inspect_source(selector)` | 元素→原始碼檔案:行號（dev）；正式站回 grep 指紋 |
| `fill_input` / `click_element` / `navigate`、`scroll`、`hover`、`press_key`、`select_option`、`watch_tab`、`evaluate` | 頁面自動化 |

## 架構一覽

單一 WebSocket hub 在 `:18316`；三種 client。

```
Claude Code / Codex CLI / OpenCode / Google Antigravity CLI (`agy`)
   │ stdio
mcp_proxy (sidecar) ────ws:18316────┐
                                    │      Tauri app (src-tauri/)
Chrome extension (optional)         │      ┌──────────────────────┐
 offscreen doc (persistent ws)      │      │ ws_hub (Rust)        │
   └─► service-worker               ├──►   │  Rust PTY shells     │
         ├─ chrome.tabs             │      │  agent messaging     │
         └─ chrome.scripting        │      │  MCP relay + memory  │
                                    │      │  Telegram bridge     │
Webview (renderer) ─ws:18316────────┘      └──────────────────────┘
 (terminals, sidebar, msglog,
  annotator)
```

資料流圖、模組地圖、設計決策見 [ARCHITECTURE.md](./ARCHITECTURE.md)。

## 常見問題

**Windows 能跑嗎？**
目前不行。Koolo Deck 是 macOS App（Apple Silicon 和 Intel 都有）。
repo 裡的瀏覽器介面是本機開發與驗證用的，不是支援中的 Windows／Web 版。

**CLI 卡在權限核准時怎麼辦？**
沒有 Deck 專屬的核准機制。切到那個 agent 的終端機，直接在裡面核准或拒絕，
跟平常在 CLI 裡一樣——Deck 不取代各 CLI 自己的權限設定。
有設定 Telegram 的話，也可以用 `/check 角色` 看卡在哪、
`/press 角色 yes` 從手機放行。

## 疑難排解

| 問題 | 解法 |
|---|---|
| 右側終端機空白 | `Cmd+Shift+R` 強制重載 xterm |
| MCP 顯示 "sender identity unknown" | 重啟 AI CLI 讓它重讀 env（尤其 Codex 需要 `env_vars = ["CREW_DECK_SESSION_ID"]`） |
| Claude 找不到 `crew` MCP | 關閉重開 Claude；用 `claude mcp list` 確認 |
| Port 18316 被佔 | `lsof -ti:18316 \| xargs kill -9`，重開 App |
| 瀏覽器 MCP 回 "No active tab" | 先從 companion 面板送一個標註，把 session 綁到分頁。或先裝 companion |
| Companion ws 不重連 | 在 `chrome://extensions` 停用再啟用 extension，offscreen 文件會重建 |
| macOS「無法驗證開發者」 | 右鍵 App → 打開（只需第一次；我們不提供公證版） |
| 舊安裝留下的 LaunchAgent | `launchctl bootout gui/$(id -u)/com.crewdeck 2>/dev/null; rm -f ~/Library/LaunchAgents/com.crewdeck.plist` |

## 目錄結構

```
koolo-deck/
  src-tauri/         Tauri (Rust) app: ws_hub, commands, mcp_proxy sidecar
    src/bin/mcp_proxy/  stdio→ws MCP bridge (shipped via externalBin)
  app/renderer/      Renderer (TS + Svelte islands, built by Vite)
  extension/         Chrome companion (MV3): background, offscreen, content
  scripts/           dev.sh, browser-test.sh, browser-smoke.mjs, local helpers
  docs/              Design notes and integration reports
  install.sh         Dev setup — install deps + build everything
  pack.sh            Local Tauri app + bundle ZIP (Apple Silicon)
```

## 已退役的桌面附加功能

Office、Desktop Pet、Dynamic Island 和 Deck 專屬權限核准已退役。
直接在 Claude Code、Codex 或 OpenCode 終端機核准／拒絕工具；
Deck 不覆寫原生權限設定。Deck 不再安裝或使用 Claude、Codex、agy hooks；
statusline 不變。Agy 從角色工作區 AGENTS.md 讀 Persona
（共用工作區則用角色專屬 custom agent），並用 root MCP 工具呼叫
metadata 取得的已儲存角色對話 ID 續聊。沒有確認 ID 時 Deck 開新對話，
不猜工作區最新對話。

## 僅本機散布

不內附 hosted updater、使用遙測或遠端設定分享。
在 Apple Silicon macOS 用 `./pack.sh` 建置、手動安裝。
工作區設定仍可在 Settings 本機匯出匯入。

### Agent 畫面偵測（A3）

Deck 用既有 vt100 parser 觀察 PTY 畫面，不用 CLI hooks 或探測 prompt。
MCP 工具 `explain_agent_state(role, screen?)` 回報觀察到的狀態、
勝出規則、來源、符合區域、片段和評估。選配的範例畫面只評估、
不修改即時終端機。`~/.koolo-deck/agent-detection/<agent>.toml`
的本機 TOML 覆寫有效時取代內建規則；Diagnostics 會回報無效檔案和 fallback。
沒有遠端規則更新。偵測到核准／輸入 modal 時，自動 prompt 以
`agent_blocked` 拒絕；不排隊、不重試。若 paste 後畫面才變 blocked，
不同的 `agent_blocked_after_paste` 結果警告可能殘留文字；
檢查並清除或刻意送出後再重試。使用者明確的終端機按鍵、
Telegram /press 和 /cancel 仍可用。未知畫面維持既有時間型 idle 政策。
內建 CLI 畫面範例需要在真 Mac CLI 上驗證。
