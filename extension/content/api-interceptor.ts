// Runs in the MAIN world at document_start to intercept the page's actual
// fetch/XHR requests AND console errors from the very first script that runs.
//
// Why this file owns the buffers directly (not just postMessage):
//   The content script that USED to receive postMessage runs at
//   document_idle, which is after many pages have already fired 50+
//   fetches. Events relayed before the listener attached went into the
//   void, producing the "Extension attached after N request(s)" hint.
//   By maintaining authoritative ring buffers on window.__mcp*Buffer
//   here, MCP handlers can read them via chrome.scripting.executeScript
//   and see everything from document_start onward — no more blind spot
//   on "page errors on load" bugs.
//
// The postMessage relay is kept for back-compat with any legacy
// consumers, but the buffers are the source of truth.

const MSG_TYPE = '__claude_api_request__';
const API_BUFFER_MAX = 200;
const CONSOLE_BUFFER_MAX = 100;

// Install buffers on window so executeScript handlers can read them.
// Guard against double-install (api-interceptor is injected per top-level
// frame, but defensive init prevents issues if something re-executes).
type ApiEntry = {
  url: string;
  method: string;
  status: number;
  statusText: string;
  requestBody?: string;
  responseBody?: string;
  duration: number;
  timestamp: number;
};
type ConsoleEntry = {
  level: 'error' | 'warn' | 'uncaught' | 'rejection';
  message: string;
  stack?: string;
  timestamp: number;
};

const w: any = window as any;
if (!w.__mcpApiBuffer) w.__mcpApiBuffer = [] as ApiEntry[];
if (!w.__mcpConsoleBuffer) w.__mcpConsoleBuffer = [] as ConsoleEntry[];
if (!w.__mcpMocks) w.__mcpMocks = [] as any[];

function pushApi(entry: ApiEntry) {
  const buf = w.__mcpApiBuffer as ApiEntry[];
  buf.push(entry);
  if (buf.length > API_BUFFER_MAX) buf.splice(0, buf.length - API_BUFFER_MAX);
}
function pushConsole(entry: ConsoleEntry) {
  const buf = w.__mcpConsoleBuffer as ConsoleEntry[];
  buf.push(entry);
  if (buf.length > CONSOLE_BUFFER_MAX) buf.splice(0, buf.length - CONSOLE_BUFFER_MAX);
}

// ---- Console capture (MAIN world so it catches the page's own errors,
// not extension-scoped ones) ----
if (!w.__mcpConsoleWrapped) {
  w.__mcpConsoleWrapped = true;
  const origError = console.error;
  const origWarn = console.warn;
  console.error = (...args: any[]) => {
    try { pushConsole({ level: 'error', message: args.map((a) => String(a)).join(' '), timestamp: Date.now() }); } catch { /* never break page */ }
    origError.apply(console, args as any);
  };
  console.warn = (...args: any[]) => {
    try { pushConsole({ level: 'warn', message: args.map((a) => String(a)).join(' '), timestamp: Date.now() }); } catch { /* ignore */ }
    origWarn.apply(console, args as any);
  };
  window.addEventListener('error', (e) => {
    try {
      pushConsole({
        level: 'uncaught',
        message: e.message || String(e.error),
        stack: e.error && e.error.stack ? String(e.error.stack) : undefined,
        timestamp: Date.now(),
      });
    } catch { /* ignore */ }
  });
  window.addEventListener('unhandledrejection', (e) => {
    try {
      const reason: any = (e as PromiseRejectionEvent).reason;
      pushConsole({
        level: 'rejection',
        message: 'Unhandled Promise Rejection: ' + (reason && reason.message ? reason.message : String(reason)),
        stack: reason && reason.stack ? String(reason.stack) : undefined,
        timestamp: Date.now(),
      });
    } catch { /* ignore */ }
  });
}

// Skip static assets and infra noise at capture time
const SKIP_EXTENSIONS = ['.js', '.css', '.png', '.jpg', '.jpeg', '.gif', '.svg', '.woff', '.woff2', '.ttf', '.ico', '.map'];
const SKIP_PATHS = ['/ws', '/socket', '/nats', '/stream', '/beacon', '/log', '/track', '/analytics', '/pixel', '/register'];

// Mock matching — checks window.__mcpMocks populated by extension storage hydration.
// Runs on every fetch/XHR so mocks survive page reload.
function matchMock(url: string, method: string): any {
  const mocks = w.__mcpMocks;
  if (!Array.isArray(mocks) || mocks.length === 0) return null;
  for (const m of mocks) {
    const methodMatch = !m.method || m.method === '*' || m.method.toUpperCase() === method.toUpperCase();
    if (!methodMatch) continue;
    let hit = false;
    if (m.regex) {
      try { hit = new RegExp(m.regex).test(url); } catch { hit = false; }
    } else if (m.pattern) {
      hit = url.indexOf(m.pattern) !== -1;
    }
    if (hit) { m.hitCount = (m.hitCount || 0) + 1; return m; }
  }
  return null;
}

function shouldSkipUrl(url: string): boolean {
  try {
    const u = new URL(url, location.origin);
    const path = u.pathname.toLowerCase();
    if (SKIP_EXTENSIONS.some(ext => path.endsWith(ext))) return true;
    if (SKIP_PATHS.some(p => path.includes(p))) return true;
  } catch {}
  return false;
}

// Truncate response body: small responses keep more, large ones keep less
function truncateBody(text: string): string {
  if (text.length <= 2000) return text;
  if (text.length <= 10000) return text.slice(0, 3000);
  return text.slice(0, 2000);
}

// Intercept fetch
const origFetch = window.fetch;
window.fetch = async (...args: Parameters<typeof fetch>) => {
  const url = typeof args[0] === 'string' ? args[0] : (args[0] as Request).url;
  const method = (args[1]?.method || 'GET').toUpperCase();

  // Extension-level mock — survives page reload
  const mock = matchMock(url, method);
  if (mock) {
    const body = typeof mock.response === 'string' ? mock.response : JSON.stringify(mock.response);
    return new Response(body, {
      status: mock.status || 200,
      statusText: '',
      headers: { 'Content-Type': mock.contentType || 'application/json' },
    });
  }

  if (shouldSkipUrl(url)) {
    return origFetch.apply(window, args);
  }
  const startTime = Date.now();

  let requestBody: string | undefined;
  try {
    const body = args[1]?.body;
    if (typeof body === 'string') requestBody = body.slice(0, 500);
    else if (body instanceof URLSearchParams) requestBody = body.toString().slice(0, 500);
  } catch {}

  try {
    const response = await origFetch.apply(window, args);
    const duration = Date.now() - startTime;

    let responseBody: string | undefined;
    try {
      const ct = response.headers.get('content-type') || '';
      if (!ct.includes('event-stream') && (ct.includes('json') || ct.includes('text'))) {
        const clone = response.clone();
        const text = await clone.text();
        responseBody = truncateBody(text);
      }
    } catch {}

    const entry = {
      url, method,
      status: response.status,
      statusText: response.statusText,
      requestBody, responseBody,
      duration,
      timestamp: startTime,
    };
    pushApi(entry);
    window.postMessage({ type: MSG_TYPE, data: entry });

    return response;
  } catch (err) {
    const entry = {
      url, method,
      status: 0,
      statusText: String(err),
      requestBody,
      duration: Date.now() - startTime,
      timestamp: startTime,
    };
    pushApi(entry);
    window.postMessage({ type: MSG_TYPE, data: entry });
    throw err;
  }
};

// Intercept XMLHttpRequest
const origXHROpen = XMLHttpRequest.prototype.open;
const origXHRSend = XMLHttpRequest.prototype.send;

XMLHttpRequest.prototype.open = function (method: string, url: string | URL, ...rest: any[]) {
  (this as any).__ci_method = method;
  (this as any).__ci_url = String(url);
  (this as any).__ci_start = Date.now();
  (this as any).__ci_skip = shouldSkipUrl(String(url));
  return origXHROpen.apply(this, [method, url, ...rest] as any);
};

XMLHttpRequest.prototype.send = function (...args: any[]) {
  // Extension-level mock — survives page reload
  const xhrMock = matchMock((this as any).__ci_url || '', (this as any).__ci_method || 'GET');
  if (xhrMock) {
    const body = typeof xhrMock.response === 'string' ? xhrMock.response : JSON.stringify(xhrMock.response);
    Object.defineProperty(this, 'readyState', { get: () => 4, configurable: true });
    Object.defineProperty(this, 'status', { get: () => xhrMock.status || 200, configurable: true });
    Object.defineProperty(this, 'statusText', { get: () => '', configurable: true });
    Object.defineProperty(this, 'responseText', { get: () => body, configurable: true });
    Object.defineProperty(this, 'response', { get: () => body, configurable: true });
    Object.defineProperty(this, 'responseURL', { get: () => (this as any).__ci_url, configurable: true });
    const ct = xhrMock.contentType || 'application/json';
    this.getResponseHeader = (h: string) => h.toLowerCase() === 'content-type' ? ct : null;
    this.getAllResponseHeaders = () => 'content-type: ' + ct + '\r\n';
    setTimeout(() => {
      if ((this as any).onreadystatechange) (this as any).onreadystatechange(new Event('readystatechange'));
      this.dispatchEvent(new Event('readystatechange'));
      if ((this as any).onload) (this as any).onload(new ProgressEvent('load'));
      this.dispatchEvent(new ProgressEvent('load'));
      if ((this as any).onloadend) (this as any).onloadend(new ProgressEvent('loadend'));
      this.dispatchEvent(new ProgressEvent('loadend'));
    }, 0);
    return;
  }

  if ((this as any).__ci_skip) {
    return origXHRSend.apply(this, args as any);
  }

  let requestBody: string | undefined;
  try {
    if (typeof args[0] === 'string') requestBody = args[0].slice(0, 500);
  } catch {}
  (this as any).__ci_requestBody = requestBody;

  this.addEventListener('loadend', () => {
    const url = (this as any).__ci_url || '';
    const method = ((this as any).__ci_method || 'GET').toUpperCase();
    const startTime = (this as any).__ci_start || Date.now();
    const duration = Date.now() - startTime;

    let responseBody: string | undefined;
    try {
      const ct = this.getResponseHeader('content-type') || '';
      if (!ct.includes('event-stream') && (ct.includes('json') || ct.includes('text'))) {
        responseBody = truncateBody(this.responseText || '');
      }
    } catch {}

    const entry = {
      url, method,
      status: this.status,
      statusText: this.statusText || '',
      requestBody: (this as any).__ci_requestBody,
      responseBody,
      duration,
      timestamp: startTime,
    };
    pushApi(entry);
    window.postMessage({ type: MSG_TYPE, data: entry });
  });

  return origXHRSend.apply(this, args as any);
};
