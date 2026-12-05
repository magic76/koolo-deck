import { writable } from 'svelte/store';
import { get } from 'svelte/store';
import { strings } from '../../i18n/strings';

export interface PresetItem {
  id: string;
  label: string;
  icon: string;
  prompt: string;
  builtIn?: boolean;
}

const STORAGE_KEY = 'rolePresets';

export function getDefaultPresets(): PresetItem[] {
  const s = get(strings);
  return [
    {
      id: 'builtin-spawn-worker',
      label: s.presets.spawnWorker.label,
      icon: '👤',
      prompt: s.presets.spawnWorker.prompt,
      builtIn: true,
    },
    {
      id: 'builtin-show-card',
      label: s.presets.showCard.label,
      icon: '📄',
      prompt: s.presets.showCard.prompt,
      builtIn: true,
    },
    {
      id: 'builtin-topic-board',
      label: s.presets.topicBoard.label,
      icon: '📌',
      prompt: s.presets.topicBoard.prompt,
      builtIn: true,
    },
    {
      id: 'builtin-plan',
      label: s.presets.plan.label,
      icon: '📑',
      prompt: s.presets.plan.prompt,
      builtIn: true,
    },
  ];
}

export const DEFAULT_PRESETS: PresetItem[] = [];

export const presets = writable<PresetItem[]>([]);

let loaded = false;

export async function loadPresets(): Promise<void> {
  const defaults = getDefaultPresets();
  loaded = true;
  try {
    const result = await chrome.storage.local.get(STORAGE_KEY);
    const stored = result[STORAGE_KEY];
    if (Array.isArray(stored) && stored.length > 0) {
      const customs = stored.filter((p: PresetItem) => !p.builtIn);
      presets.set([...defaults, ...customs]);
    } else {
      presets.set(defaults);
    }
  } catch {
    presets.set(defaults);
  }
}

export async function savePresets(all: PresetItem[]): Promise<void> {
  const customs = all.filter((p) => !p.builtIn);
  try {
    await chrome.storage.local.set({ [STORAGE_KEY]: customs });
  } catch {
    // best-effort
  }
  presets.set(all);
}

export async function addPreset(item: Omit<PresetItem, 'id'>): Promise<void> {
  const id = `custom-${Date.now()}`;
  const newItem: PresetItem = { ...item, id, builtIn: false };
  const all = [...getDefaultPresets(), newItem];
  await savePresets(all);
}

export async function updatePreset(id: string, patch: Partial<PresetItem>): Promise<void> {
  const defaults = getDefaultPresets();
  const result = await chrome.storage.local.get(STORAGE_KEY);
  const stored = result[STORAGE_KEY] || [];
  const customs: PresetItem[] = stored.map((p: PresetItem) =>
    p.id === id ? { ...p, ...patch } : p
  );
  await chrome.storage.local.set({ [STORAGE_KEY]: customs });
  presets.set([...defaults, ...customs]);
}

export async function deletePreset(id: string): Promise<void> {
  const defaults = getDefaultPresets();
  const result = await chrome.storage.local.get(STORAGE_KEY);
  const stored = result[STORAGE_KEY] || [];
  const customs: PresetItem[] = stored.filter((p: PresetItem) => p.id !== id);
  await chrome.storage.local.set({ [STORAGE_KEY]: customs });
  presets.set([...defaults, ...customs]);
}

export async function getCustomPresets(): Promise<PresetItem[]> {
  try {
    const result = await chrome.storage.local.get(STORAGE_KEY);
    return result[STORAGE_KEY] || [];
  } catch {
    return [];
  }
}
