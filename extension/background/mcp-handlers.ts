// Browser-scoped MCP handlers, executed in the service-worker context.
//
// The offscreen document holds the pty-server WebSocket and relays each
// forwarded request to this module via chrome.runtime.sendMessage.
// chrome.tabs / chrome.scripting live in the SW, so all handlers run here.
//
// Terminal/worker-scoped requests (spawn_worker, kill_worker, …) are NOT
// handled here — those stay in the Electron renderer. The `default` branch
// throws so pty-server can surface "not handled" to the caller.

async function resolveTabId(req: any): Promise<number | null> {
  const watched: number | undefined = req.__watched_tab;
  if (typeof watched === 'number' && watched > 0) {
    try { await chrome.tabs.get(watched); req.__resolved_tab = watched; return watched; }
    catch { /* stale tab id — fall through to active tab */ }
  }
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.id) { req.__resolved_tab = tab.id; return tab.id; }
  const [lastTab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (lastTab?.id) { req.__resolved_tab = lastTab.id; return lastTab.id; }
  const allActive = await chrome.tabs.query({ active: true });
  const fallback = allActive[0]?.id ?? null;
  if (fallback) req.__resolved_tab = fallback;
  return fallback;
}

// Origin allowlist for browser_call. The actual deny step was removed —
// any tab whose URL parses cleanly is allowed through. Kept as a thin
// wrapper so callers can stop branching on `allowed: false` once the rest
// of the codebase migrates off this contract.
export async function isOriginAllowed(tabId: number): Promise<{ allowed: boolean; origin: string | null }> {
  let tab: chrome.tabs.Tab;
  try { tab = await chrome.tabs.get(tabId); } catch { return { allowed: false, origin: null }; }
  const url = tab.url || '';
  let origin: string | null = null;
  try { origin = new URL(url).origin; } catch { return { allowed: false, origin: null }; }
  return { allowed: true, origin };
}

// Dynamic DNR rule to strip CSP headers for a specific tab's origin so
// evaluate_script (new Function) can run in MAIN world on sites whose
// CSP lacks 'unsafe-eval'.
const CSP_BYPASS_RULE_ID = 999;
async function ensureCspBypassRule(tabId: number): Promise<void> {
  let origin = '';
  try {
    const tab = await chrome.tabs.get(tabId);
    if (tab.url) origin = new URL(tab.url).origin;
  } catch {}
  if (!origin) return;
  const existing = await chrome.declarativeNetRequest.getDynamicRules();
  const hasRule = existing.some(r => r.id === CSP_BYPASS_RULE_ID);
  if (hasRule) {
    await chrome.declarativeNetRequest.updateDynamicRules({
      removeRuleIds: [CSP_BYPASS_RULE_ID],
    });
  }
  await chrome.declarativeNetRequest.updateDynamicRules({
    addRules: [{
      id: CSP_BYPASS_RULE_ID,
      priority: 1,
      action: {
        type: 'modifyHeaders' as any,
        responseHeaders: [
          { header: 'Content-Security-Policy', operation: 'remove' as any },
          { header: 'Content-Security-Policy-Report-Only', operation: 'remove' as any },
        ],
      },
      condition: {
        urlFilter: `${origin}/*`,
        resourceTypes: ['main_frame', 'sub_frame', 'script'] as any,
      },
    }],
  });
}

// Resize + re-encode a screenshot dataUrl so it stops blowing up the
// agent's context. chrome.tabs.captureVisibleTab returns a JPEG at the
// physical tab dimensions — on a Retina display that's ~2-3MB per frame,
// and Claude's vision token cost scales with pixel count. Capping at
// 1440px wide + JPEG q=0.75 matches what the companion annotation path
// already does (see annotator.ts compressImage) so the two routes
// produce comparable-sized images.
const MAX_SCREENSHOT_WIDTH = 1440;
const SCREENSHOT_QUALITY = 0.75;

async function compressDataUrl(dataUrl: string): Promise<string> {
  try {
    const resp = await fetch(dataUrl);
    const blob = await resp.blob();
    const bitmap = await createImageBitmap(blob);
    let { width: w, height: h } = bitmap;
    if (w > MAX_SCREENSHOT_WIDTH) {
      h = Math.round(h * (MAX_SCREENSHOT_WIDTH / w));
      w = MAX_SCREENSHOT_WIDTH;
    }
    // OffscreenCanvas is available inside MV3 service workers.
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext('2d');
    if (!ctx) return dataUrl;
    ctx.drawImage(bitmap, 0, 0, w, h);
    const outBlob = await canvas.convertToBlob({ type: 'image/jpeg', quality: SCREENSHOT_QUALITY });
    const buf = await outBlob.arrayBuffer();
    const bytes = new Uint8Array(buf);
    // btoa() can't take a huge string in one shot in some engines; chunk.
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return `data:image/jpeg;base64,${btoa(binary)}`;
  } catch {
    // If anything in the compression path fails, fall back to the raw
    // capture — better a large screenshot than no screenshot.
    return dataUrl;
  }
}

export async function handleBrowserMcpRequest(req: any): Promise<any> {
  switch (req.type) {
    case 'get_current_page': {
      const tabId = await resolveTabId(req);
      if (!tabId) throw new Error('No active tab');
      const tab = await chrome.tabs.get(tabId);
      return { url: tab.url, title: tab.title, id: tab.id };
    }

    case 'get_page_content': {
      const tabId = await resolveTabId(req);
      if (!tabId) throw new Error('No active tab');
      const selector = req.selector || null;
      const results = await chrome.scripting.executeScript({
        target: { tabId },
        func: (sel: string | null) => {
          let el: Element | null = null;
          if (sel) el = document.querySelector(sel);
          else el = document.querySelector('main, article, [role="main"], #content, #main-content, .main-content, .content');
          const target = el || document.body;
          const headings: string[] = [];
          target.querySelectorAll('h1, h2, h3, h4').forEach((h) => {
            const level = h.tagName.toLowerCase();
            const prefix = level === 'h1' ? '#' : level === 'h2' ? '##' : level === 'h3' ? '###' : '####';
            headings.push(`${prefix} ${(h as HTMLElement).innerText.trim()}`);
          });
          const text = (target as HTMLElement).innerText || '';
          const truncated = text.slice(0, 8000);
          return {
            url: location.href,
            title: document.title,
            headings: headings.slice(0, 30),
            content: truncated + (text.length > 8000 ? '\n\n... (truncated)' : ''),
          };
        },
        args: [selector],
      });
      const result = results[0]?.result;
      if (!result) throw new Error('Failed to extract page content');
      const parts: string[] = [];
      parts.push(`URL: ${result.url}`);
      parts.push(`Title: ${result.title}`);
      if (result.headings.length > 0) parts.push(`\nPage Structure:\n${result.headings.join('\n')}`);
      parts.push(`\nContent:\n${result.content}`);
      return parts.join('\n');
    }

    case 'get_console_errors': {
      // Reads the MAIN-world ring buffer populated by api-interceptor at
      // document_start. Catches errors fired before any listener would
      // have otherwise attached (the "page errors on load" blind spot).
      const tabId = await resolveTabId(req);
      if (!tabId) throw new Error('No active tab');
      try {
        const bufResult = await chrome.scripting.executeScript({
          target: { tabId },
          world: 'MAIN' as any,
          func: () => {
            const w: any = window as any;
            return {
              consoleErrors: Array.isArray(w.__mcpConsoleBuffer) ? w.__mcpConsoleBuffer.slice() : [],
              // networkFailures kept for response-shape back-compat;
              // callers should use get_api_requests({ statusFilter:'error' }).
              networkFailures: [],
            };
          },
        });
        return bufResult[0]?.result ?? { consoleErrors: [], networkFailures: [] };
      } catch {
        return { consoleErrors: [], networkFailures: [] };
      }
    }

    case 'take_screenshot': {
      const tabId = await resolveTabId(req);
      if (!tabId) throw new Error('No active tab');
      const tab = await chrome.tabs.get(tabId);
      if (!tab.active) {
        await chrome.tabs.update(tabId, { active: true });
        await new Promise((r) => setTimeout(r, 300));
      }
      const rawDataUrl = await chrome.tabs.captureVisibleTab({ format: 'jpeg', quality: 80 });
      if (!rawDataUrl) throw new Error('Failed to capture screenshot');
      const dataUrl = await compressDataUrl(rawDataUrl);
      // Return URL + timestamp so the agent can sanity-check the image is
      // actually of the page it expects. Stale screenshots (tab re-binding
      // race, old session state) were previously silent — now they're
      // visible as a URL/timestamp mismatch.
      return { dataUrl, url: tab.url || '', timestamp: new Date().toISOString() };
    }

    case 'query_selector': {
      // Pierces shadow DOM + same-origin iframes (some UI kits render buttons
      // inside web-component shadow roots, invisible to a plain querySelector).
      // Each match gets a stable `handle` stored on window.__crewClickHandles;
      // click_element/fill_input can act by handle so the caller never has to
      // guess a fragile CSS selector.
      const tabId = await resolveTabId(req);
      if (!tabId) throw new Error('No active tab');
      const results = await chrome.scripting.executeScript({
        target: { tabId },
        world: 'MAIN' as any,
        func: (sel: string) => {
          const store: Record<string, Element> = ((window as any).__crewClickHandles = {});
          const out: any[] = [];
          let idx = 0;
          const collect = (root: Document | ShadowRoot) => {
            let matches: Element[] = [];
            try { matches = Array.from(root.querySelectorAll(sel)); } catch { matches = []; }
            for (const el of matches) {
              if (out.length >= 40) return;
              const rect = (el as HTMLElement).getBoundingClientRect();
              const id = 'c-' + (idx++);
              store[id] = el;
              out.push({
                handle: id,
                tag: el.tagName.toLowerCase(),
                id: el.id || undefined,
                classes: Array.from(el.classList).slice(0, 6),
                text: ((el as HTMLElement).innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 120),
                ariaLabel: el.getAttribute('aria-label') || undefined,
                visible: rect.width > 0 || rect.height > 0,
                box: { x: Math.round(rect.x), y: Math.round(rect.y), w: Math.round(rect.width), h: Math.round(rect.height) },
              });
            }
            // Recurse into any shadow roots hosted under this root.
            for (const host of Array.from(root.querySelectorAll('*'))) {
              const sr = (host as any).shadowRoot;
              if (sr) collect(sr);
              if (out.length >= 40) return;
            }
          };
          collect(document);
          for (const frame of Array.from(document.querySelectorAll('iframe'))) {
            try {
              const doc = (frame as HTMLIFrameElement).contentDocument;
              if (doc) collect(doc);
            } catch { /* cross-origin iframe — skip */ }
          }
          return out;
        },
        args: [req.selector],
      });
      return results[0]?.result || [];
    }

    case 'get_open_tabs': {
      const tabs = await chrome.tabs.query({});
      return tabs.map((t) => ({ id: t.id, url: t.url, title: t.title, active: t.active }));
    }

    case 'get_api_requests': {
      const tabId = await resolveTabId(req);
      if (!tabId) throw new Error('No active tab');
      try {
        // Prefer the MAIN-world ring buffer installed by api-interceptor
        // at document_start — catches events fired before the content
        // script's message listener attached. Falls back to the
        // sendMessage path for builds where the buffer hasn't landed yet.
        let requests: any[] = [];
        try {
          const bufResult = await chrome.scripting.executeScript({
            target: { tabId },
            world: 'MAIN' as any,
            func: () => (window as any).__mcpApiBuffer ? (window as any).__mcpApiBuffer.slice() : null,
          });
          const buf = bufResult[0]?.result;
          if (Array.isArray(buf)) requests = buf;
        } catch { /* fall through */ }
        if (requests.length === 0) {
          try {
            const result = await chrome.tabs.sendMessage(tabId, { type: 'get_api_requests' });
            if (Array.isArray(result)) requests = result;
          } catch { /* content script not attached yet */ }
        }
        if (req.urlPattern) {
          const pattern = req.urlPattern.toLowerCase();
          requests = requests.filter((r: any) => r.url.toLowerCase().includes(pattern));
        }
        if (req.method) {
          const m = req.method.toUpperCase();
          requests = requests.filter((r: any) => r.method === m);
        }
        if (req.statusFilter === 'error') {
          requests = requests.filter((r: any) => r.status >= 400 || r.status === 0);
        } else if (req.statusFilter === 'success') {
          requests = requests.filter((r: any) => r.status >= 200 && r.status < 400);
        }
        // Default 20 (enough to spot patterns, cheap on agent context).
        // Honor an explicit `limit` override up to 50 when the agent really
        // needs more history — passes through the MCP request shape.
        const rawLimit = typeof req.limit === 'number' && req.limit > 0 ? req.limit : 20;
        const sliced = requests.slice(-Math.min(rawLimit, 50));

        // Detect pre-attach gap: browser's performance API records ALL
        // resource loads regardless of when our interceptor attached.
        // If perf has XHR/fetch entries but our buffer is empty (or much
        // smaller), we missed requests fired before the extension loaded
        // on this tab — and the agent should tell the user to reload.
        const gapResult = await chrome.scripting.executeScript({
          target: { tabId },
          func: (capturedCount: number) => {
            const perfCount = performance.getEntriesByType('resource')
              .filter((e: PerformanceEntry) => {
                const rt = e as PerformanceResourceTiming;
                return rt.initiatorType === 'xmlhttprequest' || rt.initiatorType === 'fetch';
              }).length;
            return { perfCount, gap: perfCount > capturedCount };
          },
          args: [sliced.length],
        });
        const { perfCount = 0, gap = false } = gapResult[0]?.result ?? {};

        const out: any = { requests: sliced };
        if (gap) {
          out.hint = `Extension attached after ${perfCount} request(s) already fired — reload the page to capture full headers/bodies. Ask the user to reload before retrying.`;
        }
        return JSON.stringify(out, null, 2);
      } catch {
        return '[]';
      }
    }

    case 'fill_input': {
      // Full version: supports `scope` container, walks React fiber for
      // RHF Controller / generic onChange handler, falls back to plain
      // DOM events. Mirrors the previous mcp-bridge evaluate_script
      // wrapper so callers see identical behaviour, but lives here as a
      // static func so it survives strict-CSP pages.
      const tabId = await resolveTabId(req);
      if (!tabId) throw new Error('No active tab');
      const results = await chrome.scripting.executeScript({
        target: { tabId },
        world: 'MAIN' as any,
        func: (selector: string, value: string, scopeSel: string | null) => {
          const root: Document | Element = scopeSel
            ? (document.querySelector(scopeSel) as Element | null) || document
            : document;
          if (scopeSel && root === document) {
            return { success: false, error: `Scope container not found: ${scopeSel}` };
          }
          const el = (root as any).querySelector(selector) as HTMLInputElement | HTMLTextAreaElement | null;
          if (!el) return { success: false, error: `Element not found: ${selector}${scopeSel ? ' within ' + scopeSel : ''}` };
          const nativeSetter = Object.getOwnPropertyDescriptor(
            el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype,
            'value'
          )?.set;
          if (nativeSetter) nativeSetter.call(el, value);
          else (el as any).value = value;
          const PREFIXES = ['__reactFiber$', '__reactInternalInstance$'];
          const getFiber = (e: any): any => {
            for (const p of PREFIXES) {
              const k = Object.keys(e).find((x) => x.startsWith(p));
              if (k) return e[k];
            }
            return null;
          };
          const fiber = getFiber(el);
          if (fiber) {
            // RHF Controller path
            let n = fiber;
            while (n) {
              const cp = n.memoizedProps;
              if (cp && cp.control && typeof cp.name === 'string') {
                const ctrl = cp.control;
                const fname = cp.name;
                const regField = ctrl._fields?.[fname];
                if (regField?._f?.onChange) {
                  regField._f.onChange({ target: el, type: 'change' });
                  if (regField._f.onBlur) regField._f.onBlur({ target: el, type: 'blur' });
                  return { success: true, method: 'fiber-rhf', field: fname, dirty: true };
                }
                break;
              }
              n = n.return;
            }
            // Generic fiber onChange
            n = fiber;
            while (n) {
              const p = n.memoizedProps;
              if (p && typeof p.onChange === 'function' && ('value' in p || 'defaultValue' in p)) {
                p.onChange({ target: { value }, currentTarget: { value } });
                if (typeof p.onBlur === 'function') p.onBlur();
                return { success: true, method: 'fiber', component: n.type?.displayName || n.type?.name || '(component)' };
              }
              n = n.return;
            }
          }
          // DOM fallback
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
          el.dispatchEvent(new Event('blur', { bubbles: true }));
          return { success: true, method: 'dom' };
        },
        args: [req.selector, req.value, req.scope ?? null],
      });
      return results[0]?.result || { success: false, error: 'Script execution failed' };
    }

    case 'click_element': {
      // Includes navigation guard: warns the caller when the click caused
      // an unexpected URL change so they can recover (vs. blindly
      // continuing to interact with the previous page).
      const tabId = await resolveTabId(req);
      if (!tabId) throw new Error('No active tab');
      const results = await chrome.scripting.executeScript({
        target: { tabId },
        world: 'MAIN' as any,
        func: (selector: string, handle: string) => {
          const urlBefore = location.href;
          let el: HTMLElement | null = null;
          if (handle) {
            // Click the exact element captured by a prior query_selector — works
            // even inside shadow DOM / iframes where a fresh CSS selector can't
            // reach it, and avoids the caller guessing a selector.
            const store = (window as any).__crewClickHandles;
            el = (store && store[handle]) as HTMLElement | null;
            if (!el) return { success: false, error: `Handle not found: ${handle}. Handles reset on each query_selector — call query_selector again, then click the fresh handle.` };
          } else {
            // Deep search: light DOM → shadow roots → same-origin iframes, so a
            // selector reaches elements inside web components too.
            const deepFind = (root: Document | ShadowRoot): HTMLElement | null => {
              let hit: HTMLElement | null = null;
              try { hit = root.querySelector(selector) as HTMLElement | null; } catch { hit = null; }
              if (hit) return hit;
              for (const host of Array.from(root.querySelectorAll('*'))) {
                const sr = (host as any).shadowRoot;
                if (sr) { const r = deepFind(sr); if (r) return r; }
              }
              return null;
            };
            el = deepFind(document);
            if (!el) {
              for (const frame of Array.from(document.querySelectorAll('iframe'))) {
                try {
                  const doc = (frame as HTMLIFrameElement).contentDocument;
                  if (doc) { const r = deepFind(doc); if (r) { el = r; break; } }
                } catch { /* cross-origin — skip */ }
              }
            }
            if (!el) return { success: false, error: `Element not found: ${selector} (searched light DOM + shadow roots + same-origin iframes). Call query_selector to see what interactive elements actually exist — their text may be localized (e.g. 邀請好友).` };
          }
          el.click();
          const urlAfter = location.href;
          const result: any = {
            success: true,
            tag: el.tagName.toLowerCase(),
            text: (el.innerText || '').slice(0, 100),
          };
          if (urlAfter !== urlBefore) {
            result.warning = `Navigation detected! URL changed from ${urlBefore} to ${urlAfter}`;
            result.urlBefore = urlBefore;
            result.urlAfter = urlAfter;
          }
          return result;
        },
        args: [req.selector || '', req.handle || ''],
      });
      return results[0]?.result || { success: false, error: 'Script execution failed' };
    }

    case 'get_html': {
      const tabId = await resolveTabId(req);
      if (!tabId) throw new Error('No active tab');
      const selector = (req.selector as string | null) || null;
      const maxLen: number = req.maxLength ?? 30000;
      const results = await chrome.scripting.executeScript({
        target: { tabId },
        func: (sel: string | null, max: number) => {
          const el = sel ? document.querySelector(sel) : document.documentElement;
          if (!el) return null;
          const html = (el as HTMLElement).outerHTML;
          return html.length > max ? html.slice(0, max) + '\n<!-- truncated -->' : html;
        },
        args: [selector, maxLen],
      });
      const result = results[0]?.result;
      if (result == null) throw new Error(selector ? `Element not found: ${selector}` : 'Failed to get HTML');
      return result;
    }

    case 'evaluate': {
      const tabId = await resolveTabId(req);
      if (!tabId) throw new Error('No active tab');
      const script = req.function as string;
      if (!script) throw new Error('function is required — pass a JS function body string, e.g. "return document.title"');
      const results = await chrome.scripting.executeScript({
        target: { tabId },
        world: 'MAIN' as any,
        func: (s: string) => {
          try {
            const result = new Function(s)();
            if (result instanceof Promise) {
              return { ok: false, error: 'Async functions are not supported — use a synchronous expression or return a resolved value' };
            }
            return { ok: true, result: JSON.parse(JSON.stringify(result ?? null)) };
          } catch (e: any) {
            return { ok: false, error: String(e.message ?? e) };
          }
        },
        args: [script],
      });
      return results[0]?.result || { ok: false, error: 'Script execution failed' };
    }

    case 'navigate_to': {
      const tabId = await resolveTabId(req);
      if (!tabId) throw new Error('No active tab');
      const url = req.url as string;
      if (!url) throw new Error('url is required');
      if (!url.startsWith('http')) throw new Error(`navigate_to only supports http/https URLs, got: ${url}`);
      await chrome.tabs.update(tabId, { url });
      await new Promise((r) => setTimeout(r, 300));
      return { ok: true, url };
    }

    case 'scroll': {
      const tabId = await resolveTabId(req);
      if (!tabId) throw new Error('No active tab');
      const results = await chrome.scripting.executeScript({
        target: { tabId },
        func: (sel: string | null, x: number, y: number) => {
          const el = sel ? document.querySelector(sel) : null;
          if (el) el.scrollBy({ left: x, top: y, behavior: 'smooth' });
          else window.scrollBy({ left: x, top: y, behavior: 'smooth' });
          return { ok: true };
        },
        args: [req.selector || null, req.x || 0, req.y || 0],
      });
      return results[0]?.result || { ok: true };
    }

    case 'hover': {
      const tabId = await resolveTabId(req);
      if (!tabId) throw new Error('No active tab');
      const results = await chrome.scripting.executeScript({
        target: { tabId },
        func: (selector: string) => {
          const el = document.querySelector(selector) as HTMLElement | null;
          if (!el) return { success: false, error: `Element not found: ${selector}` };
          el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, cancelable: true }));
          el.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true, cancelable: true }));
          return { success: true };
        },
        args: [req.selector],
      });
      return results[0]?.result || { success: false, error: 'Script execution failed' };
    }

    case 'press_key': {
      const tabId = await resolveTabId(req);
      if (!tabId) throw new Error('No active tab');
      const key = req.key as string;
      if (!key) throw new Error('key is required');
      const results = await chrome.scripting.executeScript({
        target: { tabId },
        func: (k: string) => {
          const el = document.activeElement || document.body;
          const parts = k.split('+');
          const mainKey = parts[parts.length - 1];
          const init: KeyboardEventInit = {
            key: mainKey,
            bubbles: true,
            cancelable: true,
            ctrlKey: parts.includes('Control') || parts.includes('ControlOrMeta'),
            shiftKey: parts.includes('Shift'),
            altKey: parts.includes('Alt'),
            metaKey: parts.includes('Meta') || parts.includes('ControlOrMeta'),
          };
          el.dispatchEvent(new KeyboardEvent('keydown', init));
          el.dispatchEvent(new KeyboardEvent('keypress', init));
          el.dispatchEvent(new KeyboardEvent('keyup', init));
          return { success: true, key: k };
        },
        args: [key],
      });
      return results[0]?.result || { success: false, error: 'Script execution failed' };
    }

    case 'select_option': {
      // Full version: supports label-based lookup, scope, and walks
      // React fiber to find onChange for custom dropdowns (uikit
      // bn-select etc. that don't respond to native change events).
      const tabId = await resolveTabId(req);
      if (!tabId) throw new Error('No active tab');
      if (!req.values) throw new Error('values is required');
      const values: string[] = Array.isArray(req.values) ? req.values : [String(req.values)];
      const results = await chrome.scripting.executeScript({
        target: { tabId },
        world: 'MAIN' as any,
        func: (sel: string | null, vals: string[], labelText: string | null, scopeSel: string | null) => {
          const root: Document | Element = scopeSel
            ? (document.querySelector(scopeSel) as Element | null) || document
            : document;
          if (scopeSel && root === document) {
            return { error: 'scope-not-found', message: `Scope container not found: ${scopeSel}` };
          }
          let el: Element | null = null;
          if (labelText) {
            const candidates = (root as any).querySelectorAll('label, [class*="form-item-label"], [class*="form-label"]');
            for (const lb of candidates as NodeListOf<HTMLElement>) {
              if ((lb.textContent || '').trim().includes(labelText)) {
                let container = lb.closest('[class*="form-item"], [class*="form-group"], .ant-row');
                if (!container) container = lb.parentElement?.parentElement || null;
                if (container) {
                  el = container.querySelector('[class*="select"], select');
                  if (el) break;
                }
              }
            }
            if (!el) return { error: 'label-not-found', message: `No select found near label: ${labelText}` };
          } else if (sel) {
            el = (root as any).querySelector(sel);
            if (!el) return { error: 'not-found', message: `Element not found: ${sel}${scopeSel ? ' within ' + scopeSel : ''}` };
          } else {
            return { error: 'no-target', message: 'Provide either selector or label' };
          }

          // Native <select>: standard DOM path
          if (el.tagName === 'SELECT') {
            const sel0 = el as HTMLSelectElement;
            Array.from(sel0.options).forEach((opt) => { opt.selected = false; });
            let matched = 0;
            for (const opt of Array.from(sel0.options)) {
              if (vals.includes(opt.value) || vals.includes(opt.text)) {
                opt.selected = true;
                matched++;
              }
            }
            if (matched === 0) return { error: 'no-match', message: `No options matched: ${vals.join(', ')}` };
            const nativeSetter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
            if (nativeSetter && vals.length === 1) nativeSetter.call(sel0, vals[0]);
            sel0.dispatchEvent(new Event('change', { bubbles: true }));
            sel0.dispatchEvent(new Event('input', { bubbles: true }));
            return { ok: true, kind: 'native', selected: vals, matchedCount: matched };
          }

          // Custom dropdown: walk React fiber to find onChange handler
          const PREFIXES = ['__reactFiber$', '__reactInternalInstance$'];
          const getFiber = (e: any): any => {
            for (const p of PREFIXES) {
              const k = Object.keys(e).find((x) => x.startsWith(p));
              if (k) return e[k];
            }
            return null;
          };
          const fiber = getFiber(el);
          if (!fiber) return { error: 'no-react', message: 'No React fiber on element' };
          let n = fiber;
          let found: any = null;
          while (n) {
            if (n.memoizedProps && typeof n.memoizedProps.onChange === 'function') {
              const p = n.memoizedProps;
              if ('value' in p || 'defaultValue' in p || 'options' in p || 'mode' in p) {
                found = n;
                break;
              }
            }
            n = n.return;
          }
          if (!found) {
            n = fiber;
            while (n) {
              if (n.memoizedProps && typeof n.memoizedProps.onChange === 'function') { found = n; break; }
              n = n.return;
            }
          }
          if (!found) return { error: 'no-onChange', message: 'No component with onChange found above element' };
          const name = found.type?.displayName || found.type?.name || '(component)';
          try {
            found.memoizedProps.onChange(vals);
            return { ok: true, kind: 'fiber', component: name, values: vals, resolvedBy: labelText ? 'label' : 'selector' };
          } catch (e: any) {
            return { error: 'onChange-threw', message: String(e?.message || e), component: name };
          }
        },
        args: [req.selector ?? null, values, req.label ?? null, req.scope ?? null],
      });
      return results[0]?.result || { error: 'throw', message: 'Script execution failed' };
    }

    // watch_tab / unwatch_tab need the pty-server companion routing table,
    // which we no longer maintain here (no companion sidepanel ws). Return
    // a no-op so the tool doesn't error, but the feature is effectively
    // inert in offscreen mode — watched-tab fallback via active tab is fine
    // for single-window setups.
    case 'watch_tab':
    case 'unwatch_tab': {
      return { ok: true, noop: 'offscreen mode — active-tab routing used' };
    }

    case 'browser_call': {
      const tabId = await resolveTabId(req);
      if (!tabId) return { error: 'no-tab' };
      const { allowed, origin } = await isOriginAllowed(tabId);
      if (!allowed) return { error: 'origin-denied', origin };
      const name = String(req.name || '');
      if (!name) return { error: 'not-whitelisted', name };
      const rawArgs = Array.isArray(req.args) ? req.args : [];
      // Fail fast on non-JSON input so the user's fn doesn't get garbage.
      let callArgs: any[];
      try { callArgs = JSON.parse(JSON.stringify(rawArgs)); }
      catch { return { error: 'not-serializable', side: 'args' }; }
      // Run in MAIN world to access the page's window.__crewRpc. The
      // injected function is serialised, so it must be self-contained.
      const results = await chrome.scripting.executeScript({
        target: { tabId },
        world: 'MAIN' as any,
        func: (fnName: string, fnArgs: any[]) => {
          const rpc = (window as any).__crewRpc;
          if (!rpc || typeof rpc !== 'object') return { error: 'not-opted-in' };
          const fn = rpc[fnName];
          if (typeof fn !== 'function') return { error: 'not-whitelisted', name: fnName };
          // Wrap fn result in Promise.resolve so sync + async both work
          // (executeScript awaits a returned Promise automatically).
          return Promise.resolve().then(() => fn.apply(rpc, fnArgs)).then(
            (v) => {
              try { const roundtrip = JSON.parse(JSON.stringify(v ?? null)); return { ok: roundtrip }; }
              catch { return { error: 'not-serializable', side: 'return' }; }
            },
            (e: any) => ({ error: 'throw', message: String(e?.message ?? e) }),
          );
        },
        args: [name, callArgs],
      });
      return results[0]?.result ?? { error: 'throw', message: 'MAIN-world execution returned no result' };
    }

    case 'inspect_react': {
      // Read React component state via fiber tree. MVP scope:
      //   - Locate a component by CSS selector (walk up DOM→fiber→nearest fn/class)
      //     OR by component name (DFS from root).
      //   - Return { name, props, hooks, contextValue?, children[] }.
      // Runs in MAIN world (same as evaluate_script) → gated by origin allowlist.
      const tabId = await resolveTabId(req);
      if (!tabId) return { error: 'no-tab' };
      const { allowed, origin } = await isOriginAllowed(tabId);
      if (!allowed) return { error: 'origin-denied', origin };

      const selector = typeof req.selector === 'string' ? req.selector : null;
      const componentName = typeof req.componentName === 'string' ? req.componentName : null;
      const handle = typeof req.handle === 'string' ? req.handle : null;
      const depth = typeof req.depth === 'number' ? Math.max(0, Math.min(4, req.depth)) : 1;
      const returnTrail = req.returnTrail === true;
      if (!selector && !componentName && !handle) {
        return { error: 'bad-args', message: 'Pass selector, componentName, or handle' };
      }

      const results = await chrome.scripting.executeScript({
        target: { tabId },
        world: 'MAIN' as any,
        func: (sel: string | null, name: string | null, handleArg: string | null, childDepth: number, trailFlag: boolean) => {
          function sanitize(v: any, seen = new WeakSet(), depth = 0): any {
            if (v === null || v === undefined) return v;
            if (depth > 4) return '<depth-limit>';
            const t = typeof v;
            if (t === 'string' || t === 'number' || t === 'boolean') return v;
            if (t === 'function') return `<fn: ${v.name || 'anonymous'}>`;
            if (t === 'symbol') return v.toString();
            if (t !== 'object') return `<${t}>`;
            if (seen.has(v)) return '<circular>';
            seen.add(v);
            if (v instanceof Element) return `<Element: ${v.tagName.toLowerCase()}${v.id ? '#' + v.id : ''}${v.className ? '.' + String(v.className).split(' ').filter(Boolean).join('.') : ''}>`;
            if (Array.isArray(v)) return v.slice(0, 50).map((x) => sanitize(x, seen, depth + 1));
            const out: any = {};
            let count = 0;
            for (const k of Object.keys(v)) {
              if (count++ >= 30) { out['...'] = `(${Object.keys(v).length - 30} more)`; break; }
              try { out[k] = sanitize((v as any)[k], seen, depth + 1); } catch { out[k] = '<getter-threw>'; }
            }
            return out;
          }

          function fiberName(fiber: any): string {
            if (!fiber || !fiber.type) return '<anonymous>';
            const t = fiber.type;
            if (typeof t === 'string') return t; // host component
            return t.displayName || t.name || (t.$$typeof ? '<special>' : '<unknown>');
          }

          function nearestOwner(fiber: any): any {
            let n = fiber;
            while (n) {
              const t = n.type;
              if (typeof t === 'function' || (t && typeof t === 'object')) return n;
              n = n.return;
            }
            return null;
          }

          // React 16 uses __reactInternalInstance$ prefix.
          // React 17+ uses __reactFiber$. Support both.
          const FIBER_PREFIXES = ['__reactFiber$', '__reactInternalInstance$'];
          const CONTAINER_PREFIXES = ['__reactContainer$', '__reactContainere$'];

          function fiberFromDom(el: Element): any {
            for (const pfx of FIBER_PREFIXES) {
              const k = Object.keys(el).find((x) => x.startsWith(pfx));
              if (k) return (el as any)[k];
            }
            return null;
          }

          function findContainerFiber(): any {
            const containers = Array.from(document.querySelectorAll('*')).filter((e: any) =>
              Object.keys(e).some((k) => CONTAINER_PREFIXES.some((p) => k.startsWith(p))),
            );
            if (!containers.length) {
              const roots = [document.getElementById('root'), document.getElementById('__next'), document.getElementById('__APP'), document.body];
              for (const r of roots) {
                if (!r) continue;
                for (const pfx of CONTAINER_PREFIXES) {
                  const k = Object.keys(r).find((x) => x.startsWith(pfx));
                  if (k) {
                    const container = (r as any)[k];
                    return container?.stateNode?.current ?? container?.current ?? null;
                  }
                }
              }
              return null;
            }
            const el: any = containers[0];
            for (const pfx of CONTAINER_PREFIXES) {
              const k = Object.keys(el).find((x) => x.startsWith(pfx));
              if (k) {
                const container = el[k];
                return container?.stateNode?.current ?? container?.current ?? null;
              }
            }
            return null;
          }

          function findByName(root: any, target: string): any {
            const stack = [root];
            while (stack.length) {
              const n = stack.pop();
              if (!n) continue;
              const nm = fiberName(n);
              if (nm === target) return n;
              if (n.child) stack.push(n.child);
              if (n.sibling) stack.push(n.sibling);
            }
            return null;
          }

          function dumpHooks(fiber: any): any[] {
            const out: any[] = [];
            let hook = fiber.memoizedState;
            let i = 0;
            while (hook && i < 30) {
              out.push(sanitize(hook.memoizedState));
              hook = hook.next;
              i += 1;
            }
            return out;
          }

          function childrenNames(fiber: any, maxDepth: number, depth = 0): any[] {
            if (depth >= maxDepth) return [];
            const out: any[] = [];
            let c = fiber.child;
            let i = 0;
            while (c && i < 20) {
              const name = fiberName(c);
              const entry: any = { name };
              const sub = childrenNames(c, maxDepth, depth + 1);
              if (sub.length) entry.children = sub;
              out.push(entry);
              c = c.sibling;
              i += 1;
            }
            return out;
          }

          try {
            let target: any = null;
            let reusedHandle = false;
            // Handle re-use: if caller passed a handle from a prior
            // inspect_react, skip the DOM lookup and grab the fiber
            // directly. Stale handles (page navigated, component
            // unmounted) fall through to a normal lookup rather than
            // erroring — mostly useful when the underlying component
            // re-rendered but the logical target hasn't changed.
            if (handleArg) {
              const store = (window as any).__mcpInspectHandles;
              const fiber = store && store[handleArg];
              if (fiber) { target = fiber; reusedHandle = true; }
            }
            if (!target && sel) {
              const el = document.querySelector(sel);
              if (!el) return { error: 'not-found', message: `selector did not match: ${sel}` };
              const fiber = fiberFromDom(el);
              if (!fiber) return { error: 'no-react', message: 'Element has no __reactFiber$ attribute — page is not React or not mounted here.' };
              target = nearestOwner(fiber);
              // Walk up again if the nearest "owner" is the host fiber itself.
              if (target && typeof target.type === 'string') target = nearestOwner(target.return);
            } else if (!target && name) {
              const root = findContainerFiber();
              if (!root) return { error: 'no-react-root', message: 'Could not locate React root. Is this page React?' };
              target = findByName(root, name);
              if (!target) return { error: 'not-found', message: `No component named ${name} in fiber tree.` };
            }

            if (!target) return { error: 'not-found' };

            // Context value: if the target is a context provider fiber, surface memoizedProps.value.
            const typeIsCtxProvider = target.type && target.type.$$typeof && String(target.type.$$typeof).includes('react.provider');

            // Class component detection: React fiber.tag === 1 is a class
            // component; function is 0; forwardRef/memo/context providers
            // are other numbers. For class components hooks is always
            // empty (they don't use hooks) — surface stateNode.state +
            // stateNode.props as `classState` / `classProps` instead.
            const isClassComponent = target.tag === 1 ||
              (target.stateNode && target.stateNode.isReactComponent);

            // Mint or reuse a session handle so the next inspect can skip
            // the fiber walk. Stored on window so it survives across
            // MCP calls but naturally clears on page navigation.
            const w: any = window as any;
            if (!w.__mcpInspectHandles) w.__mcpInspectHandles = {};
            let myHandle = handleArg;
            if (!myHandle || w.__mcpInspectHandles[myHandle] !== target) {
              myHandle = 'h-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
              w.__mcpInspectHandles[myHandle] = target;
            }

            // Return trail: walk from target up to the React root,
            // collecting a compact summary per fiber so one call gives
            // the agent the whole ancestor chain (previously required
            // manually traversing fiber.return one at a time).
            const trail: any[] = [];
            if (trailFlag) {
              let cur: any = target;
              let hops = 0;
              while (cur && hops < 50) {
                const p = cur.memoizedProps;
                const propKeys = p && typeof p === 'object' && !Array.isArray(p) ? Object.keys(p).slice(0, 8) : [];
                trail.push({
                  name: fiberName(cur),
                  tag: cur.tag,
                  propKeys,
                });
                cur = cur.return;
                hops += 1;
              }
            }

            const out: any = {
              ok: true,
              handle: myHandle,
              reusedHandle,
              name: fiberName(target),
              props: sanitize(target.memoizedProps),
              contextValue: typeIsCtxProvider ? sanitize(target.memoizedProps?.value) : null,
              children: childrenNames(target, childDepth + 1),
            };
            if (isClassComponent) {
              out.kind = 'class';
              out.classState = sanitize(target.stateNode?.state);
              out.classProps = sanitize(target.stateNode?.props);
              out.hooks = []; // empty for clarity
            } else {
              out.kind = 'function';
              out.hooks = dumpHooks(target);
            }
            if (trailFlag) out.trail = trail;
            return out;
          } catch (e: any) {
            return { error: 'throw', message: String(e?.message ?? e) };
          }
        },
        args: [selector, componentName, handle, depth, returnTrail],
      });
      return results[0]?.result ?? { error: 'throw', message: 'MAIN-world execution returned no result' };
    }

    case 'mock_api': {
      const tabId = await resolveTabId(req);
      if (!tabId) throw new Error('No active tab');
      if (!req.pattern && !req.regex) throw new Error('pass pattern OR regex');
      const mock: Record<string, any> = {
        id: 'mock-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
        pattern: req.pattern,
        regex: req.regex,
        response: req.response,
        status: req.status,
        method: req.method,
        contentType: req.contentType,
        description: req.description,
        hitCount: 0,
      };
      if (typeof req.ttlMinutes === 'number' && req.ttlMinutes > 0) {
        mock.expiresAt = Date.now() + req.ttlMinutes * 60000;
      }
      // Save to extension storage (persists across reload)
      const { extensionMocks = [] } = await chrome.storage.local.get('extensionMocks');
      const now = Date.now();
      const active = (extensionMocks as any[]).filter((m: any) => !m.expiresAt || m.expiresAt > now);
      active.push(mock);
      await chrome.storage.local.set({ extensionMocks: active });
      // Also inject into current page for immediate effect
      try {
        await chrome.scripting.executeScript({
          target: { tabId },
          world: 'MAIN' as any,
          func: (m: any) => {
            (window as any).__mcpMocks = (window as any).__mcpMocks || [];
            (window as any).__mcpMocks.push(m);
          },
          args: [mock],
        });
      } catch { /* tab may not be scriptable */ }
      return { ok: true, id: mock.id, total: active.length, persistent: true };
    }

    case 'mock_api_clear': {
      const tabId = await resolveTabId(req);
      const targetId = typeof req.id === 'string' ? req.id : null;
      // Clear from storage
      const { extensionMocks = [] } = await chrome.storage.local.get('extensionMocks');
      let cleared = 0;
      let remaining: any[];
      if (targetId) {
        remaining = (extensionMocks as any[]).filter((m: any) => m.id !== targetId);
        cleared = extensionMocks.length - remaining.length;
      } else {
        cleared = (extensionMocks as any[]).length;
        remaining = [];
      }
      await chrome.storage.local.set({ extensionMocks: remaining });
      // Also clear from current page
      if (tabId) {
        try {
          await chrome.scripting.executeScript({
            target: { tabId },
            world: 'MAIN' as any,
            func: (id: string | null) => {
              if (!Array.isArray((window as any).__mcpMocks)) return;
              if (id) {
                (window as any).__mcpMocks = (window as any).__mcpMocks.filter((m: any) => m.id !== id);
              } else {
                (window as any).__mcpMocks = [];
              }
            },
            args: [targetId],
          });
        } catch { /* tab may not be scriptable */ }
      }
      return { cleared, remaining: remaining.length };
    }

    case 'mock_api_list': {
      const { extensionMocks = [] } = await chrome.storage.local.get('extensionMocks');
      const now = Date.now();
      const active = (extensionMocks as any[]).filter((m: any) => !m.expiresAt || m.expiresAt > now);
      // Try to read hit counts from current page
      const tabId = await resolveTabId(req);
      let pageHits: Record<string, number> = {};
      if (tabId) {
        try {
          const result = await chrome.scripting.executeScript({
            target: { tabId },
            world: 'MAIN' as any,
            func: () => {
              const mocks = (window as any).__mcpMocks;
              if (!Array.isArray(mocks)) return {};
              const hits: Record<string, number> = {};
              for (const m of mocks) hits[m.id] = m.hitCount || 0;
              return hits;
            },
          });
          pageHits = result[0]?.result || {};
        } catch { /* ignore */ }
      }
      return active.map((m: any) => ({
        id: m.id,
        pattern: m.pattern,
        regex: m.regex,
        method: m.method || '*',
        status: m.status || 200,
        hitCount: pageHits[m.id] || m.hitCount || 0,
        description: m.description || null,
        persistent: true,
        expiresAt: m.expiresAt || null,
      }));
    }

    case 'capture_api_response': {
      const tabId = await resolveTabId(req);
      if (!tabId) throw new Error('No active tab');
      const urlPattern = typeof req.urlPattern === 'string' ? req.urlPattern : null;
      const index = typeof req.index === 'number' ? req.index : null;
      if (!urlPattern && index === null) throw new Error('pass urlPattern or index');

      const results = await chrome.scripting.executeScript({
        target: { tabId },
        world: 'MAIN' as any,
        func: async (pattern: string | null, idx: number | null) => {
          const buf: any[] = (window as any).__mcpApiBuffer;
          if (!Array.isArray(buf) || buf.length === 0) return { error: 'no-requests', message: 'No captured API requests in buffer' };

          let match: any;
          if (idx !== null) {
            match = buf[idx];
          } else if (pattern) {
            match = [...buf].reverse().find((r: any) => r.url.toLowerCase().includes(pattern.toLowerCase()));
          }
          if (!match) return { error: 'not-found', message: `No request matching "${pattern || idx}"` };

          // Re-fetch in page context to get full (untruncated) response body
          try {
            const resp = await fetch(match.url, {
              method: match.method || 'GET',
              credentials: 'include',
            });
            const text = await resp.text();
            let body: any;
            try { body = JSON.parse(text); } catch { body = text; }
            // Suggest a pattern from the pathname
            let suggestedPattern: string;
            try { suggestedPattern = new URL(match.url).pathname; } catch { suggestedPattern = match.url; }
            return {
              ok: true,
              url: match.url,
              method: match.method,
              status: resp.status,
              response: body,
              suggestedPattern,
              bodyLength: text.length,
            };
          } catch (e: any) {
            // Re-fetch failed, fall back to truncated buffer data
            let body: any = match.responseBody;
            try { body = JSON.parse(body); } catch { /* keep as string */ }
            let suggestedPattern: string;
            try { suggestedPattern = new URL(match.url).pathname; } catch { suggestedPattern = match.url; }
            return {
              ok: true,
              url: match.url,
              method: match.method,
              status: match.status,
              response: body,
              suggestedPattern,
              truncated: true,
              fetchError: String(e?.message ?? e),
            };
          }
        },
        args: [urlPattern, index],
      });
      return results[0]?.result ?? { error: 'throw', message: 'MAIN-world execution returned no result' };
    }

    case 'mutate_react': {
      const tabId = await resolveTabId(req);
      if (!tabId) return { error: 'no-tab' };
      const { allowed: mAllowed, origin: mOrigin } = await isOriginAllowed(tabId);
      if (!mAllowed) return { error: 'origin-denied', origin: mOrigin };

      const handle = typeof req.handle === 'string' ? req.handle : null;
      const selector = typeof req.selector === 'string' ? req.selector : null;
      const hookIndex = typeof req.hookIndex === 'number' ? req.hookIndex : null;
      const newValue = req.value;
      const stateKey = typeof req.stateKey === 'string' ? req.stateKey : null;

      if (!handle && !selector) return { error: 'bad-args', message: 'Pass handle or selector' };
      // hookIndex / stateKey / context-merge are alternative paths.
      // Context-merge path: hookIndex + stateKey both null AND value is
      // an object — the page-side func walks up to find a provider.
      if (hookIndex === null && stateKey === null && (newValue === null || typeof newValue !== 'object')) {
        return { error: 'bad-args', message: 'Pass hookIndex (function), stateKey (class), or value as object (context provider merge)' };
      }

      const results = await chrome.scripting.executeScript({
        target: { tabId },
        world: 'MAIN' as any,
        func: (h: string | null, sel: string | null, hi: number | null, val: any, sk: string | null) => {
          try {
            const FIBER_PREFIXES = ['__reactFiber$', '__reactInternalInstance$'];
            function fiberFromDom(el: Element): any {
              for (const pfx of FIBER_PREFIXES) {
                const k = Object.keys(el).find((x) => x.startsWith(pfx));
                if (k) return (el as any)[k];
              }
              return null;
            }
            function nearestOwner(fiber: any): any {
              let n = fiber;
              while (n) {
                if (typeof n.type === 'function' || (n.type && typeof n.type === 'object')) return n;
                n = n.return;
              }
              return null;
            }

            let target: any = null;
            if (h) {
              const store = (window as any).__mcpInspectHandles;
              target = store && store[h];
            }
            if (!target && sel) {
              const el = document.querySelector(sel);
              if (!el) return { error: 'not-found', message: `selector did not match: ${sel}` };
              const fiber = fiberFromDom(el);
              if (!fiber) return { error: 'no-react' };
              target = nearestOwner(fiber);
              if (target && typeof target.type === 'string') target = nearestOwner(target.return);
            }
            if (!target) return { error: 'not-found', message: 'Fiber not found (handle may be stale)' };

            const isClass = target.tag === 1 || (target.stateNode && target.stateNode.isReactComponent);

            // Class component: use setState
            if (isClass && sk !== null) {
              if (!target.stateNode || typeof target.stateNode.setState !== 'function') {
                return { error: 'no-setState', message: 'Class component stateNode has no setState' };
              }
              target.stateNode.setState({ [sk]: val });
              return { ok: true, kind: 'class', stateKey: sk, newValue: val };
            }

            // Function component: walk hook linked list to hookIndex
            if (hi !== null) {
              let hook = target.memoizedState;
              let i = 0;
              while (hook && i < hi) { hook = hook.next; i++; }
              if (!hook) return { error: 'hook-not-found', message: `No hook at index ${hi}` };
              if (!hook.queue) return { error: 'not-stateful', message: `Hook at index ${hi} has no queue (not useState/useReducer)` };

              // Dispatch a setState action through React's own queue
              const queue = hook.queue;
              if (typeof queue.dispatch === 'function') {
                queue.dispatch(val);
                return { ok: true, kind: 'function', hookIndex: hi, dispatched: true };
              }

              // Fallback: directly mutate + scheduleUpdateOnFiber
              hook.memoizedState = val;
              hook.baseState = val;
              // Try to trigger React re-render
              const internals = (window as any).__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED;
              const scheduleUpdate = internals?.ReactCurrentDispatcher?.current?.scheduleUpdateOnFiber
                ?? internals?.Internals?.scheduleUpdateOnFiber;
              if (typeof scheduleUpdate === 'function') {
                try { scheduleUpdate(target, 1, -1); } catch { /* best-effort */ }
              }
              return { ok: true, kind: 'function', hookIndex: hi, dispatched: false, fallback: true };
            }

            // Context provider merge: hookIndex / stateKey both null AND
            // value is an object → walk up to nearest provider, merge.
            if (val && typeof val === 'object' && hi === null && sk === null) {
              const findDispatch = (fiber: any): any => {
                let n = fiber;
                while (n) {
                  if (n.memoizedState) {
                    let hook = n.memoizedState;
                    while (hook) {
                      if (hook.queue && typeof hook.queue.dispatch === 'function') return hook.queue.dispatch;
                      hook = hook.next;
                    }
                  }
                  n = n.return;
                }
                return null;
              };
              let provider: any = null;
              let n: any = target;
              while (n) {
                if (n.tag === 10) { provider = n; break; }
                if (n.memoizedProps && n.memoizedProps.value && typeof n.memoizedProps.value === 'object') { provider = n; break; }
                n = n.return;
              }
              if (provider) {
                const cur = provider.memoizedProps.value;
                if (cur && typeof cur === 'object') {
                  Object.assign(cur, val);
                  if (provider.pendingProps && provider.pendingProps.value) Object.assign(provider.pendingProps.value, val);
                } else {
                  provider.memoizedProps.value = val;
                  if (provider.pendingProps) provider.pendingProps.value = val;
                }
                const provName = provider.type?._context?.displayName || provider.type?.displayName || '(provider)';
                const disp = findDispatch(provider);
                if (disp) {
                  disp((p: any) => p);
                  return { ok: true, kind: 'context', provider: provName, tag: provider.tag, merged: Object.keys(val), dispatched: true };
                }
                return { ok: true, kind: 'context', provider: provName, tag: provider.tag, merged: Object.keys(val), dispatched: false, message: 'No dispatch found — UI may not re-render' };
              }
              return { error: 'no-provider', message: 'No context provider found walking up from this fiber.' };
            }

            return { error: 'bad-args', message: 'Pass hookIndex, stateKey, or value as object for context merge' };
          } catch (e: any) {
            return { error: 'throw', message: String(e?.message ?? e) };
          }
        },
        args: [handle, selector, hookIndex, newValue, stateKey],
      });
      return results[0]?.result ?? { error: 'throw', message: 'MAIN-world execution returned no result' };
    }

    case 'debug_origin': {
      const tabId = await resolveTabId(req);
      let tabUrl = '', tabOrigin = '';
      if (tabId) {
        try {
          const t = await chrome.tabs.get(tabId);
          tabUrl = t.url || '';
          tabOrigin = new URL(tabUrl).origin;
        } catch {}
      }
      return { tabId, tabUrl, tabOrigin };
    }

    case 'evaluate_script': {
      const tabId = await resolveTabId(req);
      if (!tabId) return { error: 'no-tab' };
      const { allowed, origin } = await isOriginAllowed(tabId);
      if (!allowed) return { error: 'origin-denied', origin };
      const src = String(req.function || '');
      if (!src) return { error: 'empty-source' };
      const rawArgs = Array.isArray(req.args) ? req.args : [];
      let callArgs: any[];
      try { callArgs = JSON.parse(JSON.stringify(rawArgs)); }
      catch { return { error: 'not-serializable', side: 'args' }; }
      // Use a static wrapper function so Chrome can serialize it cleanly.
      // The wrapper receives the source string + args, compiles with
      // new Function inside MAIN world. Extension-injected scripts into
      // MAIN world bypass page CSP (Chrome 111+), so new Function inside
      // the injected code is allowed even on strict-CSP pages.
      // Previous approach: new Function() in the service worker — blocked
      // by MV3's own CSP which disallows unsafe-eval in extension pages.
      try {
        const run = (source: string, args: any[]) => {
          return new Promise<any>((resolve) => {
            chrome.scripting.executeScript({
              target: { tabId },
              world: 'MAIN' as any,
              func: (source: string, args: any[]) => {
                try {
                  const fn = new Function(`return (${source}).apply(null, arguments);`);
                  return { __ok: true, val: fn(...args) };
                } catch (e: any) {
                  return { __err: e?.message || String(e) };
                }
              },
              args: [source, args],
            }).then((results) => {
              resolve(results[0]?.result);
            }).catch((err: any) => {
              resolve({ __err: err?.message || String(err) });
            });
          });
        };
        let result = await run(src, callArgs);
        if (result && result.__err && (result.__err.includes('unsafe-eval') || result.__err.includes('Content Security Policy'))) {
          try {
            await ensureCspBypassRule(tabId);
            await chrome.tabs.reload(tabId);
            await new Promise(r => setTimeout(r, 1500));
            result = await run(src, callArgs);
          } catch (retryErr: any) {
            return { error: 'throw', message: `CSP bypass failed: ${retryErr?.message || retryErr}` };
          }
        }
        if (result && result.__err) {
          return { error: 'throw', message: result.__err };
        }
        const raw = result?.__ok ? result.val : result;
        try { return { ok: JSON.parse(JSON.stringify(raw ?? null)) }; }
        catch { return { error: 'not-serializable', side: 'return' }; }
      } catch (err: any) {
        return { error: 'throw', message: err?.message || String(err) };
      }
    }

    case 'inspect_source': {
      // Resolve a DOM element to its source file:line. Dev/HMR builds only —
      // returns { error: 'no-debug-info' } when fiber._debugSource / svelte_meta /
      // vue __file / data-source-loc are all absent (typical prod build).
      // Origin-gated like inspect_react: page-context internals are sensitive.
      const tabId = await resolveTabId(req);
      if (!tabId) return { error: 'no-tab' };
      const { allowed, origin } = await isOriginAllowed(tabId);
      if (!allowed) return { error: 'origin-denied', origin };

      const selector = typeof req.selector === 'string' ? req.selector : '';
      if (!selector) return { error: 'bad-args', message: 'selector is required' };

      const { inspectSourceInPage } = await import('../lib/source-locator');
      const results = await chrome.scripting.executeScript({
        target: { tabId },
        world: 'MAIN' as any,
        func: inspectSourceInPage,
        args: [selector],
      });
      return results[0]?.result ?? { error: 'page-error', message: 'no result from MAIN world' };
    }

    case 'extract_browser_auth': {
      const tabId = await resolveTabId(req);
      if (!tabId) throw new Error('No active tab');
      const tab = await chrome.tabs.get(tabId);
      const url = tab.url;
      if (!url) throw new Error('Tab has no URL');

      let origin: string;
      try {
        origin = new URL(url).origin;
      } catch { throw new Error(`Cannot parse tab URL: ${url}`); }

      // Cookies (includes HttpOnly) — url filter returns exactly what would be sent
      const chromeCookies = await chrome.cookies.getAll({ url });

      // Extra domains for cross-domain auth (e.g. SSO cookies on parent domain)
      const extraDomains: string[] = Array.isArray(req.extraDomains) ? req.extraDomains : [];
      if (extraDomains.length) {
        const seen = new Set(chromeCookies.map((c: any) => `${c.name}|${c.domain}|${c.path}`));
        for (const d of extraDomains) {
          const extra = await chrome.cookies.getAll({ domain: d });
          for (const c of extra) {
            const key = `${c.name}|${c.domain}|${c.path}`;
            if (!seen.has(key)) { chromeCookies.push(c); seen.add(key); }
          }
        }
      }

      const sameSiteMap: Record<string, string> = {
        no_restriction: 'None', lax: 'Lax', strict: 'Strict', unspecified: 'Lax',
      };
      const cookies = chromeCookies.map((c: any) => ({
        name: c.name, value: c.value, domain: c.domain, path: c.path,
        expires: c.session ? -1 : (c.expirationDate ?? -1),
        httpOnly: c.httpOnly, secure: c.secure,
        sameSite: sameSiteMap[c.sameSite] || 'Lax',
      }));

      // localStorage via scripting
      let localStorage: Array<{ name: string; value: string }> = [];
      try {
        const results = await chrome.scripting.executeScript({
          target: { tabId },
          func: () => {
            const items: Array<{ name: string; value: string }> = [];
            for (let i = 0; i < window.localStorage.length; i++) {
              const key = window.localStorage.key(i);
              if (key !== null) items.push({ name: key, value: window.localStorage.getItem(key) || '' });
            }
            return items;
          },
        });
        localStorage = results[0]?.result || [];
      } catch { /* localStorage may not be accessible */ }

      return { cookies, origins: [{ origin, localStorage }] };
    }

    default:
      throw new Error(`offscreen mcp: type '${req.type}' not handled — browser tools only`);
  }
}
