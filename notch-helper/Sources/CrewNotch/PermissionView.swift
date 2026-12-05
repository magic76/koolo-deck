import SwiftUI

public struct PermissionRequest: Identifiable, Sendable {
    public let id: String
    public let tool: String
    public let input: String
    public let role: String
    public let timestamp: Double

    public init(id: String, tool: String, input: String, role: String, timestamp: Double) {
        self.id = id
        self.tool = tool
        self.input = input
        self.role = role
        self.timestamp = timestamp
    }
}

public struct PermissionPanelView: View {
    let permission: PermissionRequest
    var onView: (() -> Void)?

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
                Text(permission.role)
                    .font(.system(size: 11))
                    .foregroundColor(.orange)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(
                        RoundedRectangle(cornerRadius: 4)
                            .stroke(Color.orange.opacity(0.5), lineWidth: 1)
                    )
            }

            // Tool info
            HStack(spacing: 6) {
                Text(permission.tool)
                    .font(.system(size: 12, weight: .medium, design: .monospaced))
                    .foregroundColor(.green)
            }

            // Input preview — always shows the full command. Short commands
            // render at their natural height; long ones scroll inside a capped
            // box so the whole thing is readable without opening the terminal.
            // (Hover-to-expand proved unreliable on a nonactivating panel — the
            //  .onHover event and fittingSize-based resize didn't fire
            //  consistently, so the command was always clipped.)
            if !permission.input.isEmpty {
                ScrollView(.vertical, showsIndicators: true) {
                    Text(permission.input)
                        .font(.system(size: 11, design: .monospaced))
                        .foregroundColor(.white.opacity(0.85))
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(8)
                }
                .frame(maxWidth: .infinity)
                .frame(maxHeight: 160)
                .fixedSize(horizontal: false, vertical: true)
                .background(Color.white.opacity(0.06))
                .cornerRadius(6)
            }

            // View button — approve/deny handled in the terminal, not the notch.
            // Bottom-right aligned.
            HStack {
                Spacer()
                Button(action: {
                    focusRole(permission.role)
                    onView?()
                }) {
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
            }
        }
        .padding(14)
        .background(Color.black)
        .clipShape(
            UnevenRoundedRectangle(topLeadingRadius: 0, bottomLeadingRadius: 20, bottomTrailingRadius: 20, topTrailingRadius: 0)
        )
    }

    private func focusRole(_ name: String) {
        guard let url = URL(string: "http://127.0.0.1:18382/focus?role=\(name)") else { return }
        var request = URLRequest(url: url)
        request.timeoutInterval = 2
        URLSession.shared.dataTask(with: request).resume()
    }
}
