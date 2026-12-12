import UIKit
import UserNotifications
import WebKit
import XCTest
@testable import DSHMobilePreview

final class GatewayNotificationRouterTests: XCTestCase {
    @MainActor
    func testOnlyExactRelativeNotificationPaths() {
        let router = GatewayNotificationRouter()
        let maxRef = String(repeating: "a", count: 256)
        for path in ["/", "/?mobile-push=a_0-", "/?mobile-push=\(maxRef)"] {
            router.receive(requestIdentifier: "id", userInfo: ["navigate": path])
            XCTAssertEqual(router.takePendingNavigate(), path)
        }
        for path in ["https://other.test/", "//other.test/", "/?mobile-push=", "/?mobile-push=\(maxRef)a",
                     "/?mobile-push=a\n", "/\n", "/?mobile-push=a#fragment", "/?mobile-push=a%26other",
                     "/%3Fmobile-push=a", "/?mobile-push=a&other=b", "/?mobile-push=é"] {
            router.receive(requestIdentifier: "id", userInfo: ["navigate": path])
            XCTAssertNil(router.takePendingNavigate(), path.debugDescription)
        }
        router.receive(requestIdentifier: "wrong-type", userInfo: ["navigate": 12])
        XCTAssertNil(router.takePendingNavigate())
    }

    @MainActor
    func testDuplicateDeliveryAfterConsumptionDoesNotRequeue() {
        let router = GatewayNotificationRouter()
        router.receive(requestIdentifier: "first", userInfo: ["navigate": "/?mobile-push=a"])
        XCTAssertEqual(router.takePendingNavigate(), "/?mobile-push=a")
        router.receive(requestIdentifier: "first", userInfo: ["navigate": "/?mobile-push=a"])
        XCTAssertNil(router.takePendingNavigate())

        router.receive(requestIdentifier: "second", userInfo: ["navigate": "/?mobile-push=a"])
        XCTAssertEqual(router.takePendingNavigate(), "/?mobile-push=a", "A different request may carry the same path")
        router.receive(requestIdentifier: "first", userInfo: ["navigate": "/?mobile-push=b"])
        XCTAssertEqual(router.takePendingNavigate(), "/?mobile-push=b", "The path is part of the identity")

        for index in 0..<256 {
            router.receive(requestIdentifier: "later-\(index)", userInfo: ["navigate": "/"])
        }
        router.receive(requestIdentifier: "first", userInfo: ["navigate": "/?mobile-push=a"])
        XCTAssertEqual(router.takePendingNavigate(), "/?mobile-push=a", "Old pairs age out of the bounded history")
    }

    @MainActor
    func testLatestValidResponseReplacesPendingWithoutInvalidInputErasingIt() {
        let router = GatewayNotificationRouter()
        router.receive(requestIdentifier: "first", userInfo: ["navigate": "/"])
        router.receive(requestIdentifier: "latest", userInfo: ["navigate": "/?mobile-push=latest"])
        router.receive(requestIdentifier: "other", userInfo: ["navigate": "//other.test/"])
        XCTAssertEqual(router.takePendingNavigate(), "/?mobile-push=latest")
        router.receive(requestIdentifier: "new", userInfo: ["navigate": "/?mobile-push=new"])
        router.receive(requestIdentifier: "first", userInfo: ["navigate": "/"])
        XCTAssertEqual(router.takePendingNavigate(), "/?mobile-push=new")
        XCTAssertNil(router.takePendingNavigate())
    }

    @MainActor
    func testDiscardClearsPendingAndDoesNotRearmDuplicate() {
        let router = GatewayNotificationRouter()
        var oldNotifications = 0
        let detachOld = router.observePendingNavigate { oldNotifications += 1 }
        router.receive(requestIdentifier: "discarded", userInfo: ["navigate": "/"])
        router.discardPendingNavigate()
        XCTAssertNil(router.takePendingNavigate())

        var currentNotifications = 0
        let detachCurrent = router.observePendingNavigate { currentNotifications += 1 }
        detachOld()
        router.receive(requestIdentifier: "discarded", userInfo: ["navigate": "/"])
        XCTAssertNil(router.takePendingNavigate())
        XCTAssertEqual(currentNotifications, 0, "Duplicates do not notify a replacement owner")

        router.receive(requestIdentifier: "new", userInfo: ["navigate": "/"])
        XCTAssertEqual(currentNotifications, 1, "An old lease cannot detach the replacement")
        detachCurrent()
        router.receive(requestIdentifier: "after-detach", userInfo: ["navigate": "/"])
        XCTAssertEqual(currentNotifications, 1)
        XCTAssertEqual(oldNotifications, 1)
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
            actionIdentifier: UNNotificationDefaultActionIdentifier, requestIdentifier: "cold-fixture", navigate: "/?mobile-push=abc"))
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
        let store = try enrolledStore(fixture)
        let controller = GatewayViewController(store: store, notificationRouter: router)
        let mounted = try mountPreview(controller)
        defer { mounted.restore() }
        controller.uncoverAfterActivation()
        let web = try XCTUnwrap(controller.webView)
        try await waitForPreview { web.title == "Enrolled" && !web.isLoading }
        XCTAssertEqual(web.url, fixture.url(.enrolled))
        try await assertGETs(fixture, since: baseline, count: 1)

        router.receive(GatewayNotificationTap(actionIdentifier: UNNotificationDismissActionIdentifier,
            requestIdentifier: "warm", navigate: "/?mobile-push=late"))
        XCTAssertEqual(web.url, fixture.url(.enrolled))
        try await assertGETs(fixture, since: baseline, count: 1)

        let tap = GatewayNotificationTap(actionIdentifier: UNNotificationDefaultActionIdentifier,
            requestIdentifier: "warm", navigate: "/?mobile-push=late")
        router.receive(tap)
        try await awaitLoad(web, fixture.url(.enrolled, "/?mobile-push=late"))
        try await assertGETs(fixture, since: baseline, count: 2)
        _ = try await web.evaluateJavaScript("window.fixtureWarmTap = true; null")
        router.receive(requestIdentifier: "warm", userInfo: ["navigate": "/?mobile-push=late"])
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
        let controller = GatewayViewController(store: try enrolledStore(fixture), notificationRouter: router)
        let mounted = try mountPreview(controller)
        defer { mounted.restore() }
        controller.uncoverAfterActivation()
        let web = try XCTUnwrap(controller.webView)
        try await waitForPreview { web.title == "Enrolled" && !web.isLoading }
        controller.coverForInactivity()
        router.receive(requestIdentifier: "covered", userInfo: ["navigate": "/?mobile-push=covered"])
        let location = try await web.evaluateJavaScript("location.href") as? String
        XCTAssertEqual(location, fixture.url(.enrolled).absoluteString)
        XCTAssertFalse(web.isLoading)
        try await assertGETs(fixture, since: baseline, count: 1)

        controller.uncoverAfterActivation()
        try await awaitLoad(web, fixture.url(.enrolled, "/?mobile-push=covered"))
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

        func deliver(_ id: String) { router.receive(requestIdentifier: id, userInfo: ["navigate": "/?mobile-push=stale"]) }

        deliver("setup")
        let setup = GatewayViewController(store: store, notificationRouter: router)
        setup.loadViewIfNeeded()
        XCTAssertNil(router.takePendingNavigate(), "A launch into setup drops the cold tap")
        deliver("still-setup")
        XCTAssertNil(router.takePendingNavigate(), "Setup drops newly arriving taps even while inactive")
        setup.retireOwner()

        try Data("not an enrollment".utf8).write(to: state.file)
        deliver("corrupt")
        let corrupt = GatewayViewController(store: store, notificationRouter: router)
        corrupt.loadViewIfNeeded()
        XCTAssertNil(router.takePendingNavigate(), "A corrupt record drops the cold tap")
        deliver("still-corrupt")
        XCTAssertNil(router.takePendingNavigate(), "A corrupt record drops newly arriving taps")
        corrupt.retireOwner()

        try Data(#"{"phase":"setup"}"#.utf8).write(to: state.file)
        _ = try store.enroll(origin)
        try store.beginForget()
        deliver("retiring")
        let retiring = GatewayViewController(store: store, notificationRouter: router)
        retiring.loadViewIfNeeded()
        defer { cleanup.release(); retiring.retireOwner() }
        XCTAssertNil(router.takePendingNavigate(), "The tombstone drops the cold tap")
        try await waitForPreview { cleanup.isHolding }
        deliver("cleaning")
        XCTAssertNil(router.takePendingNavigate(), "Suspended cleanup drops newly arriving taps")
        cleanup.release()
        try await waitForPreview { (try? store.state()) == .setup }
        retiring.retireOwner()

        let enrollment = try store.enroll(origin)
        state.cleanUp(enrollment.storeID, in: self)
        let old = GatewayViewController(store: store, notificationRouter: router)
        old.loadViewIfNeeded()
        defer { old.retireOwner() }
        let oldWeb = try XCTUnwrap(old.webView)
        try await waitForPreview { oldWeb.title == "Enrolled" && !oldWeb.isLoading }
        XCTAssertEqual(oldWeb.url, fixture.url(.enrolled))
        let oldRecord = try Data(contentsOf: state.file)
        old.uncoverAfterActivation()
        try store.beginForget()
        deliver("loaded-but-retiring")
        XCTAssertNil(router.takePendingNavigate(), "A visible WebView cannot override the current tombstone")
        try await store.finishForget()
        _ = try store.enroll(origin)
        deliver("loaded-but-replaced")
        XCTAssertNil(router.takePendingNavigate(), "An active view cannot use another enrollment, even at the same origin")
        let actual = try await oldWeb.evaluateJavaScript("location.href") as? String
        XCTAssertEqual(actual, fixture.url(.enrolled).absoluteString)
        try await assertGETs(fixture, since: baseline, count: 1)
        old.coverForInactivity()
        try oldRecord.write(to: state.file)
        deliver("retired-owner")
        old.retireOwner()
        XCTAssertNil(router.takePendingNavigate(), "Retirement synchronously drops a tap held while inactive")

        try store.beginForget()
        try await store.finishForget()
        let nextEnrollment = try store.enroll(origin)
        state.cleanUp(nextEnrollment.storeID, in: self)

        // A stale owner retiring after replacement must not detach the new consumer.
        let stale = GatewayViewController(store: store, notificationRouter: router)
        let replacement = GatewayViewController(store: store, notificationRouter: router)
        let mounted = try mountPreview(replacement)
        defer { mounted.restore(); stale.retireOwner() }
        replacement.uncoverAfterActivation()
        let web = try XCTUnwrap(replacement.webView)
        try await waitForPreview { web.title == "Enrolled" && !web.isLoading }
        stale.retireOwner()
        for id in ["setup", "still-setup", "corrupt", "still-corrupt", "retiring", "cleaning",
                   "loaded-but-retiring", "loaded-but-replaced", "retired-owner"] { deliver(id) }
        XCTAssertEqual(web.url, fixture.url(.enrolled))
        try await assertGETs(fixture, since: baseline, count: 2)
        router.receive(requestIdentifier: "new-enrollment", userInfo: ["navigate": "/?mobile-push=new"])
        try await awaitLoad(web, fixture.url(.enrolled, "/?mobile-push=new"))
        try await assertGETs(fixture, since: baseline, count: 3)
    }

    @MainActor
    private func fixtureOrigin(_ fixture: LoopbackHTTPSFixture) throws -> GatewayOrigin {
        try XCTUnwrap(GatewayOrigin(rootInput: fixture.url(.enrolled).absoluteString))
    }

    @MainActor
    private func enrolledStore(_ fixture: LoopbackHTTPSFixture) throws -> GatewayEnrollmentStore {
        let state = try PreviewStateFixture(self)
        let store = GatewayEnrollmentStore(fileURL: state.file)
        let enrollment = try store.enroll(fixtureOrigin(fixture))
        state.cleanUp(enrollment.storeID, in: self)
        return store
    }

    @MainActor
    private func assertGETs(_ fixture: LoopbackHTTPSFixture, since baseline: Int, count: Int,
                            file: StaticString = #filePath, line: UInt = #line) async throws {
        let requests = try await fixture.requests(.enrolled, "/")
        XCTAssertEqual(requests.dropFirst(baseline).map(\.method), Array(repeating: "GET", count: count), file: file, line: line)
    }

    @MainActor
    private func awaitLoad(_ web: WKWebView, _ expected: URL, file: StaticString = #filePath, line: UInt = #line) async throws {
        let deadline = ContinuousClock.now + .seconds(5)
        while (web.url != expected || web.isLoading) && ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(20))
        }
        XCTAssertEqual(web.url, expected, file: file, line: line)
        XCTAssertFalse(web.isLoading, file: file, line: line)
    }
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
