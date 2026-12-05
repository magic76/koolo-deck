// Runs in ISOLATED world at document_start.
// Two jobs:
//   1. Hydrate: read mock config from chrome.storage.local, inject into MAIN
//      world so api-interceptor's fetch/XHR wrappers intercept from first script.
//   2. Persist: listen for postMessage from MAIN world (sent by evaluate_script
//      when mock_api is called) and write to chrome.storage.local.
//
// This content script is the persistence bridge — it's the only component that
// both runs the latest code (reloaded with extension) AND has chrome.storage access.

// --- Hydration: inject stored mocks into MAIN world ---
chrome.storage.local.get(['extensionMocks'], (result) => {
  const mocks = result.extensionMocks;
  if (!Array.isArray(mocks) || mocks.length === 0) return;
  const now = Date.now();
  const active = mocks.filter((m: any) => !m.expiresAt || m.expiresAt > now);
  if (active.length === 0) return;

  const script = document.createElement('script');
  script.textContent = `(function(){
    var w=window;
    w.__mcpMocks=w.__mcpMocks||[];
    var ms=${JSON.stringify(active)};
    for(var i=0;i<ms.length;i++){
      var dup=false;
      for(var j=0;j<w.__mcpMocks.length;j++){
        if(w.__mcpMocks[j].id===ms[i].id){dup=true;break;}
      }
      if(!dup)w.__mcpMocks.push(ms[i]);
    }
  })();`;
  (document.head || document.documentElement).appendChild(script);
  script.remove();
});

// --- Persistence: listen for mock storage commands from MAIN world ---
window.addEventListener('message', async (e) => {
  if (!e.data || e.data.source !== '__mcpMockBridge') return;

  if (e.data.action === 'store') {
    const mock = e.data.mock;
    if (!mock || !mock.id) return;
    const { extensionMocks = [] } = await chrome.storage.local.get('extensionMocks');
    const now = Date.now();
    const active = (extensionMocks as any[]).filter((m: any) => !m.expiresAt || m.expiresAt > now);
    if (!active.some((m: any) => m.id === mock.id)) {
      active.push(mock);
    }
    await chrome.storage.local.set({ extensionMocks: active });
  }

  if (e.data.action === 'clear') {
    const targetId = e.data.id || null;
    if (targetId) {
      const { extensionMocks = [] } = await chrome.storage.local.get('extensionMocks');
      const remaining = (extensionMocks as any[]).filter((m: any) => m.id !== targetId);
      await chrome.storage.local.set({ extensionMocks: remaining });
    } else {
      await chrome.storage.local.set({ extensionMocks: [] });
    }
  }

  if (e.data.action === 'list') {
    const { extensionMocks = [] } = await chrome.storage.local.get('extensionMocks');
    const now = Date.now();
    const active = (extensionMocks as any[]).filter((m: any) => !m.expiresAt || m.expiresAt > now);
    window.postMessage({ source: '__mcpMockBridgeResponse', mocks: active }, '*');
  }
});
