use serde_json::{json, Value};

use crate::tools::ToolDef;

// highlight_component ships an embedded JS function to evaluate_script.
// Verbatim from the TS bridge so the browser-side behavior is identical.
const HIGHLIGHT_JS: &str = r#"(args) => {
  const [h, dur, col, lbl] = args;
  const store = window.__mcpInspectHandles;
  const fiber = store && store[h];
  if (!fiber) return { ok: false, reason: 'stale-handle' };
  function findHostNode(node) {
    if (!node) return null;
    if (node.stateNode instanceof Element) return node.stateNode;
    let c = node.child;
    while (c) {
      const found = findHostNode(c);
      if (found) return found;
      c = c.sibling;
    }
    return null;
  }
  const el = findHostNode(fiber);
  if (!el) return { ok: false, reason: 'no-host-descendant' };
  const rect = el.getBoundingClientRect();
  el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  const prev = document.getElementById('__mcpHighlightOverlay');
  if (prev) prev.remove();
  const overlay = document.createElement('div');
  overlay.id = '__mcpHighlightOverlay';
  Object.assign(overlay.style, {
    position: 'fixed', top: rect.top + 'px', left: rect.left + 'px',
    width: rect.width + 'px', height: rect.height + 'px',
    border: '2px solid ' + (col || '#ff2d55'),
    background: 'rgba(255, 45, 85, 0.08)', pointerEvents: 'none',
    zIndex: '2147483647', boxShadow: '0 0 0 1px rgba(255,255,255,0.9)',
    transition: 'opacity 0.4s ease-out',
  });
  const chip = document.createElement('div');
  const labelText = lbl || (fiber.type && (fiber.type.displayName || fiber.type.name)) || 'component';
  chip.textContent = String(labelText);
  Object.assign(chip.style, {
    position: 'absolute', top: '-22px', left: '0',
    background: col || '#ff2d55', color: 'white', padding: '2px 6px',
    borderRadius: '3px', fontSize: '11px',
    fontFamily: 'ui-monospace, monospace', whiteSpace: 'nowrap',
  });
  overlay.appendChild(chip);
  document.body.appendChild(overlay);
  const duration = typeof dur === 'number' ? dur : 3000;
  setTimeout(() => { overlay.style.opacity = '0'; }, duration - 400);
  setTimeout(() => { overlay.remove(); }, duration);
  return { ok: true, tag: el.tagName.toLowerCase(), id: el.id || null,
    className: el.className || null,
    rect: { x: rect.left, y: rect.top, width: rect.width, height: rect.height },
    label: labelText, duration };
}"#;

pub fn tools() -> Vec<ToolDef> {
    vec![
        ToolDef {
            name: "qa_use_headers",
            description: "Set the request headers a self-test runs under (e.g. a gray tag), using the same profiles as the companion panel's 🌐 Request Headers — anything you change shows up there for the user.\n\n- Activate an existing profile: { profile: \"little\" }. { profile: \"\" } sends no extra headers.\n- Add or change headers: { headers: { \"x-gray-env\": \"grow-123\" } } upserts into a profile named \"agent\" (or { profile: \"name\", headers: {...} } for another; created if missing) and activates it. A header set to \"\" or null is removed. Add replace: true to drop that profile's other headers first.\n\nReturns { ok, profile, headers (the ones now applied), created } or { error: 'no-such-profile', available: [...] } when activating a name that doesn't exist. Headers apply browser-wide on every site, same as the panel.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "profile": { "type": "string", "description": "Profile to activate or edit. \"\" clears. Defaults to \"agent\" when headers are given." },
                    "headers": { "type": "object", "description": "Header name → value to add/update; \"\" or null removes that header.", "additionalProperties": { "type": ["string", "null"] } },
                    "replace": { "type": "boolean", "description": "With headers: replace the profile's headers instead of merging." }
                }
            }),
        },
        ToolDef {
            name: "highlight_component",
            description: "Draw a temporary red outline + label overlay on the DOM node corresponding to a fiber handle returned from inspect_react. Visual confirmation that agent is inspecting the intended element before mutating state or screenshotting.\n\nPass `handle` from inspect_react's return value. The overlay auto-removes after `durationMs` (default 3000ms). Color + label can be customized. For components that render multiple DOM nodes, uses the first host fiber descendant's bounding box.\n\nReturns the box dimensions so the agent knows what was highlighted. Handle must still point at a mounted fiber — if the page re-rendered and the fiber detached, returns { ok: false, reason: 'stale-handle' }.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "handle": { "type": "string", "description": "Session handle from a prior inspect_react call." },
                    "durationMs": { "type": "integer", "description": "How long the overlay stays (default 3000). Max 30000." },
                    "color": { "type": "string", "description": "CSS color for the outline. Default \"#ff2d55\"." },
                    "label": { "type": "string", "description": "Text shown in a small chip next to the overlay. Default = component name." }
                },
                "required": ["handle"]
            }),
        },
        ToolDef {
            name: "mock_api",
            description: "Install / list / clear fetch/XHR interceptors on the current page. Mocks are persistent (re-injected on reload/navigation) — always `action:\"clear\"` when done testing.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["add", "list", "clear"], "description": "\"add\" = install mock; \"list\" = list active mocks; \"clear\" = remove one (pass id) or all." },
                    "pattern": { "type": "string", "description": "add only: URL substring to match (simpler, prefer this)." },
                    "regex": { "type": "string", "description": "add only: URL regex (JS syntax, no delimiters). Used if pattern is omitted." },
                    "response": { "description": "add only: response body. Object → JSON. String → as-is." },
                    "status": { "type": "number", "description": "add only: HTTP status. Default 200." },
                    "method": { "type": "string", "description": "add only: HTTP method to match. Default \"*\" (any)." },
                    "contentType": { "type": "string", "description": "add only: response Content-Type. Default \"application/json\"." },
                    "description": { "type": "string", "description": "add only: free-form note for list output." },
                    "ttlMinutes": { "type": "number", "description": "add only: auto-expire after N minutes. Omit for no expiry." },
                    "id": { "type": "string", "description": "clear only: mock id from the add response. Omit to clear all." }
                },
                "required": ["action"]
            }),
        },
        ToolDef {
            name: "triage",
            description: "One-shot page triage: runs get_current_page + get_console_errors + get_api_requests(error filter) + short page-content snippet in parallel and returns everything in one JSON blob.\n\nPREFER this over calling those four tools individually when you're first landing on a page — 1 round-trip instead of 4.\n\nReturns: { page: {url, title}, consoleErrors: [...], apiErrors: [...], pageSnippet: \"first 2 KB of innerText or error\", errors: { <toolName>: errorMsg } }. Partial failures don't abort — each section reports its own error.",
            input_schema: json!({ "type": "object", "properties": {} }),
        },
        ToolDef {
            name: "navigate_to",
            description: "Navigate the bound browser tab to a new URL. http/https only. Returns { ok, url } on success. Use this when you need to move the user / agent flow to another page within the same tab — e.g. opening a different campaign, switching to an admin route, jumping to docs.",
            input_schema: json!({
                "type": "object",
                "properties": { "url": { "type": "string", "description": "Absolute http(s) URL to navigate to." } },
                "required": ["url"]
            }),
        },
        ToolDef {
            name: "get_current_page",
            description: "Get the URL and title of the currently active browser tab",
            input_schema: json!({ "type": "object", "properties": {} }),
        },
        ToolDef {
            name: "get_page_content",
            description: "Get text content of the current page (up to ~8000 chars). For SSR hydration data, pass selector \"#__NEXT_DATA__\" (Next.js) or \"#__APP_DATA\".",
            input_schema: json!({
                "type": "object",
                "properties": { "selector": { "type": "string", "description": "CSS selector. Omit for auto-detected main content." } }
            }),
        },
        ToolDef {
            name: "get_console_errors",
            description: "Get runtime JS errors + network failures (4xx/5xx/CORS) since page load. Does NOT see build-time errors or framework error overlays (those render as pixels — use take_screenshot if user reports a broken UI and this returns []). If the error is about wrong UI state (not a thrown exception), follow up with `inspect_react` to check the component's props/hooks.",
            input_schema: json!({ "type": "object", "properties": {} }),
        },
        ToolDef {
            name: "take_screenshot",
            description: "Screenshot the bound tab. Returns text (URL + timestamp) + image. Cross-check the URL before reasoning from the image — stale bindings have caused silent mis-captures. For logic bugs (wrong state, stuck loading, disabled button), prefer `inspect_react` — state is more diagnostic than pixels. Use screenshot when layout/rendering is the issue.",
            input_schema: json!({ "type": "object", "properties": {} }),
        },
        ToolDef {
            name: "query_selector",
            description: "Query DOM elements on the current page by CSS selector. Returns tag, text, styles, and bounding box.",
            input_schema: json!({
                "type": "object",
                "properties": { "selector": { "type": "string", "description": "CSS selector (e.g., \".header\", \"#main-btn\", \"h1\")" } },
                "required": ["selector"]
            }),
        },
        ToolDef {
            name: "get_open_tabs",
            description: "List all open browser tabs with their URL and title. Each entry's id can be passed to use_tab.",
            input_schema: json!({ "type": "object", "properties": {} }),
        },
        ToolDef {
            name: "use_tab",
            description: "Pin this agent's browser tools to one tab. Your first browser call already binds the tab that was active then, and every later call keeps using it even after the user switches tabs — so call this only to move to a DIFFERENT tab (pick an id from get_open_tabs), or with no tabId to release the pin and go back to following the active tab.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "tabId": { "type": "integer", "description": "Tab id from get_open_tabs. Omit or pass 0 to release the pin." }
                }
            }),
        },
        ToolDef {
            name: "get_api_requests",
            description: "Recent fetch/XHR requests on the page (URL, method, status, body snippets, timing). Reads from the document_start ring buffer — catches requests fired before agent bound. Only surfaces the \"reload to capture\" hint when the in-page buffer is smaller than the browser's performance entries count (rare after A1 landed).",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "urlPattern": { "type": "string", "description": "URL substring filter (case-insensitive)." },
                    "method": { "type": "string", "description": "HTTP method filter." },
                    "statusFilter": { "type": "string", "enum": ["all", "error", "success"], "description": "Default \"all\"." },
                    "limit": { "type": "integer", "description": "Default 20, max 50. Prefer filters over raising limit." }
                }
            }),
        },
        ToolDef {
            name: "capture_api_response",
            description: "Capture the full (untruncated) response body of a recent API request. Use this to get the real response schema before creating a mock with mock_api.\n\nWORKFLOW:\n  1. get_api_requests({ urlPattern: \"/user/info\" }) → find the request you want to mock\n  2. capture_api_response({ urlPattern: \"/user/info\" }) → get full response body\n  3. Edit the response fields as needed\n  4. mock_api({ pattern: suggestedPattern, response: editedBody }) → set as persistent mock\n\nRe-fetches the URL in the page context (inherits cookies/auth) to get the complete response. Falls back to the truncated buffer data if re-fetch fails.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "urlPattern": { "type": "string", "description": "URL substring to find in recent requests (case-insensitive). Returns the most recent match." },
                    "index": { "type": "integer", "description": "Exact index in the API buffer (from get_api_requests output). Use when urlPattern is ambiguous." }
                }
            }),
        },
        ToolDef {
            name: "fill_input",
            description: "Fill a text input or textarea on the current page. Works with React/Vue/Angular forms. Uses fiber-based onChange for React (handles RHF Controller / isDirty correctly), falls back to DOM events for non-React inputs.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "selector": { "type": "string", "description": "CSS selector for the input element (e.g. \"#username\", \"input[name=email]\")" },
                    "value": { "type": "string", "description": "The text value to fill in" },
                    "scope": { "type": "string", "description": "CSS selector for container to scope the search (e.g. \".bn-modal-wrap\"). Useful when multiple forms exist on the page." }
                },
                "required": ["selector", "value"]
            }),
        },
        ToolDef {
            name: "click_element",
            description: "Click an element on the current page by CSS selector. Includes navigation guard — if the click causes an unexpected URL change, the result warns you so you can recover.",
            input_schema: json!({
                "type": "object",
                "properties": { "selector": { "type": "string", "description": "CSS selector for the element to click (e.g. \"button.submit\", \"#login-btn\")" } },
                "required": ["selector"]
            }),
        },
        ToolDef {
            name: "select_option",
            description: "Select an option in a dropdown. Works with uikit bn-select components (which ignore DOM click events) by walking the React fiber tree to find the Select component and calling its onChange handler directly.\n\nUse this instead of click_element for any bn-select / custom dropdown. For native <select> elements, use evaluate_script with el.value = x instead.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "selector": { "type": "string", "description": "CSS selector for the select container (e.g. \".bn-select-field\", \"#my-dropdown\")" },
                    "label": { "type": "string", "description": "Field label text to locate the select (e.g. \"Deposit Type\"). Finds label → walks up to form-item → targets select within." },
                    "scope": { "type": "string", "description": "CSS selector for container to scope the search (e.g. \".bn-modal-wrap\"). Avoids hitting background page elements." },
                    "values": { "type": "array", "items": { "type": "string" }, "description": "Array of values to select (e.g. [\"USDT\"] for single, [\"A\",\"B\"] for multi-select)" }
                },
                "required": ["values"]
            }),
        },
        ToolDef {
            name: "browser_call",
            description: "Call a function the page opted in via `window.__crewRpc = { name: fn }`. Safer than `evaluate_script` (page whitelists each function). Args/return must be JSON-serializable. Origin must be in extension allowlist (localhost/127.0.0.1 free).",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "name": { "type": "string", "description": "Function name on window.__crewRpc." },
                    "args": { "type": "array", "items": { "description": "JSON-serializable argument value." }, "description": "JSON-serializable args array." }
                },
                "required": ["name"]
            }),
        },
        ToolDef {
            name: "inspect_react",
            description: "Read a React component's props, hooks, and children from the fiber tree. Pass `selector` (nearest component above DOM node) or `componentName` (DFS from root). Returns { kind, handle, name, props, hooks[], children[] }. Reuse `handle` for cheap re-reads and pass to `mutate_react` to change state. React 16.8+; on minified prod prefer `selector`.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "selector": { "type": "string", "description": "CSS selector; the nearest fn/class component above the matched element is returned." },
                    "componentName": { "type": "string", "description": "Component displayName or function name; DFS from React root." },
                    "handle": { "type": "string", "description": "Session handle returned from a previous inspect_react call. When passed, skips the DOM/name lookup and re-reads the same fiber — cheaper for polling state after click_element / dispatch. Stale handles (page navigated) fall back to normal lookup." },
                    "depth": { "type": "integer", "description": "How many levels of children names to include (default 1)." },
                    "returnTrail": { "type": "boolean", "description": "When true, also return an array of ancestor fibers from target up to React root (name, tag, prop key preview each). Saves the old pattern of walking fiber.return manually one call per level." }
                }
            }),
        },
        ToolDef {
            name: "inspect_source",
            description: "Resolve a DOM element on the bound tab to its source file:line. Use this when the user asks to change something visible on screen — instead of grepping or guessing, locate the file directly.\n\nWHEN TO USE: \"move the settings button right\" → inspect_source({ selector: '#btn-settings' }) → returns \"sidepanel.html:58\". After companion annotation: each circled element resolves to its source automatically.\n\nDETECTION ORDER (first hit wins): 1. React fiber._debugSource (dev/profiling) 2. Svelte __svelte_meta.loc 3. Vue __vueParentComponent.type.__file 4. data-source-loc attribute 5. Generic fallback (any framework / production): grep-ready fingerprints — unique selector path, id/classes, visible text, data-* attributes, outerHTML snippet, ancestor chain.\n\nRETURNS { framework, file, line, column, componentName } for framework hits, { framework: \"generic\", selector, tag, id, classes, text, attributes, outerHTML, ancestors, hint } for the fallback (grep the codebase for text/id/class to find the source), OR { error, message?, hint? } when the selector matches nothing.\n\nLIMITS: Exact file:line needs a dev/staging build; production builds strip debug info and get the generic fallback instead. Origin must be in extension allowlist (localhost free).",
            input_schema: json!({
                "type": "object",
                "properties": { "selector": { "type": "string", "description": "CSS selector for the element to resolve (e.g. \".share-menu .item:nth-of-type(2)\")." } },
                "required": ["selector"]
            }),
        },
        ToolDef {
            name: "mutate_react",
            description: "Write React component state and trigger a re-render. Use after inspect_react to test UI variations without round-tripping through APIs.\n\nFor function components (hooks): pass `handle` (from inspect_react) + `hookIndex` + `value`. Uses the hook's queue.dispatch (same as calling the setter from useState).\nFor class components: pass `handle` + `stateKey` + `value`. Calls component.setState({ [stateKey]: value }).\n\nWORKFLOW: 1. inspect_react({ selector: '.my-button' }) → get handle + hooks list. 2. Identify the useState hook (e.g. hookIndex 0 = isLoading). 3. mutate_react({ handle, hookIndex: 0, value: false }) → button re-renders.\n\nLIMITS: Only works on useState/useReducer hooks (must have a queue). useRef/useMemo/useEffect cannot be dispatched. Value must be JSON-serializable. Functions/class instances won't survive the bridge.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "handle": { "type": "string", "description": "Session handle from a prior inspect_react call." },
                    "selector": { "type": "string", "description": "CSS selector fallback if handle is stale." },
                    "hookIndex": { "type": "integer", "description": "Index of the hook to mutate (function components). From inspect_react's hooks array." },
                    "stateKey": { "type": "string", "description": "State key to mutate (class components). Calls setState({ [stateKey]: value })." },
                    "value": { "description": "New value for the hook or state key. Must be JSON-serializable." }
                }
            }),
        },
        ToolDef {
            name: "evaluate_script",
            description: "Run JS in the bound tab's MAIN world (window/DOM/app state). For React state prefer `inspect_react`; for whitelisted page APIs prefer `browser_call`. RCE-equivalent; tab origin must be allowlisted. `function` must evaluate to a (possibly async) function.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "function": { "type": "string", "description": "JS expression evaluating to a function, e.g. \"() => document.title\"." },
                    "args": { "type": "array", "items": { "description": "JSON-serializable argument value." }, "description": "JSON-serializable args array." }
                },
                "required": ["function"]
            }),
        },
        ToolDef {
            name: "extract_browser_auth",
            description: "Extract cookies + localStorage from the current browser tab in Playwright storageState format. Use to pass authenticated session state to Playwright for browser automation.\n\nWORKFLOW: 1. extract_browser_auth() → storageState JSON (cookies include HttpOnly). 2. browser_run_code_unsafe with code that calls page.context().addCookies(state.cookies) and injects localStorage. 3. Playwright is now authenticated — navigate to the target page.\n\nReturns: { cookies: [...], origins: [{ origin, localStorage: [...] }] }",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "extraDomains": { "type": "array", "items": { "type": "string" }, "description": "Additional domains to extract cookies from (e.g. [\".example.com\"]). By default extracts cookies matching the current tab URL." }
                }
            }),
        },
        ToolDef {
            name: "browser_action",
            description: "Run one browser operation through the connected Koolo Deck companion. Use operation \"browser_help\" to fetch the supported operations and their parameters only when needed, then pass that operation name and its parameters here. Example: { operation: \"click_element\", params: { selector: \"#save\" } }. All operations remain allowlisted and use the existing browser handlers.",
            input_schema: json!({
                "type": "object",
                "properties": {
                    "operation": { "type": "string", "description": "Browser operation name. Call browser_help through this tool for the supported list." },
                    "params": { "type": "object", "description": "Arguments for the selected browser operation.", "additionalProperties": true }
                },
                "required": ["operation"]
            }),
        },
        ToolDef {
            name: "browser_help",
            description: "List all browser-scoped MCP tools available in this session with one-line usage + key params. Call this first if you need a browser op not in your visible tool list, or to refresh memory on params. Returns JSON. All ops require the companion extension to be connected.",
            input_schema: json!({ "type": "object", "properties": {} }),
        },
    ]
}

// Dispatch helpers for browser tools. Returns (ws_type, params) for the
// simple 1:1 cases; special-cased tools (triage, mock_api, highlight,
// take_screenshot, browser_help) are handled directly in dispatch.rs.

pub fn mock_api_payload(args: &Value) -> Option<(String, Value)> {
    let action = args.get("action").and_then(|v| v.as_str()).unwrap_or("");
    match action {
        "add" => {
            let pattern = args.get("pattern").and_then(|v| v.as_str());
            let regex = args.get("regex").and_then(|v| v.as_str());
            if pattern.is_none() && regex.is_none() {
                return None;
            }
            Some((
                "mock_api".into(),
                json!({
                    "pattern": args.get("pattern").cloned().unwrap_or(Value::Null),
                    "regex": args.get("regex").cloned().unwrap_or(Value::Null),
                    "response": args.get("response").cloned().unwrap_or(Value::Null),
                    "status": args.get("status").cloned().unwrap_or(Value::Null),
                    "method": args.get("method").cloned().unwrap_or(Value::Null),
                    "contentType": args.get("contentType").cloned().unwrap_or(Value::Null),
                    "description": args.get("description").cloned().unwrap_or(Value::Null),
                    "ttlMinutes": args.get("ttlMinutes").cloned().unwrap_or(Value::Null),
                }),
            ))
        }
        "list" => Some(("mock_api_list".into(), json!({}))),
        _ => Some((
            "mock_api_clear".into(),
            json!({ "id": args.get("id").cloned().unwrap_or(Value::Null) }),
        )),
    }
}

pub fn highlight_payload(args: &Value) -> Value {
    json!({
        "function": HIGHLIGHT_JS,
        "args": [
            args.get("handle").cloned().unwrap_or(Value::Null),
            args.get("durationMs").cloned().unwrap_or(Value::Null),
            args.get("color").cloned().unwrap_or(Value::Null),
            args.get("label").cloned().unwrap_or(Value::Null),
        ],
    })
}

// Static ops table returned by browser_help (mirrors TS ops array).
pub fn browser_help_ops() -> Value {
    json!([
        { "name": "get_current_page", "params": [], "desc": "URL + title of active tab." },
        { "name": "get_page_content", "params": ["selector?"], "desc": "Page innerText or DOM under selector. Pass \"#__NEXT_DATA__\" for Next.js SSR data." },
        { "name": "get_console_errors", "params": [], "desc": "Runtime JS errors + 4xx/5xx/CORS failures since load." },
        { "name": "take_screenshot", "params": [], "desc": "Screenshot bound tab. Cross-check returned URL — stale bindings cause mis-captures." },
        { "name": "query_selector", "params": ["selector"], "desc": "DOM query — tag, text, styles, bbox." },
        { "name": "get_open_tabs", "params": [], "desc": "All open tabs with URL + title. Ids feed use_tab." },
        { "name": "use_tab", "params": ["tabId?"], "desc": "Move to a different tab. Your first browser call already pins the tab it used, and later calls stay on it when the user switches tabs — so this is only for changing tabs, or (no tabId) releasing the pin." },
        { "name": "get_api_requests", "params": ["urlPattern?", "method?", "statusFilter?", "limit?"], "desc": "Recent fetch/XHR captured. Default limit 20." },
        { "name": "capture_api_response", "params": ["urlPattern?", "index?"], "desc": "Full body of a recent API request. Use after get_api_requests to pick which one." },
        { "name": "fill_input", "params": ["selector", "value", "scope?"], "desc": "Fill text input/textarea. React/Vue/Angular-safe (fiber onChange + DOM fallback)." },
        { "name": "click_element", "params": ["selector"], "desc": "Click element by CSS selector. Navigation-guard warns on unexpected URL change." },
        { "name": "select_option", "params": ["values[]", "selector?", "label?"], "desc": "Pick dropdown option. bn-select aware (walks React fiber). Native <select> via evaluate_script." },
        { "name": "navigate_to", "params": ["url"], "desc": "Navigate bound tab to http(s) URL." },
        { "name": "evaluate_script", "params": ["function", "args[]"], "desc": "Run JS in MAIN world. RCE-equivalent — origin must be allowlisted." },
        { "name": "browser_call", "params": ["name", "args[]"], "desc": "Call a page-opted-in fn at window.__crewRpc[name]. Safer than evaluate_script." },
        { "name": "inspect_react", "params": ["selector?", "componentName?", "handle?", "depth?", "returnTrail?"], "desc": "Read React fiber props/hooks/children. Use handle for cheap re-reads + mutate_react." },
        { "name": "inspect_source", "params": ["selector"], "desc": "DOM element → source file:line (dev builds); prod/any framework returns generic grep fingerprints." },
        { "name": "mutate_react", "params": ["handle", "hookIndex? or stateKey", "value", "selector?"], "desc": "Write component state + trigger re-render. useState/useReducer only." },
        { "name": "highlight_component", "params": ["handle", "durationMs?", "color?", "label?"], "desc": "Red outline overlay on fiber handle DOM node. Visual confirm before mutate." },
        { "name": "mock_api", "params": ["action:\"add\"|\"list\"|\"clear\"", "pattern?", "regex?", "response?", "status?", "method?", "contentType?", "description?", "ttlMinutes?", "id?"], "desc": "Install/list/clear fetch interceptors. Persistent across reloads." },
        { "name": "triage", "params": [], "desc": "One-shot: get_current_page + get_console_errors + get_api_requests(error) + page snippet. Use on first page land." },
        { "name": "extract_browser_auth", "params": ["extraDomains[]?"], "desc": "Cookies + localStorage → Playwright storageState format. For auth handoff." },
        { "name": "debug_origin", "params": [], "desc": "Inspect the active browser origin and companion connection diagnostics." },
        { "name": "qa_use_headers", "params": ["profile?", "headers?", "replace?"], "desc": "Set or activate a request-header profile for browser QA." },
        { "name": "companion_guide", "params": [], "desc": "Return the companion usage guide." }
    ])
}
