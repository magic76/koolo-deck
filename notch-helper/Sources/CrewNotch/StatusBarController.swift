import AppKit
import SwiftUI

@MainActor
public final class StatusBarController {
    private var statusItem: NSStatusItem
    private let viewModel = NotchViewModel()

    public func getViewModel() -> NotchViewModel { viewModel }

    private var trackingArea: NSTrackingArea?
    private var hoverMonitor: Any?
    private var isShowing = false

    private var centerPill: NSPanel?
    private var collapsedPillFrame: NSRect = .zero

    public init(notchEnabled: Bool = true) {
        statusItem = NSStatusBar.system.statusItem(withLength: 0)
        if notchEnabled {
            setupCenterPill()
            setupHoverTracking()
            NotificationCenter.default.addObserver(
                self,
                selector: #selector(screenDidChange),
                name: NSApplication.didChangeScreenParametersNotification,
                object: nil
            )
        }
        viewModel.onDisable = { [weak self] in
            self?.disable()
        }
    }

    @objc private func screenDidChange(_ note: Notification) {
        // Rebuild pill at correct position on new screen geometry
        centerPill?.orderOut(nil)
        centerPill = nil
        setupCenterPill()
    }

    private func disable() {
        hidePanel()
        hideCompletionCard()
        centerPill?.orderOut(nil)
        centerPill = nil
        // Persist disabled state
        let stateUrl = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".crew-deck/state.json")
        if var state = try? JSONSerialization.jsonObject(with: Data(contentsOf: stateUrl)) as? [String: Any] {
            state["notchHelperEnabled"] = false
            if let data = try? JSONSerialization.data(withJSONObject: state, options: [.prettyPrinted]) {
                try? data.write(to: stateUrl)
            }
        }
        NSApp.terminate(nil)
    }

    private var completionShowing = false
    private var shownPermissionId: String?
    private var collapseCooldownUntil: Date = .distantPast

    public func updatePermissions(_ perms: [PermissionRequest]) {
        viewModel.setPendingPermissions(perms)
        if let first = perms.first, shownPermissionId != first.id {
            showPermissionPanel(first)
        }
        if perms.isEmpty && shownPermissionId != nil {
            shownPermissionId = nil
            hidePermissionPanel()
        }
    }

    public func reportTaskComplete(worker: String, status: String, summary: String?) {
        viewModel.reportTaskComplete(worker: worker, status: status, summary: summary)
    }

    private func showPermissionPanel(_ perm: PermissionRequest) {
        guard NSScreen.main != nil else { return }
        shownPermissionId = perm.id

        let panelWidth = collapsedPillFrame.width + 100
        let content = PermissionPanelView(
            permission: perm,
            onView: { [weak self] in self?.hidePermissionPanel() }
        )
        let hostingView = NSHostingView(rootView: VStack(spacing: 0) {
            // Top row — sprite + count
            HStack {
                SpriteFrameView(spritePath: resolveSpriteSheet(), frameIndex: 0, frameCount: 6, rows: 2)
                    .frame(width: 16, height: 16)
                Spacer()
                Text("×\(viewModel.state.activeCount)")
                    .font(.system(size: 11, weight: .medium, design: .monospaced))
                    .foregroundColor(.white.opacity(0.8))
            }
            .padding(.horizontal, 12)
            .frame(height: 33)

            content
        }.background(Color.black).clipShape(
            UnevenRoundedRectangle(topLeadingRadius: 8, bottomLeadingRadius: 20, bottomTrailingRadius: 20, topTrailingRadius: 8)
        ))

        let fittingSize = hostingView.fittingSize
        let expandedHeight = min(fittingSize.height, 400)
        let pillTop = collapsedPillFrame.maxY
        let x = collapsedPillFrame.midX - panelWidth / 2
        let y = pillTop - expandedHeight
        let expandedFrame = NSRect(x: x, y: y, width: panelWidth, height: expandedHeight)

        hostingView.frame = NSRect(origin: .zero, size: expandedFrame.size)
        hostingView.wantsLayer = true
        hostingView.layer?.masksToBounds = true
        centerPill?.contentView = hostingView

        animateFramePinned(to: expandedFrame, duration: viewModel.currentAnimation.durationSeconds)
    }

    private func hidePermissionPanel() {
        collapseCooldownUntil = Date().addingTimeInterval(0.5)
        viewModel.currentAnimation = .close
        animateFramePinned(to: collapsedPillFrame, duration: viewModel.currentAnimation.durationSeconds, easing: { pow($0, 3) }) { [weak self] in
            guard let self else { return }
            let hostingView = NSHostingView(rootView: CenterPillView(viewModel: self.viewModel))
            hostingView.frame = NSRect(origin: .zero, size: self.collapsedPillFrame.size)
            self.centerPill?.contentView = hostingView
        }
    }

    public func updateState(_ state: CrewState) {
        viewModel.update(state)
        updateButton()
        if isShowing { updatePanelContent() }
        if let completed = viewModel.completedRole, !completionShowing {
            showCompletionCard(completed, summary: viewModel.completedSummary)
            DispatchQueue.main.asyncAfter(deadline: .now() + 6) { [weak self] in
                self?.hideCompletionCard()
                self?.viewModel.dismissCompletion()
            }
        }
    }

    private func showCompletionCard(_ role: RoleState, summary: String? = nil) {
        guard !isShowing else { return }
        completionShowing = true

        let panelWidth = collapsedPillFrame.width + 100
        let hostingView = NSHostingView(rootView: VStack(spacing: 0) {
            // Top row — sprite + count
            HStack {
                SpriteFrameView(spritePath: resolveSpriteSheet(), frameIndex: 0, frameCount: 6, rows: 2)
                    .frame(width: 16, height: 16)
                Spacer()
                Text("×\(viewModel.state.activeCount)")
                    .font(.system(size: 11, weight: .medium, design: .monospaced))
                    .foregroundColor(.white.opacity(0.8))
            }
            .padding(.horizontal, 12)
            .frame(height: 33)

            CompletionCardView(role: role, summary: summary)
        }.background(Color.black).clipShape(
            UnevenRoundedRectangle(topLeadingRadius: 8, bottomLeadingRadius: 20, bottomTrailingRadius: 20, topTrailingRadius: 8)
        ))

        let fittingSize = hostingView.fittingSize
        let expandedHeight = min(fittingSize.height, 300)
        let pillTop = collapsedPillFrame.maxY
        let x = collapsedPillFrame.midX - panelWidth / 2
        let y = pillTop - expandedHeight
        let expandedFrame = NSRect(x: x, y: y, width: panelWidth, height: expandedHeight)

        hostingView.frame = NSRect(origin: .zero, size: expandedFrame.size)
        hostingView.wantsLayer = true
        hostingView.layer?.masksToBounds = true
        centerPill?.contentView = hostingView

        viewModel.currentAnimation = .open
        animateFramePinned(to: expandedFrame, duration: viewModel.currentAnimation.durationSeconds)
    }

    private func hideCompletionCard() {
        completionShowing = false
        collapseCooldownUntil = Date().addingTimeInterval(0.5)
        viewModel.currentAnimation = .close
        animateFramePinned(to: collapsedPillFrame, duration: viewModel.currentAnimation.durationSeconds, easing: { pow($0, 3) }) { [weak self] in
            guard let self else { return }
            let hostingView = NSHostingView(rootView: CenterPillView(viewModel: self.viewModel))
            hostingView.frame = NSRect(origin: .zero, size: self.collapsedPillFrame.size)
            self.centerPill?.contentView = hostingView
        }
    }


    private var targetScreen: NSScreen? {
        NSScreen.screens.first(where: { $0.safeAreaInsets.top > 0 }) ?? NSScreen.main
    }

    private func setupCenterPill() {
        guard let screen = targetScreen else { return }

        let pillWidth: CGFloat = 270
        let pillHeight: CGFloat = 33

        let x = screen.frame.midX - pillWidth / 2
        let y = screen.frame.maxY - pillHeight

        let frame = NSRect(x: x, y: y, width: pillWidth, height: pillHeight)

        let pill = NSPanel(
            contentRect: frame,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        pill.level = .statusBar
        pill.collectionBehavior = [.fullScreenAuxiliary, .canJoinAllSpaces, .ignoresCycle, .stationary]
        pill.isFloatingPanel = true
        pill.backgroundColor = .clear
        pill.isOpaque = false
        pill.hasShadow = false
        pill.isMovable = false
        pill.hidesOnDeactivate = false
        // Deliver mouse-moved events to the panel's views so SwiftUI .onHover
        // fires. A nonactivating panel doesn't get these by default, which is
        // why the permission input's hover-to-expand never triggered.
        pill.acceptsMouseMovedEvents = true
        pill.ignoresMouseEvents = false

        let hostingView = NSHostingView(rootView: CenterPillView(viewModel: viewModel))
        hostingView.frame = NSRect(origin: .zero, size: frame.size)
        pill.contentView = hostingView

        pill.level = .statusBar
        pill.orderFrontRegardless()
        centerPill = pill
        collapsedPillFrame = frame
    }

    private func updateButton() {
    }

    private func setupHoverTracking() {
        hoverMonitor = NSEvent.addGlobalMonitorForEvents(matching: [.mouseMoved]) { [weak self] event in
            Task { @MainActor in
                self?.handleMouseMove(event)
            }
        }
        // Also local monitor for when app is active
        NSEvent.addLocalMonitorForEvents(matching: [.mouseMoved]) { [weak self] event in
            Task { @MainActor in
                self?.handleMouseMove(event)
            }
            return event
        }
    }

    private func handleMouseMove(_ event: NSEvent) {
        guard centerPill != nil else { return }
        let mouseLocation = NSEvent.mouseLocation

        if isShowing {
            // Stay open if mouse in expanded pill area (with margin)
            let expandedFrame = centerPill?.frame ?? collapsedPillFrame
            let hoverRect = NSRect(
                x: expandedFrame.origin.x - 10,
                y: expandedFrame.origin.y - 10,
                width: expandedFrame.size.width + 20,
                height: expandedFrame.size.height + 20
            )
            if !hoverRect.contains(mouseLocation) {
                hidePanel()
            }
        } else if Date() > collapseCooldownUntil {
            let hoverRect = NSRect(
                x: collapsedPillFrame.origin.x - 10,
                y: collapsedPillFrame.origin.y - 10,
                width: collapsedPillFrame.size.width + 20,
                height: collapsedPillFrame.size.height + 20
            )
            if hoverRect.contains(mouseLocation) {
                showPanel()
            }
        }
    }

    private func showPanel() {
        guard let screen = targetScreen else { return }

        let panelWidth = collapsedPillFrame.width + 100
        let hostingView = NSHostingView(rootView: CrewPanelView(viewModel: viewModel))
        let fittingSize = hostingView.fittingSize

        // Empty panel (no agents/permissions) → don't expand. Was
        // max(.,280) which forced a tall empty bar. 50 = empty threshold
        // with margin for SwiftUI measurement noise.
        let contentHeight = fittingSize.height
        guard contentHeight > 50 else {
            return
        }
        // Cap at visible content max — fittingSize ignores
        // AutoHeightScrollView(maxHeight:320), so uncapped it returns
        // the full unbounded height (~760px for 10 sessions).
        let visibleContentMax: CGFloat = 460
        let safeContentHeight = min(contentHeight, visibleContentMax)

        isShowing = true

        let pillTop = collapsedPillFrame.maxY
        let screenMinY = screen.visibleFrame.minY
        let expandedHeight = min(safeContentHeight + collapsedPillFrame.height, pillTop - screenMinY)
        let x = collapsedPillFrame.midX - panelWidth / 2
        let y = pillTop - expandedHeight

        let expandedFrame = NSRect(x: x, y: y, width: panelWidth, height: expandedHeight)

        hostingView.frame = NSRect(origin: .zero, size: expandedFrame.size)
        hostingView.wantsLayer = true
        hostingView.layer?.masksToBounds = true
        centerPill?.contentView = hostingView

        viewModel.currentAnimation = .open
        animateFramePinned(to: expandedFrame, duration: viewModel.currentAnimation.durationSeconds)
    }

    private func hidePanel() {
        isShowing = false
        viewModel.currentAnimation = .close
        animateFramePinned(to: collapsedPillFrame, duration: viewModel.currentAnimation.durationSeconds, easing: { pow($0, 3) }) { [weak self] in
            guard let self else { return }
            let hostingView = NSHostingView(rootView: CenterPillView(viewModel: self.viewModel))
            hostingView.frame = NSRect(origin: .zero, size: self.collapsedPillFrame.size)
            self.centerPill?.contentView = hostingView
        }
    }

    private func updatePanelContent() {
    }

    private var frameAnimationTask: Task<Void, Never>?

    private func animateFramePinned(to targetFrame: NSRect, duration: Double, easing: @escaping @Sendable (Double) -> Double = { 1 - pow(1 - $0, 3) }, completion: (@MainActor () -> Void)? = nil) {
        frameAnimationTask?.cancel()
        guard let window = centerPill else { return }
        let startFrame = window.frame
        let startMaxY = startFrame.maxY
        if abs(startMaxY - targetFrame.maxY) > 0.5 {
            return
        }
        frameAnimationTask = Task { @MainActor in
            let startTime = Date()
            let stepNs: UInt64 = 8_000_000  // ~120fps
            while !Task.isCancelled {
                let elapsed = Date().timeIntervalSince(startTime)
                var progress = min(elapsed / max(duration, 0.001), 1.0)
                progress = easing(progress)
                let w = startFrame.width + (targetFrame.width - startFrame.width) * progress
                let h = startFrame.height + (targetFrame.height - startFrame.height) * progress
                let x = startFrame.origin.x + (targetFrame.origin.x - startFrame.origin.x) * progress
                let y = startMaxY - h
                window.setFrame(NSRect(x: x, y: y, width: w, height: h), display: true)
                if progress >= 1.0 {
                    completion?()
                    return
                }
                try? await Task.sleep(nanoseconds: stepNs)
            }
            // Task cancelled — completion not called, mid-animation state preserved.
        }
    }
}
