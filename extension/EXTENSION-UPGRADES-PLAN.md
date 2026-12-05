# Extension upgrade plan — tool 1 + tool 2

## Goals

**Tool 1: DOM ↔ source-line resolver** — agent picks any rendered element, gets back the source file + line that produced it. Closes the "where do I edit this" loop.

**Tool 2: Annotation capture (drawing mode)** — user draws circles / rectangles on the live page with notes; agent receives screenshot + per-annotation element refs + source lines. Closes the "what specifically is wrong" loop.

The two combine: user circles "this padding is too small" → agent gets the element selector + the source file:line + the screenshot region → can immediately diff and patch.

## Existing surface to lean on

- `mcp-handlers.ts` switch dispatch — add new cases without disturbing existing 30+ tools.
- `chrome.scripting.executeScript({ target, world:'MAIN' })` — proven by `inspect_react`. Gives us page-context fiber access.
- `lib/element-selector.ts` — tracing / hover-highlight already implemented.
- Companion panel + `companion_send_annotation` flow — already pipes annotations to PTY.

## Constraints

- **No edits to existing handlers**. New handlers in new files. Only one switch case added per tool in `mcp-handlers.ts`.
- **Dev-only resolution**. Tool 1 returns a clear "no debug info" error in prod builds. Documented up-front.
- **Svelte + React parity**. crew-deck is Svelte; mono is React. Both need to work.

## Phase 1 — Tool 1: inspect_source (3-5 days)

### Files to add

```
extension/lib/source-locator.ts          — pure logic: DOM node → {file, line, col, name}
extension/background/handlers/inspect-source.ts  — handler, glues to chrome.scripting
mcp-bridge/tools/browser.ts (extend)     — add `inspect_source` MCP tool
```

### Files to edit (surgical)

```
extension/background/mcp-handlers.ts     — add `case 'inspect_source':` (~15 lines)
mcp-bridge/server.ts                     — no change (registerBrowserTools already covers)
```

### Algorithm — `source-locator.ts`

```
inspectSource(selector):
  el = document.querySelector(selector)
  if !el → return { error: 'not-found' }

  # Try React fiber path
  fiber = findReactFiber(el)
  if fiber:
    debug = walkUpForDebugSource(fiber)
    if debug → return { framework: 'react', file, line, column, componentName }

  # Try Svelte 5 path
  meta = el.__svelte_meta || findSvelteMetaInAncestors(el)
  if meta → return { framework: 'svelte', file, line, column, componentName }

  # Try Vue path (mono uses React but defensive)
  vueParent = el.__vueParentComponent
  if vueParent → ... (parallel logic)

  # Prod build / unsupported framework
  return { error: 'no-debug-info', hint: 'Run dev build with React profiling on' }
```

### React fiber walk

- Find `__reactFiber$<random>` key on DOM node, walk `.return` until a fiber with `_debugSource` is found.
- `_debugSource = { fileName, lineNumber, columnNumber }` (camelCase by React convention).
- `displayName || type.name` for componentName.

### Svelte detection

- Svelte 5 dev: nodes have `__svelte_meta = { loc: { file, line, column }, name }` (Svelte 4) or comparable in Svelte 5.
- May need a `vite-plugin-svelte` config flag (`compilerOptions.dev = true`).
- Fallback: parse `data-source-loc` attribute if a build-time injector is added later.

### MCP tool

```ts
server.tool(
  'inspect_source',
  'Resolve a DOM element to its source file:line. Dev/HMR builds only — returns "no-debug-info" in production. Pass a CSS selector OR (after inspect_react) a fiber handle.',
  { selector: z.string().optional(), handle: z.string().optional() },
  ...
);
```

Returns:
```json
{
  "framework": "react" | "svelte" | "vue",
  "file": "/absolute/path/to/Foo.tsx",
  "line": 42,
  "column": 5,
  "componentName": "ShareMenu"
}
```

### Test plan

1. Run on crew-deck app itself (Svelte) — pick `#btn-settings`, verify returns `sidepanel.html:NNN`.
2. Run on a mono dev page (React) — pick a known component, verify file:line.
3. Run on a public production site (e.g. binance.com) — verify graceful `no-debug-info` error.

## Phase 2 — Tool 2: annotation drawing (2-3 days)

### Files to add

```
extension/content/annotation-drawer.ts   — overlay canvas + drawing UI
extension/lib/annotation-payload.ts      — bundle screenshot + drawings + selectors → message
```

### Files to edit (surgical)

```
extension/content/content.ts             — add hotkey listener + draw-mode toggle (~30 lines)
extension/background/service-worker.ts   — relay annotation_drawing_send to PTY (~10 lines)
mcp-bridge/tools/browser.ts (extend)     — no new tool needed (uses existing companion pipeline)
```

### UX flow

1. User presses hotkey (default `Cmd+Shift+A` or panel button "Draw mode").
2. Overlay activates: cursor crosshair, dim page slightly.
3. User drags rectangles or clicks to drop circles. Each gets a small text input next to it.
4. Each annotation captures:
   - bounding box {x,y,w,h} on viewport
   - element under center via `document.elementFromPoint(...)` + element-selector to compute stable selector
   - user note (text input)
5. User presses "Send" → captures full-page screenshot, bundles everything, sends to PTY via `companion_send_annotation`.

### Payload schema

```json
{
  "type": "companion_send_annotation",
  "annotation": {
    "id": "uuid",
    "pageUrl": "...",
    "pageTitle": "...",
    "screenshot": "data:image/jpeg;base64,...",
    "drawings": [
      {
        "shape": "rectangle" | "circle",
        "bbox": { "x": 100, "y": 200, "width": 80, "height": 40 },
        "selector": ".share-menu .item:nth-of-type(2)",
        "note": "this padding is too small"
      }
    ],
    "description": "free text from input"
  }
}
```

### Integration with tool 1

When a drawing's selector resolves, `annotation-payload.ts` calls into `source-locator.ts` to enrich:

```json
{
  ...
  "drawings": [{
    "selector": "...",
    "source": { "file": "Foo.svelte", "line": 42 },
    "note": "..."
  }]
}
```

Agent receives the bundle and can immediately:
- Read the source file
- Generate a `style_diff` patch against changes implied by the note
- Apply via `apply_style_patch`

## Phase 3 — wire-up + agent guidance (1 day)

- Update `extension/EXTENSION-UPGRADES-PLAN.md` (this file) → CHANGELOG + actual results.
- Add to crew-deck `CLAUDE.md`: "when user circles UI in companion mode, use `source` from each drawing to locate code".
- Smoke test on the settings button: circle it, ask "make this padding 12px", agent reads source line, diffs, applies.
- Smoke test on a mono pr-249 preview: circle a button, see if React fiber path works on QA build.

## Risk register

| risk | mitigation |
|---|---|
| Svelte HMR doesn't expose loc on every node | start with React, layer Svelte support after baseline; fallback to nearest ancestor with meta |
| `_debugSource` fiber walk runs into deeply nested portals | bound the walk depth; return nearest-found |
| Annotation overlay conflicts with page CSS (z-index, pointer-events) | use Shadow DOM root for overlay, isolated styling |
| Screenshot capture races with overlay UI | hide overlay before `chrome.tabs.captureVisibleTab`, restore after |
| Existing companion flow regression | new hotkey + new mode, don't repurpose existing buttons |

## Estimated total: 6-9 days

Day 1-3: Tool 1 source-locator + handler + MCP tool + tests
Day 4-5: Tool 2 drawing UI + payload bundling
Day 6: Tool 1 ↔ Tool 2 integration
Day 7: Smoke tests + CLAUDE.md guidance
(buffer for Svelte quirks)

## Out of scope

- Production build support (deferred to optional `data-source-loc` build plugin)
- Full Lighthouse / axe (tool 5 — separate decision)
- Video recording (tool 6 — separate decision)
