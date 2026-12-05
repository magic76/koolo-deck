import AppKit
import SwiftUI

@MainActor
public final class DesktopPetController {
    private var petWindow: NSPanel?
    private var chatWindow: NSPanel?
    private let viewModel: NotchViewModel
    private var chatViewModel = ChatViewModel()
    private var dragStart: NSPoint?
    private var windowStart: NSPoint?
    private var chatOpen = false

    private let petSize = NSSize(width: 96, height: 192)
    private let chatSize = NSSize(width: 320, height: 400)

    public init(viewModel: NotchViewModel) {
        self.viewModel = viewModel
        createPetWindow()
        let ws = PtyServerClient(url: URL(string: "ws://127.0.0.1:18316")!)
        // Sync roles from crew_state broadcasts (observer_init path) so the
        // chat role picker reflects live terminals instead of the hardcoded
        // ["crew"] fallback. Without this, PtyServerClient is constructed but
        // never connects — observer_init never ships, roles never arrive.
        ws.onStateUpdate = { [weak self] state in
            let r = state.roles.map(\.name).filter { !$0.isEmpty }
            if !r.isEmpty { self?.chatViewModel.roles = r }
        }
        chatViewModel.wsClient = ws
        ws.connect()
        chatViewModel.connect()
    }

    private func createPetWindow() {
        guard let screen = NSScreen.main else { return }
        let x = screen.frame.maxX - petSize.width - 120
        let y = screen.frame.minY + 40

        let frame = NSRect(origin: NSPoint(x: x, y: y), size: petSize)
        let panel = NSPanel(
            contentRect: frame,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        panel.level = .floating
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary]
        panel.isFloatingPanel = true
        panel.backgroundColor = .clear
        panel.isOpaque = false
        panel.hasShadow = true
        panel.isMovable = false
        panel.hidesOnDeactivate = false

        let hostingView = NSHostingView(rootView: DesktopPetView(
            viewModel: viewModel,
            onTap: { [weak self] in self?.toggleChat() },
            onDrag: { [weak self] delta in self?.movePet(delta) }
        ))
        hostingView.frame = NSRect(origin: .zero, size: petSize)
        panel.contentView = hostingView

        panel.orderFrontRegardless()
        petWindow = panel
    }

    private func toggleChat() {
        if chatOpen { closeChat() }
        else { openChat() }
    }

    private func openChat() {
        guard let petFrame = petWindow?.frame else { return }
        chatOpen = true

        let x = petFrame.origin.x - chatSize.width - 10
        let y = petFrame.origin.y
        let frame = NSRect(origin: NSPoint(x: x, y: y), size: chatSize)

        let panel = NSPanel(
            contentRect: frame,
            styleMask: [.titled, .closable, .resizable, .utilityWindow],
            backing: .buffered,
            defer: false
        )
        panel.title = "Crew Deck"
        panel.level = .floating
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        panel.isFloatingPanel = true
        panel.titlebarAppearsTransparent = false
        panel.titleVisibility = .visible
        panel.backgroundColor = NSColor(white: 0.1, alpha: 0.95)
        panel.isOpaque = false
        panel.hasShadow = true
        panel.isMovable = false
        panel.hidesOnDeactivate = false

        let hostingView = NSHostingView(rootView: ChatPanelView(
            viewModel: chatViewModel,
            onClose: { [weak self] in self?.closeChat() }
        ))
        hostingView.frame = NSRect(origin: .zero, size: chatSize)
        panel.contentView = hostingView

        panel.alphaValue = 0
        panel.orderFrontRegardless()
        panel.makeKey()
        NSAnimationContext.runAnimationGroup { ctx in
            ctx.duration = 0.2
            panel.animator().alphaValue = 1
        }
        chatWindow = panel
    }

    private func closeChat() {
        chatOpen = false
        guard let panel = chatWindow else { return }
        NSAnimationContext.runAnimationGroup({ ctx in
            ctx.duration = 0.15
            panel.animator().alphaValue = 0
        }, completionHandler: { [weak self] in
            self?.chatWindow?.orderOut(nil)
            self?.chatWindow = nil
        })
    }

    private func movePet(_ delta: NSSize) {
        guard let panel = petWindow else { return }
        var frame = panel.frame
        frame.origin.x += delta.width
        frame.origin.y -= delta.height
        panel.setFrame(frame, display: true)
        // Move chat window too if open
        if let chatPanel = chatWindow {
            var chatFrame = chatPanel.frame
            chatFrame.origin.x += delta.width
            chatFrame.origin.y -= delta.height
            chatPanel.setFrame(chatFrame, display: true)
        }
    }

    public func show() { petWindow?.orderFrontRegardless() }
    public func hide() { petWindow?.orderOut(nil); closeChat() }
}
