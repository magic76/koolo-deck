import SwiftUI

public struct SessionRowView: View {
    let role: RoleState
    @ObservedObject var viewModel: NotchViewModel
    @State private var isHovered = false

    public init(role: RoleState, viewModel: NotchViewModel) {
        self.role = role
        self.viewModel = viewModel
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 10) {
                Circle()
                    .fill(viewModel.notchStatus(for: role).color)
                    .frame(width: 8, height: 8)

                Text(role.name)
                    .font(.system(size: 13, weight: .medium))
                    .foregroundColor(.white)

                Spacer()

                Text(role.agentType)
                    .font(.system(size: 10, weight: .medium))
                    .foregroundColor(agentBadgeColor(role.agentType))
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(
                        RoundedRectangle(cornerRadius: 4)
                            .stroke(agentBadgeColor(role.agentType).opacity(0.5), lineWidth: 1)
                    )

                if let pct = role.contextPercent {
                    Text("\(pct)%")
                        .font(.system(size: 10, weight: .medium, design: .monospaced))
                        .foregroundColor(contextPercentColor(pct))
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(
                            RoundedRectangle(cornerRadius: 4)
                                .stroke(contextPercentColor(pct).opacity(0.5), lineWidth: 1)
                        )
                }

                Text(idleText(role.idleSeconds))
                    .font(.system(size: 10))
                    .foregroundColor(.white.opacity(0.4))
            }

            if let prompt = role.userPrompt, !prompt.isEmpty {
                Text("You: \(prompt)")
                    .font(.system(size: 11))
                    .foregroundColor(.white.opacity(0.5))
                    .lineLimit(isHovered ? nil : 1)
                    .padding(.leading, 18)
            }

            if let reply = role.assistantMessage, !reply.isEmpty {
                Text(reply)
                    .font(.system(size: 11))
                    .foregroundColor(.white.opacity(0.7))
                    .lineLimit(isHovered ? nil : 2)
                    .padding(.leading, 18)
            }

            if let tool = role.currentTool, !tool.isEmpty,
               let input = role.toolInput, !input.isEmpty,
               role.status == .running {
                HStack(spacing: 4) {
                    Text("$ \(input)")
                        .font(.system(size: 10, design: .monospaced))
                        .foregroundColor(.white.opacity(0.7))
                        .lineLimit(isHovered ? nil : 2)
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .background(
                    RoundedRectangle(cornerRadius: 6)
                        .fill(Color.white.opacity(0.06))
                )
                .padding(.leading, 18)
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background(
            RoundedRectangle(cornerRadius: 8)
                .fill(isHovered ? Color.white.opacity(0.05) : Color.clear)
        )
        .contentShape(Rectangle())
        .onHover { hovering in
            isHovered = hovering
            if hovering {
                NSCursor.pointingHand.push()
            } else {
                NSCursor.pop()
            }
        }
        .animation(.spring(response: 0.2, dampingFraction: 0.7), value: isHovered)
        .onTapGesture {
            focusRole(role.name)
        }
    }

    private func focusRole(_ name: String) {
        guard let url = URL(string: "http://127.0.0.1:18382/focus?role=\(name)") else { return }
        var request = URLRequest(url: url)
        request.timeoutInterval = 2
        URLSession.shared.dataTask(with: request).resume()
    }

    private func idleText(_ seconds: Int) -> String {
        if seconds < 60 { return "<1m" }
        if seconds < 3600 { return "\(seconds / 60)m" }
        return "\(seconds / 3600)h"
    }

    private func agentBadgeColor(_ type: String) -> Color {
        switch type {
        case "opencode": return .purple
        case "codex": return .green
        case "claude": return .orange
        default: return .gray
        }
    }
}
