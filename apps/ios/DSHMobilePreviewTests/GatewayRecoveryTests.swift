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
        let failing = GatewayEnrollmentStore(fileURL: state.file, writeState: { _, _ in throw StorageFailure.write },
                                             removeStore: { _ in XCTFail("No removal after a failed retirement write") })
        let controller = GatewayViewController(store: failing)
        let installed = try mountPreview(controller)
        defer { installed.restore() }
        state.cleanUp(enrollment.storeID, store: controller.webView?.configuration.websiteDataStore, in: self)
        controller.uncoverAfterActivation()
        let web = try XCTUnwrap(controller.webView)
        try await waitForPreview { web.title == "Enrolled" && web.isLoading == false }

        // Forget cannot be saved: the gateway stays enrolled with an informational notice.
        let retry = try controller.button("gateway.retry")
        let dismiss = try controller.button("gateway.dismiss")
        try await controller.forgetConfirmationButton().sendActions(for: .touchUpInside)
        try await waitForPreview { controller.presentedViewController == nil }
        XCTAssertEqual(controller.notice, "Could not save this change. The gateway is still enrolled.")
        XCTAssertTrue(retry.isHidden, "An informational storage notice offers no retry")
        XCTAssertTrue(dismiss.isHidden, "An informational storage notice must not show Dismiss")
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

        // A failed-Forget notice must not hide Try Again or make a retryable failure dismissible.
        web.load(URLRequest(url: fixture.url(.enrolled, "/__preview/basic-auth")))
        try await waitForPreview { controller.notice == "Could not load this gateway page." }
        XCTAssertFalse(retry.isHidden)
        XCTAssertTrue(dismiss.isHidden)
        try await controller.forgetConfirmationButton().sendActions(for: .touchUpInside)
        try await waitForPreview { controller.presentedViewController == nil }
        XCTAssertEqual(controller.notice, "Could not save this change. The gateway is still enrolled.")
        XCTAssertTrue(retry.previewIsVisible, "A failed Forget must not hide the navigation retry")
        XCTAssertTrue(dismiss.isHidden, "A failed Forget must keep Dismiss hidden")
        dismiss.sendActions(for: .touchUpInside)
        XCTAssertEqual(controller.notice, "Could not save this change. The gateway is still enrolled.")
        let rootsBeforeMasked = try await fixture.requests(.enrolled, "/").count
        retry.sendActions(for: .touchUpInside)
        XCTAssertNil(controller.notice, "Retry clears the storage notice synchronously")
        try await waitForPreview { web.title == "Enrolled" && web.isLoading == false && controller.notice == nil }
        let rootsAfterMasked = try await fixture.requests(.enrolled, "/").count
        XCTAssertEqual(rootsAfterMasked, rootsBeforeMasked + 1, "Hidden Dismiss must not erase masked retryable recovery")

        // Termination need not follow any accepted navigation; it still supersedes a failed Forget.
        try await controller.forgetConfirmationButton().sendActions(for: .touchUpInside)
        try await waitForPreview { controller.presentedViewController == nil }
        XCTAssertEqual(controller.notice, "Could not save this change. The gateway is still enrolled.")
        web.navigationDelegate?.webViewWebContentProcessDidTerminate?(web)
        XCTAssertEqual(controller.notice, "The gateway page stopped. Try loading it again.")
        XCTAssertTrue(retry.previewIsVisible)
        XCTAssertTrue(dismiss.isHidden)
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
        let notice = "Open a pairing window in Mobile Access on a signed-in computer, then try again."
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
        // The `unavailable` root starts at 503; set it explicitly so a previous test's
        // teardown cannot leave this test observing an already-recovered gateway.
        try await fixture.setRootStatus(503)
        addTeardownBlock { @MainActor in try await LoopbackHTTPSFixture.load().setRootStatus(503) }
        let rootsBefore = try await fixture.requests(.unavailable, "/").count
        let postsBefore = try await fixture.requests(.unavailable, "/__preview/form-unavailable/result").count
        let (_, controller) = try enrolledController(at: .unavailable)
        defer { controller.retireOwner() }
        let web = try XCTUnwrap(controller.webView)
        func roots() async throws -> [String] { try await fixture.requests(.unavailable, "/").dropFirst(rootsBefore).map(\.method) }
        try await awaitRequests(fixture, .unavailable, "/", rootsBefore + 1)
        // A cold start waits for WebKit's first content process; the failure notice arrives
        // only once the load has finished. Reach the terminal state before the stability check.
        let loadFailure = "Could not load this gateway page."
        let retry = try controller.button("gateway.retry")
        try await waitForPreview { controller.notice == loadFailure && !retry.isHidden && !web.isLoading }
        // Then prove the terminal report cannot replace the failure with something else.
        await settle(.seconds(2)) { false }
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
        try await waitForPreview { controller.notice == "Could not load this gateway page." && !web.isLoading }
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

        // Without an initial receipt, a later retry alone cannot prove the challenged request arrived.
        let unrequestedPath = "/__preview/no-receipt"
        do {
            try await awaitRequests(fixture, .unavailable, unrequestedPath, 1, timeout: .zero)
            XCTFail("An insufficient receipt count must throw")
        } catch {
            XCTAssertEqual(error.localizedDescription,
                           "Timed out waiting for fixture requests at /__preview/no-receipt: expected at least 1, observed 0.")
        }

        // An in-flight read can return enough receipts and still be too late. Advance a
        // controlled clock inside that read so the assertion does not depend on host timing.
        let start = ContinuousClock.now
        let budget = Duration.seconds(1)
        var current = start
        do {
            try await awaitRequestCount(unrequestedPath, 1, timeout: budget, now: { current }) { deadline in
                XCTAssertEqual(deadline, start + budget, "The read shares the polling deadline")
                current = start + budget + .milliseconds(1)
                return 1
            }
            XCTFail("A matching receipt returned after the deadline must throw")
        } catch {
            XCTAssertEqual(error.localizedDescription,
                           "Timed out waiting for fixture requests at /__preview/no-receipt: expected at least 1, observed 1.")
        }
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
    func testRefusalBeforeAnyDocumentCommitsOffersGatewaySettingsInsteadOfDismiss() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        try await fixture.setRootStatus(503)
        let rootsBefore = try await fixture.requests(.unavailable, "/").count
        let state = try PreviewStateFixture(self)
        let store = GatewayEnrollmentStore(fileURL: state.file)
        let enrollment = try store.enroll(state.origin(fixture, .unavailable))
        let controller = GatewayViewController(store: store)
        let installed = try mountPreview(controller)
        defer { installed.restore() }
        controller.uncoverAfterActivation()
        let web = try XCTUnwrap(controller.webView)
        state.cleanUp(enrollment.storeID, store: web.configuration.websiteDataStore, in: self)
        // The unavailable root returns 503 without committing. The next attempt is refused
        // for leaving the origin, so there is still no document to dismiss the notice onto.
        try await waitForPreview({
            controller.notice == "Could not load this gateway page." && !web.isLoading
        }, message: {
            let rootsAfter = try? await fixture.requests(.unavailable, "/").count
            let rootDelta = rootsAfter.map { String($0 - rootsBefore) } ?? "unknown"
            return "rootGETDelta=\(rootDelta), notice=\(controller.notice ?? "nil"), isLoading=\(web.isLoading)"
        })
        web.load(URLRequest(url: fixture.url(.unavailable, "/__preview/redirect-foreign")))
        let refusal = "This page could not be opened in the preview."
        try await waitForPreview { controller.notice == refusal && !web.isLoading }

        let settings = try controller.button("gateway.settings")
        XCTAssertTrue(settings.previewIsVisible, "Settings is the in-app escape from a refused initial document")
        XCTAssertFalse(try controller.button("gateway.retry").previewIsVisible)
        let dismiss = try controller.button("gateway.dismiss")
        XCTAssertFalse(dismiss.previewIsVisible)
        dismiss.sendActions(for: .touchUpInside)
        XCTAssertEqual(controller.notice, refusal)

        settings.sendActions(for: .touchUpInside)
        let sheet = try XCTUnwrap(controller.presentedViewController, "The visible Settings button opens the sheet")
        try await waitForPreview { sheet.viewIfLoaded?.window != nil && !sheet.isBeingPresented }
        try XCTUnwrap(sheet.view.previewSubview("gateway.settingsDone", of: UIButton.self)).sendActions(for: .touchUpInside)
        try await waitForPreview { controller.presentedViewController == nil }
    }

    @MainActor
    func testRefusalNoticeShowsDismissAndClearsWithoutReloading() async throws {
        let (fixture, controller) = try enrolledController()
        let installed = try mountPreview(controller)
        defer { installed.restore() }
        controller.uncoverAfterActivation()
        let web = try XCTUnwrap(controller.webView)
        try await waitForPreview { web.title == "Enrolled" && !web.isLoading }
        _ = try await web.evaluateJavaScript("window.fixtureMarker = 'before-refusal'; null")
        let rootsBefore = try await fixture.requests(.enrolled, "/").count

        let retry = try controller.button("gateway.retry")
        let settings = try controller.button("gateway.settings")
        let dismiss = try controller.button("gateway.dismiss")
        XCTAssertTrue(dismiss.isHidden)

        // Foreign redirect refusal shows Dismiss with Retry and Gateway Settings hidden.
        web.load(URLRequest(url: fixture.url(.enrolled, "/__preview/redirect-foreign")))
        let refusal = "This page could not be opened in the preview."
        try await waitForPreview { controller.notice == refusal }
        controller.view.layoutIfNeeded()
        XCTAssertTrue(retry.isHidden, "A refusal notice offers no Retry")
        XCTAssertTrue(settings.isHidden, "A refusal notice does not show Gateway Settings")
        XCTAssertFalse(dismiss.isHidden, "A refusal notice must show Dismiss")
        XCTAssertTrue(dismiss.previewIsVisible)
        XCTAssertEqual(dismiss.configuration?.title, "Dismiss")
        controller.view.layoutIfNeeded()
        XCTAssertGreaterThan(web.convert(web.bounds, to: controller.view).minY,
                             controller.view.safeAreaLayoutGuide.layoutFrame.minY,
                             "The refusal banner sits above the page until it is dismissed")

        // Inactive shell ignores Dismiss taps.
        controller.coverForInactivity()
        dismiss.sendActions(for: .touchUpInside)
        XCTAssertEqual(controller.notice, refusal, "Inactive shell must ignore Dismiss")
        controller.uncoverAfterActivation()

        // Tapping Dismiss hides the notice and collapses chrome without reloading the page.
        dismiss.sendActions(for: .touchUpInside)
        XCTAssertNil(controller.notice)
        XCTAssertTrue(dismiss.isHidden)
        XCTAssertTrue(retry.isHidden)
        XCTAssertTrue(settings.isHidden)
        controller.view.layoutIfNeeded()
        XCTAssertEqual(web.convert(web.bounds, to: controller.view).minY,
                       controller.view.safeAreaLayoutGuide.layoutFrame.minY, accuracy: 0.5,
                       "Dismissing the notice should collapse chrome back to the top safe area")
        let markerAfterRefusal = try await web.evaluateJavaScript("window.fixtureMarker") as? String
        XCTAssertEqual(markerAfterRefusal, "before-refusal", "Dismissing must not reload the page")
        let rootsAfterDismiss = try await fixture.requests(.enrolled, "/").count
        XCTAssertEqual(rootsAfterDismiss, rootsBefore, "Dismissing must not load the gateway root")

        // Download refusal is also dismissible without reloading.
        web.load(URLRequest(url: fixture.url(.enrolled, "/__preview/attachment")))
        let downloadNotice = "Downloads are not available in this preview. Use Safari or the Home Screen app to download this file."
        try await waitForPreview { controller.notice == downloadNotice }
        XCTAssertTrue(retry.isHidden)
        XCTAssertFalse(dismiss.isHidden)
        dismiss.sendActions(for: .touchUpInside)
        XCTAssertNil(controller.notice)
        XCTAssertTrue(dismiss.isHidden)
        let markerAfterDownload = try await web.evaluateJavaScript("window.fixtureMarker") as? String
        XCTAssertEqual(markerAfterDownload, "before-refusal")
        let rootsAfterDownload = try await fixture.requests(.enrolled, "/").count
        XCTAssertEqual(rootsAfterDownload, rootsBefore, "Dismissing must not load the gateway root")

        // Retryable failures show Retry and Gateway Settings while keeping Dismiss hidden.
        web.load(URLRequest(url: fixture.url(.enrolled, "/__preview/basic-auth")))
        try await waitForPreview { controller.notice == "Could not load this gateway page." }
        XCTAssertFalse(retry.isHidden)
        XCTAssertFalse(settings.isHidden)
        XCTAssertTrue(dismiss.isHidden, "Retryable failures must not show Dismiss")
        dismiss.sendActions(for: .touchUpInside)
        XCTAssertEqual(controller.notice, "Could not load this gateway page.", "Hidden Dismiss must not clear a retryable notice")

        // When Forget write fails (storageNotice set) while a navigation retry is active,
        // Gateway Settings must remain visible so the user is not forced to the Home Screen shortcut.
        let failWriteState = try PreviewStateFixture(self)
        let failWriteStore = GatewayEnrollmentStore(fileURL: failWriteState.file, writeState: { data, url in
            let text = String(data: data, encoding: .utf8) ?? ""
            if text.contains("\"retiring\"") {
                throw NSError(domain: "TestWrite", code: 1)
            }
            try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            try data.write(to: url, options: .atomic)
        })
        let failEnrollment = try failWriteStore.enroll(failWriteState.origin(fixture))
        let failController = GatewayViewController(store: failWriteStore)
        let failInstalled = try mountPreview(failController)
        defer { failController.retireOwner(); failInstalled.restore() }
        failController.uncoverAfterActivation()
        let failWeb = try XCTUnwrap(failController.webView)
        failWriteState.cleanUp(failEnrollment.storeID, store: failWeb.configuration.websiteDataStore, in: self)
        try await waitForPreview { failWeb.title == "Enrolled" && !failWeb.isLoading }
        failWeb.load(URLRequest(url: fixture.url(.enrolled, "/__preview/basic-auth")))
        try await waitForPreview { failController.notice == "Could not load this gateway page." }
        let failConfirm = try await failController.forgetConfirmationButton()
        failConfirm.sendActions(for: .touchUpInside)
        try await waitForPreview { failController.notice == "Could not save this change. The gateway is still enrolled." }
        XCTAssertFalse(try failController.button("gateway.settings").isHidden,
                       "Gateway Settings must remain visible when Forget write fails during an active navigation retry")
        XCTAssertFalse(try failController.button("gateway.retry").isHidden)
        XCTAssertTrue(try failController.button("gateway.dismiss").isHidden)

        // A refused same-origin new window while a main-document Retry is active must preserve
        // the pending Retry and its target instead of wiping them.
        addTeardownBlock { try? await fixture.setPairingOpen(false) }
        try await fixture.setPairingOpen(false)
        let pair404Before = try await fixture.requests(.enrolled, "/mobile-access/pair").count
        web.load(URLRequest(url: fixture.url(.enrolled, "/mobile-access/pair")))
        let pairNotice = "Open a pairing window in Mobile Access on a signed-in computer, then try again."
        try await waitForPreview { controller.notice == pairNotice && !web.isLoading }
        XCTAssertFalse(retry.isHidden)
        XCTAssertFalse(settings.isHidden)
        let popupRequestsBefore = try await fixture.requests(.enrolled, "/__preview/window-target").count
        _ = try await web.evaluateJavaScript("window.open('/__preview/window-target', '_blank'); null")
        try await settle { false }
        let popupRequestsAfter = try await fixture.requests(.enrolled, "/__preview/window-target").count
        XCTAssertEqual(popupRequestsAfter, popupRequestsBefore, "Same-origin popup must be refused")
        XCTAssertEqual(controller.notice, pairNotice, "Refused popup must not wipe active main-document retry notice")
        XCTAssertFalse(retry.isHidden, "Refused popup must keep active Try Again visible")
        XCTAssertFalse(settings.isHidden)
        XCTAssertTrue(dismiss.isHidden)
        retry.sendActions(for: .touchUpInside)
        try await waitForPreview { !web.isLoading }
        let pair404After = try await fixture.requests(.enrolled, "/mobile-access/pair").count
        XCTAssertEqual(pair404After, pair404Before + 2, "Preserved Retry must still target the pairing page")
    }

    @MainActor
    func testSetupValidationNoticeDoesNotShowDismissButton() throws {
        let state = try PreviewStateFixture(self)
        do {
            let store = GatewayEnrollmentStore(fileURL: state.file)
            let controller = GatewayViewController(store: store)
            let installed = try mountPreview(controller)
            defer { installed.restore() }
            controller.uncoverAfterActivation()

            let input = try XCTUnwrap(controller.view.previewSubview("gateway.addressInput", of: UITextField.self))
            let connect = try controller.button("gateway.connect")
            let dismiss = try controller.button("gateway.dismiss")
            let retry = try controller.button("gateway.retry")
            let settings = try controller.button("gateway.settings")

            input.text = "http://insecure.example/"
            connect.sendActions(for: .touchUpInside)
            let validationNotice = "Enter an HTTPS gateway address without a path, query, or sign-in details."
            XCTAssertEqual(controller.notice, validationNotice)
            XCTAssertTrue(dismiss.isHidden, "Setup validation notices must not show Dismiss")
            XCTAssertTrue(retry.isHidden)
            XCTAssertTrue(settings.isHidden)

            // Programmatic tap on hidden Dismiss must not clear setup validation.
            dismiss.sendActions(for: .touchUpInside)
            XCTAssertEqual(controller.notice, validationNotice)
        }

        // Corrupt enrollment state shows Retry, never Dismiss.
        try Data("{\"phase\":\"enrolled\",\"storeID\":\"not-a-uuid\"}".utf8).write(to: state.file, options: .atomic)
        let corrupt = GatewayViewController(store: GatewayEnrollmentStore(fileURL: state.file))
        let corruptInstalled = try mountPreview(corrupt)
        defer { corruptInstalled.restore() }
        corrupt.uncoverAfterActivation()
        XCTAssertEqual(corrupt.notice, "Could not read the saved gateway setup.")
        XCTAssertFalse(try corrupt.button("gateway.retry").isHidden)
        XCTAssertTrue(try corrupt.button("gateway.dismiss").isHidden, "Retryable storage error must not show Dismiss")
        XCTAssertTrue(try corrupt.button("gateway.settings").isHidden)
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
        XCTAssertFalse(recovery.isRefusal)
        recovery.receive(.failed(.http(status: 404), retry: .pairingPage))
        XCTAssertFalse(recovery.isRefusal)
        recovery.explicitRetry(.root)
        XCTAssertTrue(requests.isEmpty, "An unrelated or stale target cannot borrow the current retry")
        recovery.receive(.committedMainDocument)
        XCTAssertFalse(recovery.isRefusal)
        recovery.explicitRetry(.pairingPage)
        XCTAssertTrue(requests.isEmpty)
        recovery.receive(.failed(.load, retry: .root))
        XCTAssertFalse(recovery.isRefusal)
        recovery.reset()
        recovery.explicitRetry(.root)
        XCTAssertTrue(requests.isEmpty)
        recovery.receive(.failed(.http(status: 404), retry: .pairingPage))
        recovery.receive(.acceptedMainDocumentNavigation) // May not be followed by any callback.
        recovery.explicitRetry(.pairingPage)
        XCTAssertNil(recovery.notice)
        XCTAssertFalse(recovery.isRefusal)
        XCTAssertTrue(requests.isEmpty)
        recovery.receive(.processTerminated)
        XCTAssertFalse(recovery.isRefusal)
        recovery.receive(.failed(.refused(.outsideOrigin), retry: nil))
        XCTAssertTrue(recovery.isRefusal)
        recovery.receive(.failed(.refused(.download), retry: nil))
        XCTAssertTrue(recovery.isRefusal)
        recovery.reset()
        XCTAssertFalse(recovery.isRefusal)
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
            "Allow push notifications from this gateway?",
            "Cancel", "Choose Files", "Connect", "Connect only to a gateway whose operator you trust.",
            "Continue", "Could not establish a trusted HTTPS connection to the gateway.",
            "Could not load this gateway page.", "Could not reach the gateway. Check your connection and try again.",
            "Could not read the saved gateway setup.", "Could not remove this gateway’s website data. Try again.",
            "Could not save the gateway setup.", "Could not save this change. The gateway is still enrolled.", "Dismiss", "Done",
            "Downloads are not available in this preview. Use Safari or the Home Screen app to download this file.",
            "Enter an HTTPS gateway address without a path, query, or sign-in details.",
            "Enter the HTTPS address of your gateway. Sign-in and pairing happen on the gateway.",
            "Forget Gateway", "Forget Gateway…", "Gateway address", "Gateway Settings",
            "Open", "Open external link?", "Open a pairing window in Mobile Access on a signed-in computer, then try again.",
            "Remove this gateway and its website data from this app? This does not change your account on the gateway.",
            "Removing this gateway’s website data…", "Take Photo", "The gateway page stopped. Try loading it again.",
            "This page could not be opened in the preview.", "Try Again",
        ]
        XCTAssertEqual(required.count, 31)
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
        XCTAssertEqual(catalogKeys, Set(required), "The runtime catalog must match the 31 keys the source uses")
    }

    @MainActor
    func testScenePrivacyOverlayCoversShellAlertsWithoutMutatingAlertHierarchy() async throws {
        let state = try PreviewStateFixture(self)
        let store = GatewayEnrollmentStore(fileURL: state.file)
        let controller = GatewayViewController(store: store)
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let delegate = try XCTUnwrap(scene.delegate as? SceneDelegate)
        let window = try XCTUnwrap(delegate.window)
        let previous = window.rootViewController
        defer {
            controller.retireOwner()
            window.rootViewController = previous
            window.makeKeyAndVisible()
        }

        // Before first attach, no scene overlay exists for the off-window controller.
        controller.loadViewIfNeeded()
        XCTAssertNil(privacyOverlayWindow(in: scene), "An off-window controller must not create a scene overlay before attach")

        // First attach while inactive must immediately cover the scene without stealing key focus.
        window.rootViewController = controller
        window.makeKeyAndVisible()
        controller.view.layoutIfNeeded()
        let firstOverlay = try XCTUnwrap(privacyOverlayWindow(in: scene),
                                         "First attach while inactive must install a scene-owned privacy overlay window")
        try assertOverlayWindow(firstOverlay, covers: window)

        // Activation removes the scene overlay and restores window accessibility and focus.
        controller.uncoverAfterActivation()
        XCTAssertNil(privacyOverlayWindow(in: scene), "Activation must remove the scene privacy overlay window")
        XCTAssertFalse(window.accessibilityElementsHidden)
        XCTAssertTrue(window.isKeyWindow)

        // Already-presented sensitive alert: cover without touching UIAlertController's hierarchy,
        // preserve the alert without dismissing or answering, then restore touch and accessibility.
        var answered = false
        let alert = UIAlertController(title: "https://gateway.test/",
                                      message: "Fixture sensitive confirmation",
                                      preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel) { _ in answered = true })
        alert.addAction(UIAlertAction(title: String(localized: "Continue"), style: .default) { _ in answered = true })
        controller.presentShellAlert(alert, animated: false)
        try await waitForPreview { controller.presentedViewController === alert && !alert.isBeingPresented && alert.transitionCoordinator == nil }
        XCTAssertNil(privacyOverlayWindow(in: scene))
        let alertCenter = alert.view.convert(CGPoint(x: alert.view.bounds.midX, y: alert.view.bounds.midY), to: window)
        XCTAssertTrue(window.hitTest(alertCenter, with: nil)?.isDescendant(of: alert.view) == true,
                      "Active touch must reach the presented alert")

        controller.coverForInactivity()
        let alertOverlay = try XCTUnwrap(privacyOverlayWindow(in: scene),
                                         "An already-presented shell alert must be covered by a scene-owned overlay window")
        try assertOverlayWindow(alertOverlay, covers: window, interceptingWindowPoint: alertCenter)
        XCTAssertTrue(controller.presentedViewController === alert && !alert.isBeingDismissed,
                      "Covering must preserve the alert without dismissing it")
        XCTAssertFalse(answered, "Covering must not answer the alert")
        XCTAssertNil(alert.view.previewSubview("gateway.alertCover", of: UIView.self),
                     "Privacy shielding must not inject views into UIAlertController's private hierarchy")
        XCTAssertFalse(alert.view.accessibilityElementsHidden,
                       "Privacy shielding must not mutate UIAlertController's own view accessibility")

        controller.uncoverAfterActivation()
        XCTAssertNil(privacyOverlayWindow(in: scene), "Activation must remove the scene overlay over a presented alert")
        XCTAssertFalse(window.accessibilityElementsHidden, "Activation must restore underlying window accessibility")
        XCTAssertTrue(window.isKeyWindow, "Activation must preserve key window focus")
        XCTAssertTrue(controller.presentedViewController === alert && !alert.isBeingDismissed)
        XCTAssertFalse(answered)
        XCTAssertTrue(alert.actions.allSatisfy(\.isEnabled))
        XCTAssertTrue(window.hitTest(alertCenter, with: nil)?.isDescendant(of: alert.view) == true,
                      "Active touch must reach the alert again after activation")

        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            alert.dismiss(animated: false) { continuation.resume() }
        }

        // Late-presented sensitive alert while already inactive: overlay stays up before,
        // during, and after presentation, survives cancellation, and tears down on retirement.
        controller.coverForInactivity()
        let prePresentOverlay = try XCTUnwrap(privacyOverlayWindow(in: scene))
        var lateAnswered = false
        let lateAlert = UIAlertController(title: "https://gateway.test/",
                                          message: "Fixture late inactive confirmation",
                                          preferredStyle: .alert)
        lateAlert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel) { _ in lateAnswered = true })
        lateAlert.addAction(UIAlertAction(title: String(localized: "Continue"), style: .default) { _ in lateAnswered = true })
        controller.presentShellAlert(lateAlert, animated: true)

        let duringOverlay = try XCTUnwrap(privacyOverlayWindow(in: scene),
                                          "Late shell alert presentation must stay covered throughout transition")
        XCTAssertTrue(duringOverlay === prePresentOverlay)
        try assertOverlayWindow(duringOverlay, covers: window)
        XCTAssertNil(lateAlert.view.previewSubview("gateway.alertCover", of: UIView.self))
        try await waitForPreview { controller.presentedViewController === lateAlert && !lateAlert.isBeingPresented && lateAlert.transitionCoordinator == nil }
        let settledOverlay = try XCTUnwrap(privacyOverlayWindow(in: scene),
                                           "Late shell alert must remain covered after presentation finishes")
        let lateCenter = lateAlert.view.convert(CGPoint(x: lateAlert.view.bounds.midX, y: lateAlert.view.bounds.midY), to: window)
        try assertOverlayWindow(settledOverlay, covers: window, interceptingWindowPoint: lateCenter)
        XCTAssertFalse(lateAnswered)
        XCTAssertNil(lateAlert.view.previewSubview("gateway.alertCover", of: UIView.self))

        // Cancellation/dismissal while still inactive keeps the scene covered until active or retired.
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            lateAlert.dismiss(animated: false) { continuation.resume() }
        }
        XCTAssertNil(controller.presentedViewController)
        XCTAssertNotNil(privacyOverlayWindow(in: scene), "Dismissing an alert while inactive must keep the underlying UI covered")
        XCTAssertTrue(window.accessibilityElementsHidden)

        // Retiring the owner while covered tears down the scene overlay and restores host window AT state.
        controller.retireOwner()
        XCTAssertNil(privacyOverlayWindow(in: scene), "Retiring the owner must tear down the scene overlay window")
        XCTAssertTrue(scene.windows.allSatisfy { $0.previewSubview("gateway.privacyOverlay", of: UIView.self) == nil },
                      "Retiring the owner must detach any scene privacy overlay window from the scene")
        XCTAssertFalse(window.accessibilityElementsHidden, "Retiring the owner must restore host window accessibility")
        XCTAssertTrue(window.isKeyWindow)
        XCTAssertEqual(controller.view.previewSubview("gateway.privacyShield", of: UIView.self)?.isHidden, false)
    }

    @MainActor
    func testWindowFallbackOverlayCoversAlertsWhenNoWindowSceneExists() async throws {
        let state = try PreviewStateFixture(self)
        let store = GatewayEnrollmentStore(fileURL: state.file)
        let controller = GatewayViewController(store: store)
        let detachedWindow = UIWindow(frame: CGRect(x: 0, y: 0, width: 390, height: 844))
        XCTAssertNil(detachedWindow.windowScene, "Fallback coverage test requires a host window with no UIWindowScene")
        defer {
            controller.retireOwner()
            detachedWindow.isHidden = true
            detachedWindow.rootViewController = nil
        }

        // First attach while inactive installs the window-owned fallback overlay.
        detachedWindow.rootViewController = controller
        detachedWindow.isHidden = false
        detachedWindow.layoutIfNeeded()
        let firstFallback = try XCTUnwrap(detachedWindow.previewSubview("gateway.privacyOverlay", of: UIView.self),
                                          "Detached window without a scene must install a window-owned fallback overlay")
        try assertFallbackOverlay(firstFallback, in: detachedWindow)

        controller.uncoverAfterActivation()
        XCTAssertNil(detachedWindow.previewSubview("gateway.privacyOverlay", of: UIView.self))

        // Already-presented shell alert on a scene-less host window.
        let alert = UIAlertController(title: "https://gateway.test/",
                                      message: "Detached alert",
                                      preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
        controller.presentShellAlert(alert, animated: false)
        try await waitForPreview { controller.presentedViewController === alert && !alert.isBeingPresented && alert.transitionCoordinator == nil }
        let alertCenter = alert.view.convert(CGPoint(x: alert.view.bounds.midX, y: alert.view.bounds.midY), to: detachedWindow)

        controller.coverForInactivity()
        let coveredFallback = try XCTUnwrap(detachedWindow.previewSubview("gateway.privacyOverlay", of: UIView.self))
        try assertFallbackOverlay(coveredFallback, in: detachedWindow, interceptingPoint: alertCenter)
        XCTAssertTrue(controller.presentedViewController === alert)
        XCTAssertNil(alert.view.previewSubview("gateway.alertCover", of: UIView.self))

        controller.uncoverAfterActivation()
        XCTAssertNil(detachedWindow.previewSubview("gateway.privacyOverlay", of: UIView.self))
        XCTAssertTrue(detachedWindow.hitTest(alertCenter, with: nil)?.isDescendant(of: alert.view) == true)
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            alert.dismiss(animated: false) { continuation.resume() }
        }

        // Late alert presented while inactive stays behind the frontmost fallback overlay.
        controller.coverForInactivity()
        let lateAlert = UIAlertController(title: "https://gateway.test/",
                                          message: "Detached late alert",
                                          preferredStyle: .alert)
        lateAlert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel))
        controller.presentShellAlert(lateAlert, animated: true)
        let duringFallback = try XCTUnwrap(detachedWindow.previewSubview("gateway.privacyOverlay", of: UIView.self))
        try assertFallbackOverlay(duringFallback, in: detachedWindow)
        try await waitForPreview { controller.presentedViewController === lateAlert && !lateAlert.isBeingPresented && lateAlert.transitionCoordinator == nil }
        let settledFallback = try XCTUnwrap(detachedWindow.previewSubview("gateway.privacyOverlay", of: UIView.self))
        let lateCenter = lateAlert.view.convert(CGPoint(x: lateAlert.view.bounds.midX, y: lateAlert.view.bounds.midY), to: detachedWindow)
        try assertFallbackOverlay(settledFallback, in: detachedWindow, interceptingPoint: lateCenter)
        XCTAssertNil(lateAlert.view.previewSubview("gateway.alertCover", of: UIView.self))

        // Teardown removes the fallback overlay cleanly.
        controller.retireOwner()
        XCTAssertNil(detachedWindow.previewSubview("gateway.privacyOverlay", of: UIView.self))
    }

    @MainActor
    func testScenePrivacyOverlayCoversLivePageConfirmationAndSettingsWithoutReloading() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        let state = try PreviewStateFixture(self)
        let store = GatewayEnrollmentStore(fileURL: state.file)
        let enrollment = try store.enroll(state.origin(fixture))
        let controller = GatewayViewController(store: store)
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let delegate = try XCTUnwrap(scene.delegate as? SceneDelegate)
        let window = try XCTUnwrap(delegate.window)
        let previous = window.rootViewController
        window.rootViewController = controller
        window.makeKeyAndVisible()
        defer {
            controller.retireOwner()
            window.rootViewController = previous
            delegate.window = window
            window.makeKeyAndVisible()
        }
        state.cleanUp(enrollment.storeID, store: controller.webView?.configuration.websiteDataStore, in: self)
        delegate.sceneDidBecomeActive(scene)
        let web = try XCTUnwrap(controller.webView)
        try await waitForPreview { web.title == "Enrolled" && !web.isLoading }
        web.load(URLRequest(url: fixture.url(.enrolled, "/__preview/file-panel")))
        try await waitForPreview { web.title == "Preview File Fixture" && !web.isLoading }
        _ = try await web.evaluateJavaScript("window.fixtureDraft = 'live-confirm-draft'; window.confirmAnswer = null; null")

        // Already-presented live window.confirm(): cover via scene deactivation, restore via activation.
        _ = try await web.evaluateJavaScript("""
            setTimeout(() => { window.confirmAnswer = window.confirm('Fixture live confirmation'); }, 0);
            null
            """)
        try await waitForPreview {
            guard let alert = controller.presentedViewController as? UIAlertController else { return false }
            return !alert.isBeingPresented && alert.transitionCoordinator == nil
        }
        let alert = try XCTUnwrap(controller.presentedViewController as? UIAlertController)
        XCTAssertEqual(alert.message, "Fixture live confirmation")
        let alertCenter = alert.view.convert(CGPoint(x: alert.view.bounds.midX, y: alert.view.bounds.midY), to: window)

        delegate.sceneWillResignActive(scene)
        let liveOverlay = try XCTUnwrap(privacyOverlayWindow(in: scene),
                                        "Live page confirmation must be covered by the scene overlay on deactivation")
        try assertOverlayWindow(liveOverlay, covers: window, interceptingWindowPoint: alertCenter)
        XCTAssertTrue(controller.presentedViewController === alert && !alert.isBeingDismissed)
        XCTAssertNil(alert.view.previewSubview("gateway.alertCover", of: UIView.self))

        delegate.sceneDidBecomeActive(scene)
        XCTAssertNil(privacyOverlayWindow(in: scene))
        XCTAssertFalse(window.accessibilityElementsHidden)
        XCTAssertTrue(window.isKeyWindow)
        XCTAssertTrue(controller.presentedViewController === alert && !alert.isBeingDismissed)
        XCTAssertTrue(window.hitTest(alertCenter, with: nil)?.isDescendant(of: alert.view) == true)

        // Real process-termination invalidation while covered cancels the alert and keeps the browser covered until active.
        delegate.sceneWillResignActive(scene)
        XCTAssertNotNil(privacyOverlayWindow(in: scene))
        web.navigationDelegate?.webViewWebContentProcessDidTerminate?(web)
        try await waitForPreview { controller.presentedViewController == nil }
        XCTAssertNotNil(privacyOverlayWindow(in: scene), "Scene must stay covered after cancellation while still inactive")
        XCTAssertTrue(window.accessibilityElementsHidden)
        delegate.sceneDidBecomeActive(scene)
        XCTAssertNil(privacyOverlayWindow(in: scene))
        XCTAssertFalse(window.accessibilityElementsHidden)
        XCTAssertEqual(controller.notice, "The gateway page stopped. Try loading it again.")
        try controller.button("gateway.retry").sendActions(for: .touchUpInside)
        try await waitForPreview { web.title == "Enrolled" && controller.notice == nil && !web.isLoading }

        // Background cover/uncover and Settings cover/uncover preserve the document without reloading.
        let rootsBefore = try await fixture.requests(.enrolled, "/").count
        _ = try await web.evaluateJavaScript("window.fixtureBackgroundMarker = 'preserved'; null")
        (delegate as any UISceneDelegate).sceneDidEnterBackground?(scene)
        try assertOverlayWindow(try XCTUnwrap(privacyOverlayWindow(in: scene)), covers: window)
        delegate.sceneDidBecomeActive(scene)
        XCTAssertNil(privacyOverlayWindow(in: scene))
        let backgroundMarker = try await web.evaluateJavaScript("window.fixtureBackgroundMarker") as? String
        XCTAssertEqual(backgroundMarker, "preserved", "Background cover/uncover must not reload the document")
        let rootsAfter = try await fixture.requests(.enrolled, "/").count
        XCTAssertEqual(rootsAfter, rootsBefore)

        let sheet = try await controller.openSettingsSheet()
        let sheetCenter = sheet.view.convert(CGPoint(x: sheet.view.bounds.midX, y: sheet.view.bounds.midY), to: window)
        delegate.sceneWillResignActive(scene)
        try assertOverlayWindow(try XCTUnwrap(privacyOverlayWindow(in: scene)), covers: window, interceptingWindowPoint: sheetCenter)
        XCTAssertTrue(controller.presentedViewController === sheet)
        delegate.sceneDidBecomeActive(scene)
        XCTAssertNil(privacyOverlayWindow(in: scene))
        XCTAssertFalse(window.accessibilityElementsHidden)
        XCTAssertTrue(controller.presentedViewController === sheet)
        try XCTUnwrap(sheet.view.previewSubview("gateway.settingsDone", of: UIButton.self)).sendActions(for: .touchUpInside)
        try await waitForPreview { controller.presentedViewController == nil }

        // Late window.confirm() triggered while the scene is already inactive.
        web.load(URLRequest(url: fixture.url(.enrolled, "/__preview/file-panel")))
        try await waitForPreview { web.title == "Preview File Fixture" && !web.isLoading }
        delegate.sceneWillResignActive(scene)
        let preLateOverlay = try XCTUnwrap(privacyOverlayWindow(in: scene))
        _ = try await web.evaluateJavaScript("""
            window.confirmAnswer = null;
            setTimeout(() => { window.confirmAnswer = window.confirm('Fixture late live confirmation'); }, 0);
            null
            """)
        try await waitForPreview { controller.presentedViewController is UIAlertController }
        let lateAlert = try XCTUnwrap(controller.presentedViewController as? UIAlertController)
        XCTAssertEqual(lateAlert.message, "Fixture late live confirmation")
        let duringLateOverlay = try XCTUnwrap(privacyOverlayWindow(in: scene))
        XCTAssertTrue(duringLateOverlay === preLateOverlay)
        try assertOverlayWindow(duringLateOverlay, covers: window)
        XCTAssertNil(lateAlert.view.previewSubview("gateway.alertCover", of: UIView.self))
        try await waitForPreview { !lateAlert.isBeingPresented && lateAlert.transitionCoordinator == nil }
        let lateCenter = lateAlert.view.convert(CGPoint(x: lateAlert.view.bounds.midX, y: lateAlert.view.bounds.midY), to: window)
        try assertOverlayWindow(try XCTUnwrap(privacyOverlayWindow(in: scene)), covers: window, interceptingWindowPoint: lateCenter)
        XCTAssertNil(lateAlert.view.previewSubview("gateway.alertCover", of: UIView.self))

        delegate.sceneDidBecomeActive(scene)
        XCTAssertNil(privacyOverlayWindow(in: scene))
        XCTAssertFalse(window.accessibilityElementsHidden)
        XCTAssertTrue(window.isKeyWindow)
        XCTAssertTrue(controller.presentedViewController === lateAlert)
        XCTAssertTrue(window.hitTest(lateCenter, with: nil)?.isDescendant(of: lateAlert.view) == true)

        // Disconnecting while a confirmation is covered cancels the alert and detaches the overlay window.
        delegate.sceneWillResignActive(scene)
        XCTAssertNotNil(privacyOverlayWindow(in: scene))
        delegate.sceneDidDisconnect(scene)
        try await waitForPreview { controller.presentedViewController == nil }
        XCTAssertNil(privacyOverlayWindow(in: scene), "Scene disconnect must tear down any privacy overlay window")
        XCTAssertTrue(scene.windows.allSatisfy { $0.previewSubview("gateway.privacyOverlay", of: UIView.self) == nil },
                      "Scene disconnect must detach any privacy overlay window from the scene")
        XCTAssertFalse(window.accessibilityElementsHidden)
        XCTAssertNil(controller.webView)
    }

    @MainActor
    private func privacyOverlayWindow(in scene: UIWindowScene) -> UIWindow? {
        scene.windows.first { !$0.isHidden && $0.previewSubview("gateway.privacyOverlay", of: UIView.self) != nil }
    }

    @MainActor
    private func assertOverlayWindow(_ overlayWindow: UIWindow, covers hostWindow: UIWindow,
                                     interceptingWindowPoint point: CGPoint? = nil,
                                     file: StaticString = #filePath, line: UInt = #line) throws {
        XCTAssertFalse(overlayWindow === hostWindow, "Overlay must be a separate scene-owned window", file: file, line: line)
        XCTAssertFalse(overlayWindow.isHidden, file: file, line: line)
        XCTAssertGreaterThan(overlayWindow.windowLevel.rawValue, hostWindow.windowLevel.rawValue, file: file, line: line)
        XCTAssertGreaterThanOrEqual(overlayWindow.windowLevel.rawValue, UIWindow.Level.alert.rawValue, file: file, line: line)
        XCTAssertTrue(overlayWindow.isOpaque, file: file, line: line)
        XCTAssertEqual(overlayWindow.alpha, 1, file: file, line: line)
        XCTAssertTrue(hostWindow.isKeyWindow, "Privacy overlay must not steal key window focus", file: file, line: line)
        XCTAssertFalse(overlayWindow.isKeyWindow, file: file, line: line)
        XCTAssertTrue(hostWindow.accessibilityElementsHidden, "Underlying window must be hidden from AssistiveTech while covered", file: file, line: line)
        let overlayView = try XCTUnwrap(overlayWindow.previewSubview("gateway.privacyOverlay", of: UIView.self), file: file, line: line)
        XCTAssertTrue(overlayView.previewIsVisible && overlayView.isOpaque, file: file, line: line)
        XCTAssertEqual(overlayView.alpha, 1, file: file, line: line)
        XCTAssertTrue(overlayView.isAccessibilityElement, file: file, line: line)
        XCTAssertTrue(overlayView.accessibilityViewIsModal, file: file, line: line)
        let target = point.map { overlayWindow.convert($0, from: hostWindow) }
            ?? CGPoint(x: overlayWindow.bounds.midX, y: overlayWindow.bounds.midY)
        XCTAssertTrue(overlayWindow.bounds.contains(target), file: file, line: line)
        XCTAssertTrue(overlayWindow.hitTest(target, with: nil) === overlayView,
                      "Scene overlay must intercept touches at the covered coordinates", file: file, line: line)
    }

    @MainActor
    private func assertFallbackOverlay(_ overlayView: UIView, in hostWindow: UIWindow,
                                       interceptingPoint point: CGPoint? = nil,
                                       file: StaticString = #filePath, line: UInt = #line) throws {
        XCTAssertTrue(overlayView.superview === hostWindow, file: file, line: line)
        XCTAssertTrue(hostWindow.subviews.last === overlayView, "Fallback overlay must sit above presented content in hostWindow", file: file, line: line)
        XCTAssertTrue(overlayView.previewIsVisible && overlayView.isOpaque, file: file, line: line)
        XCTAssertEqual(overlayView.alpha, 1, file: file, line: line)
        XCTAssertEqual(overlayView.frame, hostWindow.bounds, file: file, line: line)
        XCTAssertTrue(overlayView.isAccessibilityElement, file: file, line: line)
        XCTAssertTrue(overlayView.accessibilityViewIsModal, file: file, line: line)
        let target = point ?? CGPoint(x: hostWindow.bounds.midX, y: hostWindow.bounds.midY)
        XCTAssertTrue(hostWindow.hitTest(target, with: nil) === overlayView, file: file, line: line)
    }

    private struct RequestReceiptTimeout: LocalizedError {
        let path: String
        let expected: Int
        let actual: Int

        var errorDescription: String? {
            "Timed out waiting for fixture requests at \(path): expected at least \(expected), observed \(actual)."
        }
    }

    /// Wait for the minimum receipt count, reporting only the test-owned path and counts on failure.
    @MainActor
    private func awaitRequests(_ fixture: LoopbackHTTPSFixture, _ server: LoopbackHTTPSFixture.Server,
                               _ path: String, _ count: Int, timeout: Duration = .seconds(hostedConditionTimeoutSeconds)) async throws {
        try await awaitRequestCount(path, count, timeout: timeout) { deadline in
            if let deadline { return try await fixture.requests(server, path, deadline: deadline).count }
            return try await fixture.requests(server, path).count
        }
    }

    @MainActor
    private func awaitRequestCount(_ path: String, _ count: Int, timeout: Duration,
                                   now: () -> ContinuousClock.Instant = { .now },
                                   readCount: (ContinuousClock.Instant?) async throws -> Int) async throws {
        var recorded = 0
        if timeout == .zero {
            // A zero budget explicitly requests one snapshot with the fixture's normal bound.
            recorded = try await readCount(nil)
            if recorded >= count { return }
        } else {
            let deadline = now() + timeout
            while now() < deadline {
                do {
                    recorded = try await readCount(deadline)
                } catch is LoopbackHTTPSFixture.RequestDeadlineExceeded {
                    break
                }
                let completed = now()
                guard completed < deadline else { break }
                if recorded >= count { return }
                try await Task.sleep(until: min(completed + .milliseconds(20), deadline), clock: .continuous)
            }
        }
        throw RequestReceiptTimeout(path: path, expected: count, actual: recorded)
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
        let controller = GatewayViewController(store: store)
        controller.loadViewIfNeeded()
        controller.uncoverAfterActivation()
        state.cleanUp(enrollment.storeID, store: controller.webView?.configuration.websiteDataStore, in: self)
        return (fixture, controller)
    }
}

private enum StorageFailure: Error { case write }
