# answer-me-with-html (vendored)

Upstream: https://github.com/QingYunA/answer-me-with-html
Commit: f3082c912c1637d7eff38e7a4c356545b756c75f (v0.4.12), reviewed 2026-10-06. MIT, see LICENSE.

Only the page renderer (`src/render.js` and what it imports) is copied. The CLI,
video player, update check and config/state files are not.

Local changes:
- `src/assets.js`: assets inlined with Vite `?raw` imports instead of node:fs.
- `src/themes/user.js`: stub; the app renders with built-in themes only.

Do not update by pulling upstream blindly — diff it and re-review first.
