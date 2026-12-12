import UIKit
import XCTest
@testable import DSHMobilePreview

final class PreviewConfigurationTests: XCTestCase {
    func testTestHostStateLocationResolver() throws {
        // B7: the resolver. Without the variable: exactly today's production path.
        XCTAssertEqual(PreviewStateLocation.fileURL(stateDir: nil),
                       URL.applicationSupportDirectory.appending(path: "GatewayPreview/enrollment.json"))
        XCTAssertEqual(PreviewStateLocation.fileURL(stateDir: ""),
                       URL.applicationSupportDirectory.appending(path: "GatewayPreview/enrollment.json"))
        // With it: Library/Application Support/<last component>/enrollment.json
        XCTAssertEqual(PreviewStateLocation.fileURL(stateDir: "TestHost"),
                       URL.applicationSupportDirectory.appending(path: "TestHost/enrollment.json"))
        XCTAssertEqual(PreviewStateLocation.fileURL(stateDir: "a/b/TestHost"),
                       URL.applicationSupportDirectory.appending(path: "TestHost/enrollment.json"))
        // B7: the shared scheme's Test action carries DSH_PREVIEW_STATE_DIR for the test
        // host. The test host is unconditionally isolated from the production enrollment
        // path: without the variable the resolver answers with that path and this fails.
        XCTAssertEqual(ProcessInfo.processInfo.environment["DSH_PREVIEW_STATE_DIR"], "TestHost",
                       "The test host must be launched with its own state directory")
        XCTAssertNotEqual(PreviewStateLocation.testHostFileURL.path(),
                          PreviewStateLocation.fileURL(stateDir: nil).path(),
                          "The test host must not resolve to the production enrollment path")
        XCTAssertEqual(PreviewStateLocation.testHostFileURL,
                       URL.applicationSupportDirectory.appending(path: "TestHost/enrollment.json"))
        // B10: the same Test action pins English, so behavioural tests that wait for
        // literal English copy do not depend on the Simulator's language.
        let arguments = ProcessInfo.processInfo.arguments
        let index = try XCTUnwrap(arguments.firstIndex(of: "-AppleLanguages"), "Launch arguments must pin the language: \(arguments)")
        XCTAssertEqual(arguments.dropFirst(index + 1).first, "(en)")
        XCTAssertEqual(Bundle.main.preferredLocalizations.first, "en")
    }

    func testFixtureMapValidatorRejectsBeforeIO() throws {
        // B8: the throwing validator rejects before any I/O (non-loopback host,
        // wrong scheme, missing role, duplicate port). Its RED was a compile
        // failure (the function did not exist); build exit is recorded there.
        // Good map: must throw nothing.
        let good: [String: URL] = [
            "enrolled": URL(string: "https://127.0.0.1:60001")!,
            "foreign": URL(string: "https://127.0.0.1:60002")!,
            "untrusted": URL(string: "https://127.0.0.1:60003")!,
            "mismatch": URL(string: "https://127.0.0.1:60004")!,
            "expired": URL(string: "https://127.0.0.1:60005")!,
            "cleartext": URL(string: "http://127.0.0.1:60006")!,
            "unavailable": URL(string: "https://127.0.0.1:60007")!,
        ]
        XCTAssertNoThrow(try LoopbackHTTPSFixture.validateFixtureMap(good))
        // Non-loopback host.
        var bad = good; bad["enrolled"] = URL(string: "https://192.168.0.1:60001")!
        XCTAssertThrowsError(try LoopbackHTTPSFixture.validateFixtureMap(bad))
        // Wrong scheme for a non-cleartext role.
        bad = good; bad["enrolled"] = URL(string: "http://127.0.0.1:60001")!
        XCTAssertThrowsError(try LoopbackHTTPSFixture.validateFixtureMap(bad))
        // Wrong scheme for the cleartext role.
        bad = good; bad["cleartext"] = URL(string: "https://127.0.0.1:60006")!
        XCTAssertThrowsError(try LoopbackHTTPSFixture.validateFixtureMap(bad))
        // Missing role.
        bad = good; bad.removeValue(forKey: "foreign")
        XCTAssertThrowsError(try LoopbackHTTPSFixture.validateFixtureMap(bad))
        // Duplicate port.
        bad = good; bad["foreign"] = URL(string: "https://127.0.0.1:60001")!
        XCTAssertThrowsError(try LoopbackHTTPSFixture.validateFixtureMap(bad))
    }

    @MainActor
    func testSingleIPhoneSceneWithoutTransportExceptionsOrExternalSchemes() throws {
        let info = try XCTUnwrap(Bundle.main.infoDictionary)

        XCTAssertEqual(Bundle.main.infoDictionary?["CFBundleDisplayName"] as? String, "DSH Mobile")
        XCTAssertNil(Bundle.main.url(forResource: "DSHMobilePreview", withExtension: "entitlements"))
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

    /// B7: the test host never touches the production enrollment. At launch its window is
    /// in setup with no web view, on the state directory the scheme names. A record planted
    /// at the production path is not read when the scene connects, so no gateway is loaded
    /// from it; connecting is the same delegate method the launch uses. The production
    /// record, if one exists, is put back unchanged, and a store the planted record made is
    /// removed.
    @MainActor
    func testTestHostLaunchIsIsolatedFromProductionEnrollment() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let delegate = try XCTUnwrap(scene.delegate as? SceneDelegate)
        let launchedWindow = try XCTUnwrap(delegate.window)
        let launched = try XCTUnwrap(launchedWindow.rootViewController as? GatewayViewController)
        XCTAssertNil(launched.webView, "The test host must not open a gateway at launch")
        XCTAssertTrue(try launched.button("gateway.connect").previewIsVisible, "The launched window is in setup")
        XCTAssertEqual(try GatewayEnrollmentStore(fileURL: PreviewStateLocation.testHostFileURL).state(), .setup,
                       "The test host's own state directory holds no enrollment")

        let production = PreviewStateLocation.fileURL(stateDir: nil)
        let existed = FileManager.default.fileExists(atPath: production.path())
        let supportDirectory = production.deletingLastPathComponent().deletingLastPathComponent()
        let original = existed ? try Data(contentsOf: production) : nil
        let parentExisted = FileManager.default.fileExists(atPath: supportDirectory.path())
        addTeardownBlock { @MainActor in
            // The production record goes back exactly as it was.
            if let original { try original.write(to: production, options: .atomic) }
            else { try? FileManager.default.removeItem(at: production) }
            if !existed { try? FileManager.default.removeItem(at: production.deletingLastPathComponent()) }
            if !parentExisted { try? FileManager.default.removeItem(at: supportDirectory) }
        }
        let foreign = try XCTUnwrap(GatewayOrigin(rootInput: fixture.url(.foreign).absoluteString))
        try? FileManager.default.removeItem(at: production)
        let planted = try GatewayEnrollmentStore(fileURL: production).enroll(foreign)
        XCTAssertEqual(try GatewayEnrollmentStore(fileURL: production).state(), .enrolled(planted),
                       "The record at the production path is a valid enrollment")

        let before = try await fixture.requests(.foreign, "/").count
        XCTAssertEqual(before, 0, "No test requests the foreign root, so a load of the planted record would be the first")
        // UIKit owns ConnectionOptions. Use the same connection path without inventing an
        // uninitialized UIKit object for a normal launch with no Home Screen shortcut.
        let connecting = SceneDelegate()
        connecting.connect(scene, shortcut: nil)
        let plantedWindow = try XCTUnwrap(connecting.window)
        XCTAssertTrue(plantedWindow !== launchedWindow, "The delegate mounted a window for the connection")
        let root = try XCTUnwrap(plantedWindow.rootViewController as? GatewayViewController)
        // Leave room for a launch-time load to reach the fixture: on a cold host WebKit's
        // first content process takes a moment before the request is even sent.
        try await Task.sleep(for: .seconds(4))
        let after = try await fixture.requests(.foreign, "/").count
        XCTAssertEqual(after - before, 0, "The test host must not load a record saved at the production path")
        XCTAssertNil(root.webView, "The planted production record was not enrolled by the test host")
        XCTAssertTrue(try root.button("gateway.connect").previewIsVisible, "The connected window stays in setup")

        // Restore the launched window and end the one this connection created. A store is
        // removed only if the planted record made a web view: enumerating WebKit's stores
        // in a process that never initialized WebKit crashes (iOS 27.2), and no view means
        // no store to remove.
        weak var plantedView = root.webView
        let madeAStore = plantedView != nil
        root.retireOwner()
        plantedWindow.isHidden = true
        launchedWindow.makeKeyAndVisible()
        if plantedView != nil { try await waitForPreview { plantedView == nil } }
        if madeAStore {
            let state = try PreviewStateFixture(self)
            state.cleanUp(planted.storeID, in: self)
        }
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
