# Vendored SwiftTerm patches

SwiftTerm is vendored at **v1.20.0** under `SwiftTerm/` and compiled by
`../build.rs`. Do NOT edit it casually — if you bump the tag, re-apply these.

| File | Change | Why |
|---|---|---|
| `Sources/SwiftTerm/Mac/MacTerminalView.swift` (`shiftBypassesMouseReporting`) | treat `.option` like `.shift`; and take the wheel out of the bypass entirely | Option+drag selects text while a TUI has mouse reporting on (matches the webview's `macOptionClickForcesSelection`). The wheel is not a selection gesture: leaving it with the app keeps a TUI's own smooth scrolling instead of dropping it into alternate-scroll (where the wheel arrives as up/down keys and Claude Code prints a hint about it). |
| `Sources/SwiftTerm/Apple/AppleTerminalView.swift` (`feedPrepare`) | do not clear the selection on incoming output | Upstream drops it on every chunk while `allowMouseReporting` is on, which makes selection impossible in a streaming TUI — a drag in a Claude pane left 3 characters and no highlight. `keyDown` already clears on typing and `mouseDown` on a new click. |

Everything else (Shift+Enter, Cmd+C/V/Shift+V, Cmd+F, file drop, link routing,
font, clipboard) is implemented in `Bridge.swift` — no SwiftTerm edits needed.

## How it is vendored

Plain source, committed to this repo. `SwiftTerm/` arrived as a `git clone`, and
the `.git` directory it came with has been removed deliberately: a directory
carrying its own `.git` is recorded by the parent repo as a **gitlink**, not as
files. Committing it that way looks fine locally and hands every fresh clone an
empty `SwiftTerm/` — `build.rs` then panics with "SwiftTerm sources missing" —
while the patch below, which lived only as an uncommitted working-tree edit
inside that clone, disappears without a trace. Do not re-clone in place.

Upstream, for re-vendoring or bumping the tag:

```
https://github.com/migueldeicaza/SwiftTerm.git
v1.20.0 = 5d14406844143538cd8f8851d2d8a67c1fe443e5
```

## Re-applying after a bump

Each patch in `patches/` is a plain `git diff` against the vendored tree, kept
so the change survives a re-vendor rather than living only as an edit someone
has to notice:

```
cd SwiftTerm
patch -p1 --dry-run < ../patches/0001-option-bypasses-mouse-reporting.patch
patch -p1 < ../patches/0001-option-bypasses-mouse-reporting.patch
```

Use `patch`, not `git apply`. `SwiftTerm/` has no `.git` of its own (see above),
so `git apply` there resolves against the crew-deck repo and reports success in
*both* directions — it cannot tell you whether a patch is already applied.
`patch` can: on already-patched sources the dry run says "Ignoring previously
applied (or reversed) patch", which is the answer you actually want.

They are already applied to the checked-in sources — applying is only for a
fresh re-vendor. If one stops applying after a tag bump, port it by hand and
regenerate the file rather than dropping it.
