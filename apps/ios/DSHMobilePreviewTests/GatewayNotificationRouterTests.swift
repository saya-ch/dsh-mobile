import os
import UIKit
import UserNotifications
import WebKit
import XCTest
@testable import DSHMobilePreview

final class GatewayNotificationRouterTests: XCTestCase {
    private let grantA = UUID(uuidString: "11111111-1111-4111-8111-111111111111")!
    private let grantB = UUID(uuidString: "22222222-2222-4222-8222-222222222222")!

    @MainActor
    func testOnlyExactRelativeNotificationPaths() {
        let router = GatewayNotificationRouter()
        let maxRef = String(repeating: "a", count: 256)
        for path in ["/", "/?mobile-push=a_0-", "/?mobile-push=\(maxRef)"] {
            router.receive(requestIdentifier: "id", userInfo: ["navigate": path, "recipient": grantA.uuidString.lowercased()])
            XCTAssertEqual(router.pendingRecipient, grantA)
            XCTAssertEqual(router.takePendingNavigate(matching: grantA), path)
        }
        // Uppercase canonical UUID normalizes to the same recipient UUID.
        router.receive(requestIdentifier: "upper", userInfo: ["navigate": "/", "recipient": grantA.uuidString.uppercased()])
        XCTAssertEqual(router.takePendingNavigate(matching: grantA), "/")

        for path in ["https://other.test/", "//other.test/", "/?mobile-push=", "/?mobile-push=\(maxRef)a",
                     "/?mobile-push=a\n", "/\n", "/?mobile-push=a#fragment", "/?mobile-push=a%26other",
                     "/%3Fmobile-push=a", "/?mobile-push=a&other=b", "/?mobile-push=é"] {
            router.receive(requestIdentifier: "id", userInfo: ["navigate": path, "recipient": grantA.uuidString.lowercased()])
            XCTAssertNil(router.takePendingNotification(), path.debugDescription)
        }
        // Legacy unbound payloads (missing recipient) and malformed/non-RFC-4122 recipients fail closed.
        router.receive(requestIdentifier: "legacy-root", userInfo: ["navigate": "/"])
        XCTAssertNil(router.takePendingNotification())
        router.receive(requestIdentifier: "legacy-ref", userInfo: ["navigate": "/?mobile-push=abc"])
        XCTAssertNil(router.takePendingNotification())
        for badRecipient in ["", "not-a-uuid", "00000000-0000-0000-0000-000000000000",
                             "11111111-1111-0111-8111-111111111111", "11111111-1111-4111-0111-111111111111",
                             " 11111111-1111-4111-8111-111111111111", "11111111-1111-4111-8111-111111111111\n"] {
            router.receive(requestIdentifier: "bad-recipient", userInfo: ["navigate": "/?mobile-push=abc", "recipient": badRecipient])
            XCTAssertNil(router.takePendingNotification(), badRecipient.debugDescription)
        }
        router.receive(requestIdentifier: "wrong-type", userInfo: ["navigate": 12, "recipient": grantA.uuidString.lowercased()])
        XCTAssertNil(router.takePendingNotification())
        router.receive(requestIdentifier: "wrong-recipient-type", userInfo: ["navigate": "/", "recipient": 12])
        XCTAssertNil(router.takePendingNotification())
    }

    @MainActor
    func testDuplicateDeliveryAfterConsumptionDoesNotRequeue() {
        let router = GatewayNotificationRouter()
        let recA = grantA.uuidString.lowercased()
        let recB = grantB.uuidString.lowercased()
        router.receive(requestIdentifier: "first", userInfo: ["navigate": "/?mobile-push=a", "recipient": recA])
        XCTAssertEqual(router.takePendingNavigate(matching: grantA), "/?mobile-push=a")
        router.receive(requestIdentifier: "first", userInfo: ["navigate": "/?mobile-push=a", "recipient": recA])
        XCTAssertNil(router.takePendingNotification())

        router.receive(requestIdentifier: "second", userInfo: ["navigate": "/?mobile-push=a", "recipient": recA])
        XCTAssertEqual(router.takePendingNavigate(matching: grantA), "/?mobile-push=a", "A different request may carry the same path")
        router.receive(requestIdentifier: "first", userInfo: ["navigate": "/?mobile-push=b", "recipient": recA])
        XCTAssertEqual(router.takePendingNavigate(matching: grantA), "/?mobile-push=b", "The path is part of the identity")
        router.receive(requestIdentifier: "first", userInfo: ["navigate": "/?mobile-push=a", "recipient": recB])
        XCTAssertEqual(router.takePendingNavigate(matching: grantB), "/?mobile-push=a", "The recipient is part of the identity")

        for index in 0..<256 {
            router.receive(requestIdentifier: "later-\(index)", userInfo: ["navigate": "/", "recipient": recA])
        }
        router.receive(requestIdentifier: "first", userInfo: ["navigate": "/?mobile-push=a", "recipient": recA])
        XCTAssertEqual(router.takePendingNavigate(matching: grantA), "/?mobile-push=a", "Old pairs age out of the bounded history")
    }

    @MainActor
    func testLatestValidResponseReplacesPendingWithoutInvalidInputErasingIt() {
        let router = GatewayNotificationRouter()
        let recA = grantA.uuidString.lowercased()
        router.receive(requestIdentifier: "first", userInfo: ["navigate": "/", "recipient": recA])
        router.receive(requestIdentifier: "latest", userInfo: ["navigate": "/?mobile-push=latest", "recipient": recA])
        router.receive(requestIdentifier: "other", userInfo: ["navigate": "//other.test/", "recipient": recA])
        router.receive(requestIdentifier: "legacy", userInfo: ["navigate": "/?mobile-push=unbound"])
        router.receive(requestIdentifier: "malformed", userInfo: ["navigate": "/?mobile-push=bad", "recipient": "bad"])
        XCTAssertEqual(router.takePendingNavigate(matching: grantA), "/?mobile-push=latest")
        router.receive(requestIdentifier: "new", userInfo: ["navigate": "/?mobile-push=new", "recipient": recA])
        router.receive(requestIdentifier: "first", userInfo: ["navigate": "/", "recipient": recA])
        XCTAssertEqual(router.takePendingNavigate(matching: grantA), "/?mobile-push=new")
        XCTAssertNil(router.takePendingNotification())
    }

    @MainActor
    func testWrongRecipientDoesNotReplaceQueuedMatchingTap() {
        let router = GatewayNotificationRouter()
        for validArrivesFirst in [true, false] {
            let matching = ("valid-\(validArrivesFirst)", "/?mobile-push=valid", grantA)
            let wrong = ("wrong-\(validArrivesFirst)", "/?mobile-push=wrong", grantB)
            for (id, path, recipient) in validArrivesFirst ? [matching, wrong] : [wrong, matching] {
                router.receive(requestIdentifier: id, userInfo: ["navigate": path, "recipient": recipient.uuidString])
            }
            XCTAssertEqual(router.pendingRecipient, validArrivesFirst ? grantA : grantB)
            XCTAssertEqual(router.takePendingNavigate(matching: grantA), "/?mobile-push=valid")
            XCTAssertFalse(router.hasPendingNavigate, "The active grant decision discards nonmatching taps")
        }

        let stale = fillPendingWithStaleRecipients(router, prefix: "ownerless")
        router.receive(requestIdentifier: "ownerless-overflow", userInfo: ["navigate": "/", "recipient": grantA.uuidString])
        XCTAssertFalse(router.hasPendingNavigate(matching: grantA), "Without an owner, a ninth recipient cannot displace queued taps")
        XCTAssertEqual((0..<8).compactMap { _ in router.takePendingNotification()?.recipient }, stale)
        XCTAssertNil(router.takePendingNotification())
    }

    @MainActor
    func testDiscardClearsPendingAndDoesNotRearmDuplicate() {
        let router = GatewayNotificationRouter()
        let recA = grantA.uuidString.lowercased()
        var oldNotifications = 0
        let detachOld = router.observePendingNavigate { oldNotifications += 1 }
        router.receive(requestIdentifier: "discarded", userInfo: ["navigate": "/", "recipient": recA])
        router.discardPendingNavigate()
        XCTAssertNil(router.takePendingNotification())

        var currentNotifications = 0
        let detachCurrent = router.observePendingNavigate { currentNotifications += 1 }
        detachOld()
        router.receive(requestIdentifier: "discarded", userInfo: ["navigate": "/", "recipient": recA])
        XCTAssertNil(router.takePendingNotification())
        XCTAssertEqual(currentNotifications, 0, "Duplicates do not notify a replacement owner")

        router.receive(requestIdentifier: "new", userInfo: ["navigate": "/", "recipient": recA])
        XCTAssertEqual(currentNotifications, 1, "An old lease cannot detach the replacement")
        detachCurrent()
        router.receive(requestIdentifier: "after-detach", userInfo: ["navigate": "/", "recipient": recA])
        XCTAssertEqual(currentNotifications, 1)
        XCTAssertEqual(oldNotifications, 1)
    }

    @MainActor
    func testRecipientMatchingDropsStaleAndLegacyTapsWithoutRetroactiveRevocation() {
        let router = GatewayNotificationRouter()
        let recA = grantA.uuidString.lowercased()
        let recB = grantB.uuidString.lowercased()

        // An unrevoked old gateway (grantA) can still trigger OS-level banners; tapping one
        // while enrolled under grantB must drop the stale reference instead of forwarding it.
        router.receive(GatewayNotificationTap(
            actionIdentifier: UNNotificationDefaultActionIdentifier,
            requestIdentifier: "stale-ref",
            navigate: "/?mobile-push=old-gateway-ref",
            recipient: recA
        ))
        XCTAssertEqual(router.pendingRecipient, grantA)
        XCTAssertNil(router.takePendingNavigate(matching: grantB))
        XCTAssertFalse(router.hasPendingNavigate, "A mismatched recipient tap is consumed and discarded")

        // Stale root/test notifications from an old enrollment are also dropped.
        router.receive(requestIdentifier: "stale-test", userInfo: ["navigate": "/", "recipient": recA])
        XCTAssertNil(router.takePendingNavigate(matching: grantB))
        XCTAssertFalse(router.hasPendingNavigate)

        // Legacy unbound and non-default actions never queue.
        router.receive(GatewayNotificationTap(actionIdentifier: UNNotificationDefaultActionIdentifier,
                                              requestIdentifier: "legacy-tap", navigate: "/?mobile-push=legacy", recipient: nil))
        XCTAssertFalse(router.hasPendingNavigate)
        router.receive(GatewayNotificationTap(actionIdentifier: UNNotificationDismissActionIdentifier,
                                              requestIdentifier: "dismiss-tap", navigate: "/?mobile-push=dismiss", recipient: recB))
        XCTAssertFalse(router.hasPendingNavigate)

        // Exact current grant recipient dispatches once.
        router.receive(GatewayNotificationTap(actionIdentifier: UNNotificationDefaultActionIdentifier,
                                              requestIdentifier: "current-tap", navigate: "/?mobile-push=current-ref", recipient: recB))
        XCTAssertEqual(router.pendingRecipient, grantB)
        XCTAssertEqual(router.takePendingNavigate(matching: grantB), "/?mobile-push=current-ref")
        XCTAssertNil(router.takePendingNavigate(matching: grantB))
    }

    @MainActor
    func testColdTapIsTheFirstLoad() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let delegate = try XCTUnwrap(scene.delegate as? SceneDelegate)
        let launchedWindow = try XCTUnwrap(delegate.window)
        // Restore the hosted record byte-for-byte; never read or write the production state path.
        let file = PreviewStateLocation.testHostFileURL
        guard file != PreviewStateLocation.fileURL(stateDir: nil) else {
            XCTFail("The cold test requires an isolated hosted state directory")
            return
        }
        XCTAssertTrue(UNUserNotificationCenter.current().delegate === GatewayNotificationRouter.shared)
        let store = GatewayEnrollmentStore(fileURL: file)
        XCTAssertEqual(try store.state(), .setup)
        let prior = FileManager.default.fileExists(atPath: file.path()) ? try Data(contentsOf: file) : nil
        let cleanup = try PreviewStateFixture(self)
        let enrollment = try store.enroll(try fixtureOrigin(fixture))
        let granted = try store.grantPush(for: enrollment)
        let grantID = try XCTUnwrap(granted.pushGrantID)
        cleanup.cleanUp(enrollment.storeID, in: self)
        let connecting = SceneDelegate()
        defer {
            connecting.window?.isHidden = true
            connecting.sceneDidDisconnect(scene)
            GatewayNotificationRouter.shared.discardPendingNavigate()
            launchedWindow.makeKeyAndVisible()
            do {
                if let prior { try prior.write(to: file, options: .atomic) }
                else { try FileManager.default.removeItem(at: file) }
            } catch { XCTFail("Could not restore hosted enrollment: \(error)") }
        }

        let baseline = try await fixture.requests(.enrolled, "/").count
        // UserNotifications owns UNNotificationResponse. Pass the same value projection
        // the Scene adapter takes from the system response, before the root view exists.
        connecting.connect(scene, shortcut: nil, notificationTap: GatewayNotificationTap(
            actionIdentifier: UNNotificationDefaultActionIdentifier, requestIdentifier: "cold-fixture",
            navigate: "/?mobile-push=abc", recipient: grantID.uuidString.lowercased()))
        let root = try XCTUnwrap(connecting.window?.rootViewController as? GatewayViewController)
        let web = try XCTUnwrap(root.webView)
        try await waitForPreview { web.title == "Enrolled" && !web.isLoading }
        XCTAssertEqual(web.url, fixture.url(.enrolled, "/?mobile-push=abc"), "The first document is the exact notification URL")
        try await assertGETs(fixture, since: baseline, count: 1)
    }

    @MainActor
    func testLateWarmTapLoadsOnce() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        let baseline = try await fixture.requests(.enrolled, "/").count
        let router = GatewayNotificationRouter()
        let (store, grantID) = try grantedEnrolledStore(fixture)
        let recipient = grantID.uuidString.lowercased()
        let controller = GatewayViewController(store: store, notificationRouter: router)
        let mounted = try mountPreview(controller)
        defer { mounted.restore() }
        controller.uncoverAfterActivation()
        let web = try XCTUnwrap(controller.webView)
        try await waitForPreview { web.title == "Enrolled" && !web.isLoading }
        XCTAssertEqual(web.url, fixture.url(.enrolled))
        try await assertGETs(fixture, since: baseline, count: 1)

        router.receive(GatewayNotificationTap(actionIdentifier: UNNotificationDismissActionIdentifier,
            requestIdentifier: "warm", navigate: "/?mobile-push=late", recipient: recipient))
        XCTAssertEqual(web.url, fixture.url(.enrolled))
        try await assertGETs(fixture, since: baseline, count: 1)

        let tap = GatewayNotificationTap(actionIdentifier: UNNotificationDefaultActionIdentifier,
            requestIdentifier: "warm", navigate: "/?mobile-push=late", recipient: recipient)
        router.receive(tap)
        try await awaitLoad(web, fixture.url(.enrolled, "/?mobile-push=late"))
        try await assertGETs(fixture, since: baseline, count: 2)
        _ = try await web.evaluateJavaScript("window.fixtureWarmTap = true; null")
        router.receive(requestIdentifier: "warm", userInfo: ["navigate": "/?mobile-push=late", "recipient": recipient])
        controller.coverForInactivity()
        controller.uncoverAfterActivation()
        let marker = try await web.evaluateJavaScript("window.fixtureWarmTap") as? Bool
        XCTAssertEqual(marker, true)
        XCTAssertEqual(web.url, fixture.url(.enrolled, "/?mobile-push=late"))
        XCTAssertFalse(web.isLoading)
        try await assertGETs(fixture, since: baseline, count: 2)
    }

    @MainActor
    func testInactiveTapLoadsOnlyWhenActive() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        let baseline = try await fixture.requests(.enrolled, "/").count
        let router = GatewayNotificationRouter()
        let (store, grantID) = try grantedEnrolledStore(fixture)
        let controller = GatewayViewController(store: store, notificationRouter: router)
        let mounted = try mountPreview(controller)
        defer { mounted.restore() }
        controller.uncoverAfterActivation()
        let web = try XCTUnwrap(controller.webView)
        try await waitForPreview { web.title == "Enrolled" && !web.isLoading }
        controller.coverForInactivity()
        router.receive(requestIdentifier: "covered", userInfo: ["navigate": "/?mobile-push=covered", "recipient": grantID.uuidString.lowercased()])
        router.receive(requestIdentifier: "wrong-while-covered", userInfo: ["navigate": "/?mobile-push=wrong", "recipient": grantB.uuidString])
        let location = try await web.evaluateJavaScript("location.href") as? String
        XCTAssertEqual(location, fixture.url(.enrolled).absoluteString)
        XCTAssertFalse(web.isLoading)
        try await assertGETs(fixture, since: baseline, count: 1)

        controller.uncoverAfterActivation()
        try await awaitLoad(web, fixture.url(.enrolled, "/?mobile-push=covered"))
        try await assertGETs(fixture, since: baseline, count: 2)
    }

    @MainActor
    func testActivationLoadsMatchingTapQueuedBehindStaleRecipient() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        let baseline = try await fixture.requests(.enrolled, "/").count
        let router = GatewayNotificationRouter()
        let (store, grantID) = try grantedEnrolledStore(fixture)
        let controller = GatewayViewController(store: store, notificationRouter: router)
        let mounted = try mountPreview(controller)
        defer { mounted.restore() }
        controller.uncoverAfterActivation()
        let web = try XCTUnwrap(controller.webView)
        try await awaitLoad(web, fixture.url(.enrolled), phase: "initial-enrolled-load")

        controller.coverForInactivity()
        // Keep the existing owner but defer delivery callbacks so activation must
        // drain both queued taps together, with the stale recipient first.
        let detach = router.observePendingNavigate(owner: controller) {}
        defer { detach() }
        router.receive(requestIdentifier: "stale-first", userInfo: [
            "navigate": "/?mobile-push=stale-first", "recipient": grantB.uuidString,
        ])
        router.receive(requestIdentifier: "matching-second", userInfo: [
            "navigate": "/?mobile-push=matching-second", "recipient": grantID.uuidString,
        ])
        XCTAssertEqual(router.pendingRecipient, grantB)
        try await assertGETs(fixture, since: baseline, count: 1)

        controller.uncoverAfterActivation()
        try await awaitLoad(web, fixture.url(.enrolled, "/?mobile-push=matching-second"), phase: "activation-matching-second")
        XCTAssertFalse(
            router.hasPendingNavigate,
            "Activation should have drained queued taps (pendingRecipient=\(String(describing: router.pendingRecipient)))"
        )
        try await assertGETs(fixture, since: baseline, count: 2)
    }

    @MainActor
    func testInvalidEnrollmentStatesDropPendingTap() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        let baseline = try await fixture.requests(.enrolled, "/").count
        let router = GatewayNotificationRouter()
        let state = try PreviewStateFixture(self)
        let cleanup = RetirementGate()
        let store = GatewayEnrollmentStore(fileURL: state.file, removeStore: { _ in await cleanup.hold() })
        let origin = try fixtureOrigin(fixture)

        func deliver(_ id: String, recipient: UUID = grantA) {
            router.receive(requestIdentifier: id, userInfo: ["navigate": "/?mobile-push=stale", "recipient": recipient.uuidString.lowercased()])
        }

        deliver("setup")
        let setup = GatewayViewController(store: store, notificationRouter: router)
        setup.loadViewIfNeeded()
        XCTAssertNil(router.takePendingNotification(), "A launch into setup drops the cold tap")
        deliver("still-setup")
        XCTAssertNil(router.takePendingNotification(), "Setup drops newly arriving taps even while inactive")
        setup.retireOwner()

        try Data("not an enrollment".utf8).write(to: state.file)
        deliver("corrupt")
        let corrupt = GatewayViewController(store: store, notificationRouter: router)
        corrupt.loadViewIfNeeded()
        XCTAssertNil(router.takePendingNotification(), "A corrupt record drops the cold tap")
        deliver("still-corrupt")
        XCTAssertNil(router.takePendingNotification(), "A corrupt record drops newly arriving taps")
        corrupt.retireOwner()

        try Data(#"{"phase":"setup"}"#.utf8).write(to: state.file)
        _ = try store.enroll(origin)
        try store.beginForget()
        deliver("retiring")
        let retiring = GatewayViewController(store: store, notificationRouter: router)
        retiring.loadViewIfNeeded()
        defer { cleanup.release(); retiring.retireOwner() }
        XCTAssertNil(router.takePendingNotification(), "The tombstone drops the cold tap")
        try await waitForPreview { cleanup.isHolding }
        deliver("cleaning")
        XCTAssertNil(router.takePendingNotification(), "Suspended cleanup drops newly arriving taps")
        cleanup.release()
        try await waitForPreview { (try? store.state()) == .setup }
        retiring.retireOwner()

        let enrollment = try store.grantPush(for: try store.enroll(origin))
        let oldGrant = try XCTUnwrap(enrollment.pushGrantID)
        state.cleanUp(enrollment.storeID, in: self)
        weak var releasedOldWeb: WKWebView?
        do {
            let old = GatewayViewController(store: store, notificationRouter: router)
            var oldWeb: WKWebView?
            defer {
                old.retireOwner()
                oldWeb?.stopLoading()
                oldWeb = nil
            }
            old.loadViewIfNeeded()
            oldWeb = try XCTUnwrap(old.webView)
            releasedOldWeb = oldWeb
            try await waitForPreview { oldWeb?.title == "Enrolled" && oldWeb?.isLoading == false }
            XCTAssertEqual(oldWeb?.url, fixture.url(.enrolled))
            let oldRecord = try Data(contentsOf: state.file)
            old.uncoverAfterActivation()
            try store.beginForget()
            deliver("loaded-but-retiring", recipient: oldGrant)
            XCTAssertNil(router.takePendingNotification(), "A visible WebView cannot override the current tombstone")
            try await store.finishForget(for: enrollment.storeID)
            _ = try store.enroll(origin)
            deliver("loaded-but-replaced", recipient: oldGrant)
            XCTAssertNil(router.takePendingNotification(), "An active view cannot use another enrollment, even at the same origin")
            let actual = try await oldWeb?.evaluateJavaScript("location.href") as? String
            XCTAssertEqual(actual, fixture.url(.enrolled).absoluteString)
            try await assertGETs(fixture, since: baseline, count: 1)
            old.coverForInactivity()
            try oldRecord.write(to: state.file)
            deliver("retired-owner", recipient: oldGrant)
            old.retireOwner()
            XCTAssertNil(router.takePendingNotification(), "Retirement synchronously drops a tap held while inactive")
        }
        try await waitForPreview { releasedOldWeb == nil }

        try store.beginForget()
        try await store.finishForget(for: enrollment.storeID)
        let nextEnrollment = try store.grantPush(for: try store.enroll(origin))
        let nextGrant = try XCTUnwrap(nextEnrollment.pushGrantID)
        state.cleanUp(nextEnrollment.storeID, in: self)

        // A stale owner retiring after replacement must not detach the new consumer.
        weak var releasedWeb: WKWebView?
        do {
            let stale = GatewayViewController(store: store, notificationRouter: router)
            let replacement = GatewayViewController(store: store, notificationRouter: router)
            let mounted = try mountPreview(replacement)
            var web: WKWebView?
            defer {
                replacement.retireOwner()
                mounted.restore()
                stale.retireOwner()
                web?.stopLoading()
                web = nil
            }
            replacement.uncoverAfterActivation()
            web = try XCTUnwrap(replacement.webView)
            releasedWeb = web
            try await waitForPreview { web?.title == "Enrolled" && web?.isLoading == false }
            stale.retireOwner()
            for id in ["setup", "still-setup", "corrupt", "still-corrupt", "retiring", "cleaning"] { deliver(id) }
            for id in ["loaded-but-retiring", "loaded-but-replaced", "retired-owner"] { deliver(id, recipient: oldGrant) }
            XCTAssertEqual(web?.url, fixture.url(.enrolled))
            try await assertGETs(fixture, since: baseline, count: 2)
            router.receive(requestIdentifier: "new-enrollment", userInfo: ["navigate": "/?mobile-push=new", "recipient": nextGrant.uuidString.lowercased()])
            try await awaitLoad(try XCTUnwrap(web), fixture.url(.enrolled, "/?mobile-push=new"), phase: "replacement-new-enrollment")
            try await assertGETs(fixture, since: baseline, count: 3)
        }
        try await waitForPreview { releasedWeb == nil }
    }

    @MainActor
    func testWrongLegacyAndReenrolledTapsNeverForwardToCurrentGateway() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        try await fixture.setRootStatus(200)
        addTeardownBlock { @MainActor in try await LoopbackHTTPSFixture.load().setRootStatus(503) }

        let router = GatewayNotificationRouter()
        let state = try PreviewStateFixture(self)
        let store = GatewayEnrollmentStore(fileURL: state.file)
        let originA = try XCTUnwrap(GatewayOrigin(rootInput: fixture.url(.enrolled).absoluteString))
        let originB = try XCTUnwrap(GatewayOrigin(rootInput: fixture.url(.unavailable).absoluteString))

        // Gateway A grants push -> grantA, then user forgets A and enrolls Gateway B (ungranted).
        let enrollmentA = try store.grantPush(for: try store.enroll(originA))
        let grantA = try XCTUnwrap(enrollmentA.pushGrantID)
        state.cleanUp(enrollmentA.storeID, in: self)
        try store.beginForget()
        try await store.finishForget(for: enrollmentA.storeID)

        let enrollmentB = try store.enroll(originB)
        state.cleanUp(enrollmentB.storeID, in: self)
        let baselineB = try await fixture.requests(.unavailable, "/").count

        // Cold stale tap from Gateway A arriving for ungranted Gateway B must be dropped; B loads root only.
        router.receive(requestIdentifier: "cold-from-a", userInfo: [
            "navigate": "/?mobile-push=stale-from-a",
            "recipient": grantA.uuidString.lowercased(),
        ])
        let grantB: UUID
        weak var releasedB: WKWebView?
        do {
            let controllerB = GatewayViewController(store: store, notificationRouter: router)
            let mountedB = try mountPreview(controllerB)
            defer { mountedB.restore() }
            controllerB.uncoverAfterActivation()
            let webB = try XCTUnwrap(controllerB.webView)
            releasedB = webB
            try await waitForPreview { webB.title == "Enrolled" && !webB.isLoading }
            XCTAssertEqual(webB.url, fixture.url(.unavailable))
            XCTAssertFalse(router.hasPendingNavigate)
            let coldCount = try await fixture.requests(.unavailable, "/").dropFirst(baselineB).count
            XCTAssertEqual(coldCount, 1)

            // Grant Gateway B -> grantB != grantA. Wrong-recipient, test, legacy, and inactive wrong taps never load.
            let grantedB = try store.grantPush(for: enrollmentB)
            grantB = try XCTUnwrap(grantedB.pushGrantID)
            XCTAssertNotEqual(grantB, grantA)
            _ = try await webB.evaluateJavaScript("window.fixtureDraft = 'keep-me'; null")

            router.receive(requestIdentifier: "warm-wrong-ref", userInfo: [
                "navigate": "/?mobile-push=from-a", "recipient": grantA.uuidString.lowercased(),
            ])
            router.receive(requestIdentifier: "warm-wrong-test", userInfo: [
                "navigate": "/", "recipient": grantA.uuidString.lowercased(),
            ])
            router.receive(requestIdentifier: "warm-legacy", userInfo: ["navigate": "/?mobile-push=legacy"])
            XCTAssertFalse(router.hasPendingNavigate)
            XCTAssertEqual(webB.url, fixture.url(.unavailable))
            let draftAfterWarm = try await webB.evaluateJavaScript("window.fixtureDraft") as? String
            XCTAssertEqual(draftAfterWarm, "keep-me")

            // Inactive wrong-recipient taps are held for the active grant decision, not forwarded.
            controllerB.coverForInactivity()
            router.receive(requestIdentifier: "inactive-wrong", userInfo: [
                "navigate": "/?mobile-push=inactive-from-a", "recipient": grantA.uuidString.lowercased(),
            ])
            XCTAssertTrue(router.hasPendingNavigate, "A covered controller defers recipient matching until activation")
            controllerB.uncoverAfterActivation()
            XCTAssertFalse(router.hasPendingNavigate, "Activation discards a queued tap for the wrong recipient")
            XCTAssertEqual(webB.url, fixture.url(.unavailable))
            let draftAfterInactive = try await webB.evaluateJavaScript("window.fixtureDraft") as? String
            XCTAssertEqual(draftAfterInactive, "keep-me")
            let afterInactiveCount = try await fixture.requests(.unavailable, "/").dropFirst(baselineB).count
            XCTAssertEqual(afterInactiveCount, 1)

            // Matching recipient for B loads once.
            router.receive(requestIdentifier: "warm-for-b", userInfo: [
                "navigate": "/?mobile-push=valid-for-b", "recipient": grantB.uuidString.lowercased(),
            ])
            try await awaitLoad(webB, fixture.url(.unavailable, "/?mobile-push=valid-for-b"))
            let matchedCount = try await fixture.requests(.unavailable, "/").dropFirst(baselineB).count
            XCTAssertEqual(matchedCount, 2)
        }
        try await waitForPreview { releasedB == nil }

        // Forget and re-enroll SAME origin B: old grantB taps are dropped both before and after grantB2.
        try store.beginForget()
        try await store.finishForget(for: enrollmentB.storeID)
        let reenrolledB = try store.enroll(originB)
        state.cleanUp(reenrolledB.storeID, in: self)
        let controllerB2 = GatewayViewController(store: store, notificationRouter: router)
        let mountedB2 = try mountPreview(controllerB2)
        defer { mountedB2.restore() }
        controllerB2.uncoverAfterActivation()
        let webB2 = try XCTUnwrap(controllerB2.webView)
        try await waitForPreview { webB2.title == "Enrolled" && !webB2.isLoading }
        router.receive(requestIdentifier: "same-origin-pre-grant", userInfo: [
            "navigate": "/?mobile-push=old-b", "recipient": grantB.uuidString.lowercased(),
        ])
        XCTAssertFalse(router.hasPendingNavigate)
        XCTAssertEqual(webB2.url, fixture.url(.unavailable))

        let grantedB2 = try store.grantPush(for: reenrolledB)
        let grantB2 = try XCTUnwrap(grantedB2.pushGrantID)
        XCTAssertNotEqual(grantB2, grantB)
        router.receive(requestIdentifier: "same-origin-post-grant", userInfo: [
            "navigate": "/?mobile-push=old-b-2", "recipient": grantB.uuidString.lowercased(),
        ])
        XCTAssertFalse(router.hasPendingNavigate)
        XCTAssertEqual(webB2.url, fixture.url(.unavailable))

        router.receive(requestIdentifier: "same-origin-current", userInfo: [
            "navigate": "/?mobile-push=new-b", "recipient": grantB2.uuidString.lowercased(),
        ])
        try await awaitLoad(webB2, fixture.url(.unavailable, "/?mobile-push=new-b"))
    }

    @MainActor
    func testWarmTapOpensInPlaceWithoutLoading() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        let baseline = try await fixture.requests(.enrolled, "/").count
        let router = GatewayNotificationRouter()
        let (store, grantID) = try grantedEnrolledStore(fixture)
        var fallbackLoads: [URL] = []
        var repliesHandled = 0
        let controller = GatewayViewController(store: store, notificationRouter: router,
            onFallbackLoad: { fallbackLoads.append($0) }, onReplyHandled: { repliesHandled += 1 })
        let mounted = try mountPreview(controller)
        defer { mounted.restore() }
        controller.uncoverAfterActivation()
        let web = try XCTUnwrap(controller.webView)
        try await waitForPreview { web.title == "Enrolled" && !web.isLoading }
        try await installOpenStub(web)

        router.receive(GatewayNotificationTap(actionIdentifier: UNNotificationDismissActionIdentifier,
            requestIdentifier: "warm", navigate: "/?mobile-push=late", recipient: grantID.uuidString.lowercased()))
        router.receive(GatewayNotificationTap(actionIdentifier: UNNotificationDefaultActionIdentifier,
            requestIdentifier: "warm", navigate: "/?mobile-push=late", recipient: grantID.uuidString.lowercased()))
        let opened = try await awaitJavaScript(web, "window.opened") { ($0 as? String) == "late," }
        XCTAssertEqual(opened as? String, "late,", "Only the default action reaches the page, once")
        XCTAssertEqual(web.url, fixture.url(.enrolled), "No document loads")
        try await assertGETs(fixture, since: baseline, count: 1)

        router.receive(requestIdentifier: "warm", userInfo: ["navigate": "/?mobile-push=late", "recipient": grantID.uuidString.lowercased()])
        controller.coverForInactivity()
        controller.uncoverAfterActivation()
        // No clock: the first tap's reply has been handled, and it loaded nothing.
        try await waitForPreview { repliesHandled == 1 }
        let afterDuplicate = try await web.evaluateJavaScript("window.opened") as? String
        XCTAssertEqual(afterDuplicate, "late,", "A duplicate tap is not forwarded")
        XCTAssertEqual(fallbackLoads, [], "An accepted reply loads nothing")
        try await assertGETs(fixture, since: baseline, count: 1)
    }

    @MainActor
    func testWarmTapFallsBackToOneLoadWhenThePageDeclines() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        try await assertPageDeclineLoadsOnce(fixture)

        let (store, grantID) = try grantedEnrolledStore(fixture)
        for boundary in [HeldReplyBoundary.acceptedThenFailed, .commit, .processTermination] {
            for throwsError in [false, true] {
                try await checkHeldPageReply(fixture, store: store, grantID: grantID, after: boundary,
                                             throwsError: throwsError, expectedFallbackCount: 0)
            }
        }
        for boundary in [HeldReplyBoundary.unchanged, .inactive, .sameDocument] {
            try await checkHeldPageReply(fixture, store: store, grantID: grantID, after: boundary,
                                         throwsError: false, expectedFallbackCount: 1)
        }
    }

    @MainActor
    private func assertPageDeclineLoadsOnce(_ fixture: LoopbackHTTPSFixture) async throws {
        let baseline = try await fixture.requests(.enrolled, "/").count
        let router = GatewayNotificationRouter()
        let (store, grantID) = try grantedEnrolledStore(fixture)
        let controller = GatewayViewController(store: store, notificationRouter: router)
        let mounted = try mountPreview(controller)
        defer { mounted.restore() }
        controller.uncoverAfterActivation()
        let web = try XCTUnwrap(controller.webView)
        try await waitForPreview { web.title == "Enrolled" && !web.isLoading }
        try await installOpenStub(web, reply: "false")

        router.receive(requestIdentifier: "declined", userInfo: [
            "navigate": "/?mobile-push=declined", "recipient": grantID.uuidString.lowercased(),
        ])
        try await awaitLoad(web, fixture.url(.enrolled, "/?mobile-push=declined"))
        try await assertGETs(fixture, since: baseline, count: 2)
    }

    private enum HeldReplyBoundary: String {
        case acceptedThenFailed, commit, processTermination, unchanged, inactive, sameDocument
    }

    @MainActor
    private func checkHeldPageReply(_ fixture: LoopbackHTTPSFixture, store: GatewayEnrollmentStore, grantID: UUID,
                                    after boundary: HeldReplyBoundary, throwsError: Bool,
                                    expectedFallbackCount: Int) async throws {
        let scenario = "\(boundary.rawValue): \(throwsError ? "error" : "false") reply"
        let baseline = try await fixture.requests(.enrolled, "/").count
        let router = GatewayNotificationRouter()
        var held: ((Any?, (any Error)?) -> Void)?
        var fallbackLoads: [URL] = []
        var repliesHandled = 0
        let controller = GatewayViewController(store: store, notificationRouter: router,
            askPage: { _, script, completion in
                XCTAssertTrue(script.contains("window.__dshMobileOpenNotification(\"held\")"), scenario)
                XCTAssertNil(held, scenario)
                held = completion
            },
            onFallbackLoad: { fallbackLoads.append($0) }, onReplyHandled: { repliesHandled += 1 })
        let mounted = try mountPreview(controller)
        defer { mounted.restore() }
        controller.uncoverAfterActivation()
        let web = try XCTUnwrap(controller.webView)
        try await waitForPreview({ web.title == "Enrolled" && !web.isLoading }, message: { scenario })
        let navigation = try XCTUnwrap(web.navigationDelegate as? GatewayWebNavigation)
        let commitGate = boundary == .commit ? HeldNavigationCommit(forwardingTo: navigation) : nil
        defer {
            if let commitGate {
                web.navigationDelegate = navigation
                commitGate.deliver(to: web)
            }
        }

        var invalidations = 0
        controller.onDocumentInvalidated = { invalidations += 1 }
        _ = try await web.evaluateJavaScript("window.heldTapDocument = 'initial'; null")

        if let commitGate {
            // Let the real replacement finish in WebKit but delay just the owner's commit/finish
            // delivery. A reply captured after acceptance must be fenced by commit on its own.
            web.navigationDelegate = commitGate
            web.load(URLRequest(url: fixture.url(.enrolled, "/__preview/local")))
            try await waitForPreview({ commitGate.finished && !web.isLoading }, message: { scenario })
            XCTAssertEqual(web.title, "Same Origin", scenario)
            XCTAssertEqual(invalidations, 1, "The main action was already accepted: \(scenario)")
        }

        router.receive(requestIdentifier: "held", userInfo: [
            "navigate": "/?mobile-push=held", "recipient": grantID.uuidString.lowercased(),
        ])
        func release(_ result: Any?, _ error: (any Error)?) {
            let completion = held
            held = nil
            completion?(result, error)
        }
        defer { release(true, nil) }
        do {
            _ = try XCTUnwrap(held, "The tap was sent to the page before the boundary: \(scenario)")
            XCTAssertEqual(fallbackLoads.count, 0, "The reply is still held: \(scenario)")

            switch boundary {
            case .acceptedThenFailed:
                web.load(URLRequest(url: fixture.url(.enrolled, "/__preview/disconnect")))
                try await waitForPreview({ controller.notice != nil && !web.isLoading }, message: { scenario })
                XCTAssertEqual(invalidations, 1, "Accepted main navigation must take priority even when it fails: \(scenario)")
                let marker = try await web.evaluateJavaScript("window.heldTapDocument") as? String
                XCTAssertEqual(marker, "initial", "The failed navigation did not commit: \(scenario)")
            case .commit:
                try XCTUnwrap(commitGate).deliver(to: web)
                web.navigationDelegate = navigation
            case .processTermination:
                navigation.webViewWebContentProcessDidTerminate(web)
                XCTAssertEqual(invalidations, 1, scenario)
                XCTAssertNotNil(controller.notice, scenario)
            case .unchanged:
                break
            case .inactive:
                controller.coverForInactivity()
                XCTAssertEqual(invalidations, 0, scenario)
            case .sameDocument:
                _ = try await web.evaluateJavaScript("""
                    history.pushState({}, '', '/__preview/same-document');
                    location.hash = 'held-tap'; null
                    """)
                let url = fixture.url(.enrolled, "/__preview/same-document#held-tap")
                try await waitForPreview({ web.url == url && !web.isLoading }, message: { scenario })
                let marker = try await web.evaluateJavaScript("window.heldTapDocument") as? String
                XCTAssertEqual(marker, "initial", scenario)
                XCTAssertEqual(invalidations, 0, scenario)
            }
        } catch {
            if held != nil {
                release(true, nil)
                try? await waitForPreview({ repliesHandled == 1 }, message: { scenario })
            }
            throw error
        }

        if throwsError { release(nil, NSError(domain: "GatewayNotificationRouterTests.heldReply", code: 1)) }
        else { release(false, nil) }
        try await waitForPreview({ repliesHandled == 1 }, message: { scenario })
        XCTAssertTrue(controller.webView === web, "Only document ownership changed: \(scenario)")
        let fallbackURL = fixture.url(.enrolled, "/?mobile-push=held")
        if expectedFallbackCount == 0 {
            XCTAssertEqual(fallbackLoads.count, 0, "An obsolete reply must not start a fallback: \(scenario)")
        } else {
            XCTAssertEqual(fallbackLoads, [fallbackURL], "A current decline must fall back once: \(scenario)")
        }
        // Drain a load even in the red case, before restoring the window or sampling the next baseline.
        if !fallbackLoads.isEmpty { try await awaitLoad(web, fallbackURL, phase: scenario) }
        try await assertGETs(fixture, since: baseline, count: fallbackLoads.isEmpty ? 1 : 2)
    }

    @MainActor
    func testTestNotificationAlwaysLoadsTheRoot() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        let baseline = try await fixture.requests(.enrolled, "/").count
        let router = GatewayNotificationRouter()
        let (store, grantID) = try grantedEnrolledStore(fixture)
        var fallbackLoads: [URL] = []
        let controller = GatewayViewController(store: store, notificationRouter: router,
                                               onFallbackLoad: { fallbackLoads.append($0) })
        let mounted = try mountPreview(controller)
        defer { mounted.restore() }
        controller.uncoverAfterActivation()
        let web = try XCTUnwrap(controller.webView)
        try await waitForPreview { web.title == "Enrolled" && !web.isLoading }
        try await installOpenStub(web)

        router.receive(requestIdentifier: "test", userInfo: ["navigate": "/", "recipient": grantID.uuidString.lowercased()])
        XCTAssertEqual(fallbackLoads, [fixture.url(.enrolled, "/")],
                       "The root is loaded again although the page is already at that address")
        // The page is already at this address, so a URL-and-idle wait can return on the old load.
        try await waitForPreviewAsync({ try await fixture.requests(.enrolled, "/").count >= baseline + 2 },
                                      message: { "The root GET after the Test notification must reach the fixture" })
        try await awaitLoad(web, fixture.url(.enrolled, "/"))
        try await assertGETs(fixture, since: baseline, count: 2)
    }

    @MainActor
    func testWarmTapWithASheetPresentedLoadsTheRootAndOnlyAsksThePageToDropItsTap() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        let baseline = try await fixture.requests(.enrolled, "/").count
        let router = GatewayNotificationRouter()
        let (store, grantID) = try grantedEnrolledStore(fixture)
        var asked: [String] = []
        var fallbackLoads: [URL] = []
        let controller = GatewayViewController(store: store, notificationRouter: router,
            askPage: { webView, script, completion in
                asked.append(script)
                webView.evaluateJavaScript(script) { result, error in completion(result, error) }
            },
            onFallbackLoad: { fallbackLoads.append($0) })
        let mounted = try mountPreview(controller)
        defer { mounted.restore() }
        controller.uncoverAfterActivation()
        let web = try XCTUnwrap(controller.webView)
        try await waitForPreview { web.title == "Enrolled" && !web.isLoading }
        try await installOpenStub(web)
        controller.present(UIViewController(nibName: nil, bundle: nil), animated: false)
        try await waitForPreview { controller.presentedViewController != nil }
        addTeardownBlock { @MainActor in controller.dismiss(animated: false) }

        router.receive(requestIdentifier: "busy", userInfo: [
            "navigate": "/?mobile-push=busy", "recipient": grantID.uuidString.lowercased(),
        ])
        try await awaitLoad(web, fixture.url(.enrolled, "/?mobile-push=busy"))
        XCTAssertEqual(asked.count, 1, "Only the cancel script is evaluated while a sheet is presented")
        XCTAssertTrue(asked.first?.contains("__dshMobileOpenNotification(null)") == true,
                      "The single evaluation only asks the page to drop any tap it still holds")
        XCTAssertFalse(asked.contains { $0.contains("typeof window.__dshMobileOpenNotification === 'function'") },
                       "The page is never asked to open the tap in place while a sheet is presented")
        XCTAssertEqual(fallbackLoads, [fixture.url(.enrolled, "/?mobile-push=busy")],
                       "The validated path loads once through the fallback")
        try await assertGETs(fixture, since: baseline, count: 2)
    }

    @MainActor
    func testFallbackStartsWhileTheCancelReplyIsHeld() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        let baseline = try await fixture.requests(.enrolled, "/").count
        let router = GatewayNotificationRouter()
        let (store, grantID) = try grantedEnrolledStore(fixture)
        var asked: [String] = []
        var held: [((Any?, (any Error)?) -> Void)] = []
        var fallbackLoads: [URL] = []
        let controller = GatewayViewController(store: store, notificationRouter: router,
            askPage: { _, script, completion in
                asked.append(script)
                held.append(completion)
            },
            onFallbackLoad: { fallbackLoads.append($0) })
        let mounted = try mountPreview(controller)
        defer { mounted.restore() }
        controller.uncoverAfterActivation()
        let web = try XCTUnwrap(controller.webView)
        try await waitForPreview { web.title == "Enrolled" && !web.isLoading }

        // A Test notification carries no reference, so the page is not asked to open it in place.
        router.receive(requestIdentifier: "held", userInfo: ["navigate": "/", "recipient": grantID.uuidString.lowercased()])
        XCTAssertEqual(asked, ["window.__dshMobileOpenNotification && window.__dshMobileOpenNotification(null)"],
                       "The live page is first asked to drop any tap it still holds")
        XCTAssertEqual(fallbackLoads, [fixture.url(.enrolled, "/")], "The fallback does not wait for that reply")
        XCTAssertEqual(held.count, 1, "The cancel call's reply is never released")
        // The root is also the page's current address, so wait for the fixture, not for the URL.
        try await waitForPreviewAsync({ try await fixture.requests(.enrolled, "/").count >= baseline + 2 },
                                      message: { "The fallback root GET must arrive while the cancel reply is held" })
        try await awaitLoad(web, fixture.url(.enrolled, "/"))
        try await assertGETs(fixture, since: baseline, count: 2)
        XCTAssertEqual(held.count, 1)
    }

    @MainActor
    func testFailedFallbackLoadLeavesTheOldPageAskedToDropItsTap() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        try await fixture.setRootStatus(200)
        addTeardownBlock { @MainActor in try await LoopbackHTTPSFixture.load().setRootStatus(503) }
        let router = GatewayNotificationRouter()
        let state = try PreviewStateFixture(self)
        let store = GatewayEnrollmentStore(fileURL: state.file)
        let origin = try XCTUnwrap(GatewayOrigin(rootInput: fixture.url(.unavailable).absoluteString))
        let enrollment = try store.enroll(origin)
        let grantID = try XCTUnwrap(try store.grantPush(for: enrollment).pushGrantID)
        state.cleanUp(enrollment.storeID, in: self)
        var fallbackLoads: [URL] = []
        let controller = GatewayViewController(store: store, notificationRouter: router,
                                               onFallbackLoad: { fallbackLoads.append($0) })
        let mounted = try mountPreview(controller)
        defer { mounted.restore() }
        controller.uncoverAfterActivation()
        let web = try XCTUnwrap(controller.webView)
        try await waitForPreview { web.title == "Enrolled" && !web.isLoading }
        let baseline = try await fixture.requests(.unavailable, "/").count
        // The stand-in hook records on the old document what the shell hands it.
        _ = try await web.evaluateJavaScript(
            "window.dropped = ''; window.__dshMobileOpenNotification = r => { window.dropped += r + ';'; return false; }; null")

        // The fixture root now fails, so the fallback load cannot replace the old document.
        try await fixture.setRootStatus(503)
        router.receive(requestIdentifier: "failed", userInfo: ["navigate": "/", "recipient": grantID.uuidString.lowercased()])
        XCTAssertEqual(fallbackLoads, [fixture.url(.unavailable, "/")])
        try await waitForPreview { controller.notice == "Could not load this gateway page." && !web.isLoading }
        // One ordering, not a WebKit guarantee: the cancel script was queued before a load that then
        // failed, and it ran on the document that stayed alive.
        XCTAssertEqual(web.url, fixture.url(.unavailable, "/"))
        let dropped = try await web.evaluateJavaScript("window.dropped") as? String
        XCTAssertEqual(dropped, "null;", "The old page was asked to drop its tap")
        let roots = try await fixture.requests(.unavailable, "/").dropFirst(baseline).map(\.method)
        XCTAssertEqual(roots, ["GET"], "One failed fallback request beyond the first load")
    }

    @MainActor
    func testNoCommittedDocumentMeansNoEvaluation() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        let router = GatewayNotificationRouter()
        let (store, grantID) = try grantedEnrolledStore(fixture)
        var asked = 0
        var fallbackLoads: [URL] = []
        let controller = GatewayViewController(store: store, notificationRouter: router,
            askPage: { _, _, _ in asked += 1 },
            onFallbackLoad: { fallbackLoads.append($0) })
        let mounted = try mountPreview(controller)
        defer { mounted.restore() }
        // Nothing has yielded since the view was mounted, so no navigation callback has run and no
        // document has committed. The tap waits under the cover and is handled on activation.
        router.receive(requestIdentifier: "uncommitted", userInfo: [
            "navigate": "/?mobile-push=uncommitted", "recipient": grantID.uuidString.lowercased(),
        ])
        XCTAssertTrue(router.hasPendingNavigate)
        controller.uncoverAfterActivation()
        XCTAssertEqual(fallbackLoads, [fixture.url(.enrolled, "/?mobile-push=uncommitted")], "The tap is handled by a fallback load")
        XCTAssertEqual(asked, 0, "Nothing is evaluated while no document has committed")
        let web = try XCTUnwrap(controller.webView)
        try await awaitLoad(web, fixture.url(.enrolled, "/?mobile-push=uncommitted"), phase: "uncommitted-fallback-load")
    }

    @MainActor
    func testNewerWarmTapSupersedesAnOlderReply() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        let baseline = try await fixture.requests(.enrolled, "/").count
        let router = GatewayNotificationRouter()
        let (store, grantID) = try grantedEnrolledStore(fixture)
        let controller = GatewayViewController(store: store, notificationRouter: router)
        let mounted = try mountPreview(controller)
        defer { mounted.restore() }
        controller.uncoverAfterActivation()
        let web = try XCTUnwrap(controller.webView)
        try await waitForPreview { web.title == "Enrolled" && !web.isLoading }
        try await installOpenStub(web, reply: "window.calls > 1")
        let recipient = grantID.uuidString.lowercased()

        router.receive(requestIdentifier: "older", userInfo: ["navigate": "/?mobile-push=older", "recipient": recipient])
        router.receive(requestIdentifier: "newer", userInfo: ["navigate": "/?mobile-push=newer", "recipient": recipient])
        let opened = try await awaitJavaScript(web, "window.opened") { $0 as? String == "older,newer," }
        XCTAssertEqual(opened as? String, "older,newer,")
        XCTAssertEqual(web.url, fixture.url(.enrolled))
        try await assertGETs(fixture, since: baseline, count: 1)
    }

    @MainActor
    func testDeclinedWarmTapStillFallsBackAfterTheSceneBecomesInactive() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        let baseline = try await fixture.requests(.enrolled, "/").count
        let router = GatewayNotificationRouter()
        let (store, grantID) = try grantedEnrolledStore(fixture)
        let controller = GatewayViewController(store: store, notificationRouter: router)
        let mounted = try mountPreview(controller)
        defer { mounted.restore() }
        controller.uncoverAfterActivation()
        let web = try XCTUnwrap(controller.webView)
        try await waitForPreview { web.title == "Enrolled" && !web.isLoading }
        try await installOpenStub(web, reply: "false")

        router.receive(requestIdentifier: "covered", userInfo: [
            "navigate": "/?mobile-push=covered", "recipient": grantID.uuidString.lowercased(),
        ])
        controller.coverForInactivity()
        try await awaitLoad(web, fixture.url(.enrolled, "/?mobile-push=covered"))
        try await assertGETs(fixture, since: baseline, count: 2)
    }

    @MainActor
    func testDeclinedWarmTapDoesNotLoadARetiredView() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        let baseline = try await fixture.requests(.enrolled, "/").count
        let router = GatewayNotificationRouter()
        let (store, grantID) = try grantedEnrolledStore(fixture)
        var fallbackLoads: [URL] = []
        var repliesHandled = 0
        let controller = GatewayViewController(store: store, notificationRouter: router,
            onFallbackLoad: { fallbackLoads.append($0) }, onReplyHandled: { repliesHandled += 1 })
        let mounted = try mountPreview(controller)
        defer { mounted.restore() }
        controller.uncoverAfterActivation()
        let web = try XCTUnwrap(controller.webView)
        try await waitForPreview { web.title == "Enrolled" && !web.isLoading }
        try await installOpenStub(web, reply: "false")

        router.receive(requestIdentifier: "retired", userInfo: [
            "navigate": "/?mobile-push=retired", "recipient": grantID.uuidString.lowercased(),
        ])
        controller.retireOwner()
        // The reply still arrives. What must not follow it is a load attempt: the retired view's
        // deny-all guard would cancel the request before any count could show it.
        try await waitForPreview { repliesHandled == 1 }
        XCTAssertNil(controller.webView)
        XCTAssertEqual(fallbackLoads, [], "A retired owner never loads from a reply")
        try await assertGETs(fixture, since: baseline, count: 1)
    }

    @MainActor
    func testDeclinedReplyDuringForgetCleanupNeverLoads() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        let baseline = try await fixture.requests(.enrolled, "/").count
        let router = GatewayNotificationRouter()
        let state = try PreviewStateFixture(self)
        let cleanup = RetirementGate()
        let store = GatewayEnrollmentStore(fileURL: state.file, removeStore: { _ in await cleanup.hold() })
        let enrollment = try store.enroll(try fixtureOrigin(fixture))
        let grantID = try XCTUnwrap(try store.grantPush(for: enrollment).pushGrantID)
        state.cleanUp(enrollment.storeID, in: self)
        var held: [((Any?, (any Error)?) -> Void)] = []
        var fallbackLoads: [URL] = []
        var repliesHandled = 0
        let controller = GatewayViewController(store: store, notificationRouter: router,
            askPage: { _, _, completion in held.append(completion) },
            onFallbackLoad: { fallbackLoads.append($0) }, onReplyHandled: { repliesHandled += 1 })
        let mounted = try mountPreview(controller)
        defer { cleanup.release(); mounted.restore() }
        controller.uncoverAfterActivation()
        try await waitForPreview { controller.webView?.title == "Enrolled" && controller.webView?.isLoading == false }

        router.receive(requestIdentifier: "cleaning", userInfo: [
            "navigate": "/?mobile-push=cleaning", "recipient": grantID.uuidString.lowercased(),
        ])
        try await waitForPreview { held.count == 1 }
        // Forget is confirmed while the reply is held. The held completion retains the retired view,
        // so the cleanup first waits for that view; releasing the reply lets it go, and the cleanup
        // is then held in the remover for the rest of the test.
        let confirmation = try await controller.forgetConfirmationButton()
        confirmation.sendActions(for: .touchUpInside)
        XCTAssertEqual(try store.state(), .retiring(enrollment.storeID))
        XCTAssertNil(controller.webView)
        held.removeFirst()(false, nil)
        try await waitForPreview { cleanup.isHolding }
        try await waitForPreview { repliesHandled == 1 }
        XCTAssertEqual(controller.notice, "Removing this gateway’s website data…", "The cleanup is still in progress")
        XCTAssertEqual(fallbackLoads, [], "A reply released during forget cleanup never loads")
        XCTAssertNil(controller.webView)
        try await assertGETs(fixture, since: baseline, count: 1)
    }

    @MainActor
    func testDeclinedReplyForAReplacedEnrollmentNeverLoads() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        let baseline = try await fixture.requests(.enrolled, "/").count
        let router = GatewayNotificationRouter()
        let state = try PreviewStateFixture(self)
        // The live view keeps using its store, so the replacement forgets through an injected remover.
        let store = GatewayEnrollmentStore(fileURL: state.file, removeStore: { _ in })
        let origin = try fixtureOrigin(fixture)
        let enrollment = try store.enroll(origin)
        let grantID = try XCTUnwrap(try store.grantPush(for: enrollment).pushGrantID)
        state.cleanUp(enrollment.storeID, in: self)
        var held: [((Any?, (any Error)?) -> Void)] = []
        var fallbackLoads: [URL] = []
        var repliesHandled = 0
        let controller = GatewayViewController(store: store, notificationRouter: router,
            askPage: { _, _, completion in held.append(completion) },
            onFallbackLoad: { fallbackLoads.append($0) }, onReplyHandled: { repliesHandled += 1 })
        let mounted = try mountPreview(controller)
        defer { mounted.restore() }
        controller.uncoverAfterActivation()
        let web = try XCTUnwrap(controller.webView)
        try await waitForPreview { web.title == "Enrolled" && !web.isLoading }

        router.receive(requestIdentifier: "replaced", userInfo: [
            "navigate": "/?mobile-push=replaced", "recipient": grantID.uuidString.lowercased(),
        ])
        try await waitForPreview { held.count == 1 }
        // The durable record now names a different store for the same origin.
        try store.beginForget()
        try await store.finishForget(for: enrollment.storeID)
        let replacement = try store.enroll(origin)
        XCTAssertFalse(replacement.matchesIdentity(enrollment))
        XCTAssertNil(store.pushGrantID(for: enrollment), "The asked enrollment no longer has a grant")
        held.removeFirst()(false, nil)
        try await waitForPreview { repliesHandled == 1 }
        XCTAssertEqual(fallbackLoads, [], "A reply for an enrollment that was replaced never loads")
        XCTAssertEqual(web.url, fixture.url(.enrolled))
        try await assertGETs(fixture, since: baseline, count: 1)
    }

    @MainActor
    func testWarmTapDeclinesTruthyNonBooleanReplies() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        let baseline = try await fixture.requests(.enrolled, "/").count
        let router = GatewayNotificationRouter()
        let (store, grantID) = try grantedEnrolledStore(fixture)
        var fallbackLoads: [URL] = []
        var repliesHandled = 0
        let controller = GatewayViewController(store: store, notificationRouter: router,
            onFallbackLoad: { fallbackLoads.append($0) }, onReplyHandled: { repliesHandled += 1 })
        let mounted = try mountPreview(controller)
        defer { mounted.restore() }
        controller.uncoverAfterActivation()
        let web = try XCTUnwrap(controller.webView)
        try await waitForPreview { web.title == "Enrolled" && !web.isLoading }
        // A hook faithful to the page's call: it records an open only when it answers `true`.
        // `window.name` belongs to the view, not the document, so the log outlives each reload.
        _ = try await web.evaluateJavaScript("window.name = ''; null")
        var loads: [URL] = []
        for (reference, reply) in [("string", "'false'"), ("number", "1"), ("object", "({})")] {
            _ = try await web.evaluateJavaScript(
                "window.__dshMobileOpenNotification = r => { const reply = \(reply); window.name += 'ask:' + typeof reply + ';'; if (reply === true) window.name += 'open;'; return reply; }; null")
            router.receive(requestIdentifier: "truthy-\(reference)", userInfo: [
                "navigate": "/?mobile-push=\(reference)", "recipient": grantID.uuidString.lowercased(),
            ])
            try await waitForPreview { repliesHandled == loads.count + 1 }
            let expected = fixture.url(.enrolled, "/?mobile-push=\(reference)")
            loads.append(expected)
            XCTAssertEqual(fallbackLoads, loads, "\(reply) is a decline, not an acceptance")
            try await awaitLoad(web, expected)
        }
        let log = try await web.evaluateJavaScript("window.name") as? String
        XCTAssertEqual(log, "ask:string;ask:number;ask:object;", "The page was asked each time and opened nothing")
        XCTAssertEqual(repliesHandled, 3)
        try await assertGETs(fixture, since: baseline, count: 4)
    }

    @MainActor
    func testWarmTapDeclinesWhenThePageCallThrows() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        let baseline = try await fixture.requests(.enrolled, "/").count
        let router = GatewayNotificationRouter()
        let (store, grantID) = try grantedEnrolledStore(fixture)
        var fallbackLoads: [URL] = []
        var repliesHandled = 0
        let controller = GatewayViewController(store: store, notificationRouter: router,
            askPage: { _, _, completion in
                completion(nil, NSError(domain: "GatewayNotificationRouterTests.pageCall", code: 1))
            },
            onFallbackLoad: { fallbackLoads.append($0) }, onReplyHandled: { repliesHandled += 1 })
        let mounted = try mountPreview(controller)
        defer { mounted.restore() }
        controller.uncoverAfterActivation()
        let web = try XCTUnwrap(controller.webView)
        try await waitForPreview { web.title == "Enrolled" && !web.isLoading }

        router.receive(requestIdentifier: "throws", userInfo: [
            "navigate": "/?mobile-push=throws", "recipient": grantID.uuidString.lowercased(),
        ])
        try await waitForPreview { repliesHandled == 1 }
        XCTAssertEqual(fallbackLoads, [fixture.url(.enrolled, "/?mobile-push=throws")])
        try await awaitLoad(web, fixture.url(.enrolled, "/?mobile-push=throws"))
        try await assertGETs(fixture, since: baseline, count: 2)
    }

    @MainActor
    func testNewerMatchingTapQueuedWhileCoveredStopsTheOlderFallback() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        let router = GatewayNotificationRouter()
        let (store, grantID) = try grantedEnrolledStore(fixture)
        var held: [((Any?, (any Error)?) -> Void)] = []
        var asked: [String] = []
        var fallbackLoads: [URL] = []
        var repliesHandled = 0
        let controller = GatewayViewController(store: store, notificationRouter: router,
            askPage: { _, script, completion in
                asked.append(script)
                held.append(completion)
            },
            onFallbackLoad: { fallbackLoads.append($0) }, onReplyHandled: { repliesHandled += 1 })
        // Mounting requests the first document at once, so the preview window must already be
        // visible and key: an earlier test can leave the hosted window hidden or not key, and the
        // document requested there never reaches the fixture.
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene,
                                   "Missing window scene")
        let previewWindow = try XCTUnwrap((scene.delegate as? SceneDelegate)?.window, "Missing preview window")
        previewWindow.makeKeyAndVisible()
        let rootsBefore = try await fixture.requests(.enrolled, "/").count
        let baseline = rootsBefore
        let mounted = try mountPreview(controller)
        defer { mounted.restore() }
        controller.uncoverAfterActivation()
        let web = try XCTUnwrap(controller.webView)
        let enrolledRootURL = try fixtureOrigin(fixture).rootURL
        let windowAttached: () -> Bool = {
            controller.view.window === mounted.window && web.window === mounted.window
        }
        let diagnostics: (_ boundary: String) async -> String = { boundary in
            let after = try? await fixture.requests(.enrolled, "/").count
            let delta = after.map { String($0 - rootsBefore) } ?? "unknown"
            return "boundary=\(boundary), rootGETDelta=\(delta), windowAttached=\(windowAttached()), "
                + "isKeyWindow=\(mounted.window.isKeyWindow), controllerOwnsWeb=\(controller.webView === web), "
                + "noticePresent=\(controller.notice != nil)"
        }
        // The controller is on the key preview window before the first document is expected.
        try await waitForPreview({ windowAttached() && mounted.window.isKeyWindow }, message: {
            await diagnostics("window-attached")
        })

        // Boundary 1: the enrolled root GET reaches the fixture.
        try await waitForPreviewAsync({
            if controller.notice != nil { return true }
            return try await fixture.requests(.enrolled, "/").count >= rootsBefore + 1
        }, message: { await diagnostics("initial-root-get") })
        if controller.notice != nil {
            let detail = await diagnostics("initial-root-get")
            XCTFail("The initial enrolled load stopped on a notice (\(detail))")
            return
        }

        // Boundary 2: the committed, idle document is the enrolled root.
        let documentReady: () -> Bool = {
            web.title == "Enrolled" && web.url == enrolledRootURL && !web.isLoading
        }
        try await waitForPreview({ documentReady() || controller.notice != nil }, message: {
            let state = await diagnostics("initial-document-ready")
            return state + ", titleMatches=\(web.title == "Enrolled"), "
                + "urlMatches=\(web.url == enrolledRootURL), stillLoading=\(web.isLoading)"
        })
        if controller.notice != nil || !documentReady() {
            let detail = await diagnostics("initial-document-ready")
            XCTFail("The initial enrolled document did not settle (\(detail), "
                + "titleMatches=\(web.title == "Enrolled"), urlMatches=\(web.url == enrolledRootURL), "
                + "stillLoading=\(web.isLoading))")
            return
        }
        let recipient = grantID.uuidString.lowercased()

        router.receive(requestIdentifier: "older", userInfo: ["navigate": "/?mobile-push=older", "recipient": recipient])
        try await waitForPreview { held.count == 1 }
        // Under the cover eight old recipients can arrive without any of them loading.
        controller.coverForInactivity()
        let stale = fillPendingWithStaleRecipients(router, prefix: "background")
        XCTAssertTrue(stale.allSatisfy { router.hasPendingNavigate(matching: $0) })
        let anotherStale = UUID()
        router.receive(requestIdentifier: "background-overflow", userInfo: ["navigate": "/", "recipient": anotherStale.uuidString])
        XCTAssertFalse(router.hasPendingNavigate(matching: anotherStale), "An unmatched tap must not evict from a full queue")

        // The ninth distinct recipient can replace a stale slot only when its grant matches.
        router.receive(requestIdentifier: "newer", userInfo: ["navigate": "/?mobile-push=newer", "recipient": recipient])
        let matchingTapQueued = router.hasPendingNavigate(matching: grantID)
        XCTAssertTrue(matchingTapQueued, "The current grant must be admitted even when stale recipients fill the queue")
        XCTAssertEqual(router.pendingRecipient, stale.first, "The first stale entry stays stable while there is another slot to evict")
        if matchingTapQueued {
            XCTAssertEqual(stale.filter { router.hasPendingNavigate(matching: $0) }.count, 7, "Exactly one stale slot is replaced")
        }
        held.removeFirst()(false, nil)
        try await waitForPreview { repliesHandled == 1 }
        XCTAssertEqual(fallbackLoads, [], "A newer validated tap for the same grant is waiting")
        guard matchingTapQueued, fallbackLoads.isEmpty else { return }
        try await assertGETs(fixture, since: baseline, count: 1)

        controller.uncoverAfterActivation()
        try await waitForPreview { held.count == 1 }
        held.removeFirst()(true, nil)
        try await waitForPreview { repliesHandled == 2 }
        XCTAssertEqual(fallbackLoads, [])
        XCTAssertEqual(asked.count, 2, "The page was asked exactly twice")
        XCTAssertTrue(asked[0].contains(GatewayPushReference.jsonLiteral("older")), "The older reference was asked first")
        XCTAssertTrue(asked[1].contains(GatewayPushReference.jsonLiteral("newer")), "The newer reference was asked second")
        XCTAssertEqual(web.url, fixture.url(.enrolled))
        try await assertGETs(fixture, since: baseline, count: 1)

        router.receive(requestIdentifier: "newer", userInfo: ["navigate": "/?mobile-push=newer", "recipient": recipient])
        XCTAssertEqual(asked.count, 2, "Admitting the current recipient at capacity still deduplicates its tap")
        XCTAssertFalse(router.hasPendingNavigate)

        controller.retireOwner()
        let afterRetirement = fillPendingWithStaleRecipients(router, prefix: "retired")
        router.receive(requestIdentifier: "after-retirement", userInfo: ["navigate": "/", "recipient": recipient])
        XCTAssertFalse(router.hasPendingNavigate(matching: grantID), "A retired owner cannot prioritize even its former durable grant")
        XCTAssertEqual((0..<8).compactMap { _ in router.takePendingNotification()?.recipient }, afterRetirement)
        XCTAssertNil(router.takePendingNotification())
        XCTAssertEqual(asked.count, 2)
    }

    @MainActor
    private func fillPendingWithStaleRecipients(_ router: GatewayNotificationRouter, prefix: String) -> [UUID] {
        (0..<8).map { index in
            let recipient = UUID()
            router.receive(requestIdentifier: "\(prefix)-\(index)", userInfo: ["navigate": "/", "recipient": recipient.uuidString])
            return recipient
        }
    }

    @MainActor
    func testPendingTapForAnotherGrantDoesNotStopTheFallback() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        let baseline = try await fixture.requests(.enrolled, "/").count
        let router = GatewayNotificationRouter()
        let (store, grantID) = try grantedEnrolledStore(fixture)
        var held: [((Any?, (any Error)?) -> Void)] = []
        var fallbackLoads: [URL] = []
        var repliesHandled = 0
        let controller = GatewayViewController(store: store, notificationRouter: router,
            askPage: { _, _, completion in held.append(completion) },
            onFallbackLoad: { fallbackLoads.append($0) }, onReplyHandled: { repliesHandled += 1 })
        let mounted = try mountPreview(controller)
        defer { mounted.restore() }
        controller.uncoverAfterActivation()
        let web = try XCTUnwrap(controller.webView)
        try await waitForPreview { web.title == "Enrolled" && !web.isLoading }

        router.receive(requestIdentifier: "older", userInfo: [
            "navigate": "/?mobile-push=older", "recipient": grantID.uuidString.lowercased(),
        ])
        try await waitForPreview { held.count == 1 }
        // A tap for another grant is waiting; it is not a newer tap for this owner's grant.
        controller.coverForInactivity()
        router.receive(requestIdentifier: "other-grant", userInfo: [
            "navigate": "/?mobile-push=other", "recipient": grantB.uuidString.lowercased(),
        ])
        XCTAssertTrue(router.hasPendingNavigate(matching: grantB))
        XCTAssertFalse(router.hasPendingNavigate(matching: grantID))
        held.removeFirst()(false, nil)
        try await waitForPreview { repliesHandled == 1 }
        XCTAssertEqual(fallbackLoads, [fixture.url(.enrolled, "/?mobile-push=older")])
        try await awaitLoad(web, fixture.url(.enrolled, "/?mobile-push=older"))
        try await assertGETs(fixture, since: baseline, count: 2)

        // On activation the other grant's tap is discarded, as today, without asking this page.
        controller.uncoverAfterActivation()
        XCTAssertFalse(router.hasPendingNavigate)
        XCTAssertTrue(held.isEmpty)
        XCTAssertEqual(repliesHandled, 1)
    }

    @MainActor
    func testReplacedOwnerNeverLoadsFromAStaleReply() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        let baseline = try await fixture.requests(.enrolled, "/").count
        let router = GatewayNotificationRouter()
        let (store, grantID) = try grantedEnrolledStore(fixture)
        var held: [((Any?, (any Error)?) -> Void)] = []
        var fallbackLoads: [URL] = []
        var repliesHandled = 0
        let controller = GatewayViewController(store: store, notificationRouter: router,
            askPage: { _, _, completion in held.append(completion) },
            onFallbackLoad: { fallbackLoads.append($0) }, onReplyHandled: { repliesHandled += 1 })
        let mounted = try mountPreview(controller)
        defer { mounted.restore() }
        controller.uncoverAfterActivation()
        let web = try XCTUnwrap(controller.webView)
        try await waitForPreview { web.title == "Enrolled" && !web.isLoading }

        router.receive(requestIdentifier: "replaced", userInfo: [
            "navigate": "/?mobile-push=replaced", "recipient": grantID.uuidString.lowercased(),
        ])
        try await waitForPreview { held.count == 1 }
        // A second controller for the same enrollment takes over the router observation.
        let replacement = GatewayViewController(store: store, notificationRouter: router)
        defer { replacement.retireOwner() }
        XCTAssertTrue(router.observesPendingNavigate(for: replacement))
        held.removeFirst()(false, nil)
        try await waitForPreview { repliesHandled == 1 }
        XCTAssertEqual(fallbackLoads, [],
                        "An owner that no longer observes the router never loads from a reply")
        XCTAssertEqual(web.url, fixture.url(.enrolled))
        try await assertGETs(fixture, since: baseline, count: 1)
    }

    @MainActor
    func testColdTapQueuedBeforeTheFirstLoadNeverAsksThePage() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        let baseline = try await fixture.requests(.enrolled, "/").count
        let router = GatewayNotificationRouter()
        let (store, grantID) = try grantedEnrolledStore(fixture)
        var asked = 0
        var fallbackLoads: [URL] = []
        var repliesHandled = 0
        let controller = GatewayViewController(store: store, notificationRouter: router,
            askPage: { _, _, completion in
                asked += 1
                completion(false, nil)
            },
            onFallbackLoad: { fallbackLoads.append($0) }, onReplyHandled: { repliesHandled += 1 })
        // Queued before the root view exists: the first document takes it, as today.
        router.receive(requestIdentifier: "cold", userInfo: [
            "navigate": "/?mobile-push=cold", "recipient": grantID.uuidString.lowercased(),
        ])
        XCTAssertTrue(router.hasPendingNavigate)
        let mounted = try mountPreview(controller)
        defer { mounted.restore() }
        controller.uncoverAfterActivation()
        let web = try XCTUnwrap(controller.webView)
        try await waitForPreview { web.title == "Enrolled" && !web.isLoading }
        XCTAssertEqual(web.url, fixture.url(.enrolled, "/?mobile-push=cold"), "The first document is the exact notification URL")
        XCTAssertEqual(asked, 0, "A cold tap is the first document; the page is never asked")
        XCTAssertEqual(repliesHandled, 0)
        XCTAssertEqual(fallbackLoads, [])
        try await assertGETs(fixture, since: baseline, count: 1)
    }

    @MainActor
    func testNotificationTapProjectionReadsARealRequest() {
        let content = UNMutableNotificationContent()
        content.userInfo = ["navigate": "/?mobile-push=real", "recipient": grantA.uuidString.lowercased()]
        let request = UNNotificationRequest(identifier: "real-request", content: content, trigger: nil)

        // The action is the system's; the reference and the recipient come from the request.
        let opened = GatewayNotificationTap(actionIdentifier: UNNotificationDefaultActionIdentifier, request: request)
        XCTAssertEqual(opened.actionIdentifier, UNNotificationDefaultActionIdentifier)
        XCTAssertEqual(opened.requestIdentifier, "real-request")
        XCTAssertEqual(opened.navigate, "/?mobile-push=real")
        XCTAssertEqual(opened.recipient, grantA.uuidString.lowercased())

        let dismissed = GatewayNotificationTap(actionIdentifier: UNNotificationDismissActionIdentifier, request: request)
        XCTAssertEqual(dismissed.actionIdentifier, UNNotificationDismissActionIdentifier)
        XCTAssertEqual(dismissed.requestIdentifier, "real-request")
        XCTAssertEqual(dismissed.navigate, "/?mobile-push=real")
        XCTAssertEqual(dismissed.recipient, grantA.uuidString.lowercased())

        // The router decides from a projected request exactly as from a system response.
        let router = GatewayNotificationRouter()
        router.receive(dismissed)
        XCTAssertFalse(router.hasPendingNavigate)
        router.receive(opened)
        XCTAssertEqual(router.pendingRecipient, grantA)
        XCTAssertEqual(router.takePendingNavigate(matching: grantA), "/?mobile-push=real")
    }

    @MainActor
    func testNotificationDelegateSelectorsAreImplemented() {
        let delegate = GatewayNotificationRouter.shared
        // The system reaches the delegate through these two selectors alone.
        XCTAssertTrue(delegate.responds(to: #selector(UNUserNotificationCenterDelegate.userNotificationCenter(_:willPresent:withCompletionHandler:))))
        XCTAssertTrue(delegate.responds(to: #selector(UNUserNotificationCenterDelegate.userNotificationCenter(_:didReceive:withCompletionHandler:))))
    }

    @MainActor
    func testMainThreadAnswerRunsInlineOnTheMainThread() {
        XCTAssertTrue(Thread.isMainThread)
        var ran = false
        var observedMainThread = false
        MainThreadAnswer.run {
            observedMainThread = Thread.isMainThread
            ran = true
        }
        XCTAssertTrue(ran, "MainThreadAnswer.run must execute inline on the main thread")
        XCTAssertTrue(observedMainThread, "The inline body must observe Thread.isMainThread")
    }

    func testMainThreadAnswerRunsOnTheMainQueueFromAnotherThread() {
        XCTAssertTrue(Thread.isMainThread)
        let helperReturned = DispatchSemaphore(value: 0)
        let answered = XCTestExpectation(description: "MainThreadAnswer body ran on the main thread")
        let state = OSAllocatedUnfairLock(initialState: (
            callerWasMain: true,
            ranBeforeReturn: true,
            bodyHasRun: false,
            bodyObservedMain: false
        ))

        DispatchQueue.global().async {
            let callerWasMain = Thread.isMainThread
            MainThreadAnswer.run {
                let observedMain = Thread.isMainThread
                state.withLock {
                    $0.bodyHasRun = true
                    $0.bodyObservedMain = observedMain
                }
                answered.fulfill()
            }
            state.withLock {
                $0.callerWasMain = callerWasMain
                $0.ranBeforeReturn = $0.bodyHasRun
            }
            helperReturned.signal()
        }

        XCTAssertEqual(helperReturned.wait(timeout: .now() + 5), .success,
                       "MainThreadAnswer.run must return without blocking the calling thread")
        XCTAssertEqual(XCTWaiter.wait(for: [answered], timeout: 5), .completed)

        let observed = state.withLock { $0 }
        XCTAssertFalse(observed.callerWasMain, "The call under test must originate off the main thread")
        // The main thread is held until the caller has returned, so this shows that a background
        // caller does not wait for the main thread and that the body then runs there. It does not
        // claim the body cannot run before `run` returns when the main thread is free.
        XCTAssertFalse(observed.ranBeforeReturn, "With the main thread held by this test, the body cannot run before MainThreadAnswer.run returns on the calling thread")
        XCTAssertTrue(observed.bodyHasRun, "The scheduled body must run")
        XCTAssertTrue(observed.bodyObservedMain, "The scheduled body must run on the main thread")
    }

    @MainActor
    func testBothIngressOrdersProduceOneNavigation() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let launchedWindow = try XCTUnwrap((scene.delegate as? SceneDelegate)?.window)
        let file = PreviewStateLocation.testHostFileURL
        guard file != PreviewStateLocation.fileURL(stateDir: nil) else {
            XCTFail("The cold test requires an isolated hosted state directory")
            return
        }
        let store = GatewayEnrollmentStore(fileURL: file)
        XCTAssertEqual(try store.state(), .setup)
        let prior = FileManager.default.fileExists(atPath: file.path()) ? try Data(contentsOf: file) : nil
        let cleanup = try PreviewStateFixture(self)
        let enrollment = try store.enroll(try fixtureOrigin(fixture))
        let grantID = try XCTUnwrap(try store.grantPush(for: enrollment).pushGrantID)
        cleanup.cleanUp(enrollment.storeID, in: self)
        defer {
            GatewayNotificationRouter.shared.discardPendingNavigate()
            launchedWindow.makeKeyAndVisible()
            do {
                if let prior { try prior.write(to: file, options: .atomic) }
                else { try FileManager.default.removeItem(at: file) }
            } catch { XCTFail("Could not restore hosted enrollment: \(error)") }
        }

        // A cold launch receives one response twice: through the scene connection and through the
        // notification delegate. UserNotifications owns UNNotificationResponse, so each ingress is
        // the projection of the same real request, in either order.
        // The deduplication negative control exists for the scene-first order only: there the cold
        // load has already taken the tap, so a duplicate that queued would show as a second navigation.
        // Delegate-first order replaces the same recipient slot, so it cannot distinguish.
        for (order, sceneFirst) in [true, false].enumerated() {
            let content = UNMutableNotificationContent()
            content.userInfo = ["navigate": "/?mobile-push=both\(order)", "recipient": grantID.uuidString.lowercased()]
            let request = UNNotificationRequest(identifier: "cold-both-\(order)", content: content, trigger: nil)
            let tap = GatewayNotificationTap(actionIdentifier: UNNotificationDefaultActionIdentifier, request: request)
            let baseline = try await fixture.requests(.enrolled, "/").count
            let connecting = SceneDelegate()
            if !sceneFirst { GatewayNotificationRouter.shared.receive(tap) }
            connecting.connect(scene, shortcut: nil, notificationTap: tap)
            if sceneFirst { GatewayNotificationRouter.shared.receive(tap) }
            let root = try XCTUnwrap(connecting.window?.rootViewController as? GatewayViewController)
            let web = try XCTUnwrap(root.webView)
            XCTAssertFalse(GatewayNotificationRouter.shared.hasPendingNavigate, "The second ingress of one response is not a second tap")
            try await waitForPreview { web.title == "Enrolled" && !web.isLoading }
            XCTAssertEqual(web.url, fixture.url(.enrolled, "/?mobile-push=both\(order)"), "The first document is the exact notification URL")
            try await assertGETs(fixture, since: baseline, count: 1)
            connecting.window?.isHidden = true
            connecting.sceneDidDisconnect(scene)
        }
    }

    func testPushReferenceAndLiteralAreStrict() {
        func ref(_ query: String) -> String? { GatewayPushReference.reference(in: URL(string: "https://gateway.example\(query)")!) }
        XCTAssertEqual(ref("/?mobile-push=aZ09_-"), "aZ09_-")
        XCTAssertEqual(ref("/?mobile-push=\(String(repeating: "a", count: 256))"), String(repeating: "a", count: 256))
        for query in ["/", "/?mobile-push=", "/?mobile-push=\(String(repeating: "a", count: 257))", "/?mobile-push=a.b", "/?mobile-push=a&mobile-push=b", "/?mobile-push=a#x", "/?other=a"] {
            XCTAssertNil(ref(query), query)
        }
        XCTAssertEqual(GatewayPushReference.jsonLiteral("a-b_c"), "\"a-b_c\"")
    }

    @MainActor
    private func fixtureOrigin(_ fixture: LoopbackHTTPSFixture) throws -> GatewayOrigin {
        try XCTUnwrap(GatewayOrigin(rootInput: fixture.url(.enrolled).absoluteString))
    }

    @MainActor
    private func grantedEnrolledStore(_ fixture: LoopbackHTTPSFixture) throws -> (GatewayEnrollmentStore, UUID) {
        let state = try PreviewStateFixture(self)
        let store = GatewayEnrollmentStore(fileURL: state.file)
        let enrollment = try store.enroll(fixtureOrigin(fixture))
        let granted = try store.grantPush(for: enrollment)
        let grantID = try XCTUnwrap(granted.pushGrantID)
        state.cleanUp(enrollment.storeID, in: self)
        return (store, grantID)
    }

    @MainActor
    private func assertGETs(_ fixture: LoopbackHTTPSFixture, since baseline: Int, count: Int,
                            file: StaticString = #filePath, line: UInt = #line) async throws {
        let requests = try await fixture.requests(.enrolled, "/")
        XCTAssertEqual(requests.dropFirst(baseline).map(\.method), Array(repeating: "GET", count: count), file: file, line: line)
    }

    private enum RouterWaitFailure: Error { case expectationTimedOut }

    /// `waitForPreview` for a condition that can only be read asynchronously, such as the
    /// fixture's request count. Same hosted-aware bound and diagnostic message; a miss is
    /// reported and then thrown so the test stops at this boundary.
    @MainActor
    private func waitForPreviewAsync(
        _ ready: () async throws -> Bool,
        timeout: Duration = .seconds(hostedConditionTimeoutSeconds),
        message: (() async -> String)? = nil,
        file: StaticString = #filePath,
        line: UInt = #line
    ) async throws {
        let deadline = ContinuousClock.now + timeout
        var satisfied = try await ready()
        while !satisfied, ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(50))
            satisfied = try await ready()
        }
        guard satisfied else {
            let detail = await message?()
            let suffix = detail.map { " (\($0))" } ?? ""
            XCTFail("Preview did not reach expected state within \(timeout)\(suffix) (\(file):\(line))",
                    file: file, line: line)
            throw RouterWaitFailure.expectationTimedOut
        }
    }

    private static let loadTimeoutSeconds =
        ProcessInfo.processInfo.environment["DSH_PREVIEW_HOSTED_CI"] == "1" ? 30 : 5

    @MainActor
    private func awaitLoad(_ web: WKWebView, _ expected: URL, phase: String? = nil,
                           timeout: Duration = .seconds(GatewayNotificationRouterTests.loadTimeoutSeconds),
                           file: StaticString = #filePath, line: UInt = #line) async throws {
        let deadline = ContinuousClock.now + timeout
        while (web.url != expected || web.isLoading) && ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(20))
        }
        let context = phase.map { " [\($0)]" } ?? ""
        XCTAssertEqual(
            web.url,
            expected,
            "awaitLoad\(context) URL mismatch after \(timeout): actual=\(web.url?.absoluteString ?? "nil"), expected=\(expected.absoluteString), isLoading=\(web.isLoading)",
            file: file,
            line: line
        )
        XCTAssertFalse(
            web.isLoading,
            "awaitLoad\(context) still loading after \(timeout): url=\(web.url?.absoluteString ?? "nil"), expected=\(expected.absoluteString)",
            file: file,
            line: line
        )
    }

    @MainActor
    private func awaitJavaScript(_ web: WKWebView, _ script: String, until satisfied: (Any?) -> Bool) async throws -> Any? {
        let deadline = ContinuousClock.now + .seconds(5)
        while true {
            let value = try await web.evaluateJavaScript(script)
            if satisfied(value) || ContinuousClock.now >= deadline { return value }
            try await Task.sleep(for: .milliseconds(20))
        }
    }

    /// The loopback page has no App call. Stand in for it, record what the shell hands over,
    /// and answer with the given JavaScript expression.
    @MainActor
    private func installOpenStub(_ web: WKWebView, reply: String = "true") async throws {
        _ = try await web.evaluateJavaScript(
            "window.opened = ''; window.calls = 0; window.__dshMobileOpenNotification = r => { window.opened += r + ','; window.calls += 1; return \(reply) }; null")
    }
}

/// Gate only the real replacement's commit and finish notifications to the owner.
@MainActor
private final class HeldNavigationCommit: NSObject, WKNavigationDelegate {
    private let navigation: GatewayWebNavigation
    private var commit: WKNavigation?
    private var finish: WKNavigation?
    var finished: Bool { commit != nil && finish === commit }

    init(forwardingTo navigation: GatewayWebNavigation) { self.navigation = navigation }

    func deliver(to webView: WKWebView) {
        let pendingCommit = commit
        let pendingFinish = finish
        commit = nil
        finish = nil
        if let pendingCommit { navigation.webView(webView, didCommit: pendingCommit) }
        if let pendingFinish { navigation.webView(webView, didFinish: pendingFinish) }
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        navigation.webView(webView, decidePolicyFor: action, decisionHandler: decisionHandler)
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        navigation.webView(webView, decidePolicyFor: response, decisionHandler: decisionHandler)
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation pending: WKNavigation!) {
        navigation.webView(webView, didStartProvisionalNavigation: pending)
    }

    func webView(_ webView: WKWebView, didCommit pending: WKNavigation!) { commit = pending }
    func webView(_ webView: WKWebView, didFinish pending: WKNavigation!) { finish = pending }
}

@MainActor
private final class RetirementGate {
    private var continuation: CheckedContinuation<Void, Never>?
    private var released = false
    var isHolding: Bool { continuation != nil }

    func hold() async {
        if !released { await withCheckedContinuation { continuation = $0 } }
    }

    func release() {
        released = true
        continuation?.resume()
        continuation = nil
    }
}
