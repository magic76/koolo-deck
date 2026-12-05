import SwiftUI

public enum NotchStatus: Sendable {
    case running
    case waitingForApproval
    case waitingForAnswer
    case completed
    case idle

    public var color: Color {
        switch self {
        case .running:            return Color(red: 110.0/255.0, green: 167.0/255.0, blue: 255.0/255.0)
        case .waitingForApproval: return Color(red: 244.0/255.0, green: 164.0/255.0, blue: 164.0/255.0)
        case .waitingForAnswer:   return Color(red: 255.0/255.0, green: 213.0/255.0, blue: 138.0/255.0)
        case .completed:          return Color(red: 111.0/255.0, green: 185.0/255.0, blue: 130.0/255.0)
        case .idle:               return Color(white: 0.4)
        }
    }

    public var label: String {
        switch self {
        case .running:            return "running"
        case .waitingForApproval: return "waiting"
        case .waitingForAnswer:   return "answer"
        case .completed:          return "done"
        case .idle:               return "idle"
        }
    }
}

public enum ContextRampCategory: Sendable {
    case low, mid, high
}

public func contextPercentCategory(_ pct: Int) -> ContextRampCategory {
    switch pct {
    case 80...:   return .high
    case 60..<80: return .mid
    default:      return .low
    }
}

public func contextPercentColor(_ pct: Int) -> Color {
    switch contextPercentCategory(pct) {
    case .high: return .red.opacity(0.95)
    case .mid:  return .yellow.opacity(0.95)
    case .low:  return Color(white: 0.85).opacity(0.55)
    }
}

public func notchStatus(
    for role: RoleState,
    hasPendingPermission: Bool,
    isCompleted: Bool
) -> NotchStatus {
    if hasPendingPermission { return .waitingForApproval }
    if isCompleted { return .completed }
    // TODO(T4): waitingForAnswer deferred (Option C) — derive from pty-server field when available
    switch role.status {
    case .running, .dispatched: return .running
    case .idle, .offline:       return .idle
    }
}
