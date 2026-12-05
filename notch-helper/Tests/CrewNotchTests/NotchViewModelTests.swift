import XCTest
@testable import CrewNotch

final class NotchViewModelTests: XCTestCase {
    @MainActor
    private func makeViewModel(roles: [RoleState], permissions: [PermissionRequest] = [], completedRole: RoleState? = nil) -> NotchViewModel {
        let vm = NotchViewModel()
        vm.update(CrewState(roles: roles))
        vm.pendingPermissions = permissions
        if let cr = completedRole { vm.completedRole = cr }
        return vm
    }

    private func role(_ name: String, _ status: RoleStatus) -> RoleState {
        RoleState(id: name, name: name, status: status, idleSeconds: 0, taskSummary: nil)
    }

    @MainActor
    func testRolesAwaitingApprovalEmpty() {
        let vm = makeViewModel(roles: [role("a", .running)])
        XCTAssertTrue(vm.rolesAwaitingApproval.isEmpty)
    }

    @MainActor
    func testRolesAwaitingApprovalFromPendingPermissions() {
        let vm = makeViewModel(
            roles: [role("a", .running), role("b", .running)],
            permissions: [PermissionRequest(id: "p1", tool: "t", input: "", role: "a", timestamp: 0)]
        )
        XCTAssertEqual(vm.rolesAwaitingApproval, ["a"])
    }

    @MainActor
    func testSessionsByPhaseGrouping() {
        let vm = makeViewModel(
            roles: [
                role("runner", .running),
                role("idle1", .idle),
                role("waiter", .running),
            ],
            permissions: [PermissionRequest(id: "p1", tool: "t", input: "", role: "waiter", timestamp: 0)]
        )
        let phases = vm.sessionsByPhase.map(\.phase)
        XCTAssertEqual(phases, [.waiting, .running, .idle])
        XCTAssertEqual(vm.sessionsByPhase.first { $0.phase == .waiting }?.roles.count, 1)
        XCTAssertEqual(vm.sessionsByPhase.first { $0.phase == .running }?.roles.count, 1)
        XCTAssertEqual(vm.sessionsByPhase.first { $0.phase == .idle }?.roles.count, 1)
    }

    @MainActor
    func testSessionsByPhaseOmitsEmptyPhases() {
        let vm = makeViewModel(roles: [role("a", .idle)])
        let phases = vm.sessionsByPhase.map(\.phase)
        XCTAssertEqual(phases, [.idle])
    }

    @MainActor
    func testNotchStatusForCompletedRole() {
        let cr = role("a", .idle)
        let vm = makeViewModel(roles: [cr], completedRole: cr)
        XCTAssertEqual(vm.notchStatus(for: cr), .completed)
    }

    @MainActor
    func testPhaseCount() {
        let vm = makeViewModel(roles: [role("a", .running), role("b", .idle)])
        XCTAssertEqual(vm.phaseCount(.running), 1)
        XCTAssertEqual(vm.phaseCount(.idle), 1)
        XCTAssertEqual(vm.phaseCount(.waiting), 0)
    }
}
