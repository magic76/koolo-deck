import SwiftUI

public struct ChatPanelView: View {
    @ObservedObject var viewModel: ChatViewModel
    let onClose: () -> Void

    public var body: some View {
        VStack(spacing: 0) {

            // Messages
            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 6) {
                        ForEach(viewModel.messages) { msg in
                            MessageBubble(message: msg)
                                .id(msg.id)
                        }
                    }
                    .padding(8)
                }
                .onChange(of: viewModel.messages.count) { _, _ in
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) {
                        if let last = viewModel.messages.last {
                            withAnimation { proxy.scrollTo(last.id, anchor: .bottom) }
                        }
                    }
                }
                .onAppear {
                    if let last = viewModel.messages.last {
                        proxy.scrollTo(last.id, anchor: .bottom)
                    }
                }
            }

            Divider().background(Color.white.opacity(0.1))

            // Input
            VStack(spacing: 6) {
                // Role picker
                Picker("", selection: $viewModel.selectedRole) {
                    ForEach(viewModel.roles, id: \.self) { role in
                        Text(role).tag(role)
                    }
                }
                .pickerStyle(.menu)
                .frame(maxWidth: .infinity, alignment: .leading)

                HStack(spacing: 6) {
                    TextField("Say something…", text: $viewModel.inputText)
                        .textFieldStyle(.plain)
                        .padding(6)
                        .background(Color.white.opacity(0.08))
                        .cornerRadius(6)
                        .foregroundColor(.white)
                        .onSubmit { viewModel.send() }

                    Button("Send") { viewModel.send() }
                        .buttonStyle(.borderedProminent)
                        .tint(.blue)
                        .controlSize(.small)
                }
            }
            .padding(8)
        }
        .background(Color(nsColor: NSColor(white: 0.1, alpha: 0.95)))
        .clipShape(RoundedRectangle(cornerRadius: 12))
    }
}

struct MessageBubble: View {
    let message: ChatMessage

    var body: some View {
        VStack(alignment: message.isUser ? .trailing : .leading, spacing: 2) {
            Text("\(message.from) → \(message.to)")
                .font(.system(size: 9))
                .foregroundColor(.white.opacity(0.4))

            Text(message.content)
                .font(.system(size: 12))
                .foregroundColor(.white.opacity(0.9))
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .background(
                    RoundedRectangle(cornerRadius: 6)
                        .fill(message.isUser
                            ? Color.blue.opacity(0.2)
                            : Color.white.opacity(0.06))
                )
                .lineLimit(10)
        }
        .frame(maxWidth: .infinity, alignment: message.isUser ? .trailing : .leading)
    }
}
