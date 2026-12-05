# 共用模組（所有 SOP 都會用到）

## Wizard 前置流程（從 /create 到 Step 1）

```js
// 1. 'Set Up Campaign Myself' card
// 2. 'Campaign Creation' card
// 3. 'Next' button (top > 100, !disabled)
// 4. 'I already know which campaign tool to work on' button
// 5. window.scrollTo(0, document.body.scrollHeight); 選 campaign card
// 6. 'Next' button (top > 300, !disabled)
```

## Force-dirty hack（fill_input 不觸發 RHF isDirty）

```js
form.setValue('name', 'TEMP', { shouldDirty: true });
form.setValue('name', actualValue, { shouldDirty: true, shouldValidate: true });
```

## Force-onClick Save / Next

```js
btn.disabled = false;
const fk = Object.keys(btn).find(k => k.startsWith('__reactFiber') || k.startsWith('__reactInternal'));
let f = btn[fk];
for (let i = 0; i < 10; i++) {
  if (!f) break;
  const p = f.memoizedProps || {};
  if (p.onClick) { p.onClick(new MouseEvent('click', { bubbles: true })); break; }
  f = f.return;
}
```

## Date picker (Step 1)

```js
const dateInputs = document.querySelectorAll('input[placeholder="YYYY-MM-DD HH:MM"]');
const fk = Object.keys(dateInputs[0]).find(k => k.startsWith('__reactFiber') || k.startsWith('__reactInternal'));
let f = dateInputs[0][fk];
let dc;
for (let i = 0; i < 30; i++) {
  if (!f) break;
  const p = f.memoizedProps || {};
  if (p.onChange && p.mapFromFormField) { dc = p; break; }
  f = f.return;
}
dc.onChange(dc.mapFromFormField([Date.now() + 86400000, Date.now() + 30*86400000]));
```

## bn-radio set helper

```js
function setRadioInGroup(labelText, choice) {
  const label = Array.from(document.querySelectorAll('*')).find(el => 
    el.children.length === 0 && el.textContent?.trim() === labelText && el.offsetParent !== null
  );
  if (!label) return false;
  let p = label.parentElement;
  for (let d = 0; d < 6 && p; d++) {
    const radios = Array.from(p.querySelectorAll('.bn-radio'));
    if (radios.length >= 2) {
      const target = radios.find(r => r.textContent?.trim() === choice);
      if (target) { target.click(); return true; }
    }
    p = p.parentElement;
  }
  return false;
}
```

## bn-select 選擇（select_option 用不上時）

```js
async function pickFromBnSelect(fieldEl, optionText) {
  fieldEl.click();
  await sleep(500);
  const popups = Array.from(document.querySelectorAll('.bn-select-overlay-options'));
  const open = popups.find(p => Array.from(p.children).some(c => c.textContent?.trim() === optionText));
  Array.from(open.children).find(c => c.textContent?.trim() === optionText).click();
  await sleep(500);
}
```

## 找 main campaign form

```js
const nameInput = document.querySelector('input[placeholder="Campaign Name (For internal use)"]');
const fk = Object.keys(nameInput).find(k => k.startsWith('__reactFiber') || k.startsWith('__reactInternal'));
let f = nameInput[fk];
let form = null;
for (let i = 0; i < 100; i++) {
  if (!f) break;
  const p = f.memoizedProps || {};
  if (p.form?.formState && typeof p.form.getValues === 'function') { form = p.form; break; }
  f = f.return;
}
```

## 環境

QA admin: `https://growth-admin.fe.qa1fdg.net/#/one-stop-campaign/create`

mock_api 使用後**記得 mock_api_clear()**，不然下次跑會帶到舊 mock。
