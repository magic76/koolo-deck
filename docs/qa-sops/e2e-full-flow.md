# SOP: 完整 E2E 流程 — 建活動 + 跑 invitee 任務

> 從 0 到 1：agent 自動建立活動 → 自動發 invitee 完成任務 → QA 看結果。

整套流程約 2-3 分鐘，比人工 30 分鐘快 10x。

## 工具串接架構

```
┌────────────────┐    ┌────────────────┐    ┌────────────────┐
│ admin /create  │ →  │ campaign +     │ →  │ QCenter /tools │
│ (E2E SOP)      │    │ referralCode   │    │ (API)          │
└────────────────┘    └────────────────┘    └────────────────┘
       agent                  agent                  agent
       70秒                   1秒                    幾秒
```

## 必要前置

1. agent 載入 `mystery-box.md` / `tier-reward.md` SOP
2. agent 知道 QCenter QA tool API（見下方）
3. QA 提供 voucher ID + 期望的 invitee 人數 + 任務類型

## Phase 1: 建活動（已自動化）

跟 agent 說：
> 跑 mystery-box.md，voucher 用 BNxxx，建好後 publish

agent 跑完回傳：
- campaign ID（如 104378）
- activityCode（如 `qa-smoke-mystery-20260517-v2`）
- campaign type（LITE_REFERRAL → 對應 CPA_ prefix referralType）

**publish 重點**：
- 圖片 URL **必須**是白名單域名：`placehold.co` / `bin.bnbstatic.com/image/growth-paas` / `static.qa1fdg.net/image/growth-paas`，不能用 `public.bnbstatic.com/...`
- BE 會驗 `Validation failed: The image url list are invalid or not under the allowed domains`

## Phase 2: 拿 referralCode

publish 後 BE 會生 referralCode。從 `/admin-api/growth/paas/resource/single` GET 抓：

```js
// resp.data.globalContent.registerMethodList[0].referralCode
// 通常會是 CPA_<某段 hash>，因為 type=LITE_REFERRAL
```

或從 admin URL `/edit/<id>` 進去後在 Step 1 看到。

## Phase 3: 用 QCenter API 跑 invitee 任務

**前置**：navigate 到 `https://qcenter.k8s.qa1fdg.net/tools#/qatools/growth/referralCampaign`，然後在那個 origin 發 fetch（不要帶 credentials）。

### 3 個 API 一覽

| API | 用途 | 重點欄位 |
|-----|------|---------|
| `/v1/growth/mission-campaign/build-referral-relationship` | 用現成 invitee UID 建關係 | `referralType, referralCode, refereeId` |
| `/v1/growth/mission-campaign/batch-referral-relationships` | 自動開帳號 + 建關係 | `referralType, referralCode, numberOfInvitees` |
| `/v1/growth/mission-campaign/complete-batch-referral-tasks` | **一條龍：開帳號 + 建關係 + 完成任務** | 同上 + `taskType` + 任務參數 |

### referralType 判斷

- `CPA_*` prefix → `Lite Referral`
- 沒 `CPA_` prefix → `Standard Referral`

⚠️ 搞錯 type 仍會回 `code: 0` 但 `successfulInvitees: []`。

### 推薦流程：用 API 3（一條龍）

```js
const url = 'https://growth-tools.k8s.qa1fdg.net/v1/growth/mission-campaign/complete-batch-referral-tasks';

// 共同欄位
const base = {
  referralType: 'Lite Referral',  // CPA_ → Lite Referral
  referralCode: 'CPA_xxxxxxx',
  numberOfInvitees: 5,
  taskType: 'Referral - Trade'    // 或 KYC / Deposit
};

// taskType 各自要的額外欄位
const variants = {
  'Referral - KYC': { kycStage: 'Basic' },  // Basic / Intermediate / Advanced / Advanced Pro
  'Referral - Deposit': { depositType: 'P2P', amount: '100' },  // P2P / Card Deposit / Fiat Deposit / Crypto Deposit
  'Referral - Trade': { tradeType: 'Spot', amount: '50' }       // Spot / Margin / USDS-M Future / Coin-M Future / Convert Trade
};

const resp = await fetch(url, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ ...base, ...variants[base.taskType] })
});
const json = await resp.json();
// json.data.successfulInvitees: [{ userId, referralBindingSent: true, kafkaMessageType: "LITE_REFERRAL_BINDING", depositSent, tradeSent, kycUpgradeSent }, ...]
```

### 成功檢查

看 `successfulInvitees` 而非 `totalSuccess`（後者誤導）：
- ✅ `referralBindingSent: true` + `kafkaMessageType: "LITE_REFERRAL_BINDING"` 代表 binding 成功
- 但 `depositSent` / `tradeSent` / `kycUpgradeSent` 可能是 false — 代表那個動作沒單獨送 Kafka，可能要後續補打或活動流程本來就這樣

## 完整 SOP（給 agent）

```
QA 給：voucher ID = BN1126..., 5 個 invitee, 都跑 Spot trade

agent 流程：
1. 跑 mystery-box.md 全自動建活動 (~70s)
   └─ 拿到 campaign 104378, activityCode qa-smoke-mystery-20260517-v3
2. publish (Step 5 後送 publish API)
3. GET /admin-api/growth/paas/resource/single { id: 104378 }
   └─ 取 globalContent.registerMethodList[0].referralCode → CPA_xxxxx
4. open Playwright tab to qcenter referralCampaign page
5. fetch complete-batch-referral-tasks {
     referralType: 'Lite Referral',
     referralCode: 'CPA_xxxxx',
     numberOfInvitees: 5,
     taskType: 'Referral - Trade',
     tradeType: 'Spot',
     amount: '50'
   }
6. 回報 createdUserIds + 各 Kafka flag

QA 接手：登入 admin 看 campaign data 是否進來、leaderboard 是否反映、
       reward 是否發放（看 voucher claim 紀錄）。
```

## 已知坑

| 症狀 | 原因 | 修法 |
|------|------|------|
| publish 出 110002 image url 錯 | 用了非白名單域名 | 換 `placehold.co` 或 `bin.bnbstatic.com/image/growth-paas` |
| `successfulInvitees: []` 但 code: 0 | referralType 跟 referralCode prefix 不符 | CPA_ 前綴用 'Lite Referral'，沒前綴用 'Standard Referral' |
| `depositSent: false` | 活動流程不一定要單獨送 deposit Kafka | 視測試需求決定要不要補 API |
| QCenter API CORS 失敗 | 從 admin origin call | 必須先 navigate 到 qcenter，從那 origin call |
| QCenter API 401 | 帶了 credentials | fetch 不要設 credentials（CORS wildcard） |

## 後續可能擴充

- `Referral - Trade` 之後加 `Convert Trade` / `Margin` 等 variant
- `Referral - Deposit` 加 P2P 流程驗證
- 多 invitee 不同任務交叉測試
