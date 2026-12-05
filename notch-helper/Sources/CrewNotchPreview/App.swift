import SwiftUI
import AppKit
import CrewNotch

@main
struct CrewNotchPreviewApp: App {
    @NSApplicationDelegateAdaptor(PreviewAppDelegate.self) var delegate

    var body: some Scene {
        Settings { EmptyView() }
    }
}

final class PreviewAppDelegate: NSObject, NSApplicationDelegate {
    func applicationDidFinishLaunching(_ notification: Notification) {
        let vm = NotchViewModel()
        vm.update(CrewState(roles: Self.mockRoles))
        vm.pendingPermissions = Self.mockPermissions
        vm.completedRole = nil

        let panel = CrewPanelView(viewModel: vm)
        let hosting = NSHostingController(rootView: panel)
        let win = NSWindow(contentViewController: hosting)
        win.title = "CrewNotch Preview"
        win.setContentSize(NSSize(width: 360, height: 520))
        win.styleMask = [.titled, .closable, .miniaturizable]
        win.backgroundColor = .black
        win.center()
        win.makeKeyAndOrderFront(nil)
        NSApp.setActivationPolicy(.regular)
        NSApp.activate(ignoringOtherApps: true)
    }

    static let mockRoles: [RoleState] = [
        RoleState(id: "runner", name: "runner", status: .running, agentType: "claude",
                  idleSeconds: 5, taskSummary: "fix bug in auth.ts",
                  currentTool: "Bash", toolInput: "grep -r auth src/",
                  contextPercent: 45, userPrompt: "fix the bug in auth.ts",
                  assistantMessage: "Looking at the auth module now…"),
        RoleState(id: "codex-runner", name: "codex-runner", status: .running, agentType: "codex",
                  idleSeconds: 12, taskSummary: "refactor db layer",
                  currentTool: "Edit", toolInput: "src/db/client.ts",
                  contextPercent: 72, userPrompt: "refactor db layer",
                  assistantMessage: nil),
        RoleState(id: "oc-runner", name: "oc-runner", status: .running, agentType: "opencode",
                  idleSeconds: 3, taskSummary: "add tests",
                  currentTool: "Write", toolInput: "tests/auth.test.ts",
                  contextPercent: 88, userPrompt: "add tests for auth",
                  assistantMessage: nil),
        RoleState(id: "idle-1", name: "idle-claude", status: .idle, agentType: "claude",
                  idleSeconds: 145, taskSummary: nil, contextPercent: 30,
                  userPrompt: nil, assistantMessage: nil),
        RoleState(id: "idle-2", name: "idle-codex", status: .idle, agentType: "codex",
                  idleSeconds: 320, taskSummary: nil, contextPercent: nil,
                  userPrompt: nil, assistantMessage: nil),
    ]

    static let mockPermissions: [PermissionRequest] = [
        PermissionRequest(id: "perm-1", tool: "Bash", input: "rm -rf /tmp/cache", role: "runner", timestamp: Date().timeIntervalSince1970),
    ]
}
