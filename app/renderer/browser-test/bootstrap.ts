import { createTestStorage } from './storage';

// Loaded instead of sidepanel.ts ONLY by the opt-in Vite test plugin.
async function boot() {
  const state = await fetch('/__deck_test/state', { cache: 'no-store' });
  if (!state.ok) throw new Error('Test state unavailable: ' + state.status);
  const initial = await state.json();
  const storage = createTestStorage(initial, async (items) => {
    const result = await fetch('/__deck_test/state', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(items),
    });
    if (!result.ok) throw new Error('Test state write failed: ' + result.status);
  });
  const w = window as unknown as { chrome?: Record<string, unknown>; __crewDeckPort: number; __crewDeckBrowserTest: boolean };
  w.__crewDeckPort = 18318;
  w.__crewDeckBrowserTest = true;
  if (!w.chrome) w.chrome = {};
  w.chrome.storage = storage;
  document.title = 'Koolo Deck — Browser verification';
  const notice = document.createElement('div');
  notice.textContent = 'BROWSER TEST · isolated state · native desktop APIs unavailable';
  notice.style.cssText = 'position:fixed;bottom:0;right:0;z-index:9999;padding:4px 8px;background:#573c09;color:#fff;font:11px system-ui;pointer-events:none';
  document.body.append(notice);
  await import('../sidepanel');
}
void boot().catch((error) => {
  console.error('[browser-test]', error);
  const banner = document.createElement('div');
  banner.textContent = 'Browser verification failed: ' + String(error);
  banner.style.cssText = 'position:fixed;inset:0;z-index:10000;background:#fff;color:#a00;padding:24px';
  document.body.append(banner);
});
