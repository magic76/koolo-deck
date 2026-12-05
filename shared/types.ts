export interface DrawingShape {
  type: 'circle' | 'rectangle' | 'arrow' | 'freehand' | 'text';
  color: string;
  points: { x: number; y: number }[];
  text?: string;
  strokeWidth?: number;
}

export interface ElementInfo {
  tag: string;
  id: string;
  classes: string[];
  dataAttributes: Record<string, string>;
  computedStyles: Record<string, string>;
  textContent: string;
  boundingBox: { x: number; y: number; width: number; height: number };
  selectorPath: string;
}

export interface ConsoleError {
  level: 'error' | 'warn';
  message: string;
  stack?: string;
  timestamp: number;
}

export interface NetworkFailure {
  url: string;
  method: string;
  status: number;
  statusText: string;
  timestamp: number;
}

export interface ApiRequest {
  url: string;
  method: string;
  status: number;
  statusText: string;
  requestBody?: string;
  responseBody?: string;
  duration: number;
  timestamp: number;
}

export interface PageInfo {
  url: string;
  title: string;
  viewport: { width: number; height: number };
  documentSize: { width: number; height: number };
}

export interface ReferenceLink {
  label: string;
  url: string;
}

export interface FigmaLink {
  label: string;
  url: string;
}

export interface Annotation {
  id: string;
  timestamp: number;
  pageUrl: string;
  pageTitle: string;
  screenshots?: string[];
  selectedElements: ElementInfo[];
  consoleErrors: ConsoleError[];
  networkFailures: NetworkFailure[];
  description?: string;
  figmaUrl?: string;
  figmaLinks?: FigmaLink[];
  referenceLinks: ReferenceLink[];
}

export interface WatchMutation {
  changeType: 'attributes' | 'childList' | 'characterData';
  selectorPath: string;
  attributeName?: string;
  oldValue?: string;
  newValue?: string;
  timestamp: number;
}

// Messages between content script and service worker
export type ContentMessage =
  | { type: 'elements_selected'; elements: ElementInfo[] }
  | { type: 'errors_collected'; errors: ConsoleError[]; networkFailures: NetworkFailure[] }
  | { type: 'element_selector_toggle'; enabled: boolean }
  | { type: 'trace_element_selected'; element: ElementInfo; apiRequests: ApiRequest[] }
  | { type: 'watch_mutation'; selectorPath: string; mutation: WatchMutation };

// Messages from service worker to content script
export type BackgroundToContentMessage =
  | { type: 'start_element_selector' }
  | { type: 'stop_element_selector' }
  | { type: 'get_errors' }
  | { type: 'start_watch'; selectorPath: string }
  | { type: 'stop_watch'; selectorPath: string };

// Messages between side panel and service worker
export type SidePanelMessage =
  | { type: 'take_screenshot' }
  | { type: 'toggle_element_selector'; enabled: boolean }
  | { type: 'remove_element'; selectorPath: string }
  | { type: 'clear_elements' }
  | { type: 'get_status' }
  | { type: 'get_collected_data' }
  | { type: 'start_trace' }
  | { type: 'stop_trace' }
  | { type: 'start_watch'; selectorPath: string }
  | { type: 'stop_watch'; selectorPath: string };

export type ServiceWorkerToPanel =
  | { type: 'elements_updated'; elements: ElementInfo[] }
  | { type: 'errors_updated'; errors: ConsoleError[]; networkFailures: NetworkFailure[] }
  | { type: 'trace_result'; element: ElementInfo; apiRequests: ApiRequest[] }
  | { type: 'watch_mutation'; selectorPath: string; mutation: WatchMutation }
  | { type: 'tab_reload_detected'; tabId: number; url: string; errors: ConsoleError[]; networkFailures: NetworkFailure[] };
