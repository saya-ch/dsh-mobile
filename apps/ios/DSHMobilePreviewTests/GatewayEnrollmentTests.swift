import UIKit
import WebKit
import XCTest
@testable import DSHMobilePreview

final class GatewayEnrollmentTests: XCTestCase {
    @MainActor
    func testHealthyGatewaySettingsKeepsTheDocumentAndCollapsesChrome() async throws {
        let (fixture, state, _, enrollment, controller) = try settingsFixture()
        let installed = try mountPreview(controller)
        defer { installed.restore() }
        state.cleanUp(enrollment.storeID, store: controller.webView?.configuration.websiteDataStore, in: self)
        controller.uncoverAfterActivation()
        let web = try XCTUnwrap(controller.webView)
        try await waitForPreview { web.title == "Enrolled" && !web.isLoading }
        controller.view.layoutIfNeeded()
        XCTAssertEqual(web.convert(web.bounds, to: controller.view).minY,
                       controller.view.safeAreaLayoutGuide.layoutFrame.minY, accuracy: 0.5,
                       "The enrolled page should start at the top safe area, with no residual chrome")

        _ = try await web.evaluateJavaScript("window.fixtureDraft = 'unsent'; null")
        let requestsBefore = try await fixture.requests(.enrolled, "/").count
        let bytesBefore = try Data(contentsOf: state.file)
        requestSettings(controller)
        let sheet = try settingsSheet(controller)
        try await waitForPreview { sheet.view.window != nil && !sheet.isBeingPresented }
        try sheetButton(sheet, "gateway.forget").sendActions(for: .touchUpInside)
        try sheetButton(sheet, "gateway.cancelForget").sendActions(for: .touchUpInside)
        try sheetButton(sheet, "gateway.settingsDone").sendActions(for: .touchUpInside)
        try await waitForPreview { controller.presentedViewController == nil }

        XCTAssertTrue(controller.webView === web)
        let marker = try await web.evaluateJavaScript("window.fixtureDraft") as? String
        XCTAssertEqual(marker, "unsent")
        let requestsAfter = try await fixture.requests(.enrolled, "/").count
        XCTAssertEqual(requestsAfter, requestsBefore)
        XCTAssertEqual(try Data(contentsOf: state.file), bytesBefore)
    }

    @MainActor
    func testRetryableFailureOffersGatewaySettingsWithTheCanonicalOrigin() async throws {
        let (fixture, state, store, enrollment, controller) = try settingsFixture()
        let installed = try mountPreview(controller)
        defer { installed.restore() }
        state.cleanUp(enrollment.storeID, store: controller.webView?.configuration.websiteDataStore, in: self)
        controller.uncoverAfterActivation()
        let web = try XCTUnwrap(controller.webView)
        try await waitForPreview { web.title == "Enrolled" && !web.isLoading }
        try await fixture.setPairingOpen(false)
        web.load(URLRequest(url: fixture.url(.enrolled, "/mobile-access/pair")))
        let retry = try controller.button("gateway.retry")
        try await waitForPreview { retry.previewIsVisible }
        let open = try controller.button("gateway.settings")
        XCTAssertTrue(open.previewIsVisible)
        XCTAssertFalse(open === retry)
        XCTAssertTrue(controller.notice?.contains("Mobile Access") == true)

        open.sendActions(for: .touchUpInside)
        let sheet = try settingsSheet(controller)
        try await waitForPreview { sheet.view.window != nil && !sheet.isBeingPresented }
        let address = try XCTUnwrap(sheet.view.previewSubview("gateway.address", of: UILabel.self))
        XCTAssertTrue(address.previewIsVisible)
        XCTAssertEqual(address.text, fixture.url(.enrolled).absoluteString, "Include the non-default HTTPS port")
        XCTAssertEqual(address.numberOfLines, 0, "The full address must be able to wrap")
        XCTAssertEqual(try store.state(), .enrolled(enrollment), "The recovery entry does not confirm Forget")
    }

    @MainActor
    func testGatewaySettingsCoalescesDeferredAndWarmRequestsWithoutExposingSetup() async throws {
        let (_, enrolledState, _, enrollment, controller) = try settingsFixture()
        let installed = try mountPreview(controller)
        defer { installed.restore() }
        enrolledState.cleanUp(enrollment.storeID, store: controller.webView?.configuration.websiteDataStore, in: self)
        let scene = try XCTUnwrap(installed.window.windowScene)
        let delegate = try XCTUnwrap(scene.delegate as? SceneDelegate)
        let shortcut = try XCTUnwrap(UIApplication.shared.shortcutItems?.first)
        XCTAssertEqual(UIApplication.shared.shortcutItems?.count, 1)
        XCTAssertEqual(shortcut.localizedTitle, "Gateway Settings")
        XCTAssertNil(shortcut.localizedSubtitle)
        XCTAssertNil(shortcut.userInfo)
        let unknown = UIApplicationShortcutItem(type: shortcut.type + ".unexpected", localizedTitle: "Unknown")
        var completions: [Bool] = []
        delegate.windowScene(scene, performActionFor: unknown) { completions.append($0) }
        XCTAssertEqual(completions, [false])
        controller.uncoverAfterActivation()
        XCTAssertNil(controller.presentedViewController, "Do not queue an unknown shortcut")
        controller.coverForInactivity()
        // ConnectionOptions itself is UIKit-owned. Exercise the handler called on connection.
        XCTAssertTrue(delegate.handleGatewayShortcut(shortcut))
        XCTAssertTrue(delegate.handleGatewayShortcut(shortcut))
        XCTAssertNil(controller.presentedViewController, "Never present before activation")
        controller.uncoverAfterActivation()
        let sheet = try settingsSheet(controller)
        // Requests while a presentation is in flight or already visible must not accumulate.
        delegate.windowScene(scene, performActionFor: shortcut) { completions.append($0) }
        try await waitForPreview { sheet.view.window != nil && !sheet.isBeingPresented }
        delegate.windowScene(scene, performActionFor: shortcut) { completions.append($0) }
        XCTAssertEqual(completions, [false, true, true])
        XCTAssertTrue(controller.presentedViewController === sheet)
        XCTAssertNil(sheet.presentedViewController)
        XCTAssertNil(sheet.view.previewSubview("gateway.confirmForget", of: UIButton.self).flatMap { $0.previewIsVisible ? $0 : nil })
        try sheetButton(sheet, "gateway.settingsDone").sendActions(for: .touchUpInside)
        try await waitForPreview { controller.presentedViewController == nil }
        controller.coverForInactivity()
        controller.uncoverAfterActivation()
        XCTAssertNil(controller.presentedViewController, "No duplicate queued behind the dismissed sheet")

        delegate.windowScene(scene, performActionFor: shortcut) { completions.append($0) }
        let warm = try settingsSheet(controller)
        XCTAssertFalse(warm === sheet, "A fresh warm request opens exactly one presentation")
        try await waitForPreview { warm.view.window != nil && !warm.isBeingPresented }
        try sheetButton(warm, "gateway.settingsDone").sendActions(for: .touchUpInside)
        try await waitForPreview { controller.presentedViewController == nil }
        XCTAssertEqual(completions, [false, true, true, true])

        let existing = UIViewController()
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            controller.present(existing, animated: false) { continuation.resume() }
        }
        XCTAssertFalse(controller.acceptGatewaySettingsRequest())
        delegate.windowScene(scene, performActionFor: shortcut) { completions.append($0) }
        XCTAssertEqual(completions, [false, true, true, true, false])
        requestSettings(controller)
        XCTAssertTrue(controller.presentedViewController === existing, "Do not replace another modal")
        XCTAssertNil(existing.presentedViewController)
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            controller.dismiss(animated: false) { continuation.resume() }
        }

        let state = try PreviewStateFixture(self)
        let store = GatewayEnrollmentStore(fileURL: state.file)
        let setup = GatewayViewController(store: store)
        let setupInstalled = try mountPreview(setup)
        defer { setupInstalled.restore() }
        XCTAssertTrue(delegate.handleGatewayShortcut(shortcut))
        setup.uncoverAfterActivation()
        delegate.windowScene(scene, performActionFor: shortcut) { completions.append($0) }
        XCTAssertNil(setup.presentedViewController)
        XCTAssertTrue(try setup.button("gateway.connect").previewIsVisible)
        XCTAssertEqual(try store.state(), .setup)
        XCTAssertEqual(controller.webView?.configuration.websiteDataStore.identifier, enrollment.storeID)
    }

    @MainActor
    func testGatewaySettingsAndConfirmationAreCoveredUntilActive() async throws {
        let (_, state, store, enrollment, controller) = try settingsFixture()
        let installed = try mountPreview(controller)
        defer { installed.restore() }
        state.cleanUp(enrollment.storeID, store: controller.webView?.configuration.websiteDataStore, in: self)
        controller.uncoverAfterActivation()
        requestSettings(controller)
        let sheet = try settingsSheet(controller)
        try await waitForPreview { sheet.view.window != nil && !sheet.isBeingPresented }
        let forget = try sheetButton(sheet, "gateway.forget")

        func assertCover(blocks control: UIButton) throws {
            let cover = try XCTUnwrap(sheet.view.previewSubview("gateway.settingsCover", of: UIView.self))
            XCTAssertTrue(cover.previewIsVisible && cover.isOpaque)
            XCTAssertEqual(cover.alpha, 1)
            XCTAssertEqual(cover.frame, sheet.view.bounds, "The cover cannot wait for a layout pass")
            let center = control.convert(CGPoint(x: control.bounds.midX, y: control.bounds.midY), to: sheet.view)
            XCTAssertTrue(sheet.view.hitTest(center, with: nil) === cover, "Cover intercepts input above shell controls")
            var ancestor: UIView? = control
            while let current = ancestor, !current.accessibilityElementsHidden { ancestor = current.superview }
            XCTAssertNotNil(ancestor, "Underlying controls must also be hidden from accessibility")
        }

        controller.coverForInactivity()
        try assertCover(blocks: forget)
        forget.sendActions(for: .touchUpInside)
        controller.uncoverAfterActivation()
        XCTAssertTrue(controller.presentedViewController === sheet)
        XCTAssertNil(sheet.view.previewSubview("gateway.settingsCover", of: UIView.self))
        XCTAssertFalse(try XCTUnwrap(sheet.view.previewSubview("gateway.confirmForget", of: UIButton.self)).previewIsVisible)
        forget.sendActions(for: .touchUpInside)
        let confirm = try sheetButton(sheet, "gateway.confirmForget")
        sheet.view.layoutIfNeeded()
        controller.coverForInactivity()
        try assertCover(blocks: confirm)
        confirm.sendActions(for: .touchUpInside)
        XCTAssertEqual(try store.state(), .enrolled(enrollment), "Inactivity must not permit destructive action")
        controller.uncoverAfterActivation()
        XCTAssertNil(sheet.view.previewSubview("gateway.settingsCover", of: UIView.self))
        XCTAssertTrue(confirm.previewIsVisible, "A pending confirmation returns without automatically accepting")
        var ancestor: UIView? = confirm
        while let current = ancestor, !current.accessibilityElementsHidden { ancestor = current.superview }
        XCTAssertNil(ancestor, "The confirmation controls are accessible again")
        try sheetButton(sheet, "gateway.cancelForget").sendActions(for: .touchUpInside)
        XCTAssertFalse(confirm.previewIsVisible)
        XCTAssertTrue(forget.previewIsVisible)
        XCTAssertEqual(try store.state(), .enrolled(enrollment))
    }

    @MainActor
    private func settingsFixture() throws -> (LoopbackHTTPSFixture, PreviewStateFixture, GatewayEnrollmentStore, GatewayEnrollment, GatewayViewController) {
        let fixture = try LoopbackHTTPSFixture.load()
        let state = try PreviewStateFixture(self)
        let store = GatewayEnrollmentStore(fileURL: state.file)
        let enrollment = try store.enroll(state.origin(fixture))
        return (fixture, state, store, enrollment, GatewayViewController(store: store))
    }

    @MainActor
    func testConfirmedForgetRemovesStoreAndReturnsToSetup() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        let state = try PreviewStateFixture(self)
        let store = GatewayEnrollmentStore(fileURL: state.file) // Real WebKit deletion; no injected remover.
        let enrollment = try store.enroll(state.origin(fixture))
        let controller = GatewayViewController(store: store)
        let window = try previewWindow()
        let previous = window.rootViewController
        window.rootViewController = controller
        defer { controller.retireOwner(); window.rootViewController = previous }
        state.cleanUp(enrollment.storeID, store: controller.webView?.configuration.websiteDataStore, in: self)
        controller.uncoverAfterActivation()
        try await waitForPreview { controller.webView?.title == "Enrolled" && controller.webView?.isLoading == false }
        let before = await WKWebsiteDataStore.allDataStoreIdentifiers
        XCTAssertTrue(before.contains(enrollment.storeID), "The production browser must have opened the named store")
        weak let originalView = controller.webView
        XCTAssertNotNil(originalView)
        let connect = try controller.button("gateway.connect")
        XCTAssertFalse(connect.previewIsVisible)

        let sheet = try await controller.openSettingsSheet()
        try sheetButton(sheet, "gateway.forget").sendActions(for: .touchUpInside)
        let confirmation = try sheetButton(sheet, "gateway.confirmForget")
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
    func testGatewaySettingsAndForgetSucceedAfterPushGrant() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        let state = try PreviewStateFixture(self)
        let store = GatewayEnrollmentStore(fileURL: state.file)
        let enrollment = try store.enroll(state.origin(fixture))
        state.cleanUp(enrollment.storeID, in: self)
        let controller = GatewayViewController(store: store)
        let installed = try mountPreview(controller)
        defer { installed.restore() }
        controller.uncoverAfterActivation()
        try await waitForPreview { controller.webView?.title == "Enrolled" && controller.webView?.isLoading == false }

        // Persisting pushGrantID mid-enrollment mutates enrollment.json while preserving origin + storeID identity.
        let granted = try store.grantPush(for: enrollment)
        let grantID = try XCTUnwrap(granted.pushGrantID)
        XCTAssertEqual(store.pushGrantID(for: enrollment), grantID)

        let sheet = try await controller.openSettingsSheet()
        let address = try XCTUnwrap(sheet.view.previewSubview("gateway.address", of: UILabel.self))
        XCTAssertEqual(address.text, fixture.url(.enrolled).absoluteString)
        try sheetButton(sheet, "gateway.forget").sendActions(for: .touchUpInside)
        try sheetButton(sheet, "gateway.confirmForget").sendActions(for: .touchUpInside)
        XCTAssertEqual(try store.state(), .retiring(enrollment.storeID))
        XCTAssertNil(store.pushGrantID(for: granted))
        try await waitForPreview { (try? store.state()) == .setup }
        let remaining = await WKWebsiteDataStore.allDataStoreIdentifiers
        XCTAssertFalse(remaining.contains(enrollment.storeID))
    }

    @MainActor
    func testConfirmedForgetWaitsForAViewThatIsStillRetained() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        let state = try PreviewStateFixture(self)
        let store = GatewayEnrollmentStore(fileURL: state.file) // Real WebKit removal.
        let enrollment = try store.enroll(state.origin(fixture))
        let controller = GatewayViewController(store: store)
        let window = try previewWindow()
        let previous = window.rootViewController
        window.rootViewController = controller
        defer { controller.retireOwner(); window.rootViewController = previous }
        state.cleanUp(enrollment.storeID, store: controller.webView?.configuration.websiteDataStore, in: self)
        controller.uncoverAfterActivation()
        try await waitForPreview { controller.webView?.title == "Enrolled" && controller.webView?.isLoading == false }
        let connect = try controller.button("gateway.connect")

        // Another owner still holds the old view when Forget is confirmed, and lets go soon after.
        var held: WKWebView? = try XCTUnwrap(controller.webView)
        let confirmation = try await controller.forgetConfirmationButton()
        let start = ContinuousClock.now
        confirmation.sendActions(for: .touchUpInside)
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
        let start = ContinuousClock.now
        func elapsed() -> Duration { start.duration(to: .now) }
        let fixture = try LoopbackHTTPSFixture.load()
        let state = try PreviewStateFixture(self)
        let store = GatewayEnrollmentStore(fileURL: state.file)
        let enrollment = try store.enroll(state.origin(fixture))
        let controller = GatewayViewController(store: store)
        let window = try previewWindow()
        let previous = window.rootViewController
        let configured = elapsed()
        window.rootViewController = controller
        defer { controller.retireOwner(); window.rootViewController = previous }
        let mounted = elapsed()
        // Teardowns run in reverse order. Keep cleanup timing separate from the
        // readiness timeout without retaining the controller, view or data store.
        addTeardownBlock { print("Retained-view Forget: cleanup ended at \(start.duration(to: .now))") }
        state.cleanUp(enrollment.storeID, store: controller.webView?.configuration.websiteDataStore, view: controller.webView, in: self)
        addTeardownBlock { print("Retained-view Forget: cleanup began at \(start.duration(to: .now))") }
        controller.uncoverAfterActivation()
        let activated = elapsed()
        var polls = 0
        try await waitForPreview({
            polls += 1
            return controller.webView?.title == "Enrolled" && controller.webView?.isLoading == false
        }, message: {
            let web = controller.webView
            return "configured@\(configured), mounted@\(mounted), activated@\(activated), sampled@\(elapsed()), " +
                "polls=\(polls), view=\(web != nil), enrolled=\(web?.title == "Enrolled"), loading=\(web?.isLoading == true)"
        })
        print("Retained-view Forget: configured@\(configured), mounted@\(mounted), activated@\(activated), ready@\(elapsed())")
        // Held through both Forget attempts, as pre-27 WebKit holds a view after an unanswered location request.
        var held: WKWebView? = try XCTUnwrap(controller.webView)
        defer {
            held?.stopLoading()
            held = nil
        }
        let connect = try controller.button("gateway.connect")
        let retry = try controller.button("gateway.retry")
        for attempt in 1...2 {
            let control = attempt == 1 ? try await controller.forgetConfirmationButton() : retry
            let start = ContinuousClock.now
            control.sendActions(for: .touchUpInside)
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
        XCTAssertNotNil(held)
        controller.retireOwner()
        // A same-process reconnect while the old view is still retained must also wait on
        // the shared storeID release condition instead of entering store removal early.
        // Only the remover tells those paths apart: both would end in the same failure notice.
        var reconnectRemovals = 0
        let reconnectController = GatewayViewController(store: GatewayEnrollmentStore(fileURL: state.file, removeStore: { _ in
            reconnectRemovals += 1
            throw FixtureFailure.write
        }))
        let reconnectInstalled = try mountPreview(reconnectController)
        defer { reconnectController.retireOwner(); reconnectInstalled.restore() }
        reconnectController.uncoverAfterActivation()
        try await waitForPreview { reconnectController.notice == removalFailure }
        XCTAssertEqual(reconnectRemovals, 0,
                       "The reconnect must stop at the shared release guard, before any store removal")
        XCTAssertEqual(try store.state(), .retiring(enrollment.storeID))
        reconnectController.retireOwner()

        try await drainRetiredBlankBeforeRelease(try XCTUnwrap(held))
        weak let releasing = held
        held?.stopLoading()
        held = nil
        try await waitForPreview { releasing == nil }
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
                waitForRelease: { try await Task.sleep(for: .milliseconds(250)) },
                waitForStableAbsence: { try await Task.sleep(for: .milliseconds(250)) })
        })
        let enrollment = try store.enroll(state.origin(fixture))
        let controller = GatewayViewController(store: store)
        let window = try previewWindow()
        let previous = window.rootViewController
        window.rootViewController = controller
        defer { controller.retireOwner(); window.rootViewController = previous }
        state.cleanUp(enrollment.storeID, store: controller.webView?.configuration.websiteDataStore, in: self)
        controller.uncoverAfterActivation()
        try await waitForPreview { controller.webView?.title == "Enrolled" && controller.webView?.isLoading == false }
        let connect = try controller.button("gateway.connect")
        let retry = try controller.button("gateway.retry")

        var held: WKWebView? = try XCTUnwrap(controller.webView)
        try await controller.forgetConfirmationButton().sendActions(for: .touchUpInside)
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
        var beforeCompletingForget: (@MainActor () -> Void)?
        let store = GatewayEnrollmentStore(fileURL: state.file, writeState: { data, url in
            beforeCompletingForget?()
            try data.write(to: url, options: .atomic)
        }) // Real WebKit removal.
        let enrollment = try store.enroll(state.origin(fixture))
        let controller = GatewayViewController(store: store)
        let window = try previewWindow()
        let previous = window.rootViewController
        window.rootViewController = controller
        defer { controller.retireOwner(); window.rootViewController = previous }
        state.cleanUp(enrollment.storeID, store: controller.webView?.configuration.websiteDataStore, in: self)
        controller.uncoverAfterActivation()
        try await waitForPreview { controller.webView?.title == "Enrolled" && controller.webView?.isLoading == false }

        var held: WKWebView? = try XCTUnwrap(controller.webView)
        try await controller.forgetConfirmationButton().sendActions(for: .touchUpInside)
        XCTAssertEqual(try store.state(), .retiring(enrollment.storeID))
        // The scene goes away while another owner still holds the view, which lets go a moment later.
        controller.retireOwner()
        try await Task.sleep(for: .milliseconds(100))
        XCTAssertEqual(try store.state(), .retiring(enrollment.storeID), "Still waiting while the view is retained")
        let reconnect = GatewayViewController(store: GatewayEnrollmentStore(fileURL: state.file, removeStore: { _ in
            XCTFail("Reconnecting must not remove an already completed retirement")
        }))
        defer { reconnect.retireOwner() }
        beforeCompletingForget = {
            // The reconnect observes the tombstone, but its cleanup task cannot run on the
            // main actor until the old owner has finished writing setup on this same turn.
            reconnect.loadViewIfNeeded()
            reconnect.uncoverAfterActivation()
            XCTAssertEqual(reconnect.notice, removingNotice)
        }
        weak let releasing = held
        held = nil
        try await waitForPreview { releasing == nil }
        let deadline = ContinuousClock.now + .seconds(hostedConditionTimeoutSeconds)
        while (try store.state()) != .setup && ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(20)) }
        let durable = try store.state()
        let remaining = await WKWebsiteDataStore.allDataStoreIdentifiers
        let remainingPresent = remaining.contains(enrollment.storeID)
        let connect = try controller.button("gateway.connect")
        let durableState: String
        switch durable {
        case .setup: durableState = "setup"
        case .enrolled: durableState = "enrolled"
        case .retiring: durableState = "retiring"
        }
        let diagnostics = "durableState=\(durableState) remainingPresent=\(remainingPresent) webNil=\(controller.webView == nil) connectVisible=\(connect.previewIsVisible) noticeMatched=\(controller.notice == removingNotice)"
        XCTAssertEqual(durable, .setup, "Removal completes although the scene is gone (\(diagnostics))")
        XCTAssertFalse(remainingPresent, "Retired store ID must be absent from WebKit identifiers (\(diagnostics))")
        XCTAssertNil(controller.webView)
        XCTAssertFalse(connect.previewIsVisible, "No setup screen is resurrected for a retired owner")
        XCTAssertEqual(controller.notice, removingNotice, "A retired owner's interface is left exactly as it was")

        let reconnectConnect = try reconnect.button("gateway.connect")
        try await waitForPreview { reconnectConnect.previewIsVisible || reconnect.notice == removalFailure }
        XCTAssertTrue(reconnectConnect.previewIsVisible, "A reconnect must show setup without another retry")
        XCTAssertNil(reconnect.notice)
        XCTAssertTrue(try reconnect.button("gateway.retry").isHidden)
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
        let controller = GatewayViewController(store: store)
        let installed = try mountPreview(controller)
        defer { installed.restore() }
        state.cleanUp(enrollment.storeID, store: controller.webView?.configuration.websiteDataStore, in: self)
        controller.uncoverAfterActivation()
        try await waitForPreview { controller.webView?.title == "Enrolled" }
        released.view = controller.webView

        let sheet = try await controller.openSettingsSheet()
        try sheetButton(sheet, "gateway.forget").sendActions(for: .touchUpInside)
        try sheetButton(sheet, "gateway.cancelForget").sendActions(for: .touchUpInside)
        XCTAssertEqual(try store.state(), .enrolled(enrollment))
        XCTAssertTrue(controller.webView === released.view, "Cancel preserves the living document")

        var invalidated = false
        controller.onDocumentInvalidated = {
            let currentState = try? store.state()
            if currentState == .retiring(enrollment.storeID) { invalidated = true }
        }
        try sheetButton(sheet, "gateway.forget").sendActions(for: .touchUpInside)
        try sheetButton(sheet, "gateway.confirmForget").sendActions(for: .touchUpInside)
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

        // Keep real WebKit removal. Simulate an error delivered after the durable
        // transition: the reconnect must use disk state, not show a stale Retry.
        let recovered = GatewayEnrollmentStore(fileURL: state.file, writeState: { data, url in
            try data.write(to: url, options: .atomic)
            throw FixtureFailure.write
        })
        let launchAfterRemovalWorks = GatewayViewController(store: recovered)
        launchAfterRemovalWorks.loadViewIfNeeded()
        launchAfterRemovalWorks.uncoverAfterActivation()
        let connect = try launchAfterRemovalWorks.button("gateway.connect")
        try await waitForPreview { connect.previewIsVisible || launchAfterRemovalWorks.notice == removalFailure }
        XCTAssertTrue(connect.previewIsVisible, "A late removal error must not hide a completed Forget")
        XCTAssertNil(launchAfterRemovalWorks.notice)
        XCTAssertEqual(try recovered.state(), .setup)
        XCTAssertNil(launchAfterRemovalWorks.webView)
    }

    @MainActor
    func testFailedRetirementWriteDoesNotDisposeLiveEnrollment() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        let state = try PreviewStateFixture(self)
        let initial = GatewayEnrollmentStore(fileURL: state.file)
        let enrollment = try initial.enroll(state.origin(fixture))
        let failing = GatewayEnrollmentStore(fileURL: state.file, writeState: { _, _ in throw FixtureFailure.write },
                                              removeStore: { _ in XCTFail("No removal after a failed retirement write") })
        let controller = GatewayViewController(store: failing)
        let installed = try mountPreview(controller)
        defer { installed.restore() }
        state.cleanUp(enrollment.storeID, store: controller.webView?.configuration.websiteDataStore, in: self)
        controller.uncoverAfterActivation()
        try await waitForPreview { controller.webView?.title == "Enrolled" }
        weak let original = controller.webView
        try await controller.forgetConfirmationButton().sendActions(for: .touchUpInside)
        XCTAssertEqual(controller.notice, "Could not save this change. The gateway is still enrolled.")
        let dismiss = try controller.button("gateway.dismiss")
        XCTAssertTrue(dismiss.isHidden, "Failed Forget storage notice must not show Dismiss")
        dismiss.sendActions(for: .touchUpInside)
        XCTAssertEqual(controller.notice, "Could not save this change. The gateway is still enrolled.")
        XCTAssertNotNil(original)
        XCTAssertTrue(controller.webView === original)
        XCTAssertEqual(try GatewayEnrollmentStore(fileURL: state.file).state(), .enrolled(enrollment))
        controller.retireOwner()
        try await waitForPreview { original == nil }
    }

    @MainActor
    func testFailedForgetWhileOfflineKeepsSettingsAndRetryBeforeFirstCommit() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        try await fixture.setRootStatus(503)
        let state = try PreviewStateFixture(self)
        let initial = GatewayEnrollmentStore(fileURL: state.file)
        let enrollment = try initial.enroll(state.origin(fixture, .unavailable))
        let failing = GatewayEnrollmentStore(fileURL: state.file, writeState: { _, _ in throw FixtureFailure.write },
                                              removeStore: { _ in XCTFail("No removal after a failed retirement write") })
        let controller = GatewayViewController(store: failing)
        let installed = try mountPreview(controller)
        defer { installed.restore() }
        state.cleanUp(enrollment.storeID, store: controller.webView?.configuration.websiteDataStore, in: self)
        controller.uncoverAfterActivation()
        let web = try XCTUnwrap(controller.webView)
        // A 503 prevents a root commit; then a real transport failure brings up offline recovery.
        try await waitForPreview { controller.notice == "Could not load this gateway page." && !web.isLoading }
        web.load(URLRequest(url: fixture.url(.unavailable, "/__preview/disconnect")))
        try await waitForPreview {
            controller.notice == "Could not reach the gateway. Check your connection and try again." && !web.isLoading
        }

        let settings = try controller.button("gateway.settings")
        let retry = try controller.button("gateway.retry")
        XCTAssertTrue(settings.previewIsVisible)
        XCTAssertTrue(retry.previewIsVisible)
        settings.sendActions(for: .touchUpInside)
        let sheet = try settingsSheet(controller)
        try await waitForPreview { sheet.view.window != nil && !sheet.isBeingPresented }
        try sheetButton(sheet, "gateway.forget").sendActions(for: .touchUpInside)
        try sheetButton(sheet, "gateway.confirmForget").sendActions(for: .touchUpInside)
        try await waitForPreview { controller.presentedViewController == nil }

        XCTAssertEqual(controller.notice, "Could not save this change. The gateway is still enrolled.")
        XCTAssertEqual(try initial.state(), .enrolled(enrollment))
        XCTAssertTrue(settings.previewIsVisible, "A failed Forget must leave in-app Settings accessible")
        XCTAssertTrue(retry.previewIsVisible, "A failed Forget must not hide offline retry")
        XCTAssertFalse(try controller.button("gateway.dismiss").previewIsVisible)

        addTeardownBlock { @MainActor in try await LoopbackHTTPSFixture.load().setRootStatus(503) }
        try await fixture.setRootStatus(200)
        let rootsBefore = try await fixture.requests(.unavailable, "/").count
        retry.sendActions(for: .touchUpInside)
        XCTAssertNil(controller.notice, "Retry clears the failed-Forget notice immediately")
        XCTAssertTrue(settings.previewIsVisible, "Settings stays accessible until a document commits")
        try await waitForPreview { web.title == "Enrolled" && !web.isLoading }
        let requests = try await fixture.requests(.unavailable, "/")
        XCTAssertEqual(requests.dropFirst(rootsBefore).map(\.method), ["GET"])
        XCTAssertFalse(settings.previewIsVisible)
        XCTAssertFalse(retry.previewIsVisible)
    }

    @MainActor
    func testSetupExplainsGatewayOperatorTrust() async throws {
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

        XCTAssertTrue(controller.acceptGatewaySettingsRequest())
        let alert = UIAlertController(title: "External", message: nil, preferredStyle: .alert)
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            controller.present(alert, animated: false) { continuation.resume() }
        }
        XCTAssertFalse(controller.acceptGatewaySettingsRequest())
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            controller.dismiss(animated: false) { continuation.resume() }
        }
        XCTAssertTrue(controller.acceptGatewaySettingsRequest())
    }

    @MainActor
    func testSetupOnlyEnrolledAddressCanOpenTheFirstDocument() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        let state = try PreviewStateFixture(self)
        let store = GatewayEnrollmentStore(fileURL: state.file)
        let origin = try state.origin(fixture)
        let controller = GatewayViewController(store: store)
        let installed = try mountPreview(controller)
        defer { installed.restore() }
        controller.uncoverAfterActivation()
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
        state.cleanUp(enrollment.storeID, store: controller.webView?.configuration.websiteDataStore, in: self)
        XCTAssertEqual(try GatewayEnrollmentStore(fileURL: state.file).state(), .enrolled(enrollment))
        XCTAssertEqual(enrollment.origin, origin)
        XCTAssertEqual(controller.webView?.configuration.websiteDataStore.identifier, enrollment.storeID)
        try await waitForPreview { controller.webView?.title == "Enrolled" }
        let sheet = try await controller.openSettingsSheet()
        let address = try XCTUnwrap(sheet.view.previewSubview("gateway.address", of: UILabel.self))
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
        let echo = "/__preview/cookie-echo"
        var view: WKWebView? = try store.makeWebView()
        var heldStore = view?.configuration.websiteDataStore
        state.cleanUp(enrollment.storeID, store: heldStore, in: self)
        XCTAssertEqual(heldStore?.identifier, enrollment.storeID)
        XCTAssertEqual(heldStore?.isPersistent, true)
        try await expectHTTP(401, fixture.url(.enrolled, echo), in: view, phase: "initial-unauthenticated")
        try await expectHTTP(200, fixture.url(.enrolled, "/__preview/set-cookie"), in: view, phase: "set-cookie")
        try await expectHTTP(200, fixture.url(.enrolled, echo), in: view, phase: "post-set-cookie")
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
        try await expectHTTP(200, fixture.url(.foreign, echo), in: positive, origin: otherOrigin, phase: "positive-control-foreign")
        positive?.stopLoading()
        weak let releasedPositive = positive
        weak let releasedStore = heldStore
        positive = nil
        heldStore = nil
        try await waitForPreview { releasedPositive == nil && releasedStore == nil }

        let before = await WKWebsiteDataStore.allDataStoreIdentifiers
        XCTAssertTrue(before.contains(enrollment.storeID))
        try store.beginForget()
        try await store.finishForget(for: enrollment.storeID)
        let remaining = await WKWebsiteDataStore.allDataStoreIdentifiers
        XCTAssertFalse(remaining.contains(enrollment.storeID))
        print("Retired identifier absent after real WebKit removal")

        // Test only: reopen the retired identifier after verifying its disappearance.
        var reopened: WKWebView? = cookieProbeView(for: enrollment.storeID)
        let reopenedRequestCount = try await fixture.requests(.enrolled, echo).count
        try await expectHTTP(401, fixture.url(.enrolled, echo), in: reopened, phase: "reopened-retired-id")
        let reopenedRequests = try await fixture.requests(.enrolled, echo)
        XCTAssertEqual(reopenedRequests.dropFirst(reopenedRequestCount).map(\.method), ["GET"],
                       "Reopened retired ID 401 requires an actual, permitted request")
        XCTAssertEqual(reopenedRequests.dropFirst(reopenedRequestCount).first?.destination, "document")
        reopened?.stopLoading()
        weak let releasedReopened = reopened
        weak let reopenedStore = reopened?.configuration.websiteDataStore
        reopened = nil
        try await waitForPreview { releasedReopened == nil }
        try await removeFixtureStore(enrollment.storeID, weakStore: { reopenedStore })
        let afterReopenCleanup = await WKWebsiteDataStore.allDataStoreIdentifiers
        XCTAssertFalse(afterReopenCleanup.contains(enrollment.storeID))

        let fresh = try store.enroll(otherOrigin)
        XCTAssertNotEqual(fresh.storeID, enrollment.storeID)
        var freshView: WKWebView? = try store.makeWebView()
        state.cleanUp(fresh.storeID, store: freshView?.configuration.websiteDataStore, in: self)
        let requestCount = try await fixture.requests(.foreign, echo).count
        try await expectHTTP(401, fixture.url(.foreign, echo), in: freshView, origin: fresh.origin, phase: "fresh-reenrollment")
        let requests = try await fixture.requests(.foreign, echo)
        XCTAssertEqual(requests.dropFirst(requestCount).map(\.method), ["GET"], "401 requires an actual, permitted request")
        XCTAssertEqual(requests.dropFirst(requestCount).first?.destination, "document")
        freshView?.stopLoading()
        weak let releasedFresh = freshView
        freshView = nil
        try await waitForPreview { releasedFresh == nil }
        try store.beginForget()
        try await store.finishForget(for: fresh.storeID)
    }

    @MainActor
    func testAbsentRetiredStoreIsFinishedWithoutReopeningIt() async throws {
        let state = try PreviewStateFixture(self)
        let store = GatewayEnrollmentStore(fileURL: state.file)
        let origin = try XCTUnwrap(GatewayOrigin(rootInput: "https://example.test/"))
        let enrollment = try store.enroll(origin) // No view was made.
        state.cleanUp(enrollment.storeID, in: self)
        try store.beginForget()
        let stale = GatewayEnrollmentStore(fileURL: state.file, removeStore: { _ in
            XCTFail("A cleanup for another ID must not enter the current retirement's remover")
        })
        try await stale.finishForget(for: UUID())
        XCTAssertEqual(try store.state(), .retiring(enrollment.storeID))
        try await store.finishForget(for: enrollment.storeID)
        XCTAssertEqual(try store.state(), .setup)
        let ids = await WKWebsiteDataStore.allDataStoreIdentifiers
        XCTAssertFalse(ids.contains(enrollment.storeID))
    }

    @MainActor
    func testRemovalRetryIsBoundedToStillRegisteredRetiredID() async throws {
        try await checkConcurrentRemovalDuringTransientAbsence()
        // Drive fixture teardown with a weak witness and virtual time, not a live WebKit session.
        for releaseAfter in [0, 1, 2, Int.max] {
            var owner: NSObject? = NSObject()
            weak var witness = owner
            if releaseAfter == 0 { owner = nil }
            let disappearsDuringWait = releaseAfter == 1
            let start = ContinuousClock.now
            var now = start
            var waits = 0
            var checkedAt: [Int] = []
            let registered = try await fixtureStoreReadyForRemoval(
                viewReleased: true, storeAlive: { witness != nil }, started: start,
                now: { now }, sleepUntil: { wake in
                    guard wake > now, wake <= start + .milliseconds(250) else { throw FixtureFailure.expectationTimedOut }
                    now = wake
                    waits += 1
                    if waits == releaseAfter { owner = nil }
                }, isRegistered: { checkedAt.append(waits); return !disappearsDuringWait })
            withExtendedLifetime(owner) {}
            XCTAssertEqual(registered, !disappearsDuringWait, "Only disappearance permits skipping removal")
            XCTAssertEqual(checkedAt, waits == 0 ? [] : [waits], "Recheck the identifier only after waiting")
            if releaseAfter == Int.max {
                XCTAssertEqual(now, start + .milliseconds(250), "Stop waiting at the first backoff bound")
            } else {
                XCTAssertEqual(waits, releaseAfter, "Do not start removal while the released view’s store is draining")
            }
        }
        for succeedsOnRetry in [true, false] {
            let id = UUID()
            var registered = [id, UUID()]
            var purged: [UUID] = []
            var removed: [UUID] = []
            var order: [String] = []
            var waits = 0
            do {
                try await GatewayEnrollmentStore.removeRegisteredStore(id, identifiers: { registered }, purgeCookies: { target in
                    purged.append(target)
                    order.append("purge")
                }, remove: { target in
                    removed.append(target)
                    order.append("remove")
                    guard succeedsOnRetry, removed.count == 2 else { throw FixtureFailure.write }
                    registered.removeAll { $0 == target }
                }, waitForRelease: {
                    waits += 1
                    order.append("wait")
                })
                XCTAssertTrue(succeedsOnRetry, "Still registered after two failures must be reported as a cleanup failure")
                XCTAssertFalse(registered.contains(id))
            } catch FixtureFailure.write {
                XCTAssertFalse(succeedsOnRetry)
                XCTAssertTrue(registered.contains(id))
            }
            XCTAssertEqual(purged, [id], "Cookie purge must run exactly once before removal and never on retry")
            XCTAssertEqual(removed, [id, id])
            XCTAssertEqual(waits, 1)
            XCTAssertEqual(order, ["purge", "remove", "wait", "remove"])
        }

        // Post-removal absence check: when remove returns nil error while id is still listed,
        // wait once and retry remove without re-calling purgeCookies; if still listed after
        // the second attempt, fail closed and keep finishForget(for:) in .retiring(id).
        for disappearsOnSecondAttempt in [true, false] {
            let state = try PreviewStateFixture(self)
            let origin = try XCTUnwrap(GatewayOrigin(rootInput: "https://example.test/"))
            var registered: [UUID] = []
            var purged: [UUID] = []
            var removed: [UUID] = []
            var order: [String] = []
            var waits = 0
            let store = GatewayEnrollmentStore(fileURL: state.file, removeStore: { target in
                try await GatewayEnrollmentStore.removeRegisteredStore(target, identifiers: { registered }, purgeCookies: { id in
                    purged.append(id)
                    order.append("purge")
                }, remove: { id in
                    removed.append(id)
                    order.append("remove")
                    if disappearsOnSecondAttempt, removed.count == 2 {
                        registered.removeAll { $0 == id }
                    }
                }, waitForRelease: {
                    waits += 1
                    order.append("wait")
                })
            })
            let enrollment = try store.enroll(origin)
            registered = [enrollment.storeID, UUID()]
            try store.beginForget()
            do {
                try await store.finishForget(for: enrollment.storeID)
                XCTAssertTrue(disappearsOnSecondAttempt, "Still registered after two nil-error removals must throw and preserve .retiring")
                XCTAssertEqual(try store.state(), .setup)
                XCTAssertFalse(registered.contains(enrollment.storeID))
            } catch {
                XCTAssertFalse(disappearsOnSecondAttempt, "Second removal that actually removes the ID must succeed")
                XCTAssertEqual(try store.state(), .retiring(enrollment.storeID), "Failed post-removal verification must keep the .retiring tombstone")
                XCTAssertTrue(registered.contains(enrollment.storeID))
            }
            XCTAssertEqual(purged, [enrollment.storeID], "Cookie purge must run once before removal and never on post-check retry")
            XCTAssertEqual(removed, [enrollment.storeID, enrollment.storeID])
            XCTAssertEqual(waits, 1)
            XCTAssertEqual(order, ["purge", "remove", "wait", "remove"])
        }

        // Delayed stable-absence verification. WebKit's network process can recreate a store
        // directory moments after remove(forIdentifier:) deleted it, so absence is trusted only
        // when the identifier is missing both before and after the settling wait. If a late
        // resurrection is caught on that recheck, the bounded retry runs one more remove.
        do {
            let state = try PreviewStateFixture(self)
            let origin = try XCTUnwrap(GatewayOrigin(rootInput: "https://example.test/"))
            let unrelated = UUID()
            var registered: [UUID] = []
            var purgeCount = 0
            var removeCount = 0
            var stabilityChecks = 0
            var releaseWaits = 0
            var order: [String] = []
            let store = GatewayEnrollmentStore(fileURL: state.file, removeStore: { target in
                try await GatewayEnrollmentStore.removeRegisteredStore(target, identifiers: { registered }, purgeCookies: { _ in
                    purgeCount += 1
                    order.append("purge")
                }, remove: { id in
                    removeCount += 1
                    order.append("remove")
                    // First remove deletes the ID; second remove ends the late resurrection.
                    registered.removeAll { $0 == id }
                }, waitForRelease: {
                    releaseWaits += 1
                    order.append("release-wait")
                }, waitForStableAbsence: {
                    stabilityChecks += 1
                    order.append("stable-wait")
                    // Late resurrection: during the first remove's stability wait, the network
                    // process re-lists the identifier; the second stability wait leaves it absent.
                    if removeCount == 1 { registered = [target, unrelated] }
                })
            })
            let enrollment = try store.enroll(origin)
            registered = [enrollment.storeID, unrelated]
            try store.beginForget()
            try await store.finishForget(for: enrollment.storeID)
            XCTAssertEqual(try store.state(), .setup)
            XCTAssertEqual(purgeCount, 1, "Cookie purge must run exactly once across the stable-absence retry")
            XCTAssertEqual(removeCount, 2, "A late resurrection must be followed by exactly one more remove")
            XCTAssertEqual(releaseWaits, 1)
            XCTAssertEqual(stabilityChecks, 2, "Both post-remove absence checks must run the stability wait")
            XCTAssertEqual(order, ["purge", "remove", "stable-wait", "release-wait", "remove", "stable-wait"])
            XCTAssertEqual(registered, [unrelated])
        }
        do {
            // Twice-resurrected: the identifier reappears after the second remove's stability
            // wait as well; removal must fail closed and keep the durable tombstone.
            let state = try PreviewStateFixture(self)
            let origin = try XCTUnwrap(GatewayOrigin(rootInput: "https://example.test/"))
            let unrelated = UUID()
            var registered: [UUID] = []
            var purgeCount = 0
            var removeCount = 0
            var stabilityChecks = 0
            var releaseWaits = 0
            let store = GatewayEnrollmentStore(fileURL: state.file, removeStore: { target in
                try await GatewayEnrollmentStore.removeRegisteredStore(target, identifiers: { registered }, purgeCookies: { _ in
                    purgeCount += 1
                }, remove: { target in
                    removeCount += 1
                    registered.removeAll { $0 == target }
                }, waitForRelease: {
                    releaseWaits += 1
                }, waitForStableAbsence: {
                    // Every stability wait resurrects the identifier: the removal never settles.
                    registered = [target, unrelated]
                    stabilityChecks += 1
                })
            })
            let enrollment = try store.enroll(origin)
            registered = [enrollment.storeID, unrelated]
            try store.beginForget()
            do {
                try await store.finishForget(for: enrollment.storeID)
                XCTFail("A twice-resurrected identifier must fail closed")
            } catch {
                XCTAssertEqual(try store.state(), .retiring(enrollment.storeID), "A resurrection past the final stability check must keep the .retiring tombstone")
            }
            XCTAssertEqual(purgeCount, 1, "Cookie purge must never be repeated on the stable-absence retry")
            XCTAssertEqual(removeCount, 2, "Removal is bounded to the two attempts")
            XCTAssertEqual(releaseWaits, 1)
            XCTAssertEqual(stabilityChecks, 2, "Once after each remove")
            XCTAssertTrue(registered.contains(enrollment.storeID))
        }

        let absent = UUID()
        var absentPurged = 0
        var absentRemoved = 0
        var absentStabilityChecks = 0
        try await GatewayEnrollmentStore.removeRegisteredStore(absent, identifiers: { [UUID()] },
            purgeCookies: { _ in absentPurged += 1 }, remove: { _ in absentRemoved += 1 },
            waitForRelease: { XCTFail("Absent ID must not wait") },
            waitForStableAbsence: {
                absentStabilityChecks += 1
                XCTFail("Originally unregistered ID must not wait for stability")
            })
        XCTAssertEqual(absentPurged, 0, "Absent ID must never be opened for cookie purge")
        XCTAssertEqual(absentRemoved, 0)
        XCTAssertEqual(absentStabilityChecks, 0)

        let zero = UUID(uuid: (0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0))
        var zeroIdentifiers = 0
        var zeroPurged = 0
        var zeroRemoved = 0
        do {
            try await GatewayEnrollmentStore.removeRegisteredStore(zero, identifiers: { zeroIdentifiers += 1; return [zero] },
                purgeCookies: { _ in zeroPurged += 1 }, remove: { _ in zeroRemoved += 1 },
                waitForRelease: { XCTFail("Zero ID must not wait") },
                waitForStableAbsence: { XCTFail("Zero ID must not wait for stability") })
            XCTFail("Zero ID must fail closed")
        } catch {
            XCTAssertEqual(zeroIdentifiers, 0)
            XCTAssertEqual(zeroPurged, 0, "Zero ID must never be opened for cookie purge")
            XCTAssertEqual(zeroRemoved, 0)
        }
    }

    @MainActor
    private func checkConcurrentRemovalDuringTransientAbsence() async throws {
        let state = try PreviewStateFixture(self)
        let origin = try XCTUnwrap(GatewayOrigin(rootInput: "https://example.test/"))
        var registered: [UUID] = []
        var attempts = 0
        var settling = false
        var resume = false
        let first = GatewayEnrollmentStore(fileURL: state.file, removeStore: { id in
            try await GatewayEnrollmentStore.removeRegisteredStore(id, identifiers: { registered }, remove: { _ in
                attempts += 1
                if attempts > 1 { throw FixtureFailure.write }
                registered = []
            }, waitForRelease: {}, waitForStableAbsence: {
                settling = true
                try await waitForPreview { resume }
                registered = [id] // The first absence was transient; the second removal fails.
            })
        })
        let id = try first.enroll(origin).storeID
        registered = [id]
        try first.beginForget()
        var competingRemovals = 0
        let reconnect = GatewayEnrollmentStore(fileURL: state.file, removeStore: { target in
            competingRemovals += 1
            try await GatewayEnrollmentStore.removeRegisteredStore(target, identifiers: { registered },
                remove: { _ in XCTFail("Another owner started a competing removal") }, waitForRelease: {})
        })
        var failures = 0
        var completions = 0
        @MainActor func finish(_ owner: GatewayEnrollmentStore) async {
            defer { completions += 1 }
            do { try await owner.finishForget(for: id) }
            catch FixtureFailure.write { failures += 1 }
            catch { XCTFail("Unexpected retirement error: \(error)") }
        }
        let removing = Task { @MainActor in await finish(first) }
        defer { resume = true; removing.cancel() }
        try await waitForPreview { settling }
        let otherState = try PreviewStateFixture(self)
        let other = GatewayEnrollmentStore(fileURL: otherState.file, removeStore: { target in
            XCTAssertNotEqual(target, id)
        })
        let otherID = try other.enroll(origin).storeID
        try other.beginForget()
        try await other.finishForget(for: otherID)
        XCTAssertEqual(try other.state(), .setup, "Unrelated identifiers must not join this removal")
        var started = false
        let joining = Task { @MainActor in
            started = true
            await finish(reconnect)
        }
        defer { joining.cancel() }
        // The reconnect enters finishForget on the same actor before yielding.
        try await waitForPreview { started }
        XCTAssertEqual(try first.state(), .retiring(id))
        resume = true
        try await waitForPreview { completions == 2 }
        XCTAssertEqual(competingRemovals, 0)
        XCTAssertEqual(attempts, 2)
        XCTAssertEqual(failures, 2, "Both owners must observe the same failure")
        XCTAssertEqual(try reconnect.state(), .retiring(id))
        let retry = GatewayEnrollmentStore(fileURL: state.file, removeStore: { target in
            registered.removeAll { $0 == target }
        })
        try await retry.finishForget(for: id)
        XCTAssertTrue(registered.isEmpty)
        XCTAssertEqual(try first.state(), .setup, "A failed removal must release its slot for Retry")
    }

    @MainActor
    func testReconciledRetirementNeverRemovesAgain() async throws {
        for disappearedDuringWait in [false, true] {
            let id = UUID()
            let unrelatedID = UUID()
            var registered = [id, unrelatedID]
            var purged: [UUID] = []
            var attempts: [UUID] = []
            var waited = false
            try await GatewayEnrollmentStore.removeRegisteredStore(id, identifiers: { registered }, purgeCookies: { target in
                purged.append(target)
            }, remove: { target in
                attempts.append(target)
                if !disappearedDuringWait { registered = [unrelatedID] }
                throw FixtureFailure.write
            }, waitForRelease: {
                waited = true
                registered = [unrelatedID]
            })
            XCTAssertEqual(purged, [id])
            XCTAssertEqual(attempts, [id])
            XCTAssertEqual(waited, disappearedDuringWait)
            XCTAssertEqual(registered, [unrelatedID])
        }

        let vanishedID = UUID()
        let unrelatedID = UUID()
        var registered = [vanishedID, unrelatedID]
        var purged: [UUID] = []
        var attempts: [UUID] = []
        var waited = false
        try await GatewayEnrollmentStore.removeRegisteredStore(vanishedID, identifiers: { registered }, purgeCookies: { target in
            purged.append(target)
            registered = [unrelatedID]
        }, remove: { target in
            attempts.append(target)
        }, waitForRelease: {
            waited = true
        })
        XCTAssertEqual(purged, [vanishedID])
        XCTAssertTrue(attempts.isEmpty, "A store that disappears after cookie purge must not be removed again")
        XCTAssertFalse(waited)
        XCTAssertEqual(registered, [unrelatedID])

        let reconciledAfterNilRemoveID = UUID()
        var reconciledRegistered = [reconciledAfterNilRemoveID, unrelatedID]
        var reconciledPurged: [UUID] = []
        var reconciledAttempts: [UUID] = []
        var reconciledWaited = false
        try await GatewayEnrollmentStore.removeRegisteredStore(reconciledAfterNilRemoveID, identifiers: { reconciledRegistered }, purgeCookies: { target in
            reconciledPurged.append(target)
        }, remove: { target in
            reconciledAttempts.append(target)
        }, waitForRelease: {
            reconciledWaited = true
            reconciledRegistered = [unrelatedID]
        })
        XCTAssertEqual(reconciledPurged, [reconciledAfterNilRemoveID])
        XCTAssertEqual(reconciledAttempts, [reconciledAfterNilRemoveID], "A store that disappears during wait after nil-error remove must not be removed a second time")
        XCTAssertTrue(reconciledWaited)
        XCTAssertEqual(reconciledRegistered, [unrelatedID])

        // With the default (no-op) settling wait, existing injected call counts are unchanged:
        // a store that vanishes after cookie purge is stably absent and is never removed again.
        let stablyVanishedID = UUID()
        var stablyRegistered = [stablyVanishedID, unrelatedID]
        var stablyPurged: [UUID] = []
        var stablyRemoved = 0
        var stablyChecked = 0
        try await GatewayEnrollmentStore.removeRegisteredStore(stablyVanishedID, identifiers: { stablyRegistered }, purgeCookies: { target in
            stablyPurged.append(target)
            stablyRegistered = [unrelatedID]
        }, remove: { _ in stablyRemoved += 1 }, waitForRelease: { XCTFail("A stably absent store must not wait for release") },
           waitForStableAbsence: { stablyChecked += 1 })
        XCTAssertEqual(stablyPurged, [stablyVanishedID])
        XCTAssertEqual(stablyRemoved, 0, "Stable absence after purge must not remove again")
        XCTAssertEqual(stablyChecked, 1, "Disappearing after purge still verifies stability once")
        XCTAssertEqual(stablyRegistered, [unrelatedID])

        // Disappearing during waitForRelease must also pass stability; if it resurrects during
        // that stability wait, the second remove runs once and then settles cleanly.
        let resurrectedDuringWaitID = UUID()
        var waitRegistered = [resurrectedDuringWaitID, unrelatedID]
        var waitPurged = 0
        var waitRemoved = 0
        var waitStabilityChecks = 0
        try await GatewayEnrollmentStore.removeRegisteredStore(resurrectedDuringWaitID, identifiers: { waitRegistered }, purgeCookies: { _ in
            waitPurged += 1
        }, remove: { target in
            waitRemoved += 1
            if waitRemoved == 2 { waitRegistered.removeAll { $0 == target } }
        }, waitForRelease: {
            waitRegistered = [unrelatedID]
        }, waitForStableAbsence: {
            waitStabilityChecks += 1
            if waitStabilityChecks == 1 { waitRegistered = [resurrectedDuringWaitID, unrelatedID] }
        })
        XCTAssertEqual(waitPurged, 1)
        XCTAssertEqual(waitRemoved, 2)
        XCTAssertEqual(waitStabilityChecks, 2)
        XCTAssertEqual(waitRegistered, [unrelatedID])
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
                    try await store.finishForget(for: UUID())
                    XCTFail("Corrupt state must not clear the enrollment file")
                } catch {
                    XCTAssertEqual(try Data(contentsOf: state.file), bytes)
                }
            }
        }
    }

    @MainActor
    private func expectHTTP(_ expected: Int, _ url: URL, in view: WKWebView?, origin: GatewayOrigin? = nil,
                            phase: String, file: StaticString = #filePath, line: UInt = #line) async throws {
        let browser = try XCTUnwrap(view, "[\(phase)] Missing probe web view", file: file, line: line)
        let delegate = HTTPProbe(origin: origin)
        browser.navigationDelegate = delegate
        defer { browser.navigationDelegate = nil }
        browser.load(URLRequest(url: url))
        try await waitForPreview({ delegate.status != nil || delegate.failed }, file: file, line: line)
        XCTAssertFalse(delegate.failed, "[\(phase)] Default platform trust and admitted request required", file: file, line: line)
        XCTAssertEqual(delegate.status, expected, "[\(phase)] Cookie check at \(url.path()) with expected \(expected)", file: file, line: line)
        guard delegate.status == expected else {
            browser.stopLoading()
            let drainDeadline = ContinuousClock.now + .seconds(2)
            while browser.isLoading && ContinuousClock.now < drainDeadline {
                try? await Task.sleep(for: .milliseconds(20))
            }
            throw FixtureFailure.unexpectedStatus
        }
        if origin == nil || expected == 200 { try await waitForPreview({ delegate.finished }, file: file, line: line) }
        else { try await waitForPreview({ !browser.isLoading }, file: file, line: line) }
        print("Fixture probe [\(phase)]: \(url.path()) returned \(expected)")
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
            let verdict = policy?.action(url: action.request.url, isMainFrame: action.targetFrame?.isMainFrame,
                                         isFormResubmitted: false, shouldPerformDownload: false)
            decisionHandler(verdict == nil || verdict == .allow ? .allow : .cancel)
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

@MainActor
func mountPreview(_ controller: GatewayViewController) throws -> (window: UIWindow, restore: @MainActor () -> Void) {
    let window = try previewWindow()
    let previous = window.rootViewController
    window.rootViewController = controller
    controller.view.layoutIfNeeded()
    return (window, {
        controller.retireOwner()
        window.rootViewController = previous
    })
}

@MainActor
private func requestSettings(_ controller: GatewayViewController) {
    controller.requestGatewaySettings()
}

@MainActor
private func settingsSheet(_ controller: GatewayViewController) throws -> UIViewController {
    try XCTUnwrap(controller.presentedViewController, "Gateway Settings must open a native sheet")
}

@MainActor
private func sheetButton(_ sheet: UIViewController, _ id: String) throws -> UIButton {
    let button = try XCTUnwrap(sheet.view.previewSubview(id, of: UIButton.self), "Missing sheet button \(id)")
    XCTAssertTrue(button.previewIsVisible, "Hidden sheet button \(id)")
    XCTAssertTrue(button.isEnabled, "Disabled sheet button \(id)")
    return button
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
    func cleanUp(_ id: UUID, store: WKWebsiteDataStore? = nil, view: WKWebView? = nil,
                 in test: XCTestCase, mayStayInUse: Bool = false) {
        test.addTeardownBlock { @MainActor [weak store, weak view] in
            try await removeFixtureStore(id, weakStore: { store }, weakView: { view }, mayStayInUse: mayStayInUse)
        }
    }
}

/// Takes a WebKit foreground activity on a retired `about:blank` view (one bounded
/// `evaluateJavaScript` read) right before dropping the last reference to it.
/// Uses WebKit's completion-handler overload with a box that captures neither `view` nor `store`,
/// so a stalled evaluation can never retain them in a stuck Task, and never reloads or reattaches `view`.
@MainActor
func drainRetiredBlankBeforeRelease(_ view: WKWebView, file: StaticString = #filePath, line: UInt = #line) async throws {
    @MainActor final class Reply {
        var result: String?
        var done = false
    }
    let reply = Reply()
    view.evaluateJavaScript("[location.href, document.scripts.length].join('|')") { value, _ in
        MainActor.assumeIsolated {
            reply.result = value as? String
            reply.done = true
        }
    }
    let deadline = ContinuousClock.now + .seconds(5)
    while !reply.done && ContinuousClock.now < deadline {
        try await Task.sleep(for: .milliseconds(20))
    }
    XCTAssertEqual(reply.result, "about:blank|0",
                   "Retired blank view must answer one bounded read before release",
                   file: file, line: line)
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

/// WebKit's network process can briefly keep a data store session busy after the owning view
/// has been released, answering code 1 with this specific reason.
private func storeInUseByNetworkProcess(_ error: any Error) -> Bool {
    let error = error as NSError
    return error.domain == "WKWebSiteDataStore"
        && error.code == 1
        && error.localizedDescription.hasPrefix("Data store is in use (by network process)")
}

private struct FixtureStoreRemovalTimeout: Error, LocalizedError, CustomStringConvertible {
    struct Timing {
        var preflight = Duration.zero
        var firstRemove = Duration.zero
        var lastRemove = Duration.zero
        var eviction = Duration.zero
    }

    let attempts: Int
    let elapsed: Duration
    let timing: Timing
    let firstRefusal: String
    let lastRefusal: String
    let evictedCaches: Bool
    let firstWeakViewNil: Bool
    let lastWeakViewNil: Bool
    let firstWeakStoreNil: Bool
    let lastWeakStoreNil: Bool

    var description: String {
        "Fixture store removal did not complete after \(attempts) attempt(s) in \(elapsed) " +
        "(preflight=\(timing.preflight), firstRemove=\(timing.firstRemove), lastRemove=\(timing.lastRemove), " +
        "eviction=\(timing.eviction), firstRefusal=\(firstRefusal), lastRefusal=\(lastRefusal), evictedCaches=\(evictedCaches), " +
        "firstWeakViewNil=\(firstWeakViewNil), lastWeakViewNil=\(lastWeakViewNil), " +
        "firstWeakStoreNil=\(firstWeakStoreNil), lastWeakStoreNil=\(lastWeakStoreNil))"
    }

    var errorDescription: String? { description }
}

/// Evicts WebKit session/back-forward/process caches on an already-live UI-process data store
/// without retaining a strong reference past this helper's return.
@MainActor
private func evictFixtureStoreCachesIfAlive(id: UUID, weakStore: (() -> WKWebsiteDataStore?)?) async -> Bool {
    guard let live = weakStore?(), live.identifier == id else { return false }
    await live.removeData(ofTypes: WKWebsiteDataStore.allWebsiteDataTypes(), modifiedSince: .distantPast)
    return true
}

/// The ID was just enumerated. Give a still-live store up to one initial backoff
/// to drain after its view, without holding it across suspension. A live witness
/// at the bound is not proof of failure or success: still try strict removal.
@MainActor
private func fixtureStoreReadyForRemoval(
    viewReleased: Bool, storeAlive: () -> Bool, started: ContinuousClock.Instant,
    now: () -> ContinuousClock.Instant = { .now },
    sleepUntil: (ContinuousClock.Instant) async throws -> Void = { try await Task.sleep(until: $0, clock: .continuous) },
    isRegistered: () async -> Bool
) async throws -> Bool {
    guard viewReleased, storeAlive() else { return true }
    let deadline = started + .milliseconds(250)
    repeat {
        let current = now()
        guard current < deadline else { break }
        try await sleepUntil(min(current + .milliseconds(20), deadline))
    } while storeAlive()
    return await isRegistered()
}

/// Test-only removal of a fixture's named WebKit store.
/// A view that used the store must be released first; WebKit can still answer "in use" for a
/// moment while it tears the session down, so that answer alone gets a bounded wait.
@MainActor
private func removeFixtureStore(_ id: UUID, weakStore: (() -> WKWebsiteDataStore?)? = nil,
                                weakView: (() -> WKWebView?)? = nil,
                                mayStayInUse: Bool = false) async throws {
    guard await WKWebsiteDataStore.allDataStoreIdentifiers.contains(id) else { return }
    let clock = ContinuousClock()
    let started = clock.now
    let defaultDeadline = started + .seconds(8)
    let networkProcessDeadline = started + .seconds(30)
    let backoff: [Duration] = [.milliseconds(250), .milliseconds(500), .milliseconds(1_000)]
    var attempts = 0
    var attemptedCacheEviction = false
    var evictedCaches = false
    var sawNetworkProcessInUse = false
    var firstRefusal: String?
    var lastRefusal = "none"
    let firstWeakViewNil = weakView?() == nil
    let firstWeakStoreNil = weakStore?() == nil
    var timing = FixtureStoreRemovalTimeout.Timing()
    guard try await fixtureStoreReadyForRemoval(
        viewReleased: firstWeakViewNil, storeAlive: { weakStore?() != nil }, started: started,
        isRegistered: { await WKWebsiteDataStore.allDataStoreIdentifiers.contains(id) }) else { return }
    timing.preflight = started.duration(to: clock.now)
    while true {
        attempts += 1
        var removeSucceeded = false
        do {
            let removing = clock.now
            defer {
                timing.lastRemove = removing.duration(to: clock.now)
                if attempts == 1 { timing.firstRemove = timing.lastRemove }
            }
            try await WKWebsiteDataStore.remove(forIdentifier: id)
            removeSucceeded = true
        } catch {
            guard storeInUse(error) else { throw error }
            let networkInUse = storeInUseByNetworkProcess(error)
            if !legacyWebKit, networkInUse { sawNetworkProcessInUse = true }
            let kind = networkInUse ? "in-use-by-network-process" : "in-use"
            if firstRefusal == nil { firstRefusal = kind }
            lastRefusal = kind
            if !attemptedCacheEviction, networkInUse {
                attemptedCacheEviction = true
                let evicting = clock.now
                evictedCaches = await evictFixtureStoreCachesIfAlive(id: id, weakStore: weakStore)
                timing.eviction = evicting.duration(to: clock.now)
            }
            let deadline = (!legacyWebKit && networkInUse)
                ? networkProcessDeadline
                : defaultDeadline
            let now = clock.now
            guard now < deadline else {
                guard await WKWebsiteDataStore.allDataStoreIdentifiers.contains(id) else { return }
                // Measured on iOS 26.5: a view whose location request is never answered outlives its
                // owner for the rest of the host process, so its store cannot be removed here. A test
                // that knows it leaves such a view declares it; the leftover is reported, not hidden.
                guard mayStayInUse, legacyWebKit else {
                    throw FixtureStoreRemovalTimeout(
                        attempts: attempts,
                        elapsed: started.duration(to: now),
                        timing: timing,
                        firstRefusal: firstRefusal ?? kind,
                        lastRefusal: lastRefusal,
                        evictedCaches: evictedCaches,
                        firstWeakViewNil: firstWeakViewNil,
                        lastWeakViewNil: weakView?() == nil,
                        firstWeakStoreNil: firstWeakStoreNil,
                        lastWeakStoreNil: weakStore?() == nil
                    )
                }
                print("Fixture store is still in use after the bounded wait (\(attempts) attempt(s), \(started.duration(to: now))): pre-27 WebKit keeps a retired view alive until the host exits. Its data remains in this Simulator's app container.")
                return
            }
        }
        if removeSucceeded {
            guard await WKWebsiteDataStore.allDataStoreIdentifiers.contains(id) else { return }
            let kind = "still-registered-after-remove"
            if firstRefusal == nil { firstRefusal = kind }
            lastRefusal = kind
            let now = clock.now
            let postRemoveDeadline = sawNetworkProcessInUse ? networkProcessDeadline : defaultDeadline
            guard now < postRemoveDeadline else {
                throw FixtureStoreRemovalTimeout(
                    attempts: attempts,
                    elapsed: started.duration(to: now),
                    timing: timing,
                    firstRefusal: firstRefusal ?? kind,
                    lastRefusal: lastRefusal,
                    evictedCaches: evictedCaches,
                    firstWeakViewNil: firstWeakViewNil,
                    lastWeakViewNil: weakView?() == nil,
                    firstWeakStoreNil: firstWeakStoreNil,
                    lastWeakStoreNil: weakStore?() == nil
                )
            }
        }
        let delay = backoff[min(attempts - 1, backoff.count - 1)]
        try await Task.sleep(for: delay)
        guard await WKWebsiteDataStore.allDataStoreIdentifiers.contains(id) else { return }
    }
}

let hostedConditionTimeoutSeconds: Double =
    ProcessInfo.processInfo.environment["DSH_PREVIEW_HOSTED_CI"] == "1" ? 30 : 8

@MainActor
func waitForPreview(_ ready: () -> Bool, timeout: Duration = .seconds(hostedConditionTimeoutSeconds),
                    message: (() async -> String)? = nil,
                    file: StaticString = #filePath, line: UInt = #line) async throws {
    let deadline = ContinuousClock.now + timeout
    while !ready() && ContinuousClock.now < deadline {
        try await Task.sleep(for: .milliseconds(20))
    }
    if !ready() {
        let detail = await message?()
        let suffix = detail.map { " (\($0))" } ?? ""
        XCTFail("Preview did not reach expected state within \(timeout)\(suffix) (\(file):\(line))", file: file, line: line)
        throw FixtureFailure.expectationTimedOut
    }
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

    @MainActor
    func openSettingsSheet() async throws -> UIViewController {
        requestSettings(self)
        let sheet = try settingsSheet(self)
        try await waitForPreview { sheet.view.window != nil && !sheet.isBeingPresented }
        return sheet
    }

    @MainActor
    func forgetConfirmationButton() async throws -> UIButton {
        let sheet = try await openSettingsSheet()
        try sheetButton(sheet, "gateway.forget").sendActions(for: .touchUpInside)
        return try sheetButton(sheet, "gateway.confirmForget")
    }
}
