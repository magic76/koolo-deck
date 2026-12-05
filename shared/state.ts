import type { ElementInfo, ReferenceLink, FigmaLink } from './types.js';

export interface TabSession {
  linkedTerminalId?: number;
  selectedElements: ElementInfo[];
  referenceLinks: ReferenceLink[];
  figmaLinks: FigmaLink[];
  description: string;
  selectorActive: boolean;
  traceActive: boolean;
  tabTitle: string;
  tabUrl: string;
}

export const sessions = new Map<number, TabSession>();
export let activeTabId: number = 0;

export function setActiveTabId(id: number) {
  activeTabId = id;
}

export function createSession(tabId: number): TabSession {
  const session: TabSession = {
    selectedElements: [],
    referenceLinks: [],
    figmaLinks: [],
    description: '',
    selectorActive: false,
    traceActive: false,
    tabTitle: '',
    tabUrl: '',
  };
  sessions.set(tabId, session);
  chrome.tabs.get(tabId, (tab) => {
    if (chrome.runtime.lastError || !tab) return;
    session.tabTitle = tab.title || '';
    session.tabUrl = tab.url || '';
  });
  return session;
}

export function getSession(tabId: number): TabSession | undefined {
  return sessions.get(tabId);
}
