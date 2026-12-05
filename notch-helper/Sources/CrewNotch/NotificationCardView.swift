import SwiftUI
import AppKit

public struct NotificationCardView: View {
    let role: RoleState
    let permission: PermissionRequest?
    let totalSessions: Int
    let onShowAll: () -> Void

    private var approvalTint: Color { NotchStatus.waitingForApproval.color }

    public var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            // Header
            HStack {
                Image(systemName: "lock.shield")
                    .foregroundColor(.orange)
                    .font(.system(size: 14))
                Text("Permission Request")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundColor(.white)
                Spacer()
                Text(role.name)
                    .font(.system(size: 11))
                    .foregroundColor(approvalTint)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(
                        RoundedRectangle(cornerRadius: 4)
                            .stroke(approvalTint.opacity(0.5), lineWidth: 1)
                    )
            }

            // Tool name
            Text(permission?.tool ?? "unknown")
                .font(.system(size: 12, weight: .medium, design: .monospaced))
                .foregroundColor(.green)

            // Input preview
            Text(permission?.input ?? "")
                .font(.system(size: 11, design: .monospaced))
                .foregroundColor(.white.opacity(0.7))
                .lineLimit(3)
                .padding(8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Color.white.opacity(0.06))
                .cornerRadius(6)

            // View button — approve/deny handled in the terminal, not the notch
            HStack {
                Button(action: {}) {
                    Text("View")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundColor(.white)
                        .padding(.horizontal, 16)
                        .padding(.vertical, 6)
                        .background(Color.white.opacity(0.15))
                        .cornerRadius(6)
                }
                .buttonStyle(.plain)
                .onHover { h in if h { NSCursor.pointingHand.push() } else { NSCursor.pop() } }

                Spacer()
            }

            // Footer
            if totalSessions > 1 {
                HStack {
                    Spacer()
                    Button(action: onShowAll) {
                        Text("Show All (\(totalSessions))")
                            .font(.system(size: 12, weight: .medium))
                            .foregroundColor(.white.opacity(0.85))
                            .padding(.horizontal, 12)
                            .padding(.vertical, 4)
                            .background(Color.white.opacity(0.08))
                            .cornerRadius(6)
                    }
                    .buttonStyle(.plain)
                    .onHover { h in if h { NSCursor.pointingHand.push() } else { NSCursor.pop() } }
                    Spacer()
                }
            }
        }
        .padding(14)
        .background(Color.black)
        .clipShape(
            UnevenRoundedRectangle(topLeadingRadius: 0, bottomLeadingRadius: 20, bottomTrailingRadius: 20, topTrailingRadius: 0)
        )
    }
}
