import SwiftUI

public enum NotchAnimation: Sendable {
    case open
    case close
    case pop

    public var swiftUISpring: Animation {
        switch self {
        case .open:  return .spring(response: 0.42, dampingFraction: 0.8)
        case .close: return .smooth(duration: 0.3)
        case .pop:   return .spring(response: 0.3, dampingFraction: 0.5)
        }
    }

    public var durationSeconds: Double {
        switch self {
        case .open:  return 0.42
        case .close: return 0.3
        case .pop:   return 0.3
        }
    }
}
