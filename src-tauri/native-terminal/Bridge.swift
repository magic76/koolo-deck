// C-ABI bridge around SwiftTerm's TerminalView for the Crew Deck spike.
// Compiled together with the vendored SwiftTerm sources into libNativeTerm.dylib.
//
// Contract: every nt_* entry point is callable from any thread; AppKit work is
// marshalled to the main thread. The handle returned by nt_create is an opaque
// bridge pointer used by the other calls.

import AppKit
import WebKit

public typealias NTInputCb = @convention(c) (UnsafeMutableRawPointer?, UnsafePointer<UInt8>?, Int) -> Void
public typealias NTResizeCb = @convention(c) (UnsafeMutableRawPointer?, Int32, Int32) -> Void
public typealias NTPasteCb = @convention(c) (UnsafeMutableRawPointer?) -> Void
public typealias NTDropCb = @convention(c) (UnsafeMutableRawPointer?, UnsafePointer<CChar>?) -> Void
public typealias NTLinkCb = @convention(c) (UnsafeMutableRawPointer?, UnsafePointer<CChar>?) -> Void
/// Font zoom (+1 in, -1 out, 0 reset) requested from the terminal's own key
/// handler. The renderer owns the size, so this just reports the delta.
public typealias NTZoomCb = @convention(c) (UnsafeMutableRawPointer?, Int32) -> Void
/// The pane's grid-zoom button was clicked. Grid zoom is renderer state, so
/// this only reports the click.
public typealias NTPaneZoomCb = @convention(c) (UnsafeMutableRawPointer?) -> Void
/// A metadata tap: an OSC sequence that paints nothing but tells the app
/// something about the session. `kind` 0 = window title (OSC 0/2), 1 = the
/// shell's working directory (OSC 7). One callback carries both so nt_create
/// does not grow a parameter per sequence.
public typealias NTMetaCb = @convention(c) (UnsafeMutableRawPointer?, Int32, UnsafePointer<CChar>?) -> Void

let ntMetaKindTitle: Int32 = 0
let ntMetaKindCwd: Int32 = 1
/// Not an OSC sequence, but the same one-callback channel: this view was
/// clicked, so it now holds the keyboard. Value is empty.
let ntMetaKindFocus: Int32 = 2
/// A detached pane's window was closed and the view is back in the main
/// window, so the renderer can take over its geometry again. Value empty.
let ntMetaKindReattached: Int32 = 3
/// The pane's 💭 quick-actions. Value `pick:<id>` = a preset was chosen from the
/// native menu. Value `toggle` = there is no list to show yet (the renderer
/// pushes it with the HUD), so the renderer falls back to its DOM menu.
let ntMetaKindPresets: Int32 = 4

private func onMain<T>(_ body: () -> T) -> T {
    if Thread.isMainThread { return body() }
    return DispatchQueue.main.sync(execute: body)
}

/// Non-blocking main-thread hop. Used for everything that doesn't need to
/// return a value — blocking a tokio worker on the main thread (which the
/// 400ms reposition poll does constantly) can starve the runtime while the
/// main thread is busy, e.g. animating a modal. The main queue is serial, so
/// ordering is preserved.
private func onMainAsync(_ body: @escaping () -> Void) {
    DispatchQueue.main.async(execute: body)
}

// Retains every live bridge; keyed by the opaque handle we hand to Rust.
private var bridges: [UnsafeMutableRawPointer: TerminalBridge] = [:]

/// Per-pane HUD at the terminal's top-right, mirroring the webview's
/// `.pane-card` (role / team / title / pwd / branch / PR / ports). Text is
/// pushed from the renderer (which already derives it from pane-facts), so the
/// two can't drift. Pointer-transparent: clicks must reach the terminal.
final class NTHud: NSView {
    private static let mono = NSFont.monospacedSystemFont(ofSize: 11, weight: .regular)
    private static let monoMed = NSFont.monospacedSystemFont(ofSize: 11, weight: .semibold)
    /// Fallback for the focused pane's edge, used only when the renderer does
    /// not send one (it normally does — `.pane-card.is-active` owns the colour).
    /// The resting edge is a literal for the same reason the card's colours are:
    /// this hangs over a #1e1e1e pane whichever theme the app is in.
    private static let activeBorder = NSColor(
        srgbRed: 0xb8 / 255.0, green: 0x86 / 255.0, blue: 0x0b / 255.0, alpha: 1)
    private static let idleBorder = NSColor(white: 0, alpha: 0.16)

    private let roleLabel = NSTextField(labelWithString: "")
    private let teamPill = NSTextField(labelWithString: "")
    private let titleLabel = NSTextField(labelWithString: "")
    private let taskLabel = NSTextField(labelWithString: "")
    private let divider = NSView()
    private var rowLabels: [NSTextField] = []
    private var hasTask = false

    init() {
        super.init(frame: NSRect(x: 0, y: 0, width: 216, height: 26))
        wantsLayer = true
        layer?.cornerRadius = 10
        layer?.borderWidth = 1
        // The card is a light surface, so its edge is a dark line — a white
        // border would vanish into the card itself.
        layer?.borderColor = NTHud.idleBorder.cgColor
        layer?.masksToBounds = true
        // No NSVisualEffectView here, deliberately. It was mirroring the
        // webview card's `backdrop-filter: blur(6px)`, but `layer.backgroundColor`
        // paints *behind* a view's subviews — so the effect view sat on top of
        // the card's own tint and washed it out to a flat grey no matter what
        // colour the renderer sent. The tint alone is what makes the card
        // readable.
        //
        // (An earlier version of this note also claimed the effect view could
        // not sample the terminal because it draws into a Metal layer. That is
        // wrong — `useMetalRenderer` defaults to false and nothing enables it.
        // The layer-order reason above is the real and sufficient one.)

        for l in [roleLabel, teamPill, titleLabel, taskLabel] {
            l.isEditable = false
            l.isBordered = false
            l.drawsBackground = false
            l.isSelectable = false
            l.lineBreakMode = .byTruncatingTail
            l.maximumNumberOfLines = 1
            addSubview(l)
        }
        roleLabel.font = NSFont.monospacedSystemFont(ofSize: 11, weight: .semibold)
        titleLabel.font = NSFont.monospacedSystemFont(ofSize: 10, weight: .regular)
        taskLabel.font = NTHud.mono
        teamPill.font = NSFont.systemFont(ofSize: 10, weight: .semibold)
        teamPill.textColor = .white
        teamPill.alignment = .center
        teamPill.wantsLayer = true
        teamPill.layer?.cornerRadius = 8
        teamPill.layer?.masksToBounds = true
        divider.wantsLayer = true
        divider.layer?.backgroundColor = NSColor(white: 0, alpha: 0.12).cgColor
        addSubview(divider)
    }

    required init?(coder: NSCoder) { fatalError("NTHud is code-only") }

    /// Never take a click — the card overlays the terminal.
    override func hitTest(_ point: NSPoint) -> NSView? { nil }
    override var isFlipped: Bool { true }

    // MARK: - colours

    static func parseColor(_ s: String, fallback: NSColor? = nil) -> NSColor? {
        let str = s.trimmingCharacters(in: .whitespaces)
        if str.isEmpty || str == "transparent" { return fallback }
        if str.hasPrefix("#") {
            let hex = String(str.dropFirst())
            var v: UInt64 = 0
            guard Scanner(string: hex).scanHexInt64(&v) else { return fallback }
            let r = CGFloat((v >> 16) & 0xff) / 255, g = CGFloat((v >> 8) & 0xff) / 255
            let b = CGFloat(v & 0xff) / 255
            let a = hex.count >= 8 ? CGFloat(v & 0xff) / 255 : 1
            return NSColor(srgbRed: r, green: g, blue: b, alpha: a)
        }
        // rgb(r, g, b) / rgba(r, g, b, a)
        let nums = str
            .components(separatedBy: CharacterSet(charactersIn: "0123456789.").inverted)
            .filter { !$0.isEmpty }
            .compactMap { Double($0) }
        guard nums.count >= 3 else { return fallback }
        let a = nums.count >= 4 ? nums[3] : 1
        return NSColor(srgbRed: nums[0] / 255, green: nums[1] / 255, blue: nums[2] / 255,
                       alpha: CGFloat(a))
    }

    // MARK: - apply

    func apply(_ json: [String: Any]) {
        let accent = (json["accent"] as? String) ?? ""
        let accentColor = NTHud.parseColor(accent)

        layer?.backgroundColor = (NTHud.parseColor((json["bg"] as? String) ?? "")
            ?? NSColor(srgbRed: 0.086, green: 0.098, blue: 0.133, alpha: 0.88)).cgColor
        // Focus beats the team colour: the edge is how you tell which pane has
        // the keyboard, and two panes of the same team are the common case.
        // Same colour as `.pane-card.is-active` in the webview.
        if (json["active"] as? Bool) ?? false {
            // The renderer sends the active edge colour (it owns the rule); the
            // constant is only a fallback for an older renderer.
            let sent = NTHud.parseColor((json["border"] as? String) ?? "")
            layer?.borderColor = (sent ?? NTHud.activeBorder).cgColor
            layer?.borderWidth = 1.5
        } else {
            layer?.borderWidth = 1
            layer?.borderColor = accentColor?.withAlphaComponent(0.55).cgColor
                ?? NTHud.idleBorder.cgColor
        }

        let fg = NTHud.parseColor((json["fg"] as? String) ?? "") ?? NSColor(white: 0.85, alpha: 1)
        let muted = NTHud.parseColor((json["muted"] as? String) ?? "") ?? NSColor(white: 0.55, alpha: 1)
        roleLabel.textColor = fg
        titleLabel.textColor = fg.withAlphaComponent(0.85)
        taskLabel.textColor = muted

        roleLabel.stringValue = (json["role"] as? String) ?? ""
        let team = (json["team"] as? String) ?? ""
        teamPill.stringValue = team
        teamPill.isHidden = team.isEmpty
        if let accentColor { teamPill.layer?.backgroundColor = accentColor.withAlphaComponent(0.82).cgColor }
        titleLabel.stringValue = (json["title"] as? String) ?? ""
        titleLabel.isHidden = titleLabel.stringValue.isEmpty
        taskLabel.stringValue = (json["task"] as? String) ?? ""
        taskLabel.isHidden = taskLabel.stringValue.isEmpty
        hasTask = !taskLabel.isHidden

        // Rebuild fact rows as one attributed line each, coloured per span.
        rowLabels.forEach { $0.removeFromSuperview() }
        rowLabels = []
        let rows = (json["rows"] as? [[[String: Any]]]) ?? []
        for spans in rows {
            let attr = NSMutableAttributedString()
            for (i, span) in spans.enumerated() {
                let t = (span["t"] as? String) ?? ""
                let c = NTHud.parseColor((span["c"] as? String) ?? "") ?? muted
                if i > 0 {
                    attr.append(NSAttributedString(string: " ", attributes: [.font: NTHud.mono, .foregroundColor: c]))
                }
                attr.append(NSAttributedString(string: t, attributes: [.font: NTHud.mono, .foregroundColor: c]))
            }
            guard attr.length > 0 else { continue }
            let l = NSTextField(labelWithAttributedString: attr)
            l.isEditable = false
            l.isBordered = false
            l.drawsBackground = false
            l.isSelectable = false
            l.lineBreakMode = .byTruncatingTail
            l.maximumNumberOfLines = 1
            addSubview(l)
            rowLabels.append(l)
        }

        relayout()
    }

    private func relayout() {
        let padX: CGFloat = 10, padY: CGFloat = 8
        let w = bounds.width
        var y = padY
        var any = false

        // head: role left, team pill right (right-aligned on the same line)
        if !roleLabel.stringValue.isEmpty { any = true }
        var pillW: CGFloat = 0
        if !teamPill.isHidden {
            pillW = max(28, teamPill.intrinsicContentSize.width + 12)
            teamPill.frame = NSRect(x: w - padX - pillW, y: y - 1, width: pillW, height: 15)
        }
        let roleW = max(20, w - padX * 2 - (pillW > 0 ? pillW + 8 : 0))
        roleLabel.frame = NSRect(x: padX, y: y, width: roleW, height: 15)
        y += 15

        if !titleLabel.isHidden {
            titleLabel.frame = NSRect(x: padX, y: y, width: w - padX * 2, height: 13)
            y += 13
            any = true
        }
        if !taskLabel.isHidden {
            taskLabel.frame = NSRect(x: padX, y: y + 2, width: w - padX * 2, height: 14)
            y += 18
            any = true
        }
        if hasTask && !rowLabels.isEmpty {
            divider.frame = NSRect(x: padX, y: y, width: w - padX * 2, height: 1)
            divider.isHidden = false
            y += 7
        } else {
            divider.isHidden = true
        }
        for l in rowLabels {
            l.frame = NSRect(x: padX, y: y, width: w - padX * 2, height: 14)
            y += 16
            any = true
        }

        var f = frame
        f.size.height = any ? y + padY - 2 : 0
        frame = f
        isHidden = !any
    }
}

/// The grid-zoom button that sits under the pane card in the webview
/// (`.term-zoom-btn`). The native view covers the webview, so the HTML button
/// is unreachable whenever native panes are up and has to be redrawn here.
/// Kept out of NTHud because the HUD is deliberately click-through and this
/// one exists to take a click.
final class NTZoomButton: NSView {
    private static let accent = NSColor(srgbRed: 0.31, green: 0.64, blue: 1.0, alpha: 1)

    var onClick: (() -> Void)?
    /// Draw this character instead of the built-in corner-bracket glyph.
    var symbol: String? { didSet { needsDisplay = true } }
    var isOn = false { didSet { if isOn != oldValue { needsDisplay = true } } }
    private var hovering = false { didSet { if hovering != oldValue { needsDisplay = true } } }
    private var tracking: NSTrackingArea?

    init() {
        super.init(frame: NSRect(x: 0, y: 0, width: 22, height: 22))
        wantsLayer = true
    }

    required init?(coder: NSCoder) { fatalError("NTZoomButton is code-only") }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let t = tracking { removeTrackingArea(t) }
        let t = NSTrackingArea(
            rect: .zero,
            options: [.mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect],
            owner: self,
            userInfo: nil
        )
        addTrackingArea(t)
        tracking = t
    }

    override func mouseEntered(with event: NSEvent) { hovering = true }
    override func mouseExited(with event: NSEvent) { hovering = false }

    /// Swallow the press so it never reaches the terminal underneath; the click
    /// is acted on in mouseUp, like the webview button.
    override func mouseDown(with event: NSEvent) {}

    override func mouseUp(with event: NSEvent) {
        guard bounds.contains(convert(event.locationInWindow, from: nil)) else { return }
        onClick?()
    }

    override func draw(_ dirtyRect: NSRect) {
        let active = isOn || hovering
        let fill = active
            ? NTZoomButton.accent.withAlphaComponent(0.18)
            : NSColor(srgbRed: 0.086, green: 0.098, blue: 0.133, alpha: 0.86)
        let edge = active
            ? NTZoomButton.accent.withAlphaComponent(0.55)
            : NSColor(white: 1, alpha: 0.14)
        let ink = active ? NTZoomButton.accent : NSColor(white: 0.72, alpha: 1)

        let radius = bounds.width * 0.25
        let box = NSBezierPath(roundedRect: bounds.insetBy(dx: 0.5, dy: 0.5), xRadius: radius, yRadius: radius)
        fill.setFill()
        box.fill()
        edge.setStroke()
        box.lineWidth = 1
        box.stroke()

        if let symbol {
            let attrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.systemFont(ofSize: bounds.height * 0.58),
                .foregroundColor: ink,
            ]
            let text = NSAttributedString(string: symbol, attributes: attrs)
            let size = text.size()
            text.draw(at: NSPoint(x: (bounds.width - size.width) / 2,
                                  y: (bounds.height - size.height) / 2))
            return
        }

        // Same glyph as the webview's inline SVG: four corner brackets on a
        // 16x16 grid, scaled to whatever size this button is.
        let s = bounds.width / 16.0
        let icon = NSBezierPath()
        icon.lineWidth = 1.5 * s
        icon.lineCapStyle = .round
        icon.lineJoinStyle = .round
        for pts in [[(2.0, 6.0), (2.0, 2.0), (6.0, 2.0)],
                    [(14.0, 6.0), (14.0, 2.0), (10.0, 2.0)],
                    [(2.0, 10.0), (2.0, 14.0), (6.0, 14.0)],
                    [(14.0, 10.0), (14.0, 14.0), (10.0, 14.0)]] {
            icon.move(to: NSPoint(x: pts[0].0 * s, y: pts[0].1 * s))
            for q in pts.dropFirst() { icon.line(to: NSPoint(x: q.0 * s, y: q.1 * s)) }
        }
        ink.setStroke()
        icon.stroke()
    }
}

/// TerminalView subclass that adds the one key binding Cocoa terminals can't
/// express on their own: Enter and Shift+Enter both produce CR, so a TUI can't
/// tell them apart. Claude Code / Codex / readline treat ESC+CR as "newline
/// without submit" (the same convention Option+Enter uses in Terminal.app /
/// iTerm2). Mirrors the webview's attachCustomKeyEventHandler intercept.
final class CDTerminalView: TerminalView {
    weak var bridge: TerminalBridge?

    /// The HUD hangs at this view's top-right in its superview's coordinates, so
    /// every frame change has to move it: a pane re-placed in the grid, and — the
    /// case that showed this up — the detached window being resized, which
    /// nothing else would have re-run positionHud for.
    override func setFrameSize(_ newSize: NSSize) {
        super.setFrameSize(newSize)
        bridge?.positionHud()
    }


    /// AppKit moves first responder on a click before anything else runs, so
    /// this is the click signal. Reported, not acted on: the renderer owns
    /// what "active" means (the card tint, the grid slot), and a click on a
    /// native view otherwise never reaches it — the view swallows the event,
    /// so its idea of the active pane drifted from where you were typing.
    override func becomeFirstResponder() -> Bool {
        let ok = super.becomeFirstResponder()
        if ok { bridge?.reportFocus() }
        return ok
    }

    override func keyDown(with event: NSEvent) {
        let flags = event.modifierFlags
        let ch = event.charactersIgnoringModifiers?.lowercased()

        // This view lives in a window with no Edit menu, so the standard
        // Cmd+C/V/A responder actions never fire — handle them here.
        if flags.contains(.command), !flags.contains(.control), let ch {
            switch ch {
            case "c" where !flags.contains(.shift):
                bridge?.copySelection()
                return
            case "v" where flags.contains(.shift):
                bridge?.requestImagePaste()
                return
            case "v" where !flags.contains(.shift):
                bridge?.pasteClipboard()
                return
            case "a":
                bridge?.selectAllText()
                return
            case "f":
                bridge?.showFind()
                return
            // Cmd+'=' / Cmd+Shift+'=' (i.e. '+'), Cmd+'-', Cmd+'0' — the sizes
            // the renderer's own window handler uses. That handler never sees
            // these: this view holds first responder, and a key event does not
            // travel from an AppKit view back into the webview.
            case "=", "+":
                bridge?.requestZoom(1)
                return
            case "-", "_":
                bridge?.requestZoom(-1)
                return
            case "0":
                bridge?.requestZoom(0)
                return
            default:
                break
            }
        }

        // Cmd+Shift+Enter — expand this pane to fill the grid, and again to put
        // it back (the iTerm2 pane-maximise gesture). Same reason as the zoom
        // keys above: the renderer's window handler owns the shortcut but never
        // sees the event. Without this it fell through to `super`, which sent a
        // bare CR to the shell.
        if (event.keyCode == 36 || event.keyCode == 76),
           flags.contains(.command), flags.contains(.shift) {
            bridge?.requestPaneZoom()
            return
        }

        // 36 = Return, 76 = keypad Enter. Cocoa can't distinguish Enter from
        // Shift+Enter (both CR), so map Shift+Enter to ESC+CR = "newline
        // without submit" for Claude Code / Codex / readline.
        if (event.keyCode == 36 || event.keyCode == 76),
           flags.contains(.shift),
           !flags.contains(.control), !flags.contains(.command), !flags.contains(.option) {
            bridge?.emitInput("\u{1b}\r")
            return
        }
        super.keyDown(with: event)
    }

    // MARK: - file drag & drop (mirrors the webview's drop handler: paths are
    // shell-quoted and bracketed-pasted by Rust; only in the normal buffer)

    private func droppedFilePaths(_ info: NSDraggingInfo) -> [String] {
        let urls = info.draggingPasteboard.readObjects(
            forClasses: [NSURL.self],
            options: [.urlReadingFileURLsOnly: true]
        ) as? [URL] ?? []
        return urls.map { $0.path }
    }

    /// A sidebar AgentCard being dragged onto this pane. WebKit promotes an
    /// HTML5 drag to a real AppKit session, so the card's `text/plain` payload
    /// (`crew:<id>:<role>`) arrives here as a pasteboard string — which is the
    /// only way the drop can be seen at all: the pane's own `dragover`/`drop`
    /// listeners are in the webview, under this view, and never fire.
    private func droppedRolePayload(_ info: NSDraggingInfo) -> String? {
        guard let s = info.draggingPasteboard.string(forType: .string) else { return nil }
        return s.hasPrefix("crew:") ? s : nil
    }

    override func draggingEntered(_ sender: NSDraggingInfo) -> NSDragOperation {
        if droppedRolePayload(sender) != nil { return .move }
        if terminal.isDisplayBufferAlternate { return [] }
        return droppedFilePaths(sender).isEmpty ? [] : .copy
    }

    override func draggingUpdated(_ sender: NSDraggingInfo) -> NSDragOperation {
        draggingEntered(sender)
    }

    override func performDragOperation(_ sender: NSDraggingInfo) -> Bool {
        // Role first: a card drag carries no file URLs, so the two can't be
        // confused, and a role dropped on a pane must never reach the shell.
        if let payload = droppedRolePayload(sender) {
            bridge?.dropRole(payload)
            return true
        }
        let paths = droppedFilePaths(sender)
        guard !paths.isEmpty else { return false }
        bridge?.dropFiles(paths)
        return true
    }

    // MARK: - HUD proximity (the webview card fades to 12% while the pointer is
    // near it, so it doesn't fight the user reaching into that corner)

    private var cdTracking: NSTrackingArea?

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        // Add ours without disturbing whatever SwiftTerm already tracks.
        if let t = cdTracking { removeTrackingArea(t) }
        let t = NSTrackingArea(
            rect: .zero,
            options: [.mouseMoved, .mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect],
            owner: self,
            userInfo: nil
        )
        addTrackingArea(t)
        cdTracking = t
    }

    override func mouseMoved(with event: NSEvent) {
        super.mouseMoved(with: event)
        bridge?.pointerMoved(toWindowPoint: event.locationInWindow)
    }

    override func mouseExited(with event: NSEvent) {
        super.mouseExited(with: event)
        bridge?.pointerMoved(toWindowPoint: nil)
    }

    // MARK: - click-to-position-cursor (mirrors the webview's mouseup handler:
    // a plain click on the input row moves the caret with arrow keys when the
    // app isn't using the mouse). Runs after super so drag-select still wins.

    override func mouseUp(with event: NSEvent) {
        super.mouseUp(with: event)
        bridge?.clickToPosition(event: event)
    }
}

final class TerminalBridge: NSObject, TerminalViewDelegate, NSWindowDelegate {
    let view: CDTerminalView
    let inputCb: NTInputCb
    let resizeCb: NTResizeCb
    let pasteCb: NTPasteCb
    let dropCb: NTDropCb
    let linkCb: NTLinkCb
    let zoomCb: NTZoomCb
    let paneZoomCb: NTPaneZoomCb
    let metaCb: NTMetaCb
    let ctx: UnsafeMutableRawPointer?

    init(frame: NSRect, inputCb: NTInputCb, resizeCb: NTResizeCb,
         pasteCb: NTPasteCb, dropCb: NTDropCb, linkCb: NTLinkCb, zoomCb: NTZoomCb,
         paneZoomCb: @escaping NTPaneZoomCb, metaCb: @escaping NTMetaCb,
         ctx: UnsafeMutableRawPointer?) {
        self.view = CDTerminalView(frame: frame)
        self.inputCb = inputCb
        self.resizeCb = resizeCb
        self.pasteCb = pasteCb
        self.dropCb = dropCb
        self.linkCb = linkCb
        self.zoomCb = zoomCb
        self.paneZoomCb = paneZoomCb
        self.metaCb = metaCb
        self.ctx = ctx
        super.init()
        view.bridge = self
        view.terminalDelegate = self
        // .string as well as .fileURL: a sidebar role card dragged onto a pane
        // arrives as a pasteboard string (see droppedRolePayload).
        view.registerForDraggedTypes([.fileURL, .string])
        setFont(size: 12, families: [])
        // Match the webview theme exactly (#1e1e1e bg, #d4d4d4 fg/cursor,
        // #264f78 selection) so switching modes doesn't shift the palette.
        view.nativeBackgroundColor = NSColor(srgbRed: 30 / 255.0, green: 30 / 255.0, blue: 30 / 255.0, alpha: 1.0)
        view.nativeForegroundColor = NSColor(srgbRed: 212 / 255.0, green: 212 / 255.0, blue: 212 / 255.0, alpha: 1.0)
        view.caretColor = NSColor(srgbRed: 212 / 255.0, green: 212 / 255.0, blue: 212 / 255.0, alpha: 1.0)
        view.selectedTextBackgroundColor = NSColor(srgbRed: 38 / 255.0, green: 79 / 255.0, blue: 120 / 255.0, alpha: 1.0)
        // Let a program that asks for the mouse have it. This is permission,
        // not a handover: SwiftTerm forwards clicks and the wheel only while
        // the program has actually set a tracking mode (DECSET 1000/1002/1003,
        // with 1006 picking the coordinate encoding), and hands them back the
        // moment it resets them. With no tracking mode set, the wheel scrolls
        // our own scrollback as usual, and holding shift or option bypasses
        // reporting even when one is.
        //
        // This used to claim Claude Code sets those modes and that its
        // scrollback is an empty alternate screen. Neither was checked, and
        // both look wrong: scrolling a pane running Claude moves through real
        // scrollback, which an alternate screen does not have. What is true is
        // narrower — Claude repaints its transcript in place rather than
        // letting it scroll off, so the scrollback holds the shell lines from
        // before it started and nothing of the conversation. That is Claude's
        // own display, not something this setting reaches.
        //
        // On: the wheel belongs to the app (a TUI scrolls its own view with it).
        // Selection does not depend on this any more — the vendored patch makes
        // a drag bypass mouse reporting whatever this says, so a plain drag
        // selects while the wheel still reaches the app.
        view.allowMouseReporting = true
        // SwiftTerm hangs an NSScroller down the right edge of every terminal
        // view. It follows the *system* appearance rather than the terminal's
        // colours, so on a light-themed Mac it is a pale capsule laid over a
        // black pane — read here as a stray white strip beside each pane, and
        // as a gap between tiles in grid mode. The webview terminal turns its
        // own scrollbar off for the same reason (`showScrollbar: false`).
        //
        // Hiding it also gives the columns back: `reservedScrollerWidth` is
        // `scroller?.isHidden == true ? 0 : scrollerWidth`, so the ~15pt gutter
        // stops being subtracted from the usable width. setupScroller() runs in
        // TerminalView's own init, so the scroller already exists by now; it is
        // private, hence reaching it as a subview.
        view.subviews.compactMap { $0 as? NSScroller }.forEach { $0.isHidden = true }
    }

    /// Try each requested family in order (the first that resolves wins); fall
    /// back to the system monospaced face. Mirrors the webview's font stack, so
    /// Nerd Font powerline glyphs in Claude / statuslines render instead of tofu.
    func setFont(size: CGFloat, families: [String]) {
        let pt = size > 0 ? size : 12
        for name in families where !name.isEmpty {
            if let f = NSFont(name: name, size: pt) {
                view.font = f
                return
            }
        }
        view.font = NSFont.monospacedSystemFont(ofSize: pt, weight: .regular)
    }

    func copySelection() { view.copy(self) }
    func pasteClipboard() { view.paste(self) }
    func selectAllText() { view.selectAll(nil) }
    func requestImagePaste() { pasteCb(ctx) }

    /// Plain click while typing → move the caret there with arrow keys (the
    /// webview's click-to-position behaviour), including onto a different
    /// visual row of the same input line when it has soft-wrapped.
    ///
    /// Arrow keys are all a terminal can send: there is no "put the caret at
    /// row/col" that an application would honour. Left/Right are safe to
    /// synthesise because they mean the same thing in every line editor and
    /// cross a soft-wrap boundary exactly the way the eye expects. Up/Down are
    /// not — at a shell prompt they are history, so a click one row up would
    /// silently replace what the user is in the middle of typing. A click that
    /// is not on the cursor's own (possibly wrapped) line therefore does
    /// nothing, which is the honest outcome rather than a guessed one.
    ///
    /// Guarded so it never fights selection or an app using mouse reporting.
    func clickToPosition(event: NSEvent) {
        let flags = event.modifierFlags
        guard !flags.contains(.shift), !flags.contains(.option),
              !flags.contains(.control), !flags.contains(.command) else { return }
        guard view.selection.active == false else { return }
        guard !view.terminal.isDisplayBufferAlternate else { return }
        guard !(view.allowMouseReporting && view.terminal.mouseMode != .off) else { return }

        let hit = view.calculateMouseHit(with: event)
        let buf = view.terminal.buffer
        // calculateMouseHit reports a buffer-absolute row (it adds yDisp), so
        // the cursor has to be expressed the same way. The old `y - yDisp`
        // mixed a viewport row into an absolute comparison: it matched only
        // while scrolled to the bottom, and while scrolled back it could match
        // an unrelated scrollback row instead.
        let cursorRow = buf.yBase + buf.y
        let clickRow = hit.grid.row
        guard clickRow >= 0, clickRow < buf.lines.count else { return }

        // Same logical line? Every row between the two must be a soft-wrap
        // continuation; a row that isn't means a newline separates them.
        let lo = min(cursorRow, clickRow)
        let hi = max(cursorRow, clickRow)
        guard hi < buf.lines.count else { return }
        var row = lo + 1
        while row <= hi {
            guard buf.lines[row].isWrapped else { return }
            row += 1
        }

        let cols = view.terminal.cols
        guard cols > 0 else { return }
        let delta = (clickRow - cursorRow) * cols + (hit.grid.col - buf.x)
        // Wrapping across several rows legitimately exceeds the old flat 200,
        // so the cap scales with the width it is counting in. It exists to
        // stop a stray click flooding the pty, not to bound normal editing.
        guard delta != 0, abs(delta) <= max(200, cols * 5) else { return }
        let arrow = delta < 0 ? "\u{1b}[D" : "\u{1b}[C"
        emitInput(String(repeating: arrow, count: abs(delta)))
    }

    /// SwiftTerm's find bar is only reachable through the Edit/Find menu, which
    /// this window doesn't have — drive it with a synthetic menu item.
    func showFind() {
        let item = NSMenuItem()
        item.tag = NSTextFinder.Action.showFindInterface.rawValue
        view.performTextFinderAction(item)
    }

    /// Newline-joined absolute paths; Rust splits, shell-quotes and bracketed-
    /// pastes them into the PTY.
    func dropFiles(_ paths: [String]) {
        paths.joined(separator: "\n").withCString { c in dropCb(ctx, c) }
    }

    /// A sidebar role card dropped on this pane. Goes out over the same
    /// callback as a file drop — Rust tells them apart by the `crew:` prefix,
    /// which an absolute path can never have — and ends up at the renderer,
    /// which owns the grid's slot assignment.
    func dropRole(_ payload: String) {
        payload.withCString { c in dropCb(ctx, c) }
    }

    // MARK: - top-right pane HUD

    private var hud: NTHud?
    private var zoomBtn: NTZoomButton?
    /// The pane's 💭 preset quick-actions button (the webview's FAB, which the
    /// native pane covers). Always present: it is not tied to grid mode.
    private var presetBtn: NTZoomButton?
    /// What the 💭 menu lists, pushed by the renderer along with the HUD.
    private var presetItems: [(id: String, title: String, tip: String)] = []
    private var presetHeader = ""
    /// The main window's content view — where a detached pane goes back to.
    weak var home: NSView?
    /// Set while this pane lives in a window of its own.
    private var detachedWindow: NSWindow?

    func updateHud(_ json: [String: Any]) {
        if hud == nil {
            let h = NTHud()
            view.superview?.addSubview(h, positioned: .above, relativeTo: view)
            hud = h
        }
        hud?.apply(json)
        if hudParked { hud?.isHidden = true }
        if let list = json["presets"] as? [[String: Any]] {
            presetItems = list.compactMap { d in
                guard let id = d["id"] as? String, let title = d["title"] as? String else { return nil }
                return (id, title, (d["tip"] as? String) ?? "")
            }
            presetHeader = (json["presetHeader"] as? String) ?? ""
        }
        // The webview's preset FAB sits at the pane's bottom-right. A DOM button
        // cannot be reached there any more — the pane is an NSView above the
        // webview — so the button is native, and so is its menu.
        if presetBtn == nil {
            let b = NTZoomButton()
            // Same glyph and size as the webview FAB it replaces (40x40 💭).
            b.symbol = "💭"
            b.frame = NSRect(x: 0, y: 0, width: 40, height: 40)
            b.onClick = { [weak self] in self?.showPresetMenu() }
            view.superview?.addSubview(b, positioned: .above, relativeTo: view)
            presetBtn = b
        }
        presetBtn?.isHidden = hudParked
        // The renderer mirrors the webview button's own visibility (grid mode
        // only) rather than re-deciding it here, so the two can't disagree.
        if (json["zoom"] as? Bool) ?? false {
            if zoomBtn == nil {
                let b = NTZoomButton()
                b.onClick = { [weak self] in
                    guard let self else { return }
                    self.paneZoomCb(self.ctx)
                }
                view.superview?.addSubview(b, positioned: .above, relativeTo: view)
                zoomBtn = b
            }
            zoomBtn?.isOn = (json["zoomOn"] as? Bool) ?? false
            zoomBtn?.isHidden = hudParked
        } else {
            zoomBtn?.removeFromSuperview()
            zoomBtn = nil
        }
        positionHud()
    }

    /// An NSMenu draws above every view, so the panes stay up. The DOM menu this
    /// replaces could only be seen by parking all of them first, and the swap to
    /// the webview's terminals and back flashed the whole window on every click.
    private func showPresetMenu() {
        guard let btn = presetBtn, !presetItems.isEmpty else {
            emitMeta(ntMetaKindPresets, "toggle")
            return
        }
        let menu = NSMenu()
        menu.autoenablesItems = false
        if !presetHeader.isEmpty {
            let header = NSMenuItem(title: presetHeader, action: nil, keyEquivalent: "")
            header.isEnabled = false
            menu.addItem(header)
            menu.addItem(.separator())
        }
        for p in presetItems {
            let item = NSMenuItem(title: p.title, action: #selector(pickPreset(_:)), keyEquivalent: "")
            item.target = self
            item.representedObject = p.id
            item.toolTip = p.tip
            menu.addItem(item)
        }
        // Anchored at the button's top-left; AppKit flips it to fit the screen.
        let corner = NSPoint(x: 0, y: btn.isFlipped ? 0 : btn.bounds.height)
        menu.popUp(positioning: nil, at: corner, in: btn)
    }

    @objc private func pickPreset(_ sender: NSMenuItem) {
        guard let id = sender.representedObject as? String else { return }
        emitMeta(ntMetaKindPresets, "pick:" + id)
    }

    /// Fade the HUD out when the pointer is near its corner (webview parity).
    func pointerMoved(toWindowPoint point: NSPoint?) {
        guard let hud, let superview = view.superview else { return }
        guard let point else {
            hud.alphaValue = 1
            return
        }
        let local = superview.convert(point, from: nil)
        hud.alphaValue = hud.frame.insetBy(dx: -12, dy: -12).contains(local) ? 0.12 : 1.0
    }

    private var hudParked = false

    func setHudHidden(_ hidden: Bool) {
        hudParked = hidden
        hud?.isHidden = hidden || (hud?.frame.height ?? 0) == 0
        zoomBtn?.isHidden = hidden
        presetBtn?.isHidden = hidden
    }

    func removeHud() {
        hud?.removeFromSuperview()
        hud = nil
        zoomBtn?.removeFromSuperview()
        zoomBtn = nil
        presetBtn?.removeFromSuperview()
        presetBtn = nil
    }

    // MARK: - detached window (one pane, its own window)

    /// True while this pane lives in a window of its own.
    var isDetached: Bool { detachedWindow != nil }

    /// Pop this pane into a window of its own, or put it back.
    ///
    /// Focus stays shared: the renderer still owns which pane is active, so
    /// each window types into whatever you click. Deliberately a plain NSWindow
    /// created here rather than a second Tauri window — the pane is an NSView
    /// and the PTY is fed from Rust, so nothing else has to know about it.
    func toggleDetach() {
        if let win = detachedWindow {
            win.close()   // windowWillClose puts the view back
            return
        }
        guard let home else { return }
        let size = NSSize(width: 760, height: 520)
        let win = NSWindow(contentRect: NSRect(origin: .zero, size: size),
                           styleMask: [.titled, .closable, .resizable, .miniaturizable],
                           backing: .buffered, defer: false)
        // Without this AppKit releases the window on close and the stale
        // reference would outlive the view we just moved back home.
        win.isReleasedWhenClosed = false
        win.delegate = self
        win.title = "Koolo Deck — detached pane"
        let container = NSView(frame: NSRect(origin: .zero, size: size))
        container.autoresizesSubviews = true
        win.contentView = container
        movePane(into: container, size: size)
        // Detaching a parked pane (a panel was open) would otherwise move a
        // hidden view into the new window and show an empty rectangle.
        view.isHidden = false
        setHudHidden(false)
        win.setFrameOrigin(NSPoint(x: home.window?.frame.minX ?? 80, y: 80))
        win.makeKeyAndOrderFront(nil)
        detachedWindow = win
    }

    /// Reparent the terminal view with the HUD/zoom button that belong beside
    /// it — they are siblings of the view, not children, so they need moving too.
    private func movePane(into container: NSView, size: NSSize) {
        view.removeFromSuperview()
        view.frame = NSRect(origin: .zero, size: size)
        view.autoresizingMask = [.width, .height]
        container.addSubview(view)
        if let hud {
            hud.removeFromSuperview()
            container.addSubview(hud, positioned: .above, relativeTo: view)
        }
        if let zb = zoomBtn {
            zb.removeFromSuperview()
            container.addSubview(zb, positioned: .above, relativeTo: view)
        }
        positionHud()
        container.window?.makeFirstResponder(view)
    }

    func windowWillClose(_ notification: Notification) {
        guard let home, let win = detachedWindow, notification.object as? NSWindow === win else { return }
        detachedWindow = nil
        movePane(into: home, size: home.bounds.size)
        // A zero frame until the renderer sends the pane's real rect: it takes
        // over again as soon as it hears this, and a wrong-sized flash would be
        // worse than a tiny one. Zero columns never reaches the PTY.
        view.frame = NSRect(x: 0, y: 0, width: 0, height: 0)
        view.autoresizingMask = []
        emitMeta(ntMetaKindReattached, "")
    }

    /// Anchor the HUD to the terminal's top-right (AppKit origin is bottom-left),
    /// and the zoom button just under it — the same stack the webview builds with
    /// `.term-zoom-btn { top: calc(10px + var(--pane-card-h)) }`.
    func positionHud() {
        guard let hud, view.superview != nil else { return }
        // Zero-sized during a teardown or the reattach handoff: a frame worked
        // out from it would park the card somewhere off the top-left corner.
        let f = view.frame
        guard f.width >= 2, f.height >= 2 else { return }
        let w = hud.frame.width
        let h = hud.frame.height
        hud.frame = NSRect(x: f.maxX - 8 - w, y: f.maxY - 6 - h, width: w, height: h)
        if let zb = zoomBtn {
            zb.frame = NSRect(
                x: f.maxX - 8 - zb.frame.width,
                y: hud.frame.minY - 4 - zb.frame.height,
                width: zb.frame.width,
                height: zb.frame.height
            )
        }
        // Bottom-right, where the webview's preset FAB used to be.
        if let pb = presetBtn {
            pb.frame = NSRect(
                x: f.maxX - 12 - pb.frame.width,
                y: f.minY + 12,
                width: pb.frame.width,
                height: pb.frame.height
            )
        }
    }

    // MARK: TerminalViewDelegate

    /// This view was clicked and now holds the keyboard. The renderer needs to
    /// hear about it, or its idea of which pane is active drifts from the one
    /// you are actually typing into.
    func reportFocus() {
        emitMeta(ntMetaKindFocus, "")
    }

    /// Report a font-zoom keystroke to the app. Rust forwards it to the
    /// renderer, which owns the size (it persists it and re-applies it to every
    /// pane), so the view is resized by the normal font-size path.
    func requestZoom(_ delta: Int32) {
        zoomCb(ctx, delta)
    }

    /// Ask the renderer to expand this pane to the whole grid, or restore it.
    /// Which pane is expanded is renderer state (it hides the other tiles), so
    /// the button and Cmd+Shift+Enter both just report the request.
    func requestPaneZoom() {
        paneZoomCb(ctx)
    }

    /// Send raw bytes to the bound PTY (used by the Shift+Enter intercept).
    func emitInput(_ text: String) {
        var bytes = Array(text.utf8)
        bytes.withUnsafeBufferPointer { bp in
            inputCb(ctx, bp.baseAddress, bp.count)
        }
    }

    func send(source: TerminalView, data: ArraySlice<UInt8>) {
        var bytes = Array(data)
        bytes.withUnsafeBufferPointer { bp in
            inputCb(ctx, bp.baseAddress, bp.count)
        }
    }

    func sizeChanged(source: TerminalView, newCols: Int, newRows: Int) {
        resizeCb(ctx, Int32(newCols), Int32(newRows))
    }

    /// OSC 0/2. Claude Code rewrites the title as it works, so this is what the
    /// pane card shows as the task line. Nothing is painted for it — without
    /// this tap the sequence is parsed and dropped, which is why the hidden
    /// webview terminal had to stay alive to report the same thing.
    func setTerminalTitle(source: TerminalView, title: String) {
        emitMeta(ntMetaKindTitle, title)
    }

    /// OSC 7. The only way to know where the shell actually is — the PTY's
    /// spawn directory goes stale the moment the user types `cd`.
    ///
    /// SwiftTerm hands over the raw URI (`file://<host>/path`), so the scheme,
    /// host and percent-encoding come off here: what crosses the FFI is the
    /// plain absolute path, the same shape the webview terminal's own OSC 7
    /// handler produces.
    func hostCurrentDirectoryUpdate(source: TerminalView, directory: String?) {
        guard var path = directory else { return }
        if path.hasPrefix("file://") {
            let rest = path.dropFirst("file://".count)
            guard let slash = rest.firstIndex(of: "/") else { return }
            path = String(rest[slash...])
        }
        let decoded = path.removingPercentEncoding ?? path
        guard decoded.hasPrefix("/") else { return }
        emitMeta(ntMetaKindCwd, decoded)
    }

    /// Hand one metadata tap to Rust. Kind codes are documented on NTMetaCb.
    private func emitMeta(_ kind: Int32, _ value: String) {
        value.withCString { c in metaCb(ctx, kind, c) }
    }
    func scrolled(source: TerminalView, position: Double) {}
    func bell(source: TerminalView) {}
    func iTermContent(source: TerminalView, content: ArraySlice<UInt8>) {}
    func rangeChanged(source: TerminalView, startY: Int, endY: Int) {}

    func requestOpenLink(source: TerminalView, link: String, params: [String: String]) {
        // Route through the app's open_external (same as the webview) instead of
        // NSWorkspace so link handling stays in one place.
        link.withCString { c in linkCb(ctx, c) }
    }

    func clipboardCopy(source: TerminalView, content: Data) {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setData(content, forType: .string)
    }

    func clipboardRead(source: TerminalView) -> Data? {
        NSPasteboard.general.data(forType: .string)
    }
}

@_cdecl("nt_create")
public func nt_create(_ x: Double, _ y: Double, _ w: Double, _ h: Double,
                      _ windowPtr: UnsafeMutableRawPointer?,
                      _ inputCb: NTInputCb, _ resizeCb: NTResizeCb,
                      _ pasteCb: NTPasteCb, _ dropCb: NTDropCb, _ linkCb: NTLinkCb,
                      _ zoomCb: NTZoomCb, _ paneZoomCb: NTPaneZoomCb,
                      _ metaCb: NTMetaCb,
                      _ ctx: UnsafeMutableRawPointer?) -> UnsafeMutableRawPointer? {
    guard let windowPtr else { return nil }
    return onMain {
        let window = Unmanaged<NSWindow>.fromOpaque(windowPtr).takeUnretainedValue()
        guard let content = window.contentView else { return nil }
        let frame = NSRect(x: x, y: y, width: w, height: h)
        let bridge = TerminalBridge(frame: frame, inputCb: inputCb, resizeCb: resizeCb,
                                    pasteCb: pasteCb, dropCb: dropCb, linkCb: linkCb,
                                    zoomCb: zoomCb, paneZoomCb: paneZoomCb,
                                    metaCb: metaCb, ctx: ctx)
        bridge.view.frame = frame
        bridge.view.autoresizingMask = []
        content.addSubview(bridge.view)
        bridge.home = content
        let handle = Unmanaged.passUnretained(bridge).toOpaque()
        bridges[handle] = bridge
        return handle
    }
}

/// Set the font size / family (comma-separated, first resolvable wins).
/// Pop the pane into its own window, or put it back.
@_cdecl("nt_toggle_detach")
public func nt_toggle_detach(_ handle: UnsafeMutableRawPointer?) {
    guard let handle else { return }
    onMainAsync { bridges[handle]?.toggleDetach() }
}

@_cdecl("nt_set_font")
public func nt_set_font(_ handle: UnsafeMutableRawPointer?, _ size: Double, _ family: UnsafePointer<CChar>?) {
    guard let handle else { return }
    let families: [String] = {
        guard let family else { return [] }
        return String(cString: family)
            .split(separator: ",")
            .map { $0.trimmingCharacters(in: .whitespaces) }
    }()
    onMainAsync {
        bridges[handle]?.setFont(size: CGFloat(size), families: families)
    }
}

@_cdecl("nt_feed")
public func nt_feed(_ handle: UnsafeMutableRawPointer?, _ bytes: UnsafePointer<UInt8>?, _ len: Int) {
    guard let handle, let bytes, len > 0 else { return }
    // Copy synchronously — the caller's buffer is only valid for this call.
    // (One allocation: Array(UnsafeBufferPointer) then a zero-copy slice.)
    let slice = Array(UnsafeBufferPointer(start: bytes, count: len))[...]
    // Async (not sync): nt_feed is called from the PTY pump on a tokio worker
    // thread — blocking it on the main thread would stall other sessions.
    // The main queue is serial, so feed order is preserved.
    DispatchQueue.main.async {
        bridges[handle]?.view.feed(byteArray: slice)
    }
}

@_cdecl("nt_set_frame")
public func nt_set_frame(_ handle: UnsafeMutableRawPointer?, _ x: Double, _ y: Double, _ w: Double, _ h: Double) {
    guard let handle else { return }
    onMainAsync {
        guard let b = bridges[handle] else { return }
        // A detached pane's size belongs to the window it is in. The renderer
        // stops sending rects for it, but one queued just before the click (or
        // by the delayed re-assert after a show) can still land here and would
        // drop the view back to its main-window rect.
        guard !b.isDetached else { return }
        b.view.frame = NSRect(x: x, y: y, width: w, height: h)
        b.positionHud()
    }
}

@_cdecl("nt_set_hidden")
public func nt_set_hidden(_ handle: UnsafeMutableRawPointer?, _ hidden: Bool) {
    guard let handle else { return }
    onMainAsync {
        guard let b = bridges[handle] else { return }
        b.view.isHidden = hidden
        b.setHudHidden(hidden)
        // Hand keyboard focus back to the webview so a modal / panel that the
        // native view was covering can actually be driven.
        if hidden { b.view.window?.makeFirstResponder(nil) }
    }
}

/// Push the mirrored pane-card as JSON (text + per-span colours + accent).
@_cdecl("nt_set_hud")
public func nt_set_hud(_ handle: UnsafeMutableRawPointer?, _ json: UnsafePointer<CChar>?) {
    guard let handle, let json,
          let data = String(cString: json).data(using: .utf8),
          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return }
    onMainAsync { bridges[handle]?.updateHud(obj) }
}

@_cdecl("nt_focus")
public func nt_focus(_ handle: UnsafeMutableRawPointer?) {
    guard let handle else { return }
    onMainAsync {
        guard let b = bridges[handle], let w = b.view.window else { return }
        w.makeFirstResponder(b.view)
    }
}

@_cdecl("nt_set_font_size")
public func nt_set_font_size(_ handle: UnsafeMutableRawPointer?, _ size: Double) {
    guard let handle else { return }
    onMain {
        guard let b = bridges[handle] else { return }
        b.view.font = NSFont.monospacedSystemFont(ofSize: CGFloat(size), weight: .regular)
    }
}

/// Force SwiftTerm to re-derive cols/rows and repaint. Setting an identical
/// frame is a no-op (setFrameSize isn't called), so rebinding a session to an
/// already-sized view would otherwise leave the old geometry in place until an
/// actual resize — nudge the frame by a pixel and back to force it.
@_cdecl("nt_refresh")
public func nt_refresh(_ handle: UnsafeMutableRawPointer?) {
    guard let handle else { return }
    onMainAsync {
        guard let b = bridges[handle] else { return }
        // -needsDisplay alone changes nothing here and a 1px frame nudge does
        // not alter cols/rows either. Mark the whole screen dirty and let
        // SwiftTerm's own render loop repaint — the programmatic equivalent of
        // the "resize and it snaps back" workaround.
        //
        // (This used to say the renderer is Metal-backed. It is not:
        // `useMetalRenderer` defaults to false and nothing turns it on, so the
        // view draws through CoreGraphics `draw(_:)`. The nudge is still
        // needed, but not for that reason.)
        b.view.terminal.updateFullScreen()
        b.view.queuePendingDisplay()
        b.view.needsDisplay = true
    }
}

/// JPEG of exactly this pane, base64, or nil. Caller frees with nt_free_string.
///
/// `cacheDisplay` re-renders the view through CoreGraphics into an offscreen
/// bitmap, so it captures the pane wherever it sits and whatever is stacked
/// over the window — no focus change, no compositor round trip, and nothing of
/// the neighbouring panes. (It works because SwiftTerm draws through `draw(_:)`
/// here: `useMetalRenderer` defaults to false and nothing turns it on. Were
/// Metal enabled, this would come back blank and the window-capture path would
/// have to stay.)
@_cdecl("nt_capture")
public func nt_capture(_ handle: UnsafeMutableRawPointer?) -> UnsafeMutablePointer<CChar>? {
    guard let handle else { return nil }
    return onMain {
        guard let b = bridges[handle] else { return nil }
        let view = b.view
        let bounds = view.bounds
        guard bounds.width >= 1, bounds.height >= 1 else { return nil }
        // AppKit skips drawing a hidden view, so cacheDisplay on one returns
        // the empty bitmap it was handed — which encodes to a perfectly valid
        // all-black JPEG. Nothing downstream can tell that from a picture, so
        // a parked pane (a panel is open, or this role is simply not the one
        // on screen) came back as a blank image instead of falling through to
        // the path that brings the role forward.
        //
        // Unhide for the draw and put it back. Both happen inside one
        // main-thread block, so no display cycle runs in between and the user
        // sees nothing flash.
        let wasHidden = view.isHidden
        if wasHidden { view.isHidden = false }
        defer { if wasHidden { view.isHidden = true } }
        guard let rep = view.bitmapImageRepForCachingDisplay(in: bounds) else { return nil }
        view.cacheDisplay(in: bounds, to: rep)
        // Flatten onto black before encoding. The pane is drawn with the user's
        // terminal opacity, so the cached rep carries an alpha channel — and
        // JPEG has none, which left those pixels encoded against whatever
        // ground the encoder assumed. Compositing here makes the result
        // deterministic, and black is what a terminal should read as anyway.
        //
        // 32 bits with alpha, not 24 without. CoreGraphics has no packed
        // 24-bit RGB backing store, so NSGraphicsContext(bitmapImageRep:)
        // returns nil for a 3-sample rep — which is how every capture came
        // back empty and every screenshot fell through to the whole window.
        // The alpha channel costs nothing here: the fill below is opaque and
        // JPEG drops it anyway.
        //
        // And if any of this fails, encode the cached rep as it stands rather
        // than giving up: a pane drawn against the wrong ground is still the
        // pane that was asked for, where nil means a picture of the desktop.
        let flattened: NSBitmapImageRep? = {
            guard let flat = NSBitmapImageRep(
                bitmapDataPlanes: nil,
                pixelsWide: rep.pixelsWide,
                pixelsHigh: rep.pixelsHigh,
                bitsPerSample: 8,
                samplesPerPixel: 4,
                hasAlpha: true,
                isPlanar: false,
                colorSpaceName: .deviceRGB,
                bytesPerRow: 0,
                bitsPerPixel: 0
            ) else { return nil }
            flat.size = rep.size
            guard let ctx = NSGraphicsContext(bitmapImageRep: flat) else { return nil }
            NSGraphicsContext.saveGraphicsState()
            NSGraphicsContext.current = ctx
            let full = NSRect(origin: .zero, size: rep.size)
            NSColor.black.setFill()
            full.fill()
            rep.draw(in: full)
            NSGraphicsContext.restoreGraphicsState()
            return flat
        }()
        // 0.85 rather than 0.7: nothing re-encodes this on the way out any
        // more, so this is the only quantisation the pane's text ever gets.
        guard let data = (flattened ?? rep).representation(
            using: .jpeg,
            properties: [.compressionFactor: 0.85]
        ) else { return nil }
        return strdup(data.base64EncodedString())
    }
}

/// Diagnostic companion to `nt_capture`: what the view looked like when a
/// capture declined. Packed into one scalar so the FFI stays a plain integer —
/// width in bits 48..63, height in 32..47, flags in 0..7 (bit 0 = isHidden,
/// bit 1 = attached to a window). -1 when the handle is unknown.
@_cdecl("nt_view_state")
public func nt_view_state(_ handle: UnsafeMutableRawPointer?) -> Int64 {
    guard let handle else { return -1 }
    return onMain {
        guard let b = bridges[handle] else { return -1 }
        let view = b.view
        let w = Int64(max(0, min(65535, Int(view.bounds.width))))
        let h = Int64(max(0, min(65535, Int(view.bounds.height))))
        var flags: Int64 = 0
        if view.isHidden { flags |= 1 }
        if view.window != nil { flags |= 2 }
        return (w << 48) | (h << 32) | flags
    }
}

/// Bring this process to the front.
///
/// macOS throttles timers in a backgrounded WebKit process hard, and the pane
/// a screenshot needs is created by the renderer's own sync loop — so a request
/// that arrives while the app is behind something else can wait seconds for a
/// view that would appear immediately if it were frontmost.
///
/// This is what `open -a "Crew Deck"` was reaching for before it was removed.
/// That version asked Launch Services for whatever app carries the name, which
/// on a dev build is a different binary entirely; activating ourselves is the
/// same intent without the guess, and behaves identically in both builds.
@_cdecl("nt_activate_app")
public func nt_activate_app() {
    onMainAsync {
        NSApplication.shared.activate(ignoringOtherApps: true)
    }
}

/// Free a string handed out by nt_capture. Swift allocated it with strdup, so
/// Rust must not drop it as a CString of its own.
@_cdecl("nt_free_string")
public func nt_free_string(_ ptr: UnsafeMutablePointer<CChar>?) {
    guard let ptr else { return }
    free(ptr)
}

/// Match the pane's rounded left edge (#workspace-content has
/// border-radius: 32px 0 0 32px). The native view is a plain rect over the
/// window, so without this its square corners spill outside the webview's
/// rounded clip.
///
/// `mask` says which corners the container's curve actually reaches: bit 0 =
/// top-left, bit 1 = bottom-left. It has to be per-pane, because in grid mode
/// only the tiles sitting in the container's own corners are clipped by it —
/// rounding every view put a curve on all four tiles instead of on the frame
/// around them.
@_cdecl("nt_set_corner")
public func nt_set_corner(_ handle: UnsafeMutableRawPointer?, _ radius: Double, _ mask: Int32) {
    guard let handle else { return }
    onMainAsync {
        guard let b = bridges[handle] else { return }
        b.view.wantsLayer = true
        // AppKit origin is bottom-left, so MaxY is the *top* corner.
        var corners: CACornerMask = []
        if mask & 1 != 0 { corners.insert(.layerMinXMaxYCorner) }
        if mask & 2 != 0 { corners.insert(.layerMinXMinYCorner) }
        let on = radius > 0 && !corners.isEmpty
        b.view.layer?.cornerRadius = on ? CGFloat(radius) : 0
        // Always clip, corner or not. SwiftTerm overdraws past the view's
        // bounds, and an NSView sits above the webview — so a pane with
        // masksToBounds off paints its overflow straight over the top bar.
        // Only the radius is conditional; the clip never is.
        b.view.layer?.masksToBounds = true
        b.view.layer?.maskedCorners = corners
    }
}

/// Terminal background opacity (0...1). Mirrors the webview's terminal
/// background handling; the hosting window must already be non-opaque for the
/// translucency to composite (decided at app launch from the same setting).
@_cdecl("nt_set_opacity")
public func nt_set_opacity(_ handle: UnsafeMutableRawPointer?, _ alpha: Double) {
    guard let handle else { return }
    onMainAsync {
        bridges[handle]?.view.backgroundOpacity = CGFloat(alpha)
    }
}

@_cdecl("nt_destroy")
public func nt_destroy(_ handle: UnsafeMutableRawPointer?) {
    guard let handle else { return }
    onMainAsync {
        guard let b = bridges.removeValue(forKey: handle) else { return }
        b.removeHud()
        b.view.removeFromSuperview()
    }
}

// MARK: - HTML → JPEG (card images)

/// Taller pages are cut here: cards can be tall, and a page
/// past this is not one anyone reads on a phone anyway.
private let htmlSnapshotMaxHeight: CGFloat = 6000
/// Output pixels per CSS px. Fixed, not the screen's backing scale, so the
/// image is the same whichever display the Mac happens to be on.
private let htmlSnapshotScale: CGFloat = 3

private var htmlSnapshots = Set<HtmlSnapshot>()

/// One page loaded into a WKWebView that is never shown, sized to the page's
/// full height, and photographed. Unlike `cacheDisplay` (which a web view
/// answers with a blank bitmap: it draws out of process), `takeSnapshot` asks
/// WebKit itself to paint, so the window never has to be on screen.
private final class HtmlSnapshot: NSObject, WKNavigationDelegate {
    private let width: CGFloat
    private let window: NSWindow
    private let web: WKWebView
    private var done: ((Data?) -> Void)?

    init(html: String, width: CGFloat, done: @escaping (Data?) -> Void) {
        self.width = width
        self.done = done
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        web = WKWebView(frame: NSRect(x: 0, y: 0, width: width, height: 800), configuration: config)
        window = NSWindow(
            contentRect: NSRect(x: -20000, y: -20000, width: width, height: 800),
            styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        super.init()
        window.contentView = web
        web.navigationDelegate = self
        web.loadHTMLString(html, baseURL: nil)
        DispatchQueue.main.asyncAfter(deadline: .now() + 15) { [weak self] in self?.finish(nil) }
    }

    /// The page itself and nothing it links to: a card is an agent's draft,
    /// and a click or a script must not take this view anywhere else.
    func webView(_ w: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        decisionHandler(action.request.url?.absoluteString == "about:blank" ? .allow : .cancel)
    }

    func webView(_ w: WKWebView, didFail n: WKNavigation!, withError e: Error) { finish(nil) }
    func webView(_ w: WKWebView, didFailProvisionalNavigation n: WKNavigation!, withError e: Error) { finish(nil) }

    func webView(_ w: WKWebView, didFinish n: WKNavigation!) {
        w.evaluateJavaScript("Math.ceil(document.documentElement.scrollHeight)") { [weak self] value, _ in
            guard let self else { return }
            let content = CGFloat((value as? NSNumber)?.doubleValue ?? 0)
            let height = min(max(content, 1), htmlSnapshotMaxHeight)
            self.window.setContentSize(NSSize(width: self.width, height: height))
            // The page's layout script reacts to the resize; let it settle.
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { self.shoot(height: height) }
        }
    }

    private func shoot(height: CGFloat) {
        let cfg = WKSnapshotConfiguration()
        cfg.rect = NSRect(x: 0, y: 0, width: width, height: height)
        // Points, multiplied again by the backing scale: oversample, then draw
        // down to the fixed scale below.
        cfg.snapshotWidth = NSNumber(value: Double(width * htmlSnapshotScale))
        cfg.afterScreenUpdates = true
        web.takeSnapshot(with: cfg) { [weak self] image, _ in
            guard let self else { return }
            self.finish(image.flatMap { self.jpeg($0, height: height) })
        }
    }

    private func jpeg(_ image: NSImage, height: CGFloat) -> Data? {
        guard let rep = NSBitmapImageRep(
            bitmapDataPlanes: nil,
            pixelsWide: Int(width * htmlSnapshotScale),
            pixelsHigh: Int(height * htmlSnapshotScale),
            bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
            colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0
        ), let ctx = NSGraphicsContext(bitmapImageRep: rep) else { return nil }
        let full = NSRect(x: 0, y: 0, width: rep.pixelsWide, height: rep.pixelsHigh)
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current = ctx
        ctx.imageInterpolation = .high
        NSColor.white.setFill()
        full.fill()
        image.draw(in: full)
        NSGraphicsContext.restoreGraphicsState()
        return rep.representation(using: .jpeg, properties: [.compressionFactor: 0.8])
    }

    private func finish(_ data: Data?) {
        guard let done else { return }
        self.done = nil
        done(data)
        web.navigationDelegate = nil
        window.close()
        htmlSnapshots.remove(self)
    }
}

/// JPEG of `html` laid out `width` CSS px wide at its full height (capped),
/// base64, or nil. Caller frees with nt_free_string. Blocks the calling thread
/// until WebKit has painted, so never call it from the main thread — it would
/// wait on itself.
@_cdecl("nt_render_html_jpeg")
public func nt_render_html_jpeg(_ html: UnsafePointer<CChar>?, _ width: Double) -> UnsafeMutablePointer<CChar>? {
    guard let html, width >= 1, !Thread.isMainThread else { return nil }
    let source = String(cString: html)
    final class Box { var b64: String? }
    let box = Box()
    let ready = DispatchSemaphore(value: 0)
    DispatchQueue.main.async {
        htmlSnapshots.insert(HtmlSnapshot(html: source, width: CGFloat(width)) { data in
            box.b64 = data?.base64EncodedString()
            ready.signal()
        })
    }
    // HtmlSnapshot gives up at 15s on its own; this only guards against the
    // main queue never getting to it.
    guard ready.wait(timeout: .now() + 20) == .success, let b64 = box.b64 else { return nil }
    return strdup(b64)
}
