import UIKit
import XCTest

final class PreviewConfigurationTests: XCTestCase {
    @MainActor
    func testSingleIPhoneSceneWithoutTransportExceptionsOrExternalSchemes() throws {
        let info = try XCTUnwrap(Bundle.main.infoDictionary)

        XCTAssertEqual(info["UIDeviceFamily"] as? [Int], [1], "Target iPhone only")
        XCTAssertEqual(info["MinimumOSVersion"] as? String, "18.4", "Deploy to iOS 18.4")
        XCTAssertNil(info["NSAppTransportSecurity"], "Use the system's default transport security")
        XCTAssertNil(info["CFBundleURLTypes"], "Do not register URL schemes")

        let manifest = try XCTUnwrap(info["UIApplicationSceneManifest"] as? [String: Any])
        XCTAssertEqual(manifest["UIApplicationSupportsMultipleScenes"] as? Bool, false)
        let scenes = UIApplication.shared.connectedScenes
        XCTAssertEqual(scenes.count, 1)
        let scene = try XCTUnwrap(scenes.first as? UIWindowScene)
        XCTAssertEqual(scene.session.role, .windowApplication)
        XCTAssertTrue(scene.windows.contains { !$0.isHidden && $0.rootViewController != nil })
    }
}
