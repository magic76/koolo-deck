import SwiftUI

public struct OverviewMetricsRow: View {
    private let viewModel: NotchViewModel

    public init(viewModel: NotchViewModel) {
        self.viewModel = viewModel
    }

    public var body: some View {
        HStack(spacing: 9) {
            chip(text: "\(viewModel.state.roles.count) total", color: nil)
            ForEach(NotchViewModel.SessionPhase.allCases, id: \.self) { phase in
                let count = viewModel.phaseCount(phase)
                if count > 0 {
                    chip(text: "\(count) \(phase.label.lowercased())", color: phase.color)
                }
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
        .background(Color.white.opacity(0.008))
        .overlay(
            Rectangle()
                .fill(Color.white.opacity(0.055))
                .frame(height: 1),
            alignment: .bottom
        )
    }

    private func chip(text: String, color: Color?) -> some View {
        HStack(spacing: 4) {
            if let color {
                Circle()
                    .fill(color)
                    .frame(width: 5.5, height: 5.5)
            }
            Text(text)
                .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
                .foregroundColor(.white.opacity(color != nil ? 0.48 : 0.34))
                .lineLimit(1)
        }
        .fixedSize(horizontal: true, vertical: false)
    }
}
