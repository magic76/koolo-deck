import SwiftUI

public struct CrewPanelView: View {
    @ObservedObject var viewModel: NotchViewModel

    public init(viewModel: NotchViewModel) {
        self.viewModel = viewModel
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            // Top row — same as collapsed pill (sprite + count)
            HStack {
                SpriteFrameView(
                    spritePath: resolveSpriteSheet(),
                    frameIndex: 0,
                    frameCount: 6,
                    rows: 2
                )
                .frame(width: 16, height: 16)

                Spacer()

                Text("×\(viewModel.state.activeCount)")
                    .font(.system(size: 11, weight: .medium, design: .monospaced))
                    .foregroundColor(.white.opacity(viewModel.state.activeCount > 0 ? 0.8 : 0.4))
            }
            .padding(.horizontal, 12)
            .frame(height: 33)

            if showNotificationMode, let role = notificationRole {
                NotificationCardView(
                    role: role,
                    permission: viewModel.pendingPermissions.first,
                    totalSessions: viewModel.state.roles.count,
                    onShowAll: { viewModel.dismissNotificationMode() }
                )
            } else {
                NotchHeaderView(viewModel: viewModel)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 10)

                OverviewMetricsRow(viewModel: viewModel)

                Divider()
                    .background(Color.white.opacity(0.1))

                AutoHeightScrollView(maxHeight: 320) {
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(viewModel.sessionsByPhase, id: \.phase) { phaseGroup in
                            HStack(spacing: 8) {
                                Circle()
                                    .fill(phaseGroup.phase.color)
                                    .frame(width: 7, height: 7)
                                Text(phaseGroup.phase.label)
                                    .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
                                    .tracking(0.4)
                                    .foregroundColor(.white.opacity(0.7))
                                Text("\(phaseGroup.roles.count)")
                                    .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                                    .foregroundColor(.white.opacity(0.4))
                                Spacer(minLength: 0)
                            }
                            .padding(.leading, 16)
                            .padding(.trailing, 16)
                            .padding(.top, 10)
                            .padding(.bottom, 7)
                            .background(Color.white.opacity(0.008))
                            .overlay(alignment: .top) {
                                Rectangle()
                                    .fill(.white.opacity(0.055))
                                    .frame(height: 1)
                            }

                            ForEach(phaseGroup.roles) { role in
                                SessionRowView(role: role, viewModel: viewModel)
                                if role.id != phaseGroup.roles.last?.id {
                                    Divider()
                                        .background(Color.white.opacity(0.05))
                                        .padding(.leading, 32)
                                }
                            }
                        }
                    }
                }
            }
        }
        .background(Color.black)
        .clipShape(
            UnevenRoundedRectangle(topLeadingRadius: 0, bottomLeadingRadius: 20, bottomTrailingRadius: 20, topTrailingRadius: 0)
        )
        .alert("Disable Dynamic Island", isPresented: $viewModel.showDisableConfirm) {
            Button("Disable", role: .destructive) { viewModel.confirmDisable() }
            Button("Cancel", role: .cancel) { viewModel.cancelDisable() }
        } message: {
            Text("You can re-enable it in Crew Deck Settings → General")
        }
    }

    private var showNotificationMode: Bool {
        !viewModel.pendingPermissions.isEmpty && !viewModel.notificationModeDismissed
    }

    private var notificationRole: RoleState? {
        guard let perm = viewModel.pendingPermissions.first else { return nil }
        return viewModel.state.roles.first { $0.name == perm.role }
    }

}
