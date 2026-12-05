import { effectiveLocale, getLocale } from './i18n/locale';
import { t } from './i18n/strings';

function resolvePath(obj: unknown, path: string): string {
  const parts = path.split('.');
  let cur: unknown = obj;
  for (const p of parts) {
    if (cur == null) return '';
    cur = (cur as Record<string, unknown>)[p];
  }
  return typeof cur === 'string' ? cur : '';
}

export function applyI18nToDom(): void {
  const strings = t();
  const i18nEls = document.querySelectorAll<HTMLElement>('[data-i18n]');
  const titleEls = document.querySelectorAll<HTMLElement>('[data-i18n-title]');
  i18nEls.forEach((el) => {
    const key = el.getAttribute('data-i18n');
    if (!key) return;
    const val = resolvePath(strings, key);
    if (val) el.textContent = val;
  });
  document.querySelectorAll<HTMLElement>('[data-i18n-html]').forEach((el) => {
    const key = el.getAttribute('data-i18n-html');
    if (!key) return;
    const val = resolvePath(strings, key);
    if (val) el.innerHTML = val;
  });
  titleEls.forEach((el) => {
    const key = el.getAttribute('data-i18n-title');
    if (!key) return;
    const val = resolvePath(strings, key);
    if (val) el.setAttribute('title', val);
  });
}

export function initI18nDom(): void {
  applyI18nToDom();
  effectiveLocale.subscribe((newLocale) => {
    applyI18nToDom();
  });
}
