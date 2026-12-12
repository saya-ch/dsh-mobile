import UserNotifications
import WebKit
import XCTest
@testable import DSHMobilePreview

@MainActor
final class GatewayPushBridgeTests: XCTestCase {
    private let token = Data([0x00, 0xAB, 0xFF] + Array(repeating: 0x01, count: 29))
    private var tokenHex: String { "00abff" + String(repeating: "01", count: 29) }

    func testStatusAndStartupNeverRequestAuthorization() async throws {
        let system = SystemPush()
        let registration = system.registration()
        let bridge = try makeBridge(registration)
        defer { bridge.invalidate() }
        let statuses: [(UNAuthorizationStatus, String)] = [
            (.notDetermined, "default"), (.denied, "denied"), (.provisional, "denied"), (.ephemeral, "denied"),
        ]
        for (status, permission) in statuses {
            system.status = status
            await registration.refreshIfAuthorized()
            let reply = try await call(bridge, .status)
            assertReply(reply, permission: permission)
        }
        XCTAssertEqual(system.authorizationOptions, [], "Neither status nor startup requests consent")
        XCTAssertEqual(system.registrations, 0, "Only full authorization permits APNs registration")

        system.status = .authorized
        await registration.refreshIfAuthorized()
        XCTAssertEqual(system.registrations, 1)
        assertReply(try await call(bridge, .status), permission: "granted")
        XCTAssertEqual(system.registrations, 1, "Status must not start registration")
        registration.didRegister(token)
        assertReply(try await call(bridge, .status), permission: "granted", token: tokenHex)
        await registration.refreshIfAuthorized()
        XCTAssertEqual(system.registrations, 1, "A silent refresh must not re-register a cached token")
        system.status = .denied
        assertReply(try await call(bridge, .status), permission: "denied")
        XCTAssertEqual(system.authorizationOptions, [])
    }

    func testRequestPermissionDenialAndCachedSuccess() async throws {
        let system = SystemPush()
        let registration = system.registration()
        let bridge = try makeBridge(registration)
        defer { bridge.invalidate() }
        registration.didRegister(token)

        for status in [UNAuthorizationStatus.denied, .provisional, .ephemeral] {
            system.status = status
            assertReply(try await call(bridge, .requestPermissionAndToken), permission: "denied")
        }
        XCTAssertEqual(system.authorizationOptions, [], "Do not request authorization for any determined status")
        system.status = .notDetermined
        system.grantAuthorization = false
        assertReply(try await call(bridge, .requestPermissionAndToken), permission: "denied")
        system.grantAuthorization = true
        assertReply(try await call(bridge, .requestPermissionAndToken), permission: "granted", token: tokenHex)
        system.status = .authorized
        assertReply(try await call(bridge, .requestPermissionAndToken), permission: "granted", token: tokenHex)
        XCTAssertEqual(system.authorizationOptions, [[.alert, .sound, .badge], [.alert, .sound, .badge]])
        XCTAssertEqual(system.registrations, 0, "Denied and cached-token replies both avoid registration")
    }

    func testSingleWaitingReplyTimeoutFailureAndInvalidation() async throws {
        let system = SystemPush()
        system.status = .authorized
        let registration = system.registration()
        let clock = PushClock()
        let bridge = try makeBridge(registration, sleep: clock.sleep)
        defer { bridge.invalidate(); system.releaseAll(); clock.releaseAll() }
        let first = Reply()
        bridge.handle(.requestPermissionAndToken, reply: first.record)
        try await waitForPreview { clock.durations.count == 1 }
        let second = Reply()
        bridge.handle(.requestPermissionAndToken, reply: second.record)
        assertReply(try first.value(), permission: "granted", unavailable: true)
        try await waitForPreview { clock.durations.count == 2 }
        XCTAssertEqual(clock.durations, [.seconds(15), .seconds(15)])
        clock.expire(0)
        try await waitForPreview { clock.finished[0] == true }
        XCTAssertEqual(second.count, 0, "A superseded deadline is cancelled, not transferred to the new call")
        clock.expire(1)
        try await waitForPreview { second.count == 1 }
        assertReply(try second.value(), permission: "granted", unavailable: true)

        let failed = Reply()
        bridge.handle(.requestPermissionAndToken, reply: failed.record)
        try await waitForPreview { clock.durations.count == 3 }
        registration.didFailToRegister()
        assertReply(try failed.value(), permission: "granted", unavailable: true)
        clock.expire(2)
        try await waitForPreview { clock.finished[2] == true }

        let cancelled = Reply()
        bridge.handle(.requestPermissionAndToken, reply: cancelled.record)
        try await waitForPreview { clock.durations.count == 4 }
        system.holdSettings = true
        let status = Reply()
        let anotherStatus = Reply()
        bridge.handle(.status, reply: status.record)
        bridge.handle(.status, reply: anotherStatus.record)
        try await waitForPreview { system.heldSettings.count == 2 }
        bridge.invalidate()
        assertReply(try cancelled.value(), permission: "granted", unavailable: true)
        assertReply(try status.value(), permission: "default")
        assertReply(try anotherStatus.value(), permission: "default")
        registration.didRegister(token)
        system.releaseAll()
        clock.expire(3)
        try await waitForPreview { clock.finished[3] == true }

        // Late permission must not open a token waiter or resurrect a reply after retirement.
        system.status = .notDetermined
        system.holdAuthorization = true
        let permission = Reply()
        bridge.handle(.requestPermissionAndToken, reply: permission.record)
        try await waitForPreview { system.heldAuthorization != nil }
        bridge.invalidate()
        assertReply(try permission.value(), permission: "default")
        system.releaseAll()
        system.status = .authorized
        assertReply(try await call(bridge, .status), permission: "granted", token: tokenHex)
        XCTAssertEqual(system.registrations, 4)
        XCTAssertEqual([first, second, failed, cancelled, status, anotherStatus, permission].map(\.count), Array(repeating: 1, count: 7))

        // Two views may share the process-owned APNs registration. The old view's
        // invalidation cannot cancel the new view's registration wait.
        let sharedSystem = SystemPush()
        sharedSystem.status = .authorized
        let sharedRegistration = sharedSystem.registration()
        let oldBridge = try makeBridge(sharedRegistration)
        let newBridge = try makeBridge(sharedRegistration)
        defer { oldBridge.invalidate(); newBridge.invalidate() }
        let oldReply = Reply()
        let newReply = Reply()
        oldBridge.handle(.requestPermissionAndToken, reply: oldReply.record)
        try await waitForPreview { sharedSystem.registrations == 1 }
        newBridge.handle(.requestPermissionAndToken, reply: newReply.record)
        try await waitForPreview { sharedSystem.registrations == 2 }
        assertReply(try oldReply.value(), permission: "granted", unavailable: true)
        oldBridge.invalidate()
        sharedRegistration.didRegister(token)
        assertReply(try newReply.value(), permission: "granted", token: tokenHex)
        XCTAssertEqual([oldReply.count, newReply.count], [1, 1])
    }

    func testProfileEnvironmentUsesEntitlementThenBuildFallback() throws {
        func profile(_ entitlements: [String: Any]) throws -> Data {
            // A CMS envelope is not an UTF-8 file. The payload alone is XML.
            let payload = try PropertyListSerialization.data(fromPropertyList: ["Entitlements": entitlements], format: .xml, options: 0)
            return Data([0x30, 0x82, 0xFF, 0xC0, 0x80, 0x00]) + payload + Data([0xA0, 0xFE, 0x00, 0xFF])
        }
        XCTAssertEqual(GatewayPushEnvironment.resolve(profile: try profile(["aps-environment": "development"]), debug: false), .sandbox)
        XCTAssertEqual(GatewayPushEnvironment.resolve(profile: try profile(["aps-environment": "production"]), debug: true), .production)
        for invalid in [nil, Data([0xFF, 0x00]), Data("<?xml><plist>bad</plist>".utf8),
                        try profile([:]), try profile(["aps-environment": "unexpected"]), try profile(["aps-environment": 1])] {
            XCTAssertEqual(GatewayPushEnvironment.resolve(profile: invalid, debug: true), .sandbox)
            XCTAssertEqual(GatewayPushEnvironment.resolve(profile: invalid, debug: false), .production)
        }
    }

    func testWarmActivationRetriesSilentRegistrationOnlyWithoutCachedToken() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        let system = SystemPush()
        system.status = .denied
        let registration = system.registration()
        let controller = try enrolled(fixture, registration)
        defer { controller.retireOwner() }
        let web = try XCTUnwrap(controller.webView)
        try await ready(web)
        try await waitForPreview { system.settingsReads == 1 }
        XCTAssertEqual(system.registrations, 0)
        let originalURL = try XCTUnwrap(web.url)
        _ = try await web.evaluateJavaScript("window.activationMarker = 'same document'")

        controller.coverForInactivity()
        system.status = .authorized
        controller.uncoverAfterActivation()
        try await waitForPreview { system.registrations == 1 }
        assertReply(try await jsReply(web, "{action:'status'}"), permission: "granted")

        registration.didRegister(token)
        for _ in 0..<2 {
            controller.coverForInactivity()
            controller.uncoverAfterActivation()
            assertReply(try await jsReply(web, "{action:'status'}"), permission: "granted", token: tokenHex)
        }
        XCTAssertEqual(system.registrations, 1, "Warm activation does not re-register a cached token")
        XCTAssertEqual(system.authorizationOptions, [], "Warm activation never prompts for consent")
        XCTAssertIdentical(controller.webView, web)
        XCTAssertEqual(web.url, originalURL)
        let marker = try await web.evaluateJavaScript("window.activationMarker") as? String
        XCTAssertEqual(marker, "same document", "Retry must keep the current document, not reload its URL")
    }

    func testBridgeRejectsSubframesForeignOriginsAndMalformedMessages() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        let system = SystemPush()
        system.status = .authorized
        let registration = system.registration()
        registration.didRegister(token)
        let controller = try enrolled(fixture, registration)
        defer { controller.retireOwner() }
        let web = try XCTUnwrap(controller.webView)
        try await ready(web)
        XCTAssertEqual(system.registrations, 0, "showEnrollment does not re-register a cached token")
        assertReply(try await jsReply(web, "{action:'status'}"), permission: "granted", token: tokenHex)
        assertReply(try await jsReply(web, "{action:'requestPermissionAndToken'}"), permission: "granted", token: tokenHex)
        for body in ["null", "[]", "'status'", "{}", "{action:1}", "{action:'unknown'}", "{action:'status', extra:null}"] {
            let result = try await js(web, """
                const handler = window.webkit.messageHandlers.dshMobilePush;
                return await handler.postMessage(\(body)).then(() => 'accepted', () => 'rejected');
                """) as? String
            XCTAssertEqual(result, "rejected", body)
        }

        for role: LoopbackHTTPSFixture.Server in [.enrolled, .foreign] {
            let src = fixture.url(role, "/__preview/push-frame")
            let result = try await js(web, """
                return await new Promise(resolve => {
                    const frame = document.createElement('iframe');
                    const receive = event => {
                        if (event.source !== frame.contentWindow) return;
                        window.removeEventListener('message', receive);
                        frame.remove();
                        resolve([event.origin, event.data]);
                    };
                    window.addEventListener('message', receive);
                    frame.src = src;
                    document.body.appendChild(frame);
                });
                """, arguments: ["src": src.absoluteString]) as? [String]
            XCTAssertEqual(result, [String(fixture.url(role).absoluteString.dropLast()), "rejected"], role.rawValue)
        }
        // The navigation policy refuses foreign top-level loads. Probe the same admission
        // predicate with a synthetic default-port boundary and equivalent IPv6 spellings.
        let origin = try XCTUnwrap(GatewayOrigin(rootInput: "https://[2001:db8::1]"))
        XCTAssertTrue(GatewayPushBridge.admits(origin, scheme: "https", host: "2001:0db8:0:0:0:0:0:1", port: 0))
        XCTAssertTrue(GatewayPushBridge.admits(origin, scheme: "HTTPS", host: "[2001:DB8::1]", port: 443))
        XCTAssertFalse(GatewayPushBridge.admits(origin, scheme: "https", host: "2001:db8::1", port: 444))
        XCTAssertFalse(GatewayPushBridge.admits(origin, scheme: "http", host: "2001:db8::1", port: 443))
        XCTAssertFalse(GatewayPushBridge.admits(origin, scheme: "https", host: "2001:db8::2", port: 443))

        // Exercise the gate independently of GatewayWebNavigation, which prevents a
        // foreign top-level load in production. Same host, different TLS fixture port.
        let enrolledOrigin = try XCTUnwrap(GatewayOrigin(rootInput: fixture.url(.enrolled).absoluteString))
        let bridge = GatewayPushBridge(origin: enrolledOrigin, registration: registration)
        let isolated = WKWebView()
        bridge.attach(to: isolated)
        defer { bridge.detach() }
        let foreignMain = fixture.url(.foreign, "/__preview/foreign")
        isolated.load(URLRequest(url: foreignMain))
        try await waitForPreview { isolated.url == foreignMain && isolated.title == "Foreign Document" && !isolated.isLoading }
        try await assertUntrustedMainPage(isolated)

        // WebKit exposes the handler in a different view sharing the content controller.
        // Even an otherwise allowed main-frame origin must be rejected from that view.
        let unrelated = WKWebView(frame: .zero, configuration: isolated.configuration)
        unrelated.load(URLRequest(url: fixture.url(.enrolled)))
        try await ready(unrelated)
        try await assertUntrustedMainPage(unrelated)
        XCTAssertEqual(system.authorizationOptions, [])
        XCTAssertEqual(system.registrations, 0, "Rejected frames and malformed calls cannot have push side effects")
    }

    func testProvisionalAndCommittedNavigationInvalidateOldReply() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        let system = SystemPush()
        let registration = system.registration()
        let controller = try enrolled(fixture, registration)
        defer { controller.retireOwner(); system.releaseAll() }
        let web = try XCTUnwrap(controller.webView)
        try await ready(web)
        controller.onDocumentInvalidated = {} // A replaceable observer must not own bridge retirement.
        system.status = .authorized
        try await startCall(web, "waiting", "requestPermissionAndToken")
        try await waitForPreview { system.registrations == 1 }
        system.holdSettings = true
        try await startCall(web, "checking", "status")
        try await waitForPreview { system.heldSettings.count == 1 }

        // Keep the old document live while navigation has been accepted but not committed.
        let held = fixture.url(.enrolled, "/__preview/push-held?id=\(UUID().uuidString)")
        web.load(URLRequest(url: held))
        assertReply(try await jsReply(web, "window.waiting", promise: true), permission: "granted", unavailable: true)
        assertReply(try await jsReply(web, "window.checking", promise: true), permission: "default")
        XCTAssertEqual(web.title, "Enrolled")
        system.releaseAll()

        // Acceptance precedes the outgoing GET. On legacy WebKit the old page can
        // settle both replies before the server has received the replacement request.
        try await awaitHeldResponse(held)

        // Calls arriving from the still-live page during provisional navigation need a
        // second fence at commit. Hold a request *inside* native permission work.
        system.status = .notDetermined
        system.holdAuthorization = true
        try await startCall(web, "late", "requestPermissionAndToken")
        try await waitForPreview { system.heldAuthorization != nil }
        system.holdSettings = true
        try await startCall(web, "lateStatus", "status")
        try await waitForPreview { system.heldSettings.count == 1 }
        var release = URLRequest(url: held, timeoutInterval: 5)
        release.httpMethod = "POST"
        let (_, response) = try await URLSession.shared.data(for: release)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 204)
        try await waitForPreview { web.title == "Preview Push Replacement" && !web.isLoading }
        system.status = .authorized
        system.releaseAll()
        assertReply(try await jsReply(web, "{action:'status'}"), permission: "granted")
        XCTAssertEqual(system.registrations, 1, "The old document's late authorization cannot rearm registration after commit")
        registration.didRegister(token)
        assertReply(try await jsReply(web, "{action:'status'}"), permission: "granted", token: tokenHex)
        let missing = try await web.evaluateJavaScript("typeof window.late + ',' + typeof window.lateStatus") as? String
        XCTAssertEqual(missing, "undefined,undefined")

        // Drive the actual navigation delegate's termination event without killing a
        // simulator process, so the live document can inspect its cancellation reply.
        system.holdSettings = true
        try await startCall(web, "terminated", "status")
        try await waitForPreview { system.heldSettings.count == 1 }
        let navigation = try XCTUnwrap(web.navigationDelegate)
        navigation.webViewWebContentProcessDidTerminate?(web)
        assertReply(try await jsReply(web, "window.terminated", promise: true), permission: "default")
    }

    func testRetirementRemovesHandlerAndReleasesView() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        let system = SystemPush()
        let registration = system.registration()
        let controller = try enrolled(fixture, registration)
        defer { controller.retireOwner(); system.releaseAll() }
        weak let retired = controller.webView
        do {
            let web = try XCTUnwrap(controller.webView)
            try await ready(web)
            system.holdAuthorization = true
            try await startCall(web, "waiting", "requestPermissionAndToken")
            try await waitForPreview { system.heldAuthorization != nil }
            system.holdSettings = true
            try await startCall(web, "checking", "status")
            try await waitForPreview { system.heldSettings.count == 1 }
            controller.retireOwner()
            try await waitForPreview { web.url?.absoluteString == "about:blank" && !web.isLoading }
            let type = try await web.evaluateJavaScript("typeof window.webkit?.messageHandlers?.dshMobilePush") as? String
            XCTAssertEqual(type, "undefined", "Retirement removes the reply-bearing page handler, not just its delegate")
        }
        XCTAssertNil(controller.webView)
        try await waitForPreview { retired == nil }
        // Release both held native calls only after the old view is gone. A bridge
        // retaining the reply closure would keep the view alive until this point.
        system.status = .authorized
        system.releaseAll()
        let replacement = try enrolled(fixture, registration)
        defer { replacement.retireOwner() }
        let web = try XCTUnwrap(replacement.webView)
        try await ready(web)
        XCTAssertEqual(system.registrations, 1, "Only the replacement's authorized startup may register")
        registration.didRegister(token)
        assertReply(try await jsReply(web, "{action:'status'}"), permission: "granted", token: tokenHex)
    }

    private func makeBridge(_ registration: GatewayPushRegistration, sleep: GatewayPushBridge.Sleep? = nil) throws -> GatewayPushBridge {
        GatewayPushBridge(origin: try XCTUnwrap(GatewayOrigin(rootInput: "https://gateway.test")), registration: registration, sleep: sleep)
    }

    private func call(_ bridge: GatewayPushBridge, _ action: GatewayPushBridge.Action) async throws -> [String: Any] {
        let result = Reply()
        bridge.handle(action, reply: result.record)
        try await waitForPreview { result.count > 0 }
        return try result.value()
    }

    private func assertReply(_ reply: [String: Any], permission: String, token: String? = nil, unavailable: Bool = false,
                             file: StaticString = #filePath, line: UInt = #line) {
        let keys: Set<String> = ["supported", "permission", "token", "bundleId", "environment"]
        XCTAssertEqual(Set(reply.keys), unavailable ? keys.union(["error"]) : keys, file: file, line: line)
        XCTAssertEqual(reply["supported"] as? Bool, true, file: file, line: line)
        XCTAssertEqual(reply["permission"] as? String, permission, file: file, line: line)
        if let token { XCTAssertEqual(reply["token"] as? String, token, file: file, line: line) }
        else { XCTAssertTrue(reply["token"] is NSNull, file: file, line: line) }
        XCTAssertEqual(reply["error"] as? String, unavailable ? "token_unavailable" : nil, file: file, line: line)
        XCTAssertEqual(reply["bundleId"] as? String, Bundle.main.bundleIdentifier, file: file, line: line)
        #if DEBUG
        XCTAssertEqual(reply["environment"] as? String, "sandbox", file: file, line: line)
        #else
        XCTAssertEqual(reply["environment"] as? String, "production", file: file, line: line)
        #endif
    }

    private func enrolled(_ fixture: LoopbackHTTPSFixture, _ registration: GatewayPushRegistration) throws -> GatewayViewController {
        let state = try PreviewStateFixture(self)
        let store = GatewayEnrollmentStore(fileURL: state.file)
        let origin = try XCTUnwrap(GatewayOrigin(rootInput: fixture.url(.enrolled).absoluteString))
        let enrollment = try store.enroll(origin)
        state.cleanUp(enrollment.storeID, in: self)
        let controller = GatewayViewController(store: store, notificationRouter: GatewayNotificationRouter(), pushRegistration: registration)
        controller.loadViewIfNeeded()
        return controller
    }

    private func ready(_ web: WKWebView) async throws {
        try await waitForPreview { web.title == "Enrolled" && !web.isLoading }
        let type = try await web.evaluateJavaScript("typeof window.webkit?.messageHandlers?.dshMobilePush?.postMessage") as? String
        _ = try XCTUnwrap(type == "function" ? type : nil, "The enrolled main page has no reply-bearing push handler (observed \(type ?? "nil"))")
    }

    private func startCall(_ web: WKWebView, _ key: String, _ action: String) async throws {
        _ = try await web.evaluateJavaScript("window.\(key) = window.webkit.messageHandlers.dshMobilePush.postMessage({action:'\(action)'}); null")
    }

    private func assertUntrustedMainPage(_ web: WKWebView) async throws {
        let result = try await js(web, """
            const handler = window.webkit.messageHandlers.dshMobilePush;
            return await handler.postMessage({action:'status'}).then(() => 'accepted', () => 'rejected');
            """) as? String
        XCTAssertEqual(result, "rejected")
    }

    private func awaitHeldResponse(_ url: URL) async throws {
        var probe = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 2)
        probe.httpMethod = "HEAD"
        let deadline = ContinuousClock.now + .seconds(5)
        repeat {
            let (_, response) = try await URLSession.shared.data(for: probe)
            let status = (response as? HTTPURLResponse)?.statusCode
            if status == 204 { return }
            _ = try XCTUnwrap(status == 404 ? status : nil, "Unexpected held-response readiness status: \(String(describing: status))")
            try await Task.sleep(for: .milliseconds(20))
        } while ContinuousClock.now < deadline
        XCTFail("The server never held the replacement request")
        throw URLError(.timedOut)
    }

    private func jsReply(_ web: WKWebView, _ expression: String, promise: Bool = false) async throws -> [String: Any] {
        let request = promise ? expression : "window.webkit.messageHandlers.dshMobilePush.postMessage(\(expression))"
        let value = try await js(web, "return await \(request);")
        return try XCTUnwrap(value as? [String: Any])
    }

    private func js(_ web: WKWebView, _ script: String, arguments: [String: Any] = [:]) async throws -> Any? {
        try await web.callAsyncJavaScript("""
            return await Promise.race([(async () => { \(script) })(),
                new Promise((_, reject) => setTimeout(() => reject(new Error('push fixture reply deadline')), 3000))]);
            """, arguments: arguments, in: nil, contentWorld: .page)
    }
}

@MainActor
private final class Reply {
    private(set) var count = 0
    private var result: Any?
    private var error: String?

    func record(_ result: Any?, _ error: String?) {
        count += 1
        if count != 1 { XCTFail("Reply completed more than once") }
        self.result = result
        self.error = error
    }

    func value() throws -> [String: Any] {
        XCTAssertNil(error, "Valid messages never use WebKit's error slot")
        return try XCTUnwrap(result as? [String: Any], "Expected a reply dictionary")
    }
}

@MainActor
private final class SystemPush {
    var status: UNAuthorizationStatus = .notDetermined
    var grantAuthorization = true
    var holdSettings = false
    var holdAuthorization = false
    private(set) var settingsReads = 0
    private(set) var registrations = 0
    private(set) var authorizationOptions: [UNAuthorizationOptions] = []
    private(set) var heldSettings: [CheckedContinuation<UNAuthorizationStatus, Never>] = []
    private(set) var heldAuthorization: CheckedContinuation<Bool, Never>?

    func registration() -> GatewayPushRegistration {
        GatewayPushRegistration(authorizationStatus: { [self] in
            settingsReads += 1
            if holdSettings { return await withCheckedContinuation { heldSettings.append($0) } }
            return status
        }, requestAuthorization: { [self] options in
            authorizationOptions.append(options)
            if holdAuthorization { return await withCheckedContinuation { heldAuthorization = $0 } }
            return grantAuthorization
        }, register: { [self] in registrations += 1 })
    }

    func releaseAll() {
        holdSettings = false
        holdAuthorization = false
        let settings = heldSettings
        heldSettings.removeAll()
        for continuation in settings { continuation.resume(returning: status) }
        heldAuthorization?.resume(returning: grantAuthorization)
        heldAuthorization = nil
    }
}

@MainActor
private final class PushClock {
    private(set) var durations: [Duration] = []
    private var pending: [Int: CheckedContinuation<Void, Never>] = [:]
    private(set) var finished: [Int: Bool] = [:]

    func sleep(_ duration: Duration) async throws {
        let id = durations.count
        durations.append(duration)
        await withCheckedContinuation { pending[id] = $0 }
        finished[id] = Task.isCancelled
        try Task.checkCancellation()
    }

    func expire(_ id: Int) { pending.removeValue(forKey: id)?.resume() }
    func releaseAll() { for id in Array(pending.keys) { expire(id) } }
}
