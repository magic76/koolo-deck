import type { ConsoleError, NetworkFailure, ApiRequest } from '../../shared/types.js';

const MAX_API_REQUESTS = 100;

const errors: ConsoleError[] = [];
const networkFailures: NetworkFailure[] = [];
const apiRequests: ApiRequest[] = [];
let initialized = false;

const apiListeners: Array<(req: ApiRequest) => void> = [];

export function subscribe(cb: (req: ApiRequest) => void): () => void {
  apiListeners.push(cb);
  return () => { const i = apiListeners.indexOf(cb); if (i !== -1) apiListeners.splice(i, 1); };
}

function pushApiRequest(req: ApiRequest) {
  apiRequests.push(req);
  if (apiRequests.length > MAX_API_REQUESTS) {
    apiRequests.splice(0, apiRequests.length - MAX_API_REQUESTS);
  }
  for (const cb of apiListeners) { try { cb(req); } catch { /* listener must not break capture */ } }
}

export function pushExternalRequest(req: ApiRequest) {
  pushApiRequest(req);
}

export function init() {
  if (initialized) return;
  initialized = true;

  // Intercept console.error and console.warn
  const origError = console.error;
  const origWarn = console.warn;

  console.error = (...args: any[]) => {
    errors.push({
      level: 'error',
      message: args.map(String).join(' '),
      timestamp: Date.now(),
    });
    origError.apply(console, args);
  };

  console.warn = (...args: any[]) => {
    errors.push({
      level: 'warn',
      message: args.map(String).join(' '),
      timestamp: Date.now(),
    });
    origWarn.apply(console, args);
  };

  // Global error handler
  window.addEventListener('error', (event) => {
    errors.push({
      level: 'error',
      message: event.message || String(event.error),
      stack: event.error?.stack,
      timestamp: Date.now(),
    });
  });

  // Unhandled promise rejections
  window.addEventListener('unhandledrejection', (event) => {
    errors.push({
      level: 'error',
      message: `Unhandled Promise Rejection: ${event.reason}`,
      stack: event.reason?.stack,
      timestamp: Date.now(),
    });
  });

  // NOTE: fetch/XHR interception is handled by api-interceptor.ts in MAIN world.
  // Requests are relayed to the content script via window.postMessage.
}

export function getErrors(): ConsoleError[] {
  return [...errors];
}

export function getNetworkFailures(): NetworkFailure[] {
  return [...networkFailures];
}

export function getApiRequests(): ApiRequest[] {
  return [...apiRequests];
}

export function clear() {
  errors.length = 0;
  networkFailures.length = 0;
  apiRequests.length = 0;
}
