# `browser_call` — RPC to opt-in page functions

`browser_call` is a companion MCP tool that invokes a function the page
has **explicitly whitelisted** on `window.__crewRpc`. Unlike
`evaluate` (which executes arbitrary JS and is effectively RCE),
`browser_call` only hits functions the page author deliberately
exposed, inside an origin the user has allowlisted. This makes it
safe to keep enabled while visiting arbitrary third-party sites.

## MCP tool signature

```
browser_call({
  name: string,      // function name registered on window.__crewRpc
  args?: any[],      // JSON-serialisable positional arguments
})
```

Return shape:

```ts
{ ok: unknown }                               // success, `ok` = the fn's return
| { error: 'not-opted-in' }                   // page has no window.__crewRpc
| { error: 'not-whitelisted', name: string }  // name not in __crewRpc
| { error: 'not-serializable', side: 'args' | 'return' }
| { error: 'origin-denied', origin: string | null }
| { error: 'no-tab' }
| { error: 'throw', message: string }         // fn threw; message = e.message
```

## Page opt-in (3 lines)

In your page code (React/Vue/whatever), register the functions you
want accessible to agents:

```ts
// Example: a React app's top-level bridge hook.
useEffect(() => {
  if (import.meta.env.DEV) {
    (window as any).__crewRpc = {
      setConfig: (patch: Partial<AppConfig>) => setConfig(patch),
      getCurrentUser: () => store.getState().user,
      forceRefresh: () => queryClient.invalidateQueries(),
    };
  }
}, []);
```

### Rules for registered functions

- **Args and return must be JSON-serialisable.** Functions, DOM nodes,
  circular refs, `Map`, `Set`, class instances without `toJSON` — will
  either be stripped by `JSON.stringify` or trigger `not-serializable`.
  Stick to primitives, plain objects, and arrays.
- **Async is fine.** Returning a `Promise` is awaited end-to-end.
- **Throw for errors.** The caller receives `{ error: 'throw',
  message: e.message }`. Don't leak sensitive info in the message.
- **No hidden side effects.** Assume any listed function is callable
  at any time — don't rely on "this is only ever called from the UI
  button so the user must have consented". If an action needs
  confirmation, prompt inside the function.

### Gate on dev builds

Only register `__crewRpc` when you want agents to have this surface.
Typical pattern:

```ts
if (import.meta.env.DEV || window.location.hostname === 'localhost') {
  window.__crewRpc = { ... };
}
```

For production testing, register conditionally behind a feature flag
or `?__crewRpc=1` query param. `browser_call` also requires the origin
to be in the extension's allowlist (see below), so just registering
in prod isn't enough on its own.

## Origin allowlist

`browser_call` is gated by origin. Allowed origins:

- `http://localhost:*` — always (any port)
- `http://127.0.0.1:*` — always (any port)
- Any origin added via extension Settings → "browser_call allowlist"

Other origins return `{ error: 'origin-denied' }` without ever
entering the page.

## Why not `evaluate`?

`evaluate` takes a string of JS and runs it in the page's MAIN world.
From any browsing session an agent can touch, `evaluate` is effectively
RCE across the page's entire window — that's fine for the user's own
dev localhost, but unacceptable if an agent wanders into a third-party
site (banks, mail, Figma, GitHub) and decides to "just take a look".
`browser_call` keeps the MAIN-world reach but restricts the surface
to what the page author deliberately exposed.

Rough comparison:

| | `evaluate` | `browser_call` |
|---|---|---|
| Scope | entire `window` | page-registered names only |
| Auth model | trust every JS it runs | trust only what page opts in |
| Origin policy | none in v1 | allowlist required |
| Typical use | ad-hoc debugging on localhost | structured agent control of your own app |

When in doubt, prefer `browser_call` — it scales to non-localhost
safely.

## Implementation notes (for future maintainers)

- Dispatch pipeline: pty-server (`server.ts` BROWSER_MCP_TYPES)
  → either `extension/background/mcp-handlers.ts` (pure-extension
  install) or `extension/sidepanel/mcp.ts` (Electron sidepanel)
  → `chrome.scripting.executeScript({ world: 'MAIN', func })`
  → reads `window.__crewRpc[name]`, invokes, JSON-roundtrips, returns.
- MAIN-world access does **not** require a new manifest entry — the
  existing `scripting` permission + `host_permissions: ['<all_urls>']`
  is sufficient for dynamic `executeScript({ world: 'MAIN' })` calls.
- Origin check runs BEFORE `executeScript` so a denied origin never
  sees any bytes of the request.
- Args + return both go through `JSON.parse(JSON.stringify(…))`
  explicitly to catch un-cloneable values before they silently drop.

## v2 roadmap

- First-time consent prompt per origin (instead of Settings edit)
- Structured arg validation via a page-provided schema
- Audit log of calls per origin
