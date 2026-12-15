import XCTest
@testable import DSHMobilePreview

final class LaunchTraceTests: XCTestCase {
    func testEveryPhaseAndRestoreRawValueIsALowercaseReasonCode() {
        let pattern = "^[a-z][a-z-]*$"
        let phases = LaunchTrace.Phase.allCases.map(\.rawValue)
        let restores = LaunchTrace.Restore.allCases.map(\.rawValue)
        XCTAssertEqual(Set(phases).count, phases.count, "Phases are distinct")
        XCTAssertEqual(Set(restores), ["matched-tap", "no-tap", "setup", "storage-retry", "retiring", "discarded"])
        for code in phases + restores {
            XCTAssertNotNil(code.range(of: pattern, options: .regularExpression),
                           "\(code.debugDescription) is not a lowercase reason code")
        }
    }

    func testRestoreLineIsThePhaseAndOneReasonCode() {
        XCTAssertEqual(LaunchTrace.Phase.restore.rawValue, "restore")
        for code in LaunchTrace.Restore.allCases {
            XCTAssertEqual(LaunchTrace.line(code), "restore " + code.rawValue)
        }
    }

    func testLoggerUsesTheBundleIdentifierAndNotificationLaunchCategory() {
        XCTAssertEqual(LaunchTrace.subsystem, Bundle.main.bundleIdentifier ?? "DSHMobilePreview")
        XCTAssertEqual(LaunchTrace.category, "NotificationLaunch")
    }
}
