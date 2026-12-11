import UIKit
import WebKit
import XCTest
@testable import DSHMobilePreview

final class GatewayRecoveryTests: XCTestCase {
    @MainActor
    func testRetryReturnsToPairingPageExactlyOnce() async throws {
        let (fixture, controller) = try enrolledController()
        defer { controller.retireOwner() }
        let web = try XCTUnwrap(controller.webView)
        try await waitForPreview { web.title == "Enrolled" }
        _ = try await web.evaluateJavaScript("window.fixtureDocument = 'before-404'; null")
        let path = "/mobile-access/pair"
        try await fixture.setPairingOpen(false)
        let before = try await fixture.requests(.enrolled, path).count
        let roots = try await fixture.requests(.enrolled, "/").count
        web.load(URLRequest(url: fixture.url(.enrolled, path)))
        let notice = "Open pairing on your computer, then try again."
        try await waitForPreview { controller.notice == notice }
        let label = try XCTUnwrap(controller.view.previewSubview("gateway.notice", of: UILabel.self))
        XCTAssertFalse(label.isHidden)
        XCTAssertTrue(label.isAccessibilityElement)
        XCTAssertEqual(label.text, notice)
        let oldMarker = try await web.evaluateJavaScript("window.fixtureDocument") as? String
        XCTAssertEqual(oldMarker, "before-404", "The canceled response must not display its body")
        XCTAssertEqual(web.title, "Enrolled")
        let first = try await fixture.requests(.enrolled, path)
        XCTAssertEqual(first.dropFirst(before).map(\.method), ["GET"])

        try await fixture.setPairingOpen(true)
        let control = try controller.button("gateway.retry")
        XCTAssertTrue(control.isEnabled)
        control.sendActions(for: .touchUpInside)
        control.sendActions(for: .touchUpInside)
        try await waitForPreview { web.title == "Pairing Open" }
        XCTAssertNil(controller.notice)
        let actual = try await fixture.requests(.enrolled, path)
        XCTAssertEqual(actual.dropFirst(before).map(\.method), ["GET", "GET"])
        let afterRoots = try await fixture.requests(.enrolled, "/").count
        XCTAssertEqual(afterRoots, roots, "Pairing retry must not reload the root")
    }

    @MainActor
    func testWarmResumeDoesNotLoad() async throws {
        let (fixture, controller) = try enrolledController()
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let delegate = try XCTUnwrap(scene.delegate as? SceneDelegate)
        let window = try XCTUnwrap(delegate.window)
        let previous = window.rootViewController
        window.rootViewController = controller
        defer {
            controller.retireOwner()
            window.rootViewController = previous
            delegate.window = window
        }
        controller.view.layoutIfNeeded()
        let web = try XCTUnwrap(controller.webView)
        try await waitForPreview { web.title == "Enrolled" }
        _ = try await web.evaluateJavaScript("""
            const draft = document.createElement('textarea');
            draft.id = 'fixture-draft'; draft.value = 'unfinished fixture text';
            document.body.append(draft); window.fixtureDocument = 'warm-document'; null
            """)
        let before = try await fixture.requests(.enrolled, "/").count
        var invalidations = 0
        controller.onDocumentInvalidated = { invalidations += 1 }

        let presented = UIViewController()
        presented.modalPresentationStyle = .overFullScreen
        presented.view.backgroundColor = .clear
        let pickerControl = UIButton(type: .system)
        pickerControl.setTitle("Test-owned presented control", for: .normal)
        pickerControl.frame = CGRect(x: 12, y: 100, width: 250, height: 50)
        presented.view.addSubview(pickerControl)
        await withCheckedContinuation { continuation in
            controller.present(presented, animated: false) { continuation.resume() }
        }
        delegate.sceneWillResignActive(scene)
        let shield = try XCTUnwrap(controller.view.previewSubview("gateway.privacyShield", of: UIView.self))
        let content = try XCTUnwrap(controller.view.previewSubview("gateway.content", of: UIView.self))
        XCTAssertFalse(shield.isHidden)
        XCTAssertTrue(shield.isOpaque)
        XCTAssertEqual(shield.alpha, 1)
        XCTAssertTrue(content.accessibilityElementsHidden)
        let webCenter = web.convert(CGPoint(x: web.bounds.midX, y: web.bounds.midY), to: controller.view)
        XCTAssertTrue(shield.frame.contains(webCenter))
        XCTAssertTrue(controller.view.hitTest(webCenter, with: nil) === shield)
        XCTAssertTrue(controller.presentedViewController === presented)
        XCTAssertTrue(presented.view.window === window)
        let controlCenter = pickerControl.convert(CGPoint(x: pickerControl.bounds.midX, y: pickerControl.bounds.midY), to: window)
        XCTAssertTrue(window.hitTest(controlCenter, with: nil) === pickerControl, "The shield must sit below the presented control")
        XCTAssertFalse(pickerControl.accessibilityElementsHidden)

        delegate.sceneDidBecomeActive(scene)
        XCTAssertTrue(shield.isHidden)
        XCTAssertFalse(content.accessibilityElementsHidden)
        XCTAssertTrue(controller.webView === web)
        XCTAssertTrue(controller.presentedViewController === presented)
        let retainedDraft = try await web.evaluateJavaScript("document.getElementById('fixture-draft')?.value") as? String
        let marker = try await web.evaluateJavaScript("window.fixtureDocument") as? String
        XCTAssertEqual(retainedDraft, "unfinished fixture text")
        XCTAssertEqual(marker, "warm-document")
        let after = try await fixture.requests(.enrolled, "/").count
        XCTAssertEqual(after, before)
        XCTAssertEqual(invalidations, 0)

        // Disconnect is different from a warm activation: retire the living owner only.
        delegate.sceneDidDisconnect(scene)
        XCTAssertEqual(invalidations, 1)
        XCTAssertNil(controller.webView)
        XCTAssertNotNil(web.configuration.websiteDataStore.identifier)
    }

    @MainActor
    func testTerminationEventWaitsForExplicitRetry() async throws {
        let (fixture, controller) = try enrolledController()
        defer { controller.retireOwner() }
        let web = try XCTUnwrap(controller.webView)
        try await waitForPreview { web.title == "Enrolled" }
        _ = try await web.evaluateJavaScript("window.fixturePriorProcess = true; null")
        let prior = try await fixture.requests(.enrolled, "/").count
        var invalidations = 0
        controller.onDocumentInvalidated = { invalidations += 1 }
        // Inject the actual delegate entry point, not OS process reclamation.
        web.navigationDelegate?.webViewWebContentProcessDidTerminate?(web)
        XCTAssertEqual(invalidations, 1)
        XCTAssertEqual(controller.notice, "The gateway page stopped. Try loading it again.")
        controller.coverForInactivity()
        controller.uncoverAfterActivation()
        let unchanged = try await fixture.requests(.enrolled, "/").count
        XCTAssertEqual(unchanged, prior)
        try controller.button("gateway.retry").sendActions(for: .touchUpInside)
        try await waitForPreview { web.title == "Enrolled" && controller.notice == nil && !web.isLoading }
        let marker = try await web.evaluateJavaScript("typeof window.fixturePriorProcess") as? String
        XCTAssertEqual(marker, "undefined", "Explicit retry replaced the test document")
        let requests = try await fixture.requests(.enrolled, "/")
        XCTAssertEqual(requests.dropFirst(prior).map(\.method), ["GET"])
    }

    @MainActor
    func testCommitAndResetInvalidateStaleRetry() throws {
        let origin = try XCTUnwrap(GatewayOrigin(rootInput: "https://example.test:9443/"))
        var requests: [URLRequest] = []
        let recovery = GatewayRecovery(origin: origin) { requests.append($0) }
        recovery.receive(.failed(.http(status: 404), retry: .pairingPage))
        recovery.explicitRetry(.root)
        XCTAssertTrue(requests.isEmpty, "An unrelated or stale target cannot borrow the current retry")
        recovery.receive(.committedMainDocument)
        recovery.explicitRetry(.pairingPage)
        XCTAssertTrue(requests.isEmpty)
        recovery.receive(.failed(.load, retry: .root))
        recovery.reset()
        recovery.explicitRetry(.root)
        XCTAssertTrue(requests.isEmpty)
        recovery.receive(.failed(.http(status: 404), retry: .pairingPage))
        recovery.receive(.acceptedMainDocumentNavigation) // May not be followed by any callback.
        recovery.explicitRetry(.pairingPage)
        XCTAssertNil(recovery.notice)
        XCTAssertTrue(requests.isEmpty)
        recovery.receive(.failed(.load, retry: .root))
        recovery.explicitRetry(.root)
        recovery.explicitRetry(.root)
        XCTAssertEqual(requests.map(\.httpMethod), ["GET"])
        XCTAssertEqual(requests.first?.url?.absoluteString, "https://example.test:9443/")
    }

    @MainActor
    func testBuiltCatalogContainsAllNativeStringsInEightLocales() throws {
        let locales = ["it", "en", "zh", "ja", "ko", "es", "fr", "de"]
        let required = ["Gateway address", "Connect", "Forget Gateway", "Try Again",
                        "Connect only to a gateway whose operator you trust.",
                        "Open pairing on your computer, then try again.",
                        "Downloads are not available in this preview. Use Safari or the Home Screen app to download this file."]
        var keys: Set<String>?
        for locale in locales {
            let directory = try XCTUnwrap(Bundle.main.url(forResource: locale, withExtension: "lproj"), locale)
            let data = try Data(contentsOf: directory.appending(path: "Localizable.strings"))
            let strings = try XCTUnwrap(PropertyListSerialization.propertyList(from: data, format: nil) as? [String: String])
            for key in required { XCTAssertFalse(strings[key, default: ""].isEmpty, "Missing \(key) in \(locale)") }
            XCTAssertTrue(strings.values.allSatisfy { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty })
            if let keys { XCTAssertEqual(Set(strings.keys), keys, "Catalog coverage in \(locale)") }
            keys = Set(strings.keys)
        }
    }

    @MainActor
    private func enrolledController() throws -> (LoopbackHTTPSFixture, GatewayViewController) {
        let fixture = try LoopbackHTTPSFixture.load()
        let state = try PreviewStateFixture(self)
        let store = GatewayEnrollmentStore(fileURL: state.file)
        let enrollment = try store.enroll(state.origin(fixture))
        state.cleanUp(enrollment.storeID, in: self)
        let controller = GatewayViewController(store: store)
        controller.loadViewIfNeeded()
        controller.uncoverAfterActivation()
        return (fixture, controller)
    }
}
