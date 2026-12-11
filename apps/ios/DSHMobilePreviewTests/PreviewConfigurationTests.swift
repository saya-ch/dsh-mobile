import UIKit
import XCTest
@testable import DSHMobilePreview

final class PreviewConfigurationTests: XCTestCase {
    func testTestHostStateLocationResolver() throws {
        // Without the variable: exactly today's production path.
        XCTAssertEqual(PreviewStateLocation.fileURL(stateDir: nil),
                       URL.applicationSupportDirectory.appending(path: "GatewayPreview/enrollment.json"))
        XCTAssertEqual(PreviewStateLocation.fileURL(stateDir: ""),
                       URL.applicationSupportDirectory.appending(path: "GatewayPreview/enrollment.json"))
        // With it: Library/Application Support/<last component>/enrollment.json
        XCTAssertEqual(PreviewStateLocation.fileURL(stateDir: "TestHost"),
                       URL.applicationSupportDirectory.appending(path: "TestHost/enrollment.json"))
        XCTAssertEqual(PreviewStateLocation.fileURL(stateDir: "a/b/TestHost"),
                       URL.applicationSupportDirectory.appending(path: "TestHost/enrollment.json"))
        // The scheme carries DSH_PREVIEW_STATE_DIR as a Test action
        // environment variable (verified by the generated .xctestrun in the
        // hosted run); the resolver honors it when set.
        let env = ProcessInfo.processInfo.environment["DSH_PREVIEW_STATE_DIR"]
        if let env, !env.isEmpty {
            let host = PreviewStateLocation.testHostFileURL
            XCTAssertNotEqual(host.path(), PreviewStateLocation.fileURL(stateDir: nil).path())
        }
    }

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
        XCTAssertTrue(scene.delegate is SceneDelegate)
        XCTAssertTrue(scene.windows.contains { !$0.isHidden && $0.rootViewController != nil })
    }

    func testOnlyCameraPurposeKeyAndAllEightLocales() throws {
        let key = "NSCameraUsageDescription"
        let english = "Take a photo to attach to your gateway conversation."
        let info = try XCTUnwrap(Bundle.main.infoDictionary)
        XCTAssertEqual(Set(info.keys.filter { $0.contains("UsageDescription") }), [key])
        XCTAssertEqual(info[key] as? String, english)
        let locales = ["it", "en", "zh", "ja", "ko", "es", "fr", "de"]
        let chooser = ["Choose Files", "Take Photo", "Cancel", "Continue"]
        var purposes = Set<String>()
        for locale in locales {
            let directory = try XCTUnwrap(Bundle.main.url(forResource: locale, withExtension: "lproj"), locale)
            func compiled(_ table: String) throws -> [String: String] {
                let data = try Data(contentsOf: directory.appending(path: "\(table).strings"))
                return try XCTUnwrap(PropertyListSerialization.propertyList(from: data, format: nil) as? [String: String])
            }
            let purpose = try compiled("InfoPlist")
            XCTAssertEqual(Set(purpose.keys), [key], locale)
            let value = try XCTUnwrap(purpose[key], locale)
            XCTAssertFalse(value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, locale)
            if locale == "en" { XCTAssertEqual(value, english) }
            XCTAssertTrue(purposes.insert(value).inserted, "Duplicate or fallback camera purpose: \(locale)")
            let strings = try compiled("Localizable")
            for label in chooser { XCTAssertFalse(strings[label, default: ""].isEmpty, "Missing \(label) in \(locale)") }
        }
    }
}
