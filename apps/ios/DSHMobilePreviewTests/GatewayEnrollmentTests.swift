import UIKit
import WebKit
import XCTest
@testable import DSHMobilePreview

final class GatewayEnrollmentTests: XCTestCase {
    @MainActor
    func testConfirmedForgetRemovesStoreAndReturnsToSetup() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        let state = try PreviewStateFixture(self)
        let store = GatewayEnrollmentStore(fileURL: state.file) // Real WebKit deletion; no injected remover.
        let enrollment = try store.enroll(state.origin(fixture))
        state.cleanUp(enrollment.storeID, in: self)
        let controller = GatewayViewController(store: store)
        let window = try previewWindow()
        let previous = window.rootViewController
        window.rootViewController = controller
        defer { controller.retireOwner(); window.rootViewController = previous }
        controller.uncoverAfterActivation()
        try await waitForPreview { controller.webView?.title == "Enrolled" && controller.webView?.isLoading == false }
        let before = await WKWebsiteDataStore.allDataStoreIdentifiers
        XCTAssertTrue(before.contains(enrollment.storeID), "The production browser must have opened the named store")
        weak let originalView = controller.webView
        XCTAssertNotNil(originalView)
        let connect = try controller.button("gateway.connect")
        XCTAssertFalse(connect.previewIsVisible)

        try controller.button("gateway.forget").sendActions(for: .touchUpInside)
        let confirmation = try controller.button("gateway.confirmForget")
        XCTAssertTrue(confirmation.previewIsVisible)
        let start = ContinuousClock.now
        confirmation.sendActions(for: .touchUpInside)
        XCTAssertEqual(try store.state(), .retiring(enrollment.storeID))
        XCTAssertNil(controller.webView)
        try await waitForPreview { originalView == nil }
        let released = start.duration(to: .now)
        try await waitForPreview {
            connect.previewIsVisible || controller.notice == "Could not remove this gateway’s website data. Try again."
        }
        let finished = start.duration(to: .now)
        let remaining = await WKWebsiteDataStore.allDataStoreIdentifiers
        print("Confirmed Forget: view released after \(released), terminal UI after \(finished)")
        XCTAssertFalse(remaining.contains(enrollment.storeID), "Confirmed Forget must remove the actual WebKit identifier")
        XCTAssertEqual(try store.state(), .setup)
        XCTAssertTrue(connect.previewIsVisible)
        XCTAssertNil(controller.notice, "Normal Forget must finish without a cleanup-failure notice or manual Retry")
    }

    @MainActor
    func testConfirmedForgetWaitsForAViewThatIsStillRetained() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        let state = try PreviewStateFixture(self)
        let store = GatewayEnrollmentStore(fileURL: state.file) // Real WebKit removal.
        let enrollment = try store.enroll(state.origin(fixture))
        state.cleanUp(enrollment.storeID, in: self)
        let controller = GatewayViewController(store: store)
        let window = try previewWindow()
        let previous = window.rootViewController
        window.rootViewController = controller
        defer { controller.retireOwner(); window.rootViewController = previous }
        controller.uncoverAfterActivation()
        try await waitForPreview { controller.webView?.title == "Enrolled" && controller.webView?.isLoading == false }
        let connect = try controller.button("gateway.connect")

        // Another owner still holds the old view when Forget is confirmed, and lets go soon after.
        var held: WKWebView? = try XCTUnwrap(controller.webView)
        let start = ContinuousClock.now
        try controller.button("gateway.forget").sendActions(for: .touchUpInside)
        try controller.button("gateway.confirmForget").sendActions(for: .touchUpInside)
        XCTAssertEqual(try store.state(), .retiring(enrollment.storeID))
        XCTAssertNil(controller.webView)
        try await Task.sleep(for: .milliseconds(300))
        let during = controller.notice
        weak let releasing = held
        held = nil
        try await waitForPreview { releasing == nil }
        let released = start.duration(to: .now)
        try await waitForPreview { connect.previewIsVisible || controller.notice == removalFailure }
        print("Confirmed Forget, view released 0.3 s after the wait began: released at \(released), terminal UI at \(start.duration(to: .now))")
        XCTAssertEqual(during, removingNotice, "A view that is still retained is waited for, not reported as a failure")
        XCTAssertNil(controller.notice, "A view released within the bound must not be reported as a cleanup failure")
        XCTAssertEqual(try store.state(), .setup)
        XCTAssertTrue(connect.previewIsVisible)
        let remaining = await WKWebsiteDataStore.allDataStoreIdentifiers
        XCTAssertFalse(remaining.contains(enrollment.storeID), "The real identifier is removed once the view is gone")
    }

    @MainActor
    func testConfirmedForgetWithANeverReleasedViewKeepsTombstoneAndRetry() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        let state = try PreviewStateFixture(self)
        let store = GatewayEnrollmentStore(fileURL: state.file)
        let enrollment = try store.enroll(state.origin(fixture))
        state.cleanUp(enrollment.storeID, in: self)
        let controller = GatewayViewController(store: store)
        let window = try previewWindow()
        let previous = window.rootViewController
        window.rootViewController = controller
        defer { controller.retireOwner(); window.rootViewController = previous }
        controller.uncoverAfterActivation()
        try await waitForPreview { controller.webView?.title == "Enrolled" && controller.webView?.isLoading == false }
        // Held for the whole test, as pre-27 WebKit holds a view after an unanswered location request.
        let held: WKWebView = try XCTUnwrap(controller.webView)
        defer { _ = held }
        let connect = try controller.button("gateway.connect")
        let retry = try controller.button("gateway.retry")
        for attempt in 1...2 {
            let start = ContinuousClock.now
            if attempt == 1 {
                try controller.button("gateway.forget").sendActions(for: .touchUpInside)
                try controller.button("gateway.confirmForget").sendActions(for: .touchUpInside)
            } else {
                retry.sendActions(for: .touchUpInside)
            }
            XCTAssertEqual(controller.notice, removingNotice)
            XCTAssertTrue(retry.isHidden, "Nothing can be retried while a cleanup is in flight")
            try await waitForPreview { controller.notice == removalFailure }
            let elapsed = start.duration(to: .now)
            print("Confirmed Forget with a never-released view, attempt \(attempt): failure notice after \(elapsed)")
            XCTAssertGreaterThanOrEqual(elapsed, retiredViewReleaseBound, "The view is given the whole bound")
            XCTAssertLessThan(elapsed, retiredViewReleaseBound + .seconds(1), "It must end within the bound, not hang")
            XCTAssertEqual(try store.state(), .retiring(enrollment.storeID), "The durable tombstone stays")
            let remaining = await WKWebsiteDataStore.allDataStoreIdentifiers
            XCTAssertTrue(remaining.contains(enrollment.storeID), "Nothing is removed while the view lives")
            XCTAssertFalse(retry.isHidden, "Retry stays offered")
            XCTAssertFalse(connect.previewIsVisible)
        }
    }

    @MainActor
    func testRetryTapsDuringForgetCleanupStartNothing() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        let state = try PreviewStateFixture(self)
        var removals = 0
        let store = GatewayEnrollmentStore(fileURL: state.file, removeStore: { id in
            removals += 1 // The product's own removal path: one call per cleanup attempt.
            try await GatewayEnrollmentStore.removeRegisteredStore(id, identifiers: { await WKWebsiteDataStore.allDataStoreIdentifiers },
                remove: { try await WKWebsiteDataStore.remove(forIdentifier: $0) },
                waitForRelease: { try await Task.sleep(for: .milliseconds(250)) })
        })
        let enrollment = try store.enroll(state.origin(fixture))
        state.cleanUp(enrollment.storeID, in: self)
        let controller = GatewayViewController(store: store)
        let window = try previewWindow()
        let previous = window.rootViewController
        window.rootViewController = controller
        defer { controller.retireOwner(); window.rootViewController = previous }
        controller.uncoverAfterActivation()
        try await waitForPreview { controller.webView?.title == "Enrolled" && controller.webView?.isLoading == false }
        let connect = try controller.button("gateway.connect")
        let retry = try controller.button("gateway.retry")

        var held: WKWebView? = try XCTUnwrap(controller.webView)
        try controller.button("gateway.forget").sendActions(for: .touchUpInside)
        try controller.button("gateway.confirmForget").sendActions(for: .touchUpInside)
        // Taps while the cleanup is in flight: the button is hidden and nothing is retryable yet.
        for _ in 0..<3 {
            retry.sendActions(for: .touchUpInside)
            try await Task.sleep(for: .milliseconds(100))
        }
        XCTAssertEqual(controller.notice, removingNotice, "A tap during the wait neither fails nor restarts the cleanup")
        XCTAssertTrue(retry.isHidden)
        weak let releasing = held
        held = nil
        try await waitForPreview { releasing == nil }
        try await waitForPreview { connect.previewIsVisible || controller.notice == removalFailure }
        XCTAssertEqual(removals, 1, "Exactly one cleanup reaches the real removal")
        XCTAssertNil(controller.notice)
        XCTAssertEqual(try store.state(), .setup)
        XCTAssertTrue(connect.previewIsVisible)
    }

    @MainActor
    func testOwnerRetiredDuringForgetCleanupRemovesDataWithoutRedrawing() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        let state = try PreviewStateFixture(self)
        let store = GatewayEnrollmentStore(fileURL: state.file) // Real WebKit removal.
        let enrollment = try store.enroll(state.origin(fixture))
        state.cleanUp(enrollment.storeID, in: self)
        let controller = GatewayViewController(store: store)
        let window = try previewWindow()
        let previous = window.rootViewController
        window.rootViewController = controller
        defer { controller.retireOwner(); window.rootViewController = previous }
        controller.uncoverAfterActivation()
        try await waitForPreview { controller.webView?.title == "Enrolled" && controller.webView?.isLoading == false }

        var held: WKWebView? = try XCTUnwrap(controller.webView)
        try controller.button("gateway.forget").sendActions(for: .touchUpInside)
        try controller.button("gateway.confirmForget").sendActions(for: .touchUpInside)
        XCTAssertEqual(try store.state(), .retiring(enrollment.storeID))
        // The scene goes away while another owner still holds the view, which lets go a moment later.
        controller.retireOwner()
        try await Task.sleep(for: .milliseconds(100))
        XCTAssertEqual(try store.state(), .retiring(enrollment.storeID), "Still waiting while the view is retained")
        weak let releasing = held
        held = nil
        try await waitForPreview { releasing == nil }
        let deadline = ContinuousClock.now + .seconds(8)
        while (try store.state()) != .setup && ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(20)) }
        XCTAssertEqual(try store.state(), .setup, "Removal completes although the scene is gone")
        let remaining = await WKWebsiteDataStore.allDataStoreIdentifiers
        XCTAssertFalse(remaining.contains(enrollment.storeID))
        XCTAssertNil(controller.webView)
        XCTAssertFalse(try controller.button("gateway.connect").previewIsVisible, "No setup screen is resurrected for a retired owner")
        XCTAssertEqual(controller.notice, removingNotice, "A retired owner's interface is left exactly as it was")
    }

    @MainActor
    func testForgetCannotRestoreRetiredEnrollment() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        let state = try PreviewStateFixture(self)
        let released = WeakGatewayView()
        let store = GatewayEnrollmentStore(fileURL: state.file, removeStore: { _ in
            XCTAssertNil(released.view, "Release the actual view before removing its data")
            throw FixtureFailure.write
        })
        let enrollment = try store.enroll(state.origin(fixture))
        state.cleanUp(enrollment.storeID, in: self)
        let controller = GatewayViewController(store: store)
        controller.loadViewIfNeeded()
        controller.uncoverAfterActivation()
        try await waitForPreview { controller.webView?.title == "Enrolled" }
        released.view = controller.webView

        try controller.button("gateway.forget").sendActions(for: .touchUpInside)
        try controller.button("gateway.cancelForget").sendActions(for: .touchUpInside)
        XCTAssertEqual(try store.state(), .enrolled(enrollment))
        XCTAssertTrue(controller.webView === released.view, "Cancel preserves the living document")

        var invalidated = false
        controller.onDocumentInvalidated = {
            let currentState = try? store.state()
            if currentState == .retiring(enrollment.storeID) { invalidated = true }
        }
        try controller.button("gateway.forget").sendActions(for: .touchUpInside)
        try controller.button("gateway.confirmForget").sendActions(for: .touchUpInside)
        XCTAssertNil(controller.webView)
        XCTAssertTrue(invalidated, "Retire document work synchronously after persisting Forget")
        try await waitForPreview { controller.notice == "Could not remove this gateway’s website data. Try again." }
        XCTAssertThrowsError(try store.makeWebView())

        let before = try await fixture.requests(.enrolled, "/").count
        let restarted = GatewayEnrollmentStore(fileURL: state.file, removeStore: { _ in throw FixtureFailure.write })
        let restored = GatewayViewController(store: restarted)
        restored.loadViewIfNeeded()
        restored.uncoverAfterActivation()
        try await waitForPreview { restored.notice == "Could not remove this gateway’s website data. Try again." }
        XCTAssertEqual(try restarted.state(), .retiring(enrollment.storeID))
        XCTAssertNil(restored.webView)
        XCTAssertThrowsError(try restarted.enroll(state.origin(fixture, .foreign)))
        XCTAssertFalse(try restored.button("gateway.connect").previewIsVisible)
        let after = try await fixture.requests(.enrolled, "/").count
        XCTAssertEqual(after, before, "A relaunch during retirement must not load the retired root")

        let recovered = GatewayEnrollmentStore(fileURL: state.file)
        let launchAfterRemovalWorks = GatewayViewController(store: recovered)
        launchAfterRemovalWorks.loadViewIfNeeded()
        launchAfterRemovalWorks.uncoverAfterActivation()
        let connect = try launchAfterRemovalWorks.button("gateway.connect")
        try await waitForPreview { connect.previewIsVisible }
        XCTAssertEqual(try recovered.state(), .setup)
        XCTAssertNil(launchAfterRemovalWorks.webView)
    }

    @MainActor
    func testFailedRetirementWriteDoesNotDisposeLiveEnrollment() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        let state = try PreviewStateFixture(self)
        let initial = GatewayEnrollmentStore(fileURL: state.file)
        let enrollment = try initial.enroll(state.origin(fixture))
        state.cleanUp(enrollment.storeID, in: self)
        let failing = GatewayEnrollmentStore(fileURL: state.file, writeState: { _, _ in throw FixtureFailure.write },
                                              removeStore: { _ in XCTFail("No removal after a failed retirement write") })
        let controller = GatewayViewController(store: failing)
        controller.loadViewIfNeeded()
        controller.uncoverAfterActivation()
        try await waitForPreview { controller.webView?.title == "Enrolled" }
        weak let original = controller.webView
        try controller.button("gateway.forget").sendActions(for: .touchUpInside)
        try controller.button("gateway.confirmForget").sendActions(for: .touchUpInside)
        XCTAssertEqual(controller.notice, "Could not save this change. The gateway is still enrolled.")
        XCTAssertNotNil(original)
        XCTAssertTrue(controller.webView === original)
        XCTAssertEqual(try GatewayEnrollmentStore(fileURL: state.file).state(), .enrolled(enrollment))
        controller.retireOwner()
        try await waitForPreview { original == nil }
    }

    @MainActor
    func testSetupExplainsGatewayOperatorTrust() throws {
        let state = try PreviewStateFixture(self)
        let controller = GatewayViewController(store: GatewayEnrollmentStore(fileURL: state.file))
        let window = try previewWindow()
        let previous = window.rootViewController
        window.rootViewController = controller
        defer { controller.retireOwner(); window.rootViewController = previous }
        controller.uncoverAfterActivation()
        window.layoutIfNeeded()
        controller.view.layoutIfNeeded()
        let trust = try XCTUnwrap(controller.view.previewSubview("gateway.operatorTrustNotice", of: UILabel.self),
                                  "The setup must explain whom the user is trusting before connecting")
        XCTAssertEqual(trust.text, "Connect only to a gateway whose operator you trust.")
        XCTAssertTrue(trust.previewIsVisible)
        XCTAssertTrue(trust.isAccessibilityElement)
        XCTAssertTrue(trust.window === window)
        let scroll = try XCTUnwrap(trust.superview?.superview?.superview as? UIScrollView)
        XCTAssertTrue(scroll.bounds.contains(trust.convert(trust.bounds, to: scroll)), "The copy is visible in the initial viewport")
    }

    @MainActor
    func testSetupOnlyEnrolledAddressCanOpenTheFirstDocument() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        let state = try PreviewStateFixture(self)
        let store = GatewayEnrollmentStore(fileURL: state.file)
        let origin = try state.origin(fixture)
        let controller = GatewayViewController(store: store)
        controller.loadViewIfNeeded()
        controller.uncoverAfterActivation()
        defer { controller.retireOwner() }
        let input = try XCTUnwrap(controller.view.previewSubview("gateway.addressInput", of: UITextField.self))
        let connect = try controller.button("gateway.connect")
        XCTAssertTrue(connect.previewIsVisible)
        input.text = origin.rootURL.absoluteString + "not-a-root"
        connect.sendActions(for: .touchUpInside)
        XCTAssertEqual(controller.notice, "Enter an HTTPS gateway address without a path, query, or sign-in details.")
        XCTAssertEqual(try store.state(), .setup)
        XCTAssertNil(controller.webView)

        let before = try await fixture.requests(.enrolled, "/").count
        input.text = " " + origin.rootURL.absoluteString + " "
        connect.sendActions(for: .touchUpInside)
        guard case let .enrolled(enrollment) = try store.state() else { return XCTFail("Connect must persist the enrollment") }
        state.cleanUp(enrollment.storeID, in: self)
        XCTAssertEqual(try GatewayEnrollmentStore(fileURL: state.file).state(), .enrolled(enrollment))
        XCTAssertEqual(enrollment.origin, origin)
        XCTAssertEqual(controller.webView?.configuration.websiteDataStore.identifier, enrollment.storeID)
        try await waitForPreview { controller.webView?.title == "Enrolled" }
        let address = try XCTUnwrap(controller.view.previewSubview("gateway.address", of: UILabel.self))
        XCTAssertTrue(address.previewIsVisible)
        XCTAssertEqual(address.text, origin.rootURL.absoluteString)
        XCTAssertFalse(connect.previewIsVisible)
        let requests = try await fixture.requests(.enrolled, "/")
        XCTAssertEqual(requests.dropFirst(before).map(\.method), ["GET"])
    }

    @MainActor
    func testRetiredStoreActuallyDisappears() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        let state = try PreviewStateFixture(self)
        let store = GatewayEnrollmentStore(fileURL: state.file)
        let enrollment = try store.enroll(state.origin(fixture))
        let otherOrigin = try state.origin(fixture, .foreign)
        state.cleanUp(enrollment.storeID, in: self)
        let echo = "/__preview/cookie-echo"
        var view: WKWebView? = try store.makeWebView()
        var heldStore = view?.configuration.websiteDataStore
        XCTAssertEqual(heldStore?.identifier, enrollment.storeID)
        XCTAssertEqual(heldStore?.isPersistent, true)
        try await expectHTTP(401, fixture.url(.enrolled, echo), in: view)
        try await expectHTTP(200, fixture.url(.enrolled, "/__preview/set-cookie"), in: view)
        try await expectHTTP(200, fixture.url(.enrolled, echo), in: view)
        try await assertPersistentFixtureCookie(in: heldStore)
        view?.stopLoading()
        weak let released = view
        view = nil
        try await waitForPreview { released == nil }

        // Positive control: after releasing the initial view, a separate test view of the
        // same named store sends the persistent cookie to the now-admitted other port.
        // Retain the store for this step to avoid relying on asynchronous session teardown
        // to flush cookies before the second view starts. Both owners end before deletion.
        var positive: WKWebView? = try cookieProbeView(using: XCTUnwrap(heldStore))
        XCTAssertEqual(positive?.configuration.websiteDataStore.identifier, enrollment.storeID)
        try await expectHTTP(200, fixture.url(.foreign, echo), in: positive, origin: otherOrigin)
        positive?.stopLoading()
        weak let releasedPositive = positive
        weak let releasedStore = heldStore
        positive = nil
        heldStore = nil
        try await waitForPreview { releasedPositive == nil && releasedStore == nil }

        let before = await WKWebsiteDataStore.allDataStoreIdentifiers
        XCTAssertTrue(before.contains(enrollment.storeID))
        try store.beginForget()
        try await store.finishForget()
        let remaining = await WKWebsiteDataStore.allDataStoreIdentifiers
        XCTAssertFalse(remaining.contains(enrollment.storeID))
        print("Retired identifier absent after real WebKit removal")

        // Test only: reopen the retired identifier after verifying its disappearance.
        var reopened: WKWebView? = cookieProbeView(for: enrollment.storeID)
        try await expectHTTP(401, fixture.url(.enrolled, echo), in: reopened)
        reopened?.stopLoading()
        weak let releasedReopened = reopened
        reopened = nil
        try await waitForPreview { releasedReopened == nil }
        try await removeFixtureStore(enrollment.storeID)
        let afterReopenCleanup = await WKWebsiteDataStore.allDataStoreIdentifiers
        XCTAssertFalse(afterReopenCleanup.contains(enrollment.storeID))

        let fresh = try store.enroll(otherOrigin)
        XCTAssertNotEqual(fresh.storeID, enrollment.storeID)
        state.cleanUp(fresh.storeID, in: self)
        var freshView: WKWebView? = try store.makeWebView()
        let requestCount = try await fixture.requests(.foreign, echo).count
        try await expectHTTP(401, fixture.url(.foreign, echo), in: freshView, origin: fresh.origin)
        let requests = try await fixture.requests(.foreign, echo)
        XCTAssertEqual(requests.dropFirst(requestCount).map(\.method), ["GET"], "401 requires an actual, permitted request")
        XCTAssertEqual(requests.dropFirst(requestCount).first?.destination, "document")
        freshView?.stopLoading()
        weak let releasedFresh = freshView
        freshView = nil
        try await waitForPreview { releasedFresh == nil }
        try store.beginForget()
        try await store.finishForget()
    }

    @MainActor
    func testAbsentRetiredStoreIsFinishedWithoutReopeningIt() async throws {
        let state = try PreviewStateFixture(self)
        let store = GatewayEnrollmentStore(fileURL: state.file)
        let origin = try XCTUnwrap(GatewayOrigin(rootInput: "https://example.test/"))
        let enrollment = try store.enroll(origin) // No view was made.
        state.cleanUp(enrollment.storeID, in: self)
        try store.beginForget()
        try await store.finishForget()
        XCTAssertEqual(try store.state(), .setup)
        let ids = await WKWebsiteDataStore.allDataStoreIdentifiers
        XCTAssertFalse(ids.contains(enrollment.storeID))
    }

    @MainActor
    func testRemovalRetryIsBoundedToStillRegisteredRetiredID() async throws {
        for succeedsOnRetry in [true, false] {
            let id = UUID()
            var registered = [id, UUID()]
            var removed: [UUID] = []
            var waits = 0
            do {
                try await GatewayEnrollmentStore.removeRegisteredStore(id, identifiers: { registered }, remove: { target in
                    removed.append(target)
                    guard succeedsOnRetry, removed.count == 2 else { throw FixtureFailure.write }
                    registered.removeAll { $0 == target }
                }, waitForRelease: { waits += 1 })
                XCTAssertTrue(succeedsOnRetry, "Still registered after two failures must be reported as a cleanup failure")
                XCTAssertFalse(registered.contains(id))
            } catch FixtureFailure.write {
                XCTAssertFalse(succeedsOnRetry)
                XCTAssertTrue(registered.contains(id))
            }
            XCTAssertEqual(removed, [id, id])
            XCTAssertEqual(waits, 1)
        }
    }

    @MainActor
    func testReconciledRetirementNeverRemovesAgain() async throws {
        for disappearedDuringWait in [false, true] {
            let id = UUID()
            let unrelatedID = UUID()
            var registered = [id, unrelatedID]
            var attempts: [UUID] = []
            var waited = false
            try await GatewayEnrollmentStore.removeRegisteredStore(id, identifiers: { registered }, remove: { target in
                attempts.append(target)
                if !disappearedDuringWait { registered = [unrelatedID] }
                throw FixtureFailure.write
            }, waitForRelease: {
                waited = true
                registered = [unrelatedID]
            })
            XCTAssertEqual(attempts, [id])
            XCTAssertEqual(waited, disappearedDuringWait)
            XCTAssertEqual(registered, [unrelatedID])
        }
    }

    @MainActor
    func testMalformedIdentifiersFailClosedBeforeWebKit() async throws {
        let state = try PreviewStateFixture(self)
        let store = GatewayEnrollmentStore(fileURL: state.file, removeStore: { _ in XCTFail("Invalid ID reached removal") })
        let origin = try XCTUnwrap(GatewayOrigin(rootInput: "https://example.test/"))
        for badID in ["00000000-0000-0000-0000-000000000000", "not-a-uuid"] {
            for phase in ["enrolled", "retiring"] {
                var record = ["phase": phase, "storeID": badID]
                if phase == "enrolled" { record["origin"] = "https://example.test/" }
                let bytes = try JSONEncoder().encode(record)
                try bytes.write(to: state.file, options: .atomic)
                XCTAssertThrowsError(try store.state())
                XCTAssertThrowsError(try store.makeWebView())
                XCTAssertThrowsError(try store.enroll(origin))
                do {
                    try await store.finishForget()
                    XCTFail("Corrupt state must not clear the enrollment file")
                } catch {
                    XCTAssertEqual(try Data(contentsOf: state.file), bytes)
                }
            }
        }
    }

    @MainActor
    private func expectHTTP(_ expected: Int, _ url: URL, in view: WKWebView?, origin: GatewayOrigin? = nil) async throws {
        let browser = try XCTUnwrap(view)
        let delegate = HTTPProbe(origin: origin)
        browser.navigationDelegate = delegate
        defer { browser.navigationDelegate = nil }
        browser.load(URLRequest(url: url))
        try await waitForPreview { delegate.status != nil || delegate.failed }
        XCTAssertFalse(delegate.failed, "Default platform trust and admitted request required")
        XCTAssertEqual(delegate.status, expected, "Cookie check at \(url.path()) with expected \(expected)")
        guard delegate.status == expected else { throw FixtureFailure.unexpectedStatus }
        if origin == nil || expected == 200 { try await waitForPreview { delegate.finished } }
        else { try await waitForPreview { !browser.isLoading } }
        print("Fixture probe: \(url.path()) returned \(expected)")
    }

    @MainActor
    private func cookieProbeView(for identifier: UUID) -> WKWebView {
        cookieProbeView(using: WKWebsiteDataStore(forIdentifier: identifier))
    }

    @MainActor
    private func cookieProbeView(using store: WKWebsiteDataStore) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = store
        return WKWebView(frame: .zero, configuration: configuration)
    }

    @MainActor
    private func assertPersistentFixtureCookie(in store: WKWebsiteDataStore?) async throws {
        let cookies = try XCTUnwrap(store?.httpCookieStore)
        let found: Bool = await withCheckedContinuation { continuation in
            cookies.getAllCookies { cookies in
                let dummy = cookies.first { $0.name == "dsh_preview_fixture" }
                continuation.resume(returning: dummy.map {
                    !$0.isSessionOnly && $0.isSecure && $0.isHTTPOnly && $0.expiresDate.map { $0 > Date.now } == true
                } ?? false)
            }
        }
        XCTAssertTrue(found, "The synthetic cookie must have persistent Secure and HttpOnly metadata")
    }

    @MainActor
    private final class HTTPProbe: NSObject, WKNavigationDelegate {
        let policy: GatewayNavigationPolicy?
        var status: Int?
        var failed = false
        var finished = false

        init(origin: GatewayOrigin?) { policy = origin.map { GatewayNavigationPolicy(origin: $0) } }

        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                     decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            let refusal = policy?.action(url: action.request.url, isMainFrame: action.targetFrame?.isMainFrame,
                                         isFormResubmitted: false, shouldPerformDownload: false)
            decisionHandler(refusal == nil ? .allow : .cancel)
        }

        func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
                     decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
            if response.isForMainFrame { status = (response.response as? HTTPURLResponse)?.statusCode }
            let verdict = policy?.response(response.response, canShowMIMEType: response.canShowMIMEType, requestMethod: "GET")
            decisionHandler(verdict == nil || verdict == .allow ? .allow : .cancel)
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { finished = true }
        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: any Error) {
            if status == nil { failed = true }
        }
    }
}

@MainActor
private func previewWindow() throws -> UIWindow {
    let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
    let delegate = try XCTUnwrap(scene.delegate as? SceneDelegate)
    return try XCTUnwrap(delegate.window)
}

private enum FixtureFailure: Error { case write, unexpectedStatus, expectationTimedOut }

private let removingNotice = "Removing this gateway’s website data…"
private let removalFailure = "Could not remove this gateway’s website data. Try again."
/// The product's bound for a retired view to be released before its data is removed.
private let retiredViewReleaseBound = Duration.seconds(1)

@MainActor
private final class WeakGatewayView {
    weak var view: WKWebView?
}

@MainActor
struct PreviewStateFixture {
    let file: URL

    init(_ test: XCTestCase) throws {
        let directory = URL.temporaryDirectory.appending(path: "PreviewTests-\(UUID().uuidString)", directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
        file = directory.appending(path: "enrollment.json")
        test.addTeardownBlock { try FileManager.default.removeItem(at: directory) }
    }

    func origin(_ fixture: LoopbackHTTPSFixture, _ server: LoopbackHTTPSFixture.Server = .enrolled) throws -> GatewayOrigin {
        try XCTUnwrap(GatewayOrigin(rootInput: fixture.url(server).absoluteString))
    }

    /// `mayStayInUse`: the test knows it leaves WebKit holding a view of this store past retirement.
    func cleanUp(_ id: UUID, in test: XCTestCase, mayStayInUse: Bool = false) {
        test.addTeardownBlock { @MainActor in
            try await removeFixtureStore(id, mayStayInUse: mayStayInUse)
        }
    }
}

/// Pre-27 WebKit alone was measured keeping a retired view alive (iOS 26.5).
private let legacyWebKit: Bool = {
    if #available(iOS 27.0, *) { return false }
    return true
}()

/// WebKit publishes no error enum for this. Its refusals are "Data store is in use" and
/// "Data store is in use (by network process)"; only those are waited for below.
private func storeInUse(_ error: any Error) -> Bool {
    let error = error as NSError
    return error.domain == "WKWebSiteDataStore" && error.localizedDescription.hasPrefix("Data store is in use")
}

/// Test-only removal of a fixture's named WebKit store through the unchanged product path.
/// A view that used the store must be released first; WebKit can still answer "in use" for a
/// moment while it tears the session down, so that answer alone gets a bounded wait.
@MainActor
private func removeFixtureStore(_ id: UUID, mayStayInUse: Bool = false) async throws {
    let clock = ContinuousClock()
    let deadline = clock.now + .seconds(8)
    while true {
        do {
            try await GatewayEnrollmentStore.removeRegisteredStore(id, identifiers: { await WKWebsiteDataStore.allDataStoreIdentifiers },
                remove: { try await WKWebsiteDataStore.remove(forIdentifier: $0) },
                waitForRelease: { try await Task.sleep(for: .milliseconds(250)) })
            return
        } catch {
            guard storeInUse(error) else { throw error }
            guard clock.now < deadline else {
                // Measured on iOS 26.5: a view whose location request is never answered outlives its
                // owner for the rest of the host process, so its store cannot be removed here. A test
                // that knows it leaves such a view declares it; the leftover is reported, not hidden.
                guard mayStayInUse, legacyWebKit else { throw error }
                print("Fixture store \(id) is still in use after the bounded wait: pre-27 WebKit keeps a retired view alive until the host exits. Its data remains in this Simulator's app container.")
                return
            }
            try await Task.sleep(for: .milliseconds(250))
        }
    }
}

@MainActor
func waitForPreview(_ ready: () -> Bool, file: StaticString = #filePath, line: UInt = #line) async throws {
    let deadline = ContinuousClock.now + .seconds(8)
    while !ready() && ContinuousClock.now < deadline {
        try await Task.sleep(for: .milliseconds(20))
    }
    if !ready() { XCTFail("Preview did not reach expected state", file: file, line: line); throw FixtureFailure.expectationTimedOut }
}

extension UIView {
    @MainActor
    var previewIsVisible: Bool { !isHidden && (superview?.previewIsVisible ?? true) }

    @MainActor
    func previewSubview<T: UIView>(_ id: String, of type: T.Type) -> T? {
        if accessibilityIdentifier == id { return self as? T }
        for child in subviews {
            if let match = child.previewSubview(id, of: type) { return match }
        }
        return nil
    }
}

extension GatewayViewController {
    @MainActor
    var notice: String? { view.previewSubview("gateway.notice", of: UILabel.self)?.text }

    @MainActor
    func button(_ id: String) throws -> UIButton { try XCTUnwrap(view.previewSubview(id, of: UIButton.self)) }
}
