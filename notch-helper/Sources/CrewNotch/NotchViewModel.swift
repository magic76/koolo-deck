import SwiftUI

public struct RoleState: Identifiable, Sendable {
    public let id: String
    public let name: String
    public let status: RoleStatus
    public let agentType: String
    public let idleSeconds: Int
    public let taskSummary: String?
    public let currentTool: String?
    public let toolInput: String?
    public let contextPercent: Int?
    public let userPrompt: String?
    public let assistantMessage: String?

    public init(id: String, name: String, status: RoleStatus, agentType: String = "claude", idleSeconds: Int, taskSummary: String?, currentTool: String? = nil, toolInput: String? = nil, contextPercent: Int? = nil, userPrompt: String? = nil, assistantMessage: String? = nil) {
        self.id = id
        self.name = name
        self.status = status
        self.agentType = agentType
        self.idleSeconds = idleSeconds
        self.taskSummary = taskSummary
        self.currentTool = currentTool
        self.toolInput = toolInput
        self.contextPercent = contextPercent
        self.userPrompt = userPrompt
        self.assistantMessage = assistantMessage
    }
}

public enum RoleStatus: String, Sendable {
    case idle
    case running
    case dispatched
    case offline
}

public struct CrewState: Sendable {
    public let roles: [RoleState]

    public init(roles: [RoleState]) {
        self.roles = roles
    }

    public var activeCount: Int {
        roles.filter { $0.status == .running || $0.status == .dispatched }.count
    }

    public var overallStatus: RoleStatus {
        if roles.contains(where: { $0.status == .running }) { return .running }
        if roles.contains(where: { $0.status == .dispatched }) { return .dispatched }
        return .idle
    }
}

@MainActor
public final class NotchViewModel: ObservableObject {
    @Published public var state = CrewState(roles: [])
    @Published public var isExpanded = false
    @Published public var currentAnimation: NotchAnimation = .open

    @Published public var pendingPermissions: [PermissionRequest] = []
    @Published public var notificationModeDismissed: Bool = false
    private var previousActiveRoles: Set<String> = []
    private var completedDismissedSet: Set<String> = []
    private var taskCompleteSeen: Set<String> = []
    private var isFirstUpdate = true
    private var bootTime = Date()
    @Published public var completedRole: RoleState? = nil
    @Published public var completedSummary: String? = nil

    public init() {
        bootTime = Date()
    }

    public func update(_ newState: CrewState) {
        let newActive = Set(newState.roles.filter { $0.status == .running || $0.status == .dispatched }.map(\.name))

        if isFirstUpdate {
            isFirstUpdate = false
            previousActiveRoles = newActive
            state = newState
            return
        }

        // Don't trigger completions in first 10s after boot (avoids false positives on restart)
        let sinceBootSec = Date().timeIntervalSince(bootTime)
        let justFinished = previousActiveRoles.subtracting(newActive)
        // Disabled fallback: the status-diff path was misfiring when
        // crew_state (2s poll) arrived before task_completion broadcast.
        // Set.first is unordered, so it picked an arbitrary just-finished
        // role instead of the actual completer. reportTaskComplete() is the
        // authoritative path via task_completion WS frame — rely on it.
        // Fallback only fires if no task_completion frame has been seen
        // at all for this session (extremely rare edge case).
        if sinceBootSec > 10,
           !justFinished.isEmpty,
           justFinished.allSatisfy({ !taskCompleteSeen.contains($0) }),
           let roleName = justFinished.sorted().first,
           let role = newState.roles.first(where: { $0.name == roleName }),
           !completedDismissedSet.contains(roleName),
           role.assistantMessage != nil {
            completedRole = role
            completedSummary = nil
            completedDismissedSet.insert(roleName)
        }
        for name in newActive {
            completedDismissedSet.remove(name)
            taskCompleteSeen.remove(name)
        }
        previousActiveRoles = newActive
        state = newState
    }

    /// Authoritative completion source: called by PtyServerClient when
    /// pty-server sends a `task_completion` frame (report_done). Bypasses
    /// the status-diff inference in update() so the notch shows the
    /// actual completer instead of an arbitrary role from Set.first.
    public func reportTaskComplete(worker: String, status: String, summary: String?) {
        guard let role = state.roles.first(where: { $0.name == worker }) else {
            // Role not in latest crew_state yet — still mark seen so the
            // status-diff fallback doesn't double-fire or misroute.
            taskCompleteSeen.insert(worker)
            return
        }
        completedRole = role
        completedSummary = summary
        completedDismissedSet.insert(worker)
        taskCompleteSeen.insert(worker)
    }

    public func dismissNotificationMode() {
        notificationModeDismissed = true
    }

    public func setPendingPermissions(_ perms: [PermissionRequest]) {
        let isNewPermission = !perms.isEmpty && pendingPermissions.isEmpty
        if isNewPermission {
            notificationModeDismissed = false
        }
        pendingPermissions = perms
        if isNewPermission {
            expandPop()
        }
    }

    public func toggle() {
        currentAnimation = isExpanded ? .close : .open
        withAnimation(currentAnimation.swiftUISpring) {
            isExpanded.toggle()
        }
    }

    public func expand() {
        guard !isExpanded else { return }
        currentAnimation = .open
        withAnimation(NotchAnimation.open.swiftUISpring) {
            isExpanded = true
        }
    }

    public func collapse() {
        guard isExpanded else { return }
        currentAnimation = .close
        withAnimation(NotchAnimation.close.swiftUISpring) {
            isExpanded = false
        }
    }

    public func expandPop() {
        guard !isExpanded else { return }
        currentAnimation = .pop
        withAnimation(NotchAnimation.pop.swiftUISpring) {
            isExpanded = true
        }
    }

    public var onDisable: (() -> Void)?

    public func dismissCompletion() {
        completedRole = nil
        completedSummary = nil
    }

    @Published public var showDisableConfirm = false

    public func toggleEnabled() {
        showDisableConfirm = true
    }

    public func confirmDisable() {
        showDisableConfirm = false
        onDisable?()
    }

    public func cancelDisable() {
        showDisableConfirm = false
    }

    public var rolesAwaitingApproval: Set<String> {
        Set(pendingPermissions.map(\.role))
    }

    public func notchStatus(for role: RoleState) -> NotchStatus {
        let hasPending = rolesAwaitingApproval.contains(role.name)
        let isCompleted = completedRole?.id == role.id
        return CrewNotch.notchStatus(for: role, hasPendingPermission: hasPending, isCompleted: isCompleted)
    }

    public enum SessionPhase: String, CaseIterable, Sendable {
        case waiting, running, completed, idle

        public var label: String { rawValue.uppercased() }
        public var color: Color {
            switch self {
            case .waiting:   return NotchStatus.waitingForApproval.color
            case .running:   return NotchStatus.running.color
            case .completed: return NotchStatus.completed.color
            case .idle:      return NotchStatus.idle.color
            }
        }
    }

    public var sessionsByPhase: [(phase: SessionPhase, roles: [RoleState])] {
        let groups: [(SessionPhase, (RoleState) -> Bool)] = [
            (.waiting,   { self.notchStatus(for: $0) == .waitingForApproval }),
            (.running,   { self.notchStatus(for: $0) == .running }),
            (.completed, { self.notchStatus(for: $0) == .completed }),
            (.idle,      { self.notchStatus(for: $0) == .idle }),
        ]
        return groups.compactMap { phase, pred in
            let roles = state.roles.filter(pred).sorted { a, b in
                if phase == .idle { return a.idleSeconds < b.idleSeconds }
                let aActive = a.status == .running || a.status == .dispatched
                let bActive = b.status == .running || b.status == .dispatched
                if aActive != bActive { return aActive }
                return a.idleSeconds < b.idleSeconds
            }
            return roles.isEmpty ? nil : (phase, roles)
        }
    }

    public func phaseCount(_ phase: SessionPhase) -> Int {
        sessionsByPhase.first { $0.phase == phase }?.roles.count ?? 0
    }
}
