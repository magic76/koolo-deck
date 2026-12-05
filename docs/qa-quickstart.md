# Koolo Deck QA 快速上手指南

給 QA 工程師的 Koolo Deck + Chrome Companion 操作手冊。
假設你已經會測 web app,但沒用過 AI agent。

---

## 1. 安裝

### 1.1 安裝 Koolo Deck (Electron App)

1. 從 Releases 頁面下載最新 `.dmg`。
2. 拖進 `/Applications`，首次啟動右鍵 → Open（繞過 macOS 未簽名警告）。
3. 啟動後會自動：
   - 開 WebSocket hub `ws://localhost:18316`
   - 註冊 `crew` MCP server 到 `~/.claude.json`
4. 驗證：在終端機跑 `claude mcp list`，看到 `crew` 打勾即可。

### 1.2 安裝 Chrome Extension (Companion)

Companion 讓 agent 能操作瀏覽器——截圖、填表單、點元素、抓 console error、攔截 API。

1. 打開 Koolo Deck → Settings → Integrations。
2. 點 **Copy to folder...** 選一個固定位置（如 `~/Documents/crew-deck-ext`）。
3. Chrome 開 `chrome://extensions` → 開啟右上角 **Developer mode**。
4. 點 **Load unpacked** → 選剛才的資料夾。
5. 把 Koolo Deck 圖示釘選到 Chrome 工具列。

> 日後 app 更新會自動同步 extension 檔案，回 `chrome://extensions` 點 Koolo Deck 卡片上的 **↺ reload** 即可。

### 1.3 建立第一個 QA 終端

1. 在 Koolo Deck 側邊欄點 **+** 新增終端。
2. 點 **Start** 啟動 CLI（預設 `claude`）。
3. 上方角色輸入框填 `qa`。

完成。你現在有一個叫 `qa` 的 AI agent 可以用了。

---

## 2. 基本操作

### 2.1 開啟 Companion Panel

在 Chrome 任意頁面點工具列上的 **Koolo Deck 圖示** → 頁面上方會出現一個浮動面板（Shadow DOM，不受頁面 CSS 影響）。

面板組成：
- **Status bar** — 連線狀態（綠點 = connected）
- **Link terminal** — 下拉選單，選擇要把這個 tab 綁定到哪個 agent
- **Select & Ask Claude** — 點頁面元素 + 附帶問題送給 agent

### 2.2 綁定 Tab 到 Agent

在 Companion 面板的 **Link terminal** 下拉選你的 `qa` 終端。這一步很重要：
- 綁定後，agent 的 `take_screenshot`、`click_element` 等工具會作用在這個 tab
- 不綁定的話 agent 會報 "No active tab"

### 2.3 發送 Annotation

1. 點 **Select & Ask Claude**。
2. 在頁面上點你關注的元素（會高亮）。
3. 彈出對話框，輸入你的問題（如「這個按鈕為什麼是 disabled?」）。
4. 點 **OK** — 截圖 + 元素資訊 + 你的問題會一起送進 agent 的終端。

Agent 會看到完整的上下文（DOM selector、元素屬性、截圖），然後開始分析。

---

## 3. 常見 QA 場景

以下每個場景都可以直接在 agent 終端裡用自然語言指揮，不需要手動呼叫 MCP tool。但了解底層工具有助於你寫出更精準的指令。

### 3.1 切換測試環境（Header Profile）

Koolo Deck 的 Chrome Extension 支援 request header 注入（透過 `declarativeNetRequest`），可以切不同環境、帶 auth token。

設定方式：
1. 打開 Koolo Deck → Settings。
2. 建立 Header Profile，例如：
   - **QA 環境**: `X-Env: qa`, `X-Auth-Token: <token>`
   - **Staging 環境**: `X-Env: staging`, `X-Auth-Token: <token>`
3. 在需要的時候切換 active profile，Extension 會自動對所有 request 注入對應 header。

> Header Profile 會同步到 pty-server，所有 agent 共用同一份設定。

### 3.2 Mock API 測異常場景

用 `mock_api` 攔截指定 API，返回自訂 response。不需要改後端、不需要 proxy。

**場景：測 500 error handling**

在 agent 終端輸入：
```
幫我 mock /api/user/info 回傳 500 error，response body 是 {"code": "INTERNAL_ERROR", "message": "server error"}
```

Agent 會呼叫：
```
mock_api({
  pattern: "/api/user/info",
  status: 500,
  response: { code: "INTERNAL_ERROR", message: "server error" }
})
```

**場景：測空資料**
```
mock /api/orders 回傳空陣列
```

**場景：測特定 error code**
```
mock /api/payment/submit 回傳 403，body 是 {"code": "KYC_REQUIRED"}
```

重點：
- Mock 是**持久的**，重新整理頁面仍然生效
- 可以同時 mock 多個 API（堆疊）
- 用 `mock_api_list` 查看目前的 mock
- 測完務必呼叫 `mock_api_clear` 清除，否則會影響後續測試
- 設定 `ttlMinutes` 可以讓 mock 自動過期

```
清除所有 mock
```

### 3.3 查看 React Component State

用 `inspect_react` 直接讀取 component 的 props、hooks state、children，不需要裝 React DevTools。

**場景：按鈕為什麼 disabled?**
```
幫我看一下 button.submit-btn 的 React state，我想知道為什麼它是 disabled
```

Agent 會呼叫：
```
inspect_react({ selector: "button.submit-btn" })
```

回傳的資料包含：
- `props` — 所有傳進來的 props（含 disabled 的值）
- `hooks` — 每個 useState/useReducer 的當前值（如 `isLoading`、`isValid`）
- `children` — 子 component tree

**場景：表單驗證狀態**
```
看一下 #registration-form 的 React state，確認 validation 的值
```

**場景：追溯 Context Provider**
```
inspect FormContext.Provider 的 contextValue
```

用 `componentName` 參數按名稱搜尋（適合找 Provider 這類沒有 DOM anchor 的 component）。

### 3.4 修改 React State 跳過多步驟設定

用 `mutate_react` 直接改 component 的 useState 值，觸發 re-render。省去手動操作多個步驟。

**場景：跳到「已完成 KYC」狀態**
```
把 KycStatus component 的 hookIndex 0 改成 "verified"
```

工作流：
1. 先 `inspect_react` 看目前的 hooks 列表和 index
2. 找到你要改的 useState hook（例如 index 0 = status）
3. `mutate_react` 設新值

```
幫我用 inspect_react 看 .kyc-panel 的 hooks，然後把 status 改成 verified
```

Agent 會：
```
inspect_react({ selector: ".kyc-panel" })
// → hooks: [{ value: "pending" }, { value: false }]

mutate_react({ handle: "<handle>", hookIndex: 0, value: "verified" })
```

限制：
- 只能改 useState / useReducer 的 hook（有 queue 的）
- useRef / useMemo / useEffect 不能 dispatch
- 值必須是 JSON 可序列化的

### 3.5 表單自動填寫

用 `fill_input` 批量填表單，支援 React / Vue / Angular 的受控 input。

**場景：填寫註冊表單**
```
幫我填寫註冊表單：
- 姓名: Test User
- Email: test@example.com
- 電話: 0912345678
- 地址: 台北市信義區
```

Agent 會逐一呼叫：
```
fill_input({ selector: "#name", value: "Test User" })
fill_input({ selector: "#email", value: "test@example.com" })
fill_input({ selector: "#phone", value: "0912345678" })
fill_input({ selector: "#address", value: "台北市信義區" })
```

搭配 `click_element` 可以一條龍完成表單送出：
```
填完表單後點 Submit 按鈕
```

### 3.6 下拉選單操作

用 `select_option` 操作 `<select>` 下拉選單。

**場景：選擇國家**
```
把國家下拉選單選成 Taiwan
```

Agent 呼叫：
```
select_option({ selector: "#country-select", values: ["Taiwan"] })
```

支援多選（`<select multiple>`）：
```
select_option({ selector: "#tags", values: ["urgent", "bug"] })
```

### 3.7 截圖對比

用 `take_screenshot` 擷取當前 tab 的截圖，agent 可以直接看到畫面並做視覺分析。

**場景：比對兩個狀態**
```
截一張目前的畫面，然後我切換語系後你再截一張，比對兩張有什麼差異
```

**場景：確認 RWD**
```
截圖目前的頁面，幫我看 mobile 版有沒有跑版
```

搭配 triage 做全面健檢：
```
幫我做一次完整的頁面 triage — 看 console error、API error、截圖
```

Agent 會呼叫 `triage()` 一次拿到：console errors、API errors、頁面內容摘要，加上截圖綜合判斷。

---

## 4. 進階技巧

### 4.1 用自然語言指揮 Agent 做驗證

你不需要記住任何 MCP tool 名稱。直接用自然語言描述你要驗證的場景：

```
我要測試這個頁面在 API timeout 的情況下是否正確顯示 error message：
1. mock /api/data 回傳 504
2. 重新整理頁面
3. 截圖看 error message 有沒有出現
4. 檢查 console 有沒有 uncaught error
```

Agent 會自動組合 `mock_api` → 頁面操作 → `take_screenshot` → `get_console_errors` 完成整個驗證流程。

### 4.2 API 攔截與檢查

```
顯示這個頁面最近的 API 請求，過濾出失敗的
```

Agent 呼叫 `get_api_requests({ statusFilter: "error" })`，你可以看到失敗的 URL、status code、response body 片段。

要看完整 response：
```
抓 /api/user/info 的完整 response body
```

Agent 用 `capture_api_response({ urlPattern: "/api/user/info" })` 取得未截斷的完整回應。

### 4.3 連續驗證流程

一次描述多個驗證步驟，agent 會按順序執行：

```
幫我跑一輪 happy path 驗證：
1. 填寫登入表單 (user: qa_test, password: Test123!)
2. 點 Login 按鈕
3. 等頁面跳轉完成
4. 截圖確認 dashboard 有出現
5. 檢查 console 沒有 error
6. 把結果整理給我
```

### 4.4 Highlight 確認元素

不確定 agent 看到的是不是你想的那個元素？用 `highlight_component`：

```
幫我用 inspect_react 看 .user-card，然後 highlight 出來讓我確認
```

Agent 會在頁面上畫一個紅色外框 + 標籤，持續 3 秒，讓你目視確認位置正確。

### 4.5 清理提醒

測試結束前務必清理：

```
清除所有 API mock，確認沒有殘留
```

這等同於 `mock_api_clear()`。養成習慣：每次測試 session 結束前都清一次。

---

## 常見問題

| 症狀 | 解法 |
|---|---|
| Extension 顯示 Disconnected | 確認 Koolo Deck app 有在跑（`ws://localhost:18316` 可連） |
| Agent 回 "No active tab" | 在 Companion 面板的 Link terminal 綁定 tab，或先送一次 annotation |
| `inspect_react` 找不到 component | Production 打包後 displayName 可能被 minify，改用 `selector` 參數 |
| `fill_input` 沒觸發 onChange | 框架不常見或用了自訂 input，試 `click_element` + `browser_type` 組合 |
| mock_api 重整後失效 | 不應該發生（mock 是持久的）。去 `mock_api_list` 確認 mock 還在 |
| `browser_call` 回 origin-denied | 到 Settings → Advanced → Browser Origins 加入該頁面的 origin |
