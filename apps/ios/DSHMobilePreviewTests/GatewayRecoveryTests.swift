import UIKit
import WebKit
import XCTest
@testable import DSHMobilePreview

final class GatewayRecoveryTests: XCTestCase {
    /// B1: an old informational storage notice must not mask a later navigation failure and
    /// its Try Again. The failing retirement write leaves exactly that: "Could not save this
    /// change. The gateway is still enrolled.", a notice with no storage retry, next to the
    /// still-enrolled live web view. The next accepted navigation clears it, so the
    /// navigation failure and its Retry show. A notice that carries a storage Retry is kept
    /// until that Retry succeeds; it is shown only with the web view gone, so no navigation
    /// can arrive before it.
    @MainActor
    func testAcceptedNavigationClearsInformationalStorageNotice() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        let state = try PreviewStateFixture(self)
        let enrollment = try GatewayEnrollmentStore(fileURL: state.file).enroll(state.origin(fixture))
        state.cleanUp(enrollment.storeID, in: self)
        let failing = GatewayEnrollmentStore(fileURL: state.file, writeState: { _, _ in throw StorageFailure.write },
                                             removeStore: { _ in XCTFail("No removal after a failed retirement write") })
        let controller = GatewayViewController(store: failing)
        let installed = try mountPreview(controller)
        defer { installed.restore() }
        controller.uncoverAfterActivation()
        let web = try XCTUnwrap(controller.webView)
        try await waitForPreview { web.title == "Enrolled" && web.isLoading == false }

        // Forget cannot be saved: the gateway stays enrolled with an informational notice.
        let retry = try controller.button("gateway.retry")
        try await controller.forgetConfirmationButton().sendActions(for: .touchUpInside)
        try await waitForPreview { controller.presentedViewController == nil }
        XCTAssertEqual(controller.notice, "Could not save this change. The gateway is still enrolled.")
        XCTAssertTrue(retry.isHidden, "An informational storage notice offers no retry")
        XCTAssertTrue(controller.webView === web, "The live document is kept")

        // A navigation failure arrives while that notice is shown.
        web.load(URLRequest(url: fixture.url(.enrolled, "/__preview/basic-auth")))
        try await waitForPreview { controller.notice == "Could not load this gateway page." }
        XCTAssertFalse(retry.isHidden, "The navigation failure must show its own Try Again")
        // The refused load's terminal report must not replace the failure either.
        await settle(.seconds(2)) { false }
        XCTAssertEqual(controller.notice, "Could not load this gateway page.")
        XCTAssertFalse(retry.isHidden)

        // One tap is one root GET of the gateway, and the page loads.
        let rootsBefore = try await fixture.requests(.enrolled, "/").count
        retry.sendActions(for: .touchUpInside)
        try await waitForPreview { web.title == "Enrolled" && web.isLoading == false && controller.notice == nil }
        let rootsAfter = try await fixture.requests(.enrolled, "/").count
        XCTAssertEqual(rootsAfter, rootsBefore + 1)
        XCTAssertTrue(retry.isHidden)
    }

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
        let notice = "Open Mobile Access on a signed-in computer, then try again."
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

    /// A reverse proxy answers 502 or 503 while the gateway starts. The first document then
    /// fails at the HTTP layer: the user needs the fixed root GET, not a dead end or Forget.
    @MainActor
    func testHTTPFailureOnTheFirstLoadOffersOneRootGETAndNeverReplaysAPost() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        let rootsBefore = try await fixture.requests(.unavailable, "/").count
        let postsBefore = try await fixture.requests(.unavailable, "/__preview/form-unavailable/result").count
        let (_, controller) = try enrolledController(at: .unavailable)
        defer { controller.retireOwner() }
        let web = try XCTUnwrap(controller.webView)
        func roots() async throws -> [String] { try await fixture.requests(.unavailable, "/").dropFirst(rootsBefore).map(\.method) }
        try await awaitRequests(fixture, .unavailable, "/", rootsBefore + 1)
        // A cold start waits for WebKit's first content process; the refusal arrives after it.
        await settle(.seconds(2)) { false }
        let loadFailure = "Could not load this gateway page."
        let retry = try controller.button("gateway.retry")
        XCTAssertEqual(controller.notice, loadFailure)
        XCTAssertFalse(retry.isHidden, "An HTTP failure must offer the fixed root GET")
        let cold = try await roots()
        XCTAssertEqual(cold, ["GET"], "One document request before the user acts")

        // The gateway comes up: one tap sequence is one root GET, and the page loads.
        try await fixture.setRootStatus(200)
        retry.sendActions(for: .touchUpInside)
        retry.sendActions(for: .touchUpInside)
        try await waitForPreview { web.title == "Enrolled" && web.isLoading == false }
        XCTAssertNil(controller.notice)
        XCTAssertTrue(retry.isHidden)
        let recovered = try await roots()
        XCTAssertEqual(recovered, ["GET", "GET"])

        // A failed form submission retries with the root GET, never with a replay of the POST.
        web.load(URLRequest(url: fixture.url(.unavailable, "/__preview/form-unavailable")))
        try await waitForPreview { web.title == "Fixture Form" && web.isLoading == false }
        _ = try await web.evaluateJavaScript("document.querySelector('button').click(); null")
        try await waitForPreview { controller.notice == loadFailure }
        XCTAssertFalse(retry.isHidden)
        retry.sendActions(for: .touchUpInside)
        try await waitForPreview { web.title == "Enrolled" && web.isLoading == false }
        let posts = try await fixture.requests(.unavailable, "/__preview/form-unavailable/result").dropFirst(postsBefore).map(\.method)
        XCTAssertEqual(posts, ["POST"], "Try Again is one root GET, never a replay of the failed POST")
        let retried = try await roots()
        XCTAssertEqual(retried, ["GET", "GET", "GET"])
        XCTAssertNil(controller.notice)
        XCTAssertTrue(retry.isHidden)
    }

    /// A gateway that asks for HTTP authentication answers the first load with 401. Without a
    /// challenge handler nothing can satisfy it, so the page stays blank: the user must still get
    /// the notice and the fixed root GET, not a blank area with only Forget.
    @MainActor
    func testAuthChallengeOnTheFirstLoadOffersTheRootGET() async throws {
        let control = try LoopbackHTTPSFixture.load()
        try await control.setRootStatus(401)
        addTeardownBlock { @MainActor in try await LoopbackHTTPSFixture.load().setRootStatus(503) }
        let rootsBefore = try await control.requests(.unavailable, "/").count
        let (fixture, controller) = try enrolledController(at: .unavailable)
        defer { controller.retireOwner() }
        let web = try XCTUnwrap(controller.webView)
        func roots() async throws -> [String] { try await fixture.requests(.unavailable, "/").dropFirst(rootsBefore).map(\.method) }
        try await awaitRequests(fixture, .unavailable, "/", rootsBefore + 1)
        await settle(.seconds(2)) { false }
        let retry = try controller.button("gateway.retry")
        print("Challenged first load on \(ProcessInfo.processInfo.operatingSystemVersionString): " +
              "notice \(controller.notice ?? "nil"), Try Again hidden \(retry.isHidden), " +
              "title \(web.title ?? "nil"), address \(web.url?.absoluteString ?? "nil")")
        XCTAssertEqual(controller.notice, "Could not load this gateway page.")
        XCTAssertFalse(retry.isHidden, "An HTTP authentication request must offer the fixed root GET")
        // WebKit can send the challenged request more than once before the refusal completes.
        let cold = try await roots()
        print("Challenged first load: \(cold.count) root request(s) before the user acts")

        try await fixture.setRootStatus(200)
        retry.sendActions(for: .touchUpInside)
        retry.sendActions(for: .touchUpInside)
        try await waitForPreview { web.title == "Enrolled" && web.isLoading == false }
        XCTAssertNil(controller.notice)
        XCTAssertTrue(retry.isHidden)
        let afterRetry = try await roots()
        XCTAssertEqual(afterRetry, cold + ["GET"], "One tap sequence is one more root GET")

        // A transport WebKit retries internally ends with its own failure notice, not a stuck cancelled one.
        let networkFailure = "Could not reach the gateway. Check your connection and try again."
        web.load(URLRequest(url: fixture.url(.unavailable, "/__preview/disconnect")))
        try await waitForPreview { controller.notice == networkFailure }
        await settle(.seconds(2)) { false }
        XCTAssertEqual(controller.notice, networkFailure)
        XCTAssertFalse(retry.isHidden)
    }

    /// WebKit reports the navigation this app refused once that navigation has stopped. The
    /// report must not overwrite the refusal with a failure and a Retry.
    @MainActor
    func testRefusedRedirectLeavesTheRefusalAsTheFinalNotice() async throws {
        let (fixture, controller) = try enrolledController()
        defer { controller.retireOwner() }
        let web = try XCTUnwrap(controller.webView)
        try await waitForPreview { web.title == "Enrolled" && web.isLoading == false }
        web.load(URLRequest(url: fixture.url(.enrolled, "/__preview/redirect-foreign")))
        let refusal = "This page could not be opened in the preview."
        try await waitForPreview { controller.notice == refusal }
        // The terminal callback for the refused navigation arrives after the policy decision.
        await settle(.seconds(2)) { false }
        XCTAssertEqual(controller.notice, refusal)
        XCTAssertTrue(try controller.button("gateway.retry").isHidden, "A refused link offers no retry")
        XCTAssertEqual(web.title, "Enrolled")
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
        // B5: every key the source uses, pinned here by name, must exist with a
        // non-empty value in every locale. The trust runner's source-versus-catalog audit
        // owns the list's completeness against the Swift sources; this runtime check makes a
        // key that is missing everywhere fail the built product too.
        let required = [
            "Cancel", "Choose Files", "Connect", "Connect only to a gateway whose operator you trust.",
            "Continue", "Could not establish a trusted HTTPS connection to the gateway.",
            "Could not load this gateway page.", "Could not reach the gateway. Check your connection and try again.",
            "Could not read the saved gateway setup.", "Could not remove this gateway’s website data. Try again.",
            "Could not save the gateway setup.", "Could not save this change. The gateway is still enrolled.", "Done",
            "Downloads are not available in this preview. Use Safari or the Home Screen app to download this file.",
            "Enter an HTTPS gateway address without a path, query, or sign-in details.",
            "Enter the HTTPS address of your gateway. Sign-in and pairing happen on the gateway.",
            "Forget Gateway", "Forget Gateway…", "Gateway address", "Gateway Settings",
            "Open Mobile Access on a signed-in computer, then try again.",
            "Remove this gateway and its website data from this app? This does not change your account on the gateway.",
            "Removing this gateway’s website data…", "Take Photo", "The gateway page stopped. Try loading it again.",
            "This page could not be opened in the preview.", "Try Again",
        ]
        XCTAssertEqual(required.count, 27)
        var keys: Set<String>?
        var catalogKeys: Set<String> = []
        for locale in locales {
            let directory = try XCTUnwrap(Bundle.main.url(forResource: locale, withExtension: "lproj"), locale)
            let data = try Data(contentsOf: directory.appending(path: "Localizable.strings"))
            let strings = try XCTUnwrap(PropertyListSerialization.propertyList(from: data, format: nil) as? [String: String])
            for key in required { XCTAssertFalse(strings[key, default: ""].isEmpty, "Missing \(key) in \(locale)") }
            XCTAssertTrue(strings.values.allSatisfy { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty })
            catalogKeys.formUnion(strings.keys)
            if let keys { XCTAssertEqual(Set(strings.keys), keys, "Catalog coverage in \(locale)") }
            keys = Set(strings.keys)
        }
        // The built catalog holds exactly the keys the source uses: nothing missing, nothing extra.
        XCTAssertEqual(catalogKeys, Set(required), "The runtime catalog must match the 27 keys the source uses")
    }

    /// Bounded wait until the fixture has recorded `count` requests; assert the count afterwards.
    @MainActor
    private func awaitRequests(_ fixture: LoopbackHTTPSFixture, _ server: LoopbackHTTPSFixture.Server,
                               _ path: String, _ count: Int) async throws {
        let deadline = ContinuousClock.now + .seconds(8)
        while true {
            let recorded = try await fixture.requests(server, path).count
            if recorded >= count { return }
            guard ContinuousClock.now < deadline else { return }
            try await Task.sleep(for: .milliseconds(20))
        }
    }

    /// Bounded wait that reports nothing; assert the state afterwards so a miss names the real expectation.
    @MainActor
    private func settle(_ seconds: Duration = .seconds(1), until ready: @escaping @MainActor () -> Bool) async {
        let deadline = ContinuousClock.now + seconds
        while !ready(), ContinuousClock.now < deadline { try? await Task.sleep(for: .milliseconds(20)) }
    }

    @MainActor
    private func enrolledController(at server: LoopbackHTTPSFixture.Server = .enrolled) throws -> (LoopbackHTTPSFixture, GatewayViewController) {
        let fixture = try LoopbackHTTPSFixture.load()
        let state = try PreviewStateFixture(self)
        let store = GatewayEnrollmentStore(fileURL: state.file)
        let enrollment = try store.enroll(state.origin(fixture, server))
        state.cleanUp(enrollment.storeID, in: self)
        let controller = GatewayViewController(store: store)
        controller.loadViewIfNeeded()
        controller.uncoverAfterActivation()
        return (fixture, controller)
    }
}

private enum StorageFailure: Error { case write }
