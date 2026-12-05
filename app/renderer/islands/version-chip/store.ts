import { writable } from 'svelte/store';
import { subscribe as subscribeWs } from '../../stores/ws';

export interface VersionUpdate {
  latest: string;
  current: string;
  hasUpdate: boolean;
  url: string;
}

export const versionUpdate = writable<VersionUpdate | null>(null);
export const versionError = writable<string | null>(null);
export const downloadState = writable<'idle' | 'downloading' | 'ready'>('idle');

subscribeWs('version_update', (msg) => {
  const u = (msg as { latest?: string; current?: string; hasUpdate?: boolean; url?: string; error?: string });
  if (u?.error) {
    versionError.set(u.error);
    return;
  }
  if (u && typeof u.hasUpdate === 'boolean') {
    versionUpdate.set(u as VersionUpdate);
    versionError.set(null);
    if (u.hasUpdate) downloadState.set('idle');
  }
});

subscribeWs('update_progress', (msg) => {
  const p = msg as { stage: string; detail?: string };
  if (p.stage === 'downloading' || p.stage === 'progress') downloadState.set('downloading');
  else if (p.stage === 'downloaded' || p.stage === 'exists') downloadState.set('ready');
  else if (p.stage === 'error') downloadState.set('idle');
});
