# Growth Admin Campaign 自動建立 SOP

給 QA 工程師的活動建立自動化手冊。每份 SOP 對應一種 campaign type，agent 載入後可以
全自動跑完 5 個 step（約 70 秒），讓 QA 把時間花在業務驗證而不是填表。

## 怎麼用

1. 在 Chrome 開啟 admin tool（QA env）：
   `https://growth-admin.fe.qa1fdg.net/#/one-stop-campaign/create`
2. Companion 點 send 把當前頁傳給 agent
3. 跟 agent 講要建什麼 + 任何特殊參數，例如：
   - 「按 [tier-reward.md](tier-reward.md) 建一個 Tier Referral Reward」
   - 「按 [mystery-box.md](mystery-box.md) 建一個 Mystery Box，voucher 用 BN1126…」
4. agent 跑完回傳 campaign ID，你接手做業務驗證

## 已支援的 Campaign Type

| Campaign | SOP | 狀態 | 平均時間 |
|----------|-----|------|---------|
| Tier Referral Reward | [tier-reward.md](tier-reward.md) | ✅ 全自動 | ~70s |
| Mystery Box | [mystery-box.md](mystery-box.md) | ✅ 全自動 | ~70s |

## 完整 E2E（建活動 + 跑 invitee 任務）

[e2e-full-flow.md](e2e-full-flow.md) — 從建活動到自動發 invitee 完成 KYC/Deposit/Trade 任務，
搭配 QCenter QA tool API。整套流程 2-3 分鐘，比人工快 10x。

## 還沒支援的 Type

| Campaign | 卡點 | 解法 |
|----------|------|------|
| 其他類型 | 還沒寫 SOP | 跟 agent 說「跑一次手動，我看你需要哪些欄位，幫你寫 SOP」|

## SOP 的限制

- **只在 QA env 用**：voucher mock 假資料不能放 prod
- **admin UI 改版會 drift**：如果 SOP 跑壞，agent 會 fallback 從 form errors 反推 schema，但你要回 SOP 補修正
- **圖片密集 step**：純圖片上傳（如 Mystery Box Step 4 部分欄位）目前 mock URL 帶過，業務驗收要自己看圖

## 為什麼要 SOP 而不是直接打 BE API

- E2E 流程能驗到 admin form validation（business rule 在 FE）
- 業務驗收看的就是 UI，跳過 UI 等於跳過真正的測試對象
- 但純資料的批量建立可以用 API（agent 也支援，問就是了）
