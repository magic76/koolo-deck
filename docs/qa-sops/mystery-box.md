# SOP: Mystery Box Campaign

> 全自動，~70 秒。前置：見 [_shared.md](_shared.md)。

## 必填參數（QA 提供）

- **voucher ID**：必須是真實的 reward voucher ID（如 `BN11262139695310686017`）
- 其餘可預設

## 流程

### Wizard → Step 1
依 [_shared.md Wizard 前置流程](_shared.md)，選 Mystery Box card。

### Step 1: Basic Information

```js
fill_input('input[placeholder="Campaign Name (For internal use)"]', 'QA Smoke Mystery YYYYMMDD');
fill_input('input[placeholder="xxxxxx (Activity Code)"]', 'qa-smoke-mystery-yyyymmdd');
fill_input('input[placeholder="Input the campaign Vega Budget ID"]', '12345');

// bn-select Campaign Objective: GrowthNew Users Acquisition & Onboard
// bn-select Business Unit: Central Marketing - Campaign

// Date picker (前置 +1d, +30d) — 見 _shared.md

// Testing Campaign 'Yes' radio (找 'Testing Campaign' label, walk parent, click 'Yes' .bn-radio)

// Force dirty hack on name field (見 _shared.md)
// Force onClick Save (top<100)
// 確認 URL 變 /edit/{id}
// Force onClick Next
```

### Step 2: Mission Modal — 重點

**先設好 voucher mock**：

```js
mock_api({
  pattern: '/admin-api/growth/challenge/checkVoucher',
  response: {
    code: '000000',
    success: true,
    data: {
      id: '<VOUCHER_ID>',
      status: 'ONGOING',         // ⚠️ 不能是 ACTIVE
      activityStatus: true,       // ⚠️ 必填
      voucherTemplateDTOList: [{
        voucherType: 'CASH_COUPON' // ⚠️ 必填且必須是 CASH_COUPON
      }]
    }
  }
});
```

**操作步驟**：

```js
// 1. 點 'Create a New Mission'
// 2. 點 Type #1 (.bn-radio)
// 3. fill_input 各欄位
fill_input('input[placeholder="Enter Name"]', 'qa-smoke-mystery-mission-yyyymmdd');
fill_input('input[placeholder="10"][type="number"]', '3');           // Box number 1~20
fill_input('input[placeholder="2,4,6,8"]', '2');                    // Surprise position
fill_input('input[placeholder="Enter Voucher ID"]', '<VOUCHER_ID>');

// 4. 設 radios
setRadioInGroup('Show leaderboard', 'Hide');
setRadioInGroup('Require users to open in APP to collect reward', 'No');
// (Reward distribution 預設 INVITEE 即可)

// 5. 驗證 mb form isValid
// 從 box-number input 走 fiber 找 control._formValues.parameter.obtainBoxMaxCount
// 確認 control._formState.isValid === true
// 如果 false 看 errors.parameter.defaultDistributeReward.campId.message:
//   "Voucher is not ONGOING and active" → 檢查 mock schema

// 6. 點 modal Save **TWO TIMES**
//    第一次：emit EVENT_MYSTERY_BOX_REWARD_INFO_SAVE → reward chain (COLLECTION/LOTTERY_TICKET/VOUCHER)
//    第二次：mission save 真正執行
const modalSave = Array.from(document.querySelectorAll('button')).filter(b => 
  b.offsetParent !== null && b.textContent?.trim() === 'Save'
).find(b => b.getBoundingClientRect().top > 1000);
modalSave.click();
await sleep(3500);
modalSave.click();   // ← 必須點第二次
await sleep(3500);

// 7. 確認 modal 關閉，UI 顯示 Mission ID
// 8. Force onClick page Save (top<100) → Force onClick Next
```

### Step 3: Languages
直接 Force onClick Save → Next。en (Default) 已預設。

### Step 4: FE Content (BTS keys + image URLs)

```js
const IMG = 'https://placehold.co/360x360.png';  // ⚠️ 必須白名單域名（placehold.co / bin.bnbstatic.com/image/growth-paas / static.qa1fdg.net/image/growth-paas）— public.bnbstatic.com 會被 BE 驗證擋掉
const opts = { shouldDirty: true, shouldValidate: false };
// form 是 main campaign form，從 input 走 fiber 找

// stringData
['mainMetaTitle','mainMetaDescription','mainTaskTitle','mainTaskListTitle','mainTitle1','mainTitle2'].forEach(k => 
  form.setValue(`i18nContentMap.en.stringData.${k}`, `gro-qa-mb-${k.toLowerCase()}`, opts)
);

// userCenterContent
form.setValue('i18nContentMap.en.userCenterContent.bannerTitle', 'gro-qa-mb-banner', opts);

// imageData (each .darkSmallUrl)
['bigBoxLocked','bigBoxOpenable','bigBoxOpened','mainMenuMap','mainMenuReferral','mainMenuReward','mainMenuRules','smallBoxLocked','smallBoxOpenable','smallBoxOpened'].forEach(k =>
  form.setValue(`i18nContentMap.en.imageData.${k}.darkSmallUrl`, IMG, opts)
);
form.setValue('i18nContentMap.en.imageData.mainBg.darkSmallUrl', IMG, opts);
form.setValue('i18nContentMap.en.imageData.mainBg.darkMediumUrl', IMG, opts);

// activityHistory + inviterTaskList[0]
form.setValue('i18nContentMap.en.activityHistory.img.darkSmallUrl', IMG, opts);
['description','tag','tip','title'].forEach(k =>
  form.setValue(`i18nContentMap.en.inviterTaskList.0.${k}`, `gro-qa-mb-task-${k}`, opts)
);
form.setValue('i18nContentMap.en.inviterTaskList.0.img.darkSmallUrl', IMG, opts);

await form.trigger();
// isValid: true ✅
// Force onClick Save → Next
```

### Step 5: Communication Setup
直接 Force onClick Save。Communication 設 Disabled（預設）。

## 收尾

```js
mock_api_clear();
```

QA 拿 campaign ID 進行業務驗證：
- BTS key 是否生效（`gro-qa-mb-*` 是否可被翻譯系統認得）
- Mystery Box reward chain 是否正確（COLLECTION 包 LOTTERY_TICKET + VOUCHER）
- 圖片用 mock URL，要實測請手動上傳真圖

## 已知坑

| 症狀 | 原因 | 修法 |
|------|------|------|
| modal Save 點下去出 "Voucher is not ONGOING and active" | mock schema 不對 | 用上面 mock_api 完整 schema |
| 點一次 Save modal 沒關 | 是 reward save phase，正常 | 點第二次 |
| Mission ID 不出現 | mb form isValid false | 檢查 errors.parameter |
| Step 4 isValid false | 漏設某個 imageData/stringData 子欄位 | 看 errors.i18nContentMap.en 結構 |
