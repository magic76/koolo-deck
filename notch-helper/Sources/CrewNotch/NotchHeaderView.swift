import SwiftUI
import AppKit

public struct NotchHeaderView: View {
    @ObservedObject private var viewModel: NotchViewModel

    public init(viewModel: NotchViewModel) {
        self.viewModel = viewModel
    }

    public var body: some View {
        HStack(spacing: 8) {
            Text("Sessions")
                .font(.system(size: 12))
                .foregroundColor(.white.opacity(0.5))
            Text("\(filteredRoleCount) total")
                .font(.system(size: 12))
                .foregroundColor(.white.opacity(0.7))
            Circle()
                .fill(Color.green)
                .frame(width: 6, height: 6)
            Text("\(viewModel.state.activeCount) active")
                .font(.system(size: 12))
                .foregroundColor(.white.opacity(0.7))
            Spacer()
            Button(action: { viewModel.toggleEnabled() }) {
                Image(systemName: "power")
                    .font(.system(size: 11))
                    .foregroundColor(.white.opacity(0.5))
            }
            .buttonStyle(.plain)
            .help("關閉動態島")
        }
        .padding(.horizontal, 16)
        .frame(height: 33)
    }

    private var filteredRoleCount: Int {
        viewModel.state.roles.filter { $0.idleSeconds < 300 }.count
    }
}
