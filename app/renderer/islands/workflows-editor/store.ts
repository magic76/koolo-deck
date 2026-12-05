// Workflows editor — per-island state.
//
// Cross-island state (e.g. terminals map, presence) lives in
// app/renderer/stores/; this file is local to the Workflows editor.
// Shape is intentionally thin: just the list, current selection,
// last-loaded content, and the transient status line. Mutations are
// plain functions; components call them directly rather than dispatching
// actions through a reducer.
//
// API shim: the window.crewDeckAPI object is owned by preload.ts. We
// type it locally here (one-off) rather than exporting from a shared
// renderer/types.ts so the island stays self-contained. If a second
// island needs the same API surface, THEN promote the type.

import { writable, derived } from 'svelte/store';

export interface Workflow {
  id: string;
  path: string;
  name: string;
}

export interface DefaultEntry {
  id: string;
  name: string;
  alreadyExists: boolean;
}

export interface WorkflowsApi {
  workflowsList(): Promise<Workflow[]>;
  workflowsRead(args: { id: string }): Promise<{ ok: true; content: string } | { ok: false; reason: string }>;
  workflowsWrite(id: string, content: string): Promise<{ ok: true } | { ok: false; reason: string }>;
  workflowsDelete(id: string): Promise<{ ok: true } | { ok: false; reason: string }>;
  onWorkflowsUpdated(cb: (items: Workflow[]) => void): () => void;
  workflowsListDefaults(): Promise<DefaultEntry[]>;
  workflowsLoadDefault(id: string, overwrite?: boolean): Promise<{ ok: true; overwrote: boolean } | { ok: false; reason: string }>;
  workflowsLoadAllDefaults(overwriteExisting?: boolean): Promise<{ ok: true; added: string[]; replaced: string[]; skipped: string[] }>;
}

// `null` means we're rendering outside Electron (companion build, SSR
// preview, etc.) and the island will silently no-op. The one-time
// console warn surfaces the "mounted where it shouldn't have been"
// case — unbounded warnings would spam, so we gate to a single log
// per page load. Per-call null checks in callers prevent the warn
// from firing during every store read.
let getApiWarned = false;
export function getApi(): WorkflowsApi | null {
  const api = (window as unknown as { crewDeckAPI?: WorkflowsApi }).crewDeckAPI;
  if (!api && !getApiWarned) {
    getApiWarned = true;
    console.warn('[workflows] crewDeckAPI missing — island mounted outside Electron?');
  }
  return api ?? null;
}

// ---- Island state ---------------------------------------------------------

export const workflows = writable<Workflow[]>([]);
export const currentId = writable<string | null>(null);
export const currentContent = writable<string>('');

// Status line shown in the editor header. Non-error statuses auto-clear
// after 2s (matches the legacy feel). `writeStatus` owns the timer so
// components can just call it and forget — no stacked timers since each
// call replaces the prior.
export const status = writable<{ text: string; isError: boolean } | null>(null);
let statusTimer: ReturnType<typeof setTimeout> | null = null;
export function writeStatus(text: string, isError = false): void {
  if (statusTimer) { clearTimeout(statusTimer); statusTimer = null; }
  status.set({ text, isError });
  if (text && !isError) {
    statusTimer = setTimeout(() => { status.set(null); statusTimer = null; }, 2000);
  }
}

// Derived current workflow lookup — convenience for the editor form.
export const currentWorkflow = derived(
  [workflows, currentId],
  ([$items, $id]) => $items.find((w) => w.id === $id) ?? null,
);
