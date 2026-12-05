import SwiftUI

public struct CompletionCardView: View {
    let role: RoleState
    var summary: String? = nil

    public init(role: RoleState, summary: String? = nil) {
        self.role = role
        self.summary = summary
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                Circle()
                    .fill(Color.green)
                    .frame(width: 8, height: 8)
                Text(role.name)
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundColor(.white)
                Spacer()
                Text("completed")
                    .font(.system(size: 10))
                    .foregroundColor(.green)
            }

            if let prompt = role.userPrompt, !prompt.isEmpty {
                Text("You: \(prompt)")
                    .font(.system(size: 11))
                    .foregroundColor(.white.opacity(0.5))
                    .lineLimit(1)
            }

            if let s = summary, !s.isEmpty {
                Text(s)
                    .font(.system(size: 11))
                    .foregroundColor(.white.opacity(0.8))
                    .lineLimit(3)
            } else if let reply = role.assistantMessage, !reply.isEmpty {
                Text(reply)
                    .font(.system(size: 11))
                    .foregroundColor(.white.opacity(0.8))
                    .lineLimit(3)
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.black)
        .clipShape(
            UnevenRoundedRectangle(topLeadingRadius: 0, bottomLeadingRadius: 20, bottomTrailingRadius: 20, topTrailingRadius: 0)
        )
        .contentShape(Rectangle())
        .onHover { h in if h { NSCursor.pointingHand.push() } else { NSCursor.pop() } }
        .onTapGesture { focusRole(role.name) }
    }

    private func focusRole(_ name: String) {
        guard let url = URL(string: "http://127.0.0.1:18382/focus?role=\(name)") else { return }
        var request = URLRequest(url: url)
        request.timeoutInterval = 2
        URLSession.shared.dataTask(with: request).resume()
    }
}
