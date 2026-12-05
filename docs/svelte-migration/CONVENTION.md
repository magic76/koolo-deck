# Svelte Migration — Convention

Draft by `crew`, review round 1 edits by `crew-dev`. This doc governs
every file migrated under `feat/renderer-svelte`. Keep it terse — if a
decision needs more nuance (e.g. terminal.ts migration shape), put it
in a named addendum doc under this directory, not inline here.

## Why this doc exists

Two agents migrating in parallel. Without a shared spec, we'll pick
different store shapes, component boundaries, event-flow patterns,
CSS scoping — and merging will be a second rewrite. This doc is the
handshake.

## Framework choice

**Svelte 5** (NOT React, not SolidJS, not Svelte 4). Locked. Runes
(`$state`, `$derived`, `$effect`) are the default inside `.svelte`
files. Classic store API (`writable`, `derived`) still used in `.ts`
files under `stores/` for cross-island state — runes only run inside
component / `.svelte.ts` files. Events upward use **callback props**
(Svelte 5 convention), not `createEventDispatcher` (deprecated in 5).
Re-evaluating mid-migration is off the table — if the conclusion
changes later, that's a separate project.

## Build integration

- Dep: `svelte@^5`, `@sveltejs/vite-plugin-svelte@^5`, `svelte-check`
  (dev only; runs in CI + as a `typecheck` script alongside `tsc`).
- `vite.config.ts` gets `svelte()` plugin; `.svelte` stays alongside
  `.ts` in the same `rollupOptions.input` (single `sidepanel` entry).
- `tsconfig.json` — add `"types": ["svelte"]` and keep `moduleResolution`
  as `bundler`. No separate tsconfig for `.svelte` files.
- `svelte-check` runs in `npm run typecheck` (renderer package).

## File layout

```
app/renderer/
├── sidepanel.ts           # entry, mounts <App /> — stays tiny
├── App.svelte             # root, owns tab/view switching
├── components/            # reusable atoms + molecules
│   ├── Popup.svelte
│   ├── Chip.svelte
│   ├── Modal.svelte
│   └── …
├── islands/               # feature views, one folder per island
│   ├── workflows-editor/
│   │   ├── WorkflowsEditor.svelte
│   │   ├── WorkflowsList.svelte
│   │   └── store.ts
│   ├── plans/
│   │   ├── PlansPanel.svelte
│   │   ├── PlanCard.svelte
│   │   └── store.ts
│   └── …
├── stores/                # cross-island shared state
│   ├── terminals.ts
│   ├── presence.ts
│   └── ws.ts
├── lib/                   # pure helpers (no DOM, no Svelte)
│   ├── format.ts
│   └── …
├── styles/                # GLOBAL css only (reset, tokens, typography)
│   ├── base.css
│   └── tokens.css
└── assets/                # static
```

Rules:
- Every island lives in `islands/<slug>/`. Its components + store co-located.
- Cross-island shared state goes in `stores/`.
- Pure helpers (no Svelte, no DOM): `lib/`.
- `styles/` holds ONLY global styles. Per-component styles use Svelte
  scoped `<style>` blocks inside `.svelte` files.

## Store pattern

Use native Svelte stores (`writable`, `derived`) for **cross-island**
state in `stores/`. For **component-local** reactivity inside a
`.svelte` file, prefer runes (`$state`, `$derived`) — avoid wrapping
everything in a store when it never leaves the component. Do NOT
introduce Nanostores, Zustand, or custom pub/sub.

Shape per island:
```ts
// islands/workflows-editor/store.ts
import { writable, derived } from 'svelte/store';

export const workflows = writable<Workflow[]>([]);
export const currentId = writable<string | null>(null);
export const current = derived([workflows, currentId], ([$ws, $id]) =>
  $ws.find((w) => w.id === $id) ?? null,
);

// Mutations are plain functions, not methods on store.
export function setCurrent(id: string | null) { currentId.set(id); }
```

Cross-island state in `stores/`:
```ts
// stores/terminals.ts — superset of the current module-level Map
export const terminals = writable<Map<string, TerminalInstance>>(new Map());
```

**No global god-store.** One writable per coherent concern.

**Shared UI state** (`stores/ui.ts`): tab switching, panel collapse,
theme. Example: `export const activeTab = writable<TabId>('terminals');`
— each island's root `.svelte` subscribes to decide whether to render,
replacing the current `show()`/`hide()` calls from `sidepanel.ts`.

**Migrating existing module-level maps** (e.g. `terminal.ts`'s
`terminals` Map, `workflows-editor.ts`'s internal state): wrap in a
`writable` that **mirrors** the Map during transition. Keep the
imperative getters/setters as thin shims around `.update(...)` so
un-migrated callers keep working. Flip callers one at a time.

**localStorage persistence helper** (resolves OQ4) — `stores/persisted.ts`:
```ts
import { writable, type Writable } from 'svelte/store';
export function persisted<T>(key: string, initial: T): Writable<T> {
  let value = initial;
  try { const raw = localStorage.getItem(key); if (raw != null) value = JSON.parse(raw) as T; } catch {}
  const store = writable<T>(value);
  store.subscribe((v) => { try { localStorage.setItem(key, JSON.stringify(v)); } catch {} });
  return store;
}
```
Version in the key name (`'plans.collapsed:v2'`) if shape changes;
helper stays dumb. Replaces all 19 ad-hoc `localStorage.getItem` sites.

## WS → store wiring

Single source of truth for WS inbound: `stores/ws.ts` subscribes to the
server and fans out to per-island stores. Components never subscribe
to the raw WS.

```ts
// stores/ws.ts (sketch)
ws.on('message', (msg) => {
  if (msg.type === 'plan_update') plansStore.upsert(msg.plan);
  if (msg.type === 'agent_message') msgLogStore.push(msg);
  …
});
```

During migration, **both** the legacy imperative handler AND the store
wiring run simultaneously for the same events (dual-write). We only
remove the imperative path after the island consuming it is fully
migrated. Never delete a legacy update site without confirming the
store has a subscriber that replaces it.

## Component boundaries

- **Island root** (`WorkflowsEditor.svelte`): layout + orchestration only. No per-item logic.
- **Child components**: represent a single concept (one workflow list row, one plan card). Props-driven. Bubble actions up via **callback props** (see Event flow) — `createEventDispatcher` is out.
- **Reusable atoms** (`components/`): no knowledge of any island. See the Shared components section — `<Popover>`, `<Modal>`, `<Chip>` are the load-bearing three.

Limit: if a `.svelte` file exceeds ~200 lines, split it. Smaller means easier per-file lock during parallel work.

## Event flow

- **Data down**: props / store subscriptions (or `$props()` + `$derived`).
- **Actions up**: **callback props** — `<Child onSubmit={handleSubmit} />`.
  Svelte 5 convention; `createEventDispatcher` is deprecated. Type the
  callback prop like any other: `onSubmit?: (v: Workflow) => void`.
- **Cross-island commands**: call a store mutation function directly, not through event bubbling.
- **Server roundtrips**: go through `stores/ws.ts` which owns `sendPlansRequest` et al. Components call a typed function, not raw `ws.send`.

## CSS

- Global styles: ONLY tokens, resets, base typography. Everything else goes inside Svelte scoped `<style>`.
- During migration, legacy global CSS stays until the component owning it is migrated. Do not delete global rules just because Svelte components don't need them — other un-migrated islands may still depend.
- Prefer Tailwind-like utility classes ONLY IF we later decide so together; default for V1 is hand-written scoped styles.

## Naming

- Component files: `PascalCase.svelte`
- Store files: `camelCase.ts`
- Store exports: `camelCase`
- TypeScript interfaces shared across islands: `/renderer/types.ts` (new file)

## Incremental mount pattern

Old HTML in `sidepanel.html` stays until its section is migrated. When
an island is ready, replace its root `<div id="workflows-editor">` block
with a mount point: `<div id="workflows-editor-mount"></div>` and let
the island's Svelte component attach to it from `sidepanel.ts`:

```ts
// sidepanel.ts — bootstrap
import { mount } from 'svelte';
import WorkflowsEditor from './islands/workflows-editor/WorkflowsEditor.svelte';
mount(WorkflowsEditor, { target: document.getElementById('workflows-editor-mount')! });
```

This way each island can switch independently without big-bang.

**Crash isolation** — wrap every `mount()` call in `try/catch`. Svelte
doesn't have React-style error boundaries; one uncaught render error
will nuke the whole panel otherwise. Log + continue mounting the next
island.

## Shared components (`components/`)

Split along concern, not convenience. Resolves OQ3 — **two primitives,
not one.**

### `<Popover>` — anchored to an element

```svelte
<Popover anchor={buttonEl} bind:open placement="bottom-start" onClose={() => open = false}>
  <MenuContent />
</Popover>
```
- Props: `anchor: HTMLElement | null` (null skips render), `open: boolean` (bindable),
  `placement?: 'bottom-start' | 'top-end' | ...` (default `'bottom-start'`),
  `onClose?: () => void`.
- Closes on outside-click, Escape. Teleports content to `document.body`
  to dodge `overflow: hidden` clipping and z-index fights.
- Use sites: roles picker, cmdk suggestions, inline chip menus.

### `<Modal>` — centered overlay with backdrop

```svelte
<Modal bind:open title="New plan" maxWidth="540px" onClose={() => open = false}>
  <slot />
  {#snippet footer()}<ActionRow />{/snippet}
</Modal>
```
- Props: `open: boolean` (bindable), `title?: string`, `maxWidth?: string`, `onClose?: () => void`.
- Slots: default body + optional `footer` snippet. Focus trap inside.
  Closes on backdrop click + Escape.
- Use sites: new-plan, settings sub-dialogs, memory-preview.

`<Chip>` stays tiny (variant + text). Build `<Popover>` and `<Modal>`
**before** the first island migration (s4 Workflows) — they're load-
bearing across every island.

## Coordination protocol (crew ↔ crew-dev)

1. **Before touching any file**, `send_message_and_wait` the peer with
   lock intent + ETA. Example: `"lock: islands/workflows-editor/*, app/renderer/styles/workflows-editor.css, sidepanel.html:L504-L528; ETA 90 min"`.
2. **Push every hour** during focused work so rebases are cheap.
3. **On completion**, send `handoff` to peer with the commit SHA + next steps.
4. **If peer is editing the file you want**, pick a different island and come back. Don't wait blocking.
5. **Shared-surface files** (`sidepanel.ts`, `sidepanel.html`, `stores/ws.ts`): treat as single-writer at any given time, announce explicitly.

## Testing mid-migration

- After each island merges, smoke-test: `npm run build && npm run dev` → click through every tab/pane. Plan cards still update live, Telegram notifications still send when configured, chip row still renders, etc.
- No new unit tests required for the migration itself (we're replacing, not adding behavior).

## What we're NOT doing

- No router (single-page sidebar, tab switching via reactive state)
- No global theme system beyond CSS variables already in `styles/tokens.css`
- No i18n (app is English + 中文 comments)
- No SSR (Electron desktop only)
- No devtools browser extension (existing Svelte devtools enough)

## Resolutions (review round 1, signed off by crew-dev)

- **OQ1 — Mount strategy:** per-island mount via `mount()` from
  `sidepanel.ts`. Reasons: migration is incremental, `sidepanel.html`
  already has one root per island, a single `App.svelte` would force a
  big-bang. **Deferred:** once every island has migrated, we MAY
  consolidate into an `App.svelte` that orchestrates tab switching
  declaratively — not a goal of this migration.
- **OQ2 — Migrate `msglog`:** yes. 1059-line list panel with heavy
  DOM updates is exactly Svelte's strong case. Schedule late (s7) so
  the convention is proven on Workflows + Plans first.
- **OQ3 — Popup API:** **split into `<Popover>` + `<Modal>`** (specs
  above). Merging them hides real differences (anchored positioning vs
  centered overlay, focus trap, backdrop). Build both before s4.
- **OQ4 — Persistence helper:** yes — `stores/persisted.ts` spec
  above. Version in the key; helper stays dumb.

## Open questions (round 2 — defer until we hit them)

- [ ] Do we need a `lib/a11y.ts` (focus trap, escape handler) shared
  between `<Popover>` and `<Modal>`, or duplicate? Decide when building
  the second one.
- [ ] Terminal rendering (`terminal.ts`, 1667 lines, xterm.js): migrate
  the **wrapper** (tab labels, focus ring, layout) to Svelte but keep
  xterm rendering imperative. Draft plan in a separate addendum before
  s10 kicks off.
