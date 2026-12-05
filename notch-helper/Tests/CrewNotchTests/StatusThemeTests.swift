import XCTest
import SwiftUI
@testable import CrewNotch

final class StatusThemeTests: XCTestCase {
    func testContextPercentColorThresholds() {
        XCTAssertEqual(contextPercentCategory(0),    .low)
        XCTAssertEqual(contextPercentCategory(59),   .low)
        XCTAssertEqual(contextPercentCategory(60),   .mid)
        XCTAssertEqual(contextPercentCategory(79),   .mid)
        XCTAssertEqual(contextPercentCategory(80),   .high)
        XCTAssertEqual(contextPercentCategory(100),  .high)
    }

    private func role(_ status: RoleStatus) -> RoleState {
        RoleState(id: "x", name: "x", status: status, idleSeconds: 0, taskSummary: nil)
    }

    func testNotchStatusRunning() {
        XCTAssertEqual(notchStatus(for: role(.running), hasPendingPermission: false, isCompleted: false), .running)
    }

    func testNotchStatusDispatchedIsRunning() {
        XCTAssertEqual(notchStatus(for: role(.dispatched), hasPendingPermission: false, isCompleted: false), .running)
    }

    func testNotchStatusWaitingForApproval() {
        XCTAssertEqual(notchStatus(for: role(.running), hasPendingPermission: true, isCompleted: false), .waitingForApproval)
    }

    func testNotchStatusCompleted() {
        XCTAssertEqual(notchStatus(for: role(.idle), hasPendingPermission: false, isCompleted: true), .completed)
    }

    func testNotchStatusIdle() {
        XCTAssertEqual(notchStatus(for: role(.idle), hasPendingPermission: false, isCompleted: false), .idle)
    }

    func testNotchStatusOfflineIsIdle() {
        XCTAssertEqual(notchStatus(for: role(.offline), hasPendingPermission: false, isCompleted: false), .idle)
    }
}
