use serde_json::json;

use crate::tools::ToolDef;

const GUIDE_TEXT: &str = "## Handling a companion annotation

### What you just received
A PTY inject framed with 📨 [companion] …, followed by a <context> block
with URL, title, timestamp, user description, and optionally selected
elements / console errors / network failures / Figma links. File paths
to a frozen page-innerText snapshot and a screenshot may be attached.

### How to respond

1. **Read the <context> block first.** The user's description and the
   structured metadata are usually enough to answer.

2. **If the user describes a visual issue** (\"壞掉\", \"exception\",
   \"看不到\", \"位置跑掉\", etc.) — Read the auto-screenshot.jpg path.
   It captures rendered pixels at send time, so dev-server error
   overlays and transient UI state that other tools can't see are
   visible here. Trust it over a later take_screenshot, which may
   race against tab re-binding or SPA navigation.

3. **If the question needs page body content** that isn't in the
   <context> block — Read the auto-page.txt path, or
   `grep -n PATTERN <path>` for a filtered view. Only fetch when
   the answer actually requires it; don't prefetch.

4. **For live-page inspection** (after the user's initial turn, e.g.
   \"is the button still there?\", \"what's the current state?\") — use
   the crew browser MCP tools:
     - mcp__crew__get_current_page
     - mcp__crew__take_screenshot
     - mcp__crew__get_console_errors
     - mcp__crew__query_selector
     - mcp__crew__get_page_content
     - mcp__crew__get_api_requests
     - mcp__crew__inspect_react (React state / props)
     - mcp__crew__triage (one-shot combo of the above)

   If any of these return \"No active tab\", the companion tab isn't
   bound yet — fall back to analyzing the <context> block.

### Tools you should NOT use
- mcp__puppeteer__*
- mcp__playwright__*
- mcp__ChromeDevTools__*

These open a separate headless browser with no user cookies and no SSR
state, so they won't show what the user is actually looking at. They
are only appropriate when the user explicitly says \"open a new browser
and do X\" — not for inspecting the tab they're on.

### Things you should NOT do by default
- Read local files or grep source code. The user asked about a live
  page; the code isn't the answer.
- Fetch the page-innerText snapshot or the screenshot unless the
  question actually needs it. Every unused fetch is wasted context.

### Answer shape
Reply based on the <context> block. If you pulled in the snapshot or
screenshot, cite what you saw. Keep replies terse unless the user
asked for depth.";

pub fn tools() -> Vec<ToolDef> {
    vec![ToolDef {
        name: "companion_guide",
        description: "How to handle a PTY annotation injected by the browser companion (📨 [companion] …). Call this the first time you receive a companion annotation in a session, or any time you're unsure which tool path to take. Returns the full routing guide: which crew MCP browser tools to use, when to read the auto-screenshot vs auto-page.txt, and which tools NOT to fall back to.",
        input_schema: json!({ "type": "object", "properties": {} }),
    }]
}

pub fn guide_text() -> &'static str {
    GUIDE_TEXT
}
