# SOP: Tier Referral Reward Campaign

> 全自動，~70 秒。前置：見 [_shared.md](_shared.md)。

## 必填參數（QA 提供）

- 預設值即可跑，要客製 reward 數量、tier 數時再說

## 流程

### Wizard → Step 1
依 [_shared.md Wizard 前置流程](_shared.md)，選 **Tier Referral Reward** card。

### Step 1: Basic Information

跟 Mystery Box Step 1 一樣（[mystery-box.md Step 1](mystery-box.md)），把 name / activity code 改成 tier-reward 命名即可：

```js
fill_input('input[placeholder="Campaign Name (For internal use)"]', 'QA Smoke Tier YYYYMMDD');
fill_input('input[placeholder="xxxxxx (Activity Code)"]', 'qa-smoke-tier-yyyymmdd');
fill_input('input[placeholder="Input the campaign Vega Budget ID"]', '12345');
// bn-select Campaign Objective + BU + Date picker + Testing Yes
// Force dirty + Force onClick Save + Next
```

### Step 2: Reward Configuration — 重點

Tier Reward 有**自己的 rewardForm**（不是 main campaign form）。

```js
// 從 threshold input 走 fiber 找 rewardForm
const thresholdInput = document.querySelector('input[placeholder="e.g. 1"]');
const fk = Object.keys(thresholdInput).find(k => k.startsWith('__reactInternal') || k.startsWith('__reactFiber'));
let rf = null, f = thresholdInput[fk];
for (let i = 0; i < 30; i++) {
  if (!f) break;
  const p = f.memoizedProps || {};
  if (p.rewardForm?.setValue) { rf = p.rewardForm; break; }
  f = f.return;
}

const opts = { shouldDirty: true, shouldValidate: true };
rf.setValue('balanceCap', '100', opts);
rf.setValue('tierConfig.0.threshold', '1', opts);
rf.setValue('tierConfig.0.rewardCap', '100', opts);
rf.setValue('tierConfig.0.rewards.0.rewardName', 'tier-reward-1', opts);
rf.setValue('tierConfig.0.rewards.0.rewardType', 'DIGITAL', opts);   // ⚠️ 必須 DIGITAL
rf.setValue('tierConfig.0.rewards.0.quota', '1000', opts);
rf.setValue('inviteeReward.rewardName', 'invitee-reward-1', opts);
rf.setValue('inviteeReward.rewardType', 'DIGITAL', opts);             // ⚠️ 必須 DIGITAL
rf.setValue('inviteeReward.quota', '1000', opts);

await rf.trigger();
// 確認 rf.formState.isValid === true

// 點 'Save Rewards & Continue' button
const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.trim() === 'Save Rewards & Continue');
btn.click();
```

### Step 3: Languages
直接 Force onClick Save → Next。en (Default) 已預設。

### Step 4: FE Content

Tier Reward 的 FE Content 比 Mystery Box 簡單，從 `errors.i18nContentMap.en` 看實際必填，bulk 設 BTS key。

```js
const opts = { shouldDirty: true, shouldValidate: false };
// 大概的必填（請從 errors 結構驗證）：
form.setValue('i18nContentMap.en.bannerTitle', 'gro-qa-tier-banner', opts);
form.setValue('i18nContentMap.en.bannerDescription', 'gro-qa-tier-banner-desc', opts);
// ... 看 errors 補齊
await form.trigger();
```

### Step 5: Communication Setup
直接 Force onClick Save，Disabled 預設。

## 已知坑

| 症狀 | 原因 | 修法 |
|------|------|------|
| 'Save Rewards & Continue' 按下去沒反應 | `rewardType` 用 VOUCHER/TOKEN_VOUCHER（需要 voucherTemplateId） | 改用 DIGITAL |
| rewardForm.setValue 寫進去但畫面沒顯示 | reward form 與 UI 不同 form，正常 | 不影響 save，照樣會通過 |
| fill_input 改的值沒進 rewardForm | rewardForm 是獨立 form 不是 main form | 必須用 `rf.setValue` 不能用 fill_input |

## 為什麼 Reward Type 只能 DIGITAL

| Type | voucherTemplateId 需求 | 結果 |
|------|----------------------|------|
| TOKEN_VOUCHER | 需要（空 = invalid） | ❌ |
| VOUCHER | 需要（空 = invalid） | ❌ |
| **DIGITAL** | 不需要 | ✅ |
| PHYSICAL | 不需要 | ✅ |

QA 自動化用 DIGITAL 最快過 isValid。要測 voucher 邏輯就走 Mystery Box（那邊有 voucher mock 路徑）。
