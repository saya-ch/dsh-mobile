import WebKit
import XCTest
@testable import DSHMobilePreview

final class GatewayWebNavigationTests: XCTestCase {
    @MainActor
    func testOnlyEnrolledMainNavigationDispatches() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        try await canary(fixture)
        let web = try Browser(fixture, filter: .product)
        try await visit(fixture.url(.enrolled, "/__preview/redirect-local"), expecting: "/__preview/local", in: web)
        assertTrace(web, stage: .action, path: "/__preview/redirect-local", main: true, allowed: true)
        assertTrace(web, stage: .action, path: "/__preview/local", main: true, allowed: true)
        assertTrace(web, stage: .response, path: "/__preview/local", main: true, allowed: true)
        // iOS 27+ identifies the redirect's action with the provisional navigation, so it is one
        // accepted document. Legacy WebKit gives that action no identity: the product cannot prove
        // it continues the provisional load, so it conservatively reports a second accepted main
        // document before the commit (fencing again is idempotent).
        print("Redirect continuation on iOS \(ProcessInfo.processInfo.operatingSystemVersionString): \(web.events)")
        if #available(iOS 27.0, *) {
            XCTAssertEqual(web.events, [.acceptedMainDocumentNavigation, .committedMainDocument])
        } else {
            XCTAssertEqual(web.events, [.acceptedMainDocumentNavigation, .acceptedMainDocumentNavigation, .committedMainDocument])
        }
        let before = try await fixture.requests(.foreign, "/__preview/foreign").count
        let cancel = web.observe("No dispatch to the other port") {
            $0.stage == .action && $0.path == "/__preview/foreign" && $0.main == true && !$0.allowed
        }
        web.load(fixture.url(.enrolled, "/__preview/redirect-foreign"))
        await fulfillment(of: [cancel], timeout: 8)
        // B9: the counter is read at the policy callback; a foreign dispatch
        // could arrive after it. Read again after a bounded settle (and at the
        // later unrelated-request barrier below) before asserting zero.
        let immediate = try await fixture.requests(.foreign, "/__preview/foreign").count
        XCTAssertEqual(immediate - before, 0, "No immediate foreign dispatch")
        await settle(.seconds(2)) { false }
        let after = try await fixture.requests(.foreign, "/__preview/foreign").count
        XCTAssertTrue(web.trace.contains { $0.stage == .action && $0.path == "/__preview/redirect-foreign" && $0.main == true && $0.allowed })
        XCTAssertTrue(web.trace.contains { $0.stage == .action && $0.path == "/__preview/foreign" && $0.main == true && !$0.allowed },
                      "The redirect must expose a cancellable main-frame action")
        XCTAssertEqual(after - before, 0, "The foreign main document must not reach the other port")
        XCTAssertFalse(web.trace.contains { $0.stage == .commit && $0.path == "/__preview/foreign" })
        XCTAssertEqual(web.events.last, .failed(.refused(.outsideOrigin), retry: nil))

        let frameBefore = try await fixture.requests(.foreign, "/__preview/frame").count
        let frameDocument = fixture.url(.enrolled, "/__preview/frames")
        try await visit(frameDocument, expecting: frameDocument.path(), in: web)
        let frames = try await fixture.requests(.foreign, "/__preview/frame")
        XCTAssertEqual(frames.count - frameBefore, 1)
        XCTAssertEqual(frames.dropFirst(frameBefore).first?.destination, "iframe")
        assertTrace(web, stage: .action, path: "/__preview/frame", main: false, allowed: true)
        assertTrace(web, stage: .response, path: "/__preview/frame", main: false, allowed: true)

        let topBefore = try await fixture.requests(.foreign, "/__preview/top-target").count
        let top = web.observe("Subframe's top navigation is still a main-frame action") {
            $0.stage == .action && $0.path == "/__preview/top-target" && $0.main == true && !$0.allowed
        }
        let eventStart = web.events.count
        _ = try await web.view.evaluateJavaScript("frames['driver'].document.getElementById('go').click(); null")
        await fulfillment(of: [top], timeout: 8)
        let tops = try await fixture.requests(.foreign, "/__preview/top-target").count
        XCTAssertEqual(tops - topBefore, 0)
        XCTAssertEqual(Array(web.events.dropFirst(eventStart)), [.failed(.refused(.outsideOrigin), retry: nil)])
        XCTAssertFalse(web.trace.contains { $0.stage == .commit && $0.path == "/__preview/top-target" })

        for url in [fixture.url(.cleartext, "/__preview/canary"), try XCTUnwrap(URL(string: "dsh-fixture-only:/no-handoff"))] {
            let scheme = web.observe("Non-HTTPS action cancelled without handoff") {
                $0.stage == .action && $0.path == url.path() && $0.main == true && !$0.allowed
            }
            web.load(url)
            await fulfillment(of: [scheme], timeout: 8)
            XCTAssertEqual(web.events.last, .failed(.refused(.outsideOrigin), retry: nil))
        }
        await settle(.milliseconds(200)) { false }
        let topsAfterSettle = try await fixture.requests(.foreign, "/__preview/top-target").count
        XCTAssertEqual(topsAfterSettle - topBefore, 0, "No late foreign top-navigation dispatch")
        XCTAssertEqual(web.view.url, frameDocument)
        XCTAssertTrue(web.openedExternalURLs.isEmpty, "A subframe link to a foreign top navigation must never hand off")
    }

    /// `GatewayWebNavigation` delegates `.linkActivated` external http(s) URLs from the enrolled
    /// main frame to its `openExternalURL` handler without fetching them or emitting a refusal;
    /// `GatewayViewController` enforces the native shell confirmation alert gate before calling
    /// `UIApplication.shared.open` (which hands off to iOS's default browser or linked app).
    @MainActor
    func testUserTappedExternalLinksOpenExternallyWhileProgrammaticAndNonWebSchemesRefuse() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        try await canary(fixture)
        let web = try Browser(fixture, filter: .product)
        try await visit(fixture.url(.enrolled, "/__preview/local"), expecting: "/__preview/local", in: web)

        func clickAnchor(_ urlString: String) async throws {
            let quoted = String(decoding: try JSONEncoder().encode(urlString), as: UTF8.self)
            _ = try await web.view.evaluateJavaScript("""
                (() => {
                    const a = document.createElement('a');
                    a.href = \(quoted);
                    document.body.appendChild(a);
                    a.click();
                })();
                null
                """)
        }

        let foreignURL = fixture.url(.foreign, "/__preview/foreign?case=nav-https")
        let foreignBefore = try await fixture.requests(.foreign, "/__preview/foreign").count
        let eventsBeforeHTTPS = web.events.count
        let externalHTTPSAction = web.observe("User-tapped external HTTPS link cancels in WKWebView") {
            $0.stage == .action && $0.url == foreignURL && $0.main == true && !$0.allowed && $0.type == .linkActivated
        }
        try await clickAnchor(foreignURL.absoluteString)
        await fulfillment(of: [externalHTTPSAction], timeout: 8)
        await settle(.seconds(1)) { false }
        XCTAssertEqual(web.openedExternalURLs, [foreignURL])
        XCTAssertEqual(web.events.count, eventsBeforeHTTPS, "External HTTPS handoff must not emit a refusal event")
        let foreignAfterHTTPS = try await fixture.requests(.foreign, "/__preview/foreign").count
        XCTAssertEqual(foreignAfterHTTPS, foreignBefore, "External HTTPS link must not be fetched in WKWebView")
        XCTAssertEqual(web.view.url?.path(), "/__preview/local")

        let cleartextURL = fixture.url(.cleartext, "/__preview/canary?case=nav-http")
        let cleartextBefore = try await fixture.requests(.cleartext, "/__preview/canary").count
        let eventsBeforeHTTP = web.events.count
        let externalHTTPAction = web.observe("User-tapped external HTTP link cancels in WKWebView") {
            $0.stage == .action && $0.url == cleartextURL && $0.main == true && !$0.allowed && $0.type == .linkActivated
        }
        try await clickAnchor(cleartextURL.absoluteString)
        await fulfillment(of: [externalHTTPAction], timeout: 8)
        await settle(.seconds(1)) { false }
        XCTAssertEqual(web.openedExternalURLs, [foreignURL, cleartextURL])
        XCTAssertEqual(web.events.count, eventsBeforeHTTP, "External HTTP handoff must not emit a refusal event")
        let cleartextAfter = try await fixture.requests(.cleartext, "/__preview/canary").count
        XCTAssertEqual(cleartextAfter, cleartextBefore, "External HTTP link must not be fetched in WKWebView")

        for raw in ["mailto:user@example.test", "dsh-fixture-only:/no-handoff"] {
            let nonWebURL = try XCTUnwrap(URL(string: raw))
            let beforeCount = web.events.count
            let nonWebAction = web.observe("Non-http(s) link refused without handoff: \(raw)") {
                $0.stage == .action && $0.url == nonWebURL && $0.main == true && !$0.allowed && $0.type == .linkActivated
            }
            try await clickAnchor(raw)
            await fulfillment(of: [nonWebAction], timeout: 8)
            XCTAssertEqual(web.openedExternalURLs, [foreignURL, cleartextURL],
                           "Non-http(s) scheme \(raw) must never call openExternalURL")
            XCTAssertEqual(Array(web.events.dropFirst(beforeCount)), [.failed(.refused(.outsideOrigin), retry: nil)])
        }

        let eventsBeforeScript = web.events.count
        let scriptAction = web.observe("Programmatic location.href refuses without handoff") {
            $0.stage == .action && $0.url == foreignURL && $0.main == true && !$0.allowed && $0.type == .other
        }
        let quotedForeign = String(decoding: try JSONEncoder().encode(foreignURL.absoluteString), as: UTF8.self)
        _ = try await web.view.evaluateJavaScript("location.href = \(quotedForeign); null")
        await fulfillment(of: [scriptAction], timeout: 8)
        XCTAssertEqual(web.openedExternalURLs, [foreignURL, cleartextURL], "Programmatic navigation must never call openExternalURL")
        XCTAssertEqual(Array(web.events.dropFirst(eventsBeforeScript)), [.failed(.refused(.outsideOrigin), retry: nil)])

        let eventsBeforeRedirect = web.events.count
        let redirectAction = web.observe("Foreign redirect refuses without handoff") {
            $0.stage == .action && $0.path == "/__preview/foreign" && $0.main == true && !$0.allowed
        }
        web.load(fixture.url(.enrolled, "/__preview/redirect-foreign"))
        await fulfillment(of: [redirectAction], timeout: 8)
        await settle(.seconds(1)) { false } // Leave room for a late callback about the refused load.
        XCTAssertEqual(web.openedExternalURLs, [foreignURL, cleartextURL], "Foreign redirect must never call openExternalURL")
        XCTAssertEqual(Array(web.events.dropFirst(eventsBeforeRedirect)),
                       [.acceptedMainDocumentNavigation, .failed(.refused(.outsideOrigin), retry: nil)])

        // Even a link-activated same-origin URL that 302-redirects to a foreign origin must refuse without external handoff.
        let eventsBeforeLinkRedirect = web.events.count
        let linkRedirectAction = web.observe("Tapped link redirecting to foreign origin refuses without handoff") {
            $0.stage == .action && $0.path == "/__preview/foreign" && $0.main == true && !$0.allowed
        }
        try await clickAnchor(fixture.url(.enrolled, "/__preview/redirect-foreign").absoluteString)
        await fulfillment(of: [linkRedirectAction], timeout: 8)
        await settle(.seconds(1)) { false }
        XCTAssertEqual(web.openedExternalURLs, [foreignURL, cleartextURL],
                       "A server redirect after a tapped link must never call openExternalURL")
        XCTAssertEqual(Array(web.events.dropFirst(eventsBeforeLinkRedirect)),
                       [.acceptedMainDocumentNavigation, .failed(.refused(.outsideOrigin), retry: nil)])
        let foreignAfterRedirect = try await fixture.requests(.foreign, "/__preview/foreign").count
        XCTAssertEqual(foreignAfterRedirect, foreignBefore)
    }

    @MainActor
    func testForeignRedirectResponseOnlyNegativeControl() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        try await canary(fixture)
        let web = try Browser(fixture, filter: .responseOnly)
        let before = try await fixture.requests(.foreign, "/__preview/foreign").count
        let reject = web.observe("Reject foreign response") {
            $0.stage == .response && $0.path == "/__preview/foreign" && $0.main == true && !$0.allowed
        }
        web.load(fixture.url(.enrolled, "/__preview/redirect-foreign"))
        await fulfillment(of: [reject], timeout: hostedConditionTimeoutSeconds)
        let requests = try await fixture.requests(.foreign, "/__preview/foreign")
        XCTAssertEqual(requests.count - before, 1, "The negative control must dispatch the foreign document")
        XCTAssertEqual(requests.dropFirst(before).first?.method, "GET")
        XCTAssertEqual(requests.dropFirst(before).first?.destination, "document")
        XCTAssertFalse(web.trace.contains { $0.stage == .commit && $0.path == "/__preview/foreign" })
    }

    @MainActor
    func testTLSUsesPlatformTrust() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        try await canary(fixture)
        for (role, expectedCodes) in [
            (LoopbackHTTPSFixture.Server.untrusted, Set([-1202, -1203])),
            (.mismatch, Set([-1202])),
            (.expired, Set([-1201, -1202])),
        ] {
            let web = try Browser(fixture, filter: .product, enrolled: role)
            let failed = web.observe("Platform certificate error: \(role.rawValue)") { $0.stage == .failure }
            let before = try await fixture.requests(role, "/__preview/canary").count
            web.load(fixture.url(role, "/__preview/canary"))
            await fulfillment(of: [failed], timeout: hostedConditionTimeoutSeconds)
            let error = try XCTUnwrap(web.failure)
            print("TLS \(role.rawValue): \(error.domain) \(error.code)")
            XCTAssertEqual(error.domain, NSURLErrorDomain)
            XCTAssertTrue(expectedCodes.contains(error.code), "Expected a server certificate error for \(role.rawValue), got \(error.code)")
            XCTAssertEqual(web.events.last, .failed(.tls(code: error.code), retry: .root))
            XCTAssertFalse(web.trace.contains { $0.stage == .commit }, "A faulty certificate must not commit a document")
            let after = try await fixture.requests(role, "/__preview/canary").count
            XCTAssertEqual(after, before, "A faulty certificate must not reach the fixture HTTP handler")
        }
    }

    @MainActor
    func testNetworkFailureAfterValidTLSHasSafeRootRetry() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        try await canary(fixture)
        let web = try Browser(fixture, filter: .product)
        let path = "/__preview/disconnect"
        let before = try await fixture.requests(.enrolled, path).count
        let disconnected = web.observe("Loopback fixture closes the transport without an HTTP response") { $0.stage == .failure }
        let start = ContinuousClock.now
        web.load(fixture.url(.enrolled, path))
        await fulfillment(of: [disconnected], timeout: hostedConditionTimeoutSeconds)
        // Snapshot before querying the fixture: a late callback during that query
        // cannot satisfy the wait. WebKit can send more than one transport attempt.
        let failure = web.failure
        let elapsed = start.duration(to: .now)
        let stages = web.trace.map(\.stage)
        let receipts = try await fixture.requests(.enrolled, path).dropFirst(before)
        let documents = receipts.filter { $0.method == "GET" && $0.destination == "document" }.count
        print("Disconnect: documentGETs=\(documents), stages=\(stages), elapsed=\(elapsed)")
        XCTAssertGreaterThan(documents, 0, "The fixture must have received this document request")
        let error = try XCTUnwrap(failure)
        XCTAssertEqual(error.domain, NSURLErrorDomain)
        XCTAssertEqual(error.code, NSURLErrorNetworkConnectionLost)
        XCTAssertEqual(web.events, [.acceptedMainDocumentNavigation, .failed(.network(code: error.code), retry: .root)])
    }

    @MainActor
    func testRefusalsDoNotReplaceAcceptedDocument() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        try await canary(fixture)
        let web = try Browser(fixture, filter: .product)
        try await visit(fixture.url(), expecting: "/", in: web)
        XCTAssertFalse(web.trace.contains { $0.stage == .action && $0.main == false },
                       "The default enrolled root must not start subframe loads")

        let popup = web.observe("New window has no owning web view and is not handed off") {
            ($0.stage == .newWindow || $0.stage == .action) && $0.path == "/__preview/window-target" && $0.main == nil && !$0.allowed
        }
        web.view.uiDelegate = web
        _ = try await web.view.evaluateJavaScript("window.open('/__preview/window-target'); null")
        await fulfillment(of: [popup], timeout: 8)
        let windows = try await fixture.requests(.enrolled, "/__preview/window-target")
        XCTAssertTrue(windows.isEmpty)

        let action = web.observe("Download attribute action refused before dispatch") {
            $0.stage == .action && $0.path == "/__preview/download-target" && $0.main == true && !$0.allowed
        }
        _ = try await web.view.evaluateJavaScript("document.getElementById('download').click(); null")
        await fulfillment(of: [action], timeout: 8)
        XCTAssertEqual(web.events.last, .failed(.refused(.download), retry: nil))
        let downloads = try await fixture.requests(.enrolled, "/__preview/download-target")
        XCTAssertTrue(downloads.isEmpty)

        for path in ["/__preview/attachment", "/__preview/binary"] {
            let response = web.observe("Download-like response refused") {
                $0.stage == .response && $0.path == path && $0.main == true && !$0.allowed
            }
            web.load(fixture.url(.enrolled, path))
            await fulfillment(of: [response], timeout: 8)
            XCTAssertEqual(web.events.last, .failed(.refused(.download), retry: nil))
        }
        let notice = try XCTUnwrap(GatewayNavigationRefusal.download.notice)
        XCTAssertTrue(notice.contains("Safari"))
        XCTAssertTrue(notice.contains("Home Screen"))
        let title = try await web.view.evaluateJavaScript("document.title") as? String
        XCTAssertEqual(title, "Enrolled")
        XCTAssertEqual(web.events.filter { $0 == .committedMainDocument }.count, 1)
    }

    @MainActor
    func testPublishedFixturePairingAndCookieContract() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        // A rejected control must neither open the unavailable root nor reset it to its default.
        addTeardownBlock { @MainActor in try await LoopbackHTTPSFixture.load().setRootStatus(503) }
        let root = URLRequest(url: fixture.url(.unavailable), cachePolicy: .reloadIgnoringLocalCacheData,
                              timeoutInterval: hostedConditionTimeoutSeconds)
        for status in [503, 200] {
            try await fixture.setRootStatus(status)
            let (_, beforeRejection) = try await URLSession.shared.data(for: root)
            XCTAssertEqual((beforeRejection as? HTTPURLResponse)?.statusCode, status)
            do {
                try await fixture.setRootStatus(418)
                XCTFail("Unexpected control status must throw")
            } catch let error as LoopbackHTTPSFixture.UnexpectedControlStatus {
                XCTAssertEqual(error.expected, 204)
                XCTAssertEqual(error.actual, 404)
            }
            let (_, afterRejection) = try await URLSession.shared.data(for: root)
            XCTAssertEqual((afterRejection as? HTTPURLResponse)?.statusCode, status,
                           "Rejected control must leave the unavailable root unchanged")
        }
        try await canary(fixture)
        try await fixture.setPairingOpen(false)
        let web = try Browser(fixture, filter: .product)
        try await visit(fixture.url(), expecting: "/", in: web)
        let closed = web.observe("Pairing window can be closed") {
            $0.stage == .response && $0.path == "/mobile-access/pair" && !$0.allowed
        }
        let pair = fixture.url(.enrolled, "/mobile-access/pair")
        let before = try await fixture.requests(.enrolled, "/mobile-access/pair").count
        web.load(pair)
        await fulfillment(of: [closed], timeout: 8)
        XCTAssertEqual(web.events.last, .failed(.http(status: 404), retry: .pairingPage))
        try await fixture.setPairingOpen(true)
        try await visit(pair, expecting: "/mobile-access/pair", in: web)
        let pairingRequests = try await fixture.requests(.enrolled, "/mobile-access/pair")
        XCTAssertEqual(pairingRequests.dropFirst(before).map(\.method), ["GET", "GET"])

        let echoPath = "/__preview/cookie-echo"
        let empty = web.observe("Fresh fixture root has not seeded a cookie") {
            $0.stage == .response && $0.path == echoPath && !$0.allowed
        }
        web.load(fixture.url(.enrolled, echoPath))
        await fulfillment(of: [empty], timeout: 8)
        XCTAssertEqual(web.events.last, .failed(.http(status: 401), retry: .root))
        try await visit(fixture.url(.enrolled, "/__preview/set-cookie"), expecting: "/__preview/set-cookie", in: web)
        try await visit(fixture.url(.enrolled, "/__preview/cookie-echo"), expecting: "/__preview/cookie-echo", in: web)
        let echo = try await web.view.evaluateJavaScript("document.title") as? String
        XCTAssertEqual(echo, "Authenticated")
        try await visit(fixture.url(.enrolled, "/__preview/form"), expecting: "/__preview/form", in: web)
        let posted = web.observe("Ordinary form POST is not a replay") { $0.stage == .finish && $0.path == "/__preview/form-result" }
        _ = try await web.view.evaluateJavaScript("document.querySelector('button').click(); null")
        await fulfillment(of: [posted], timeout: 8)
        let posts = try await fixture.requests(.enrolled, "/__preview/form-result")
        XCTAssertEqual(posts.map(\.method), ["POST"])
    }

    /// An HTTP authentication challenge reaches this delegate as what is on the wire: a 401 main-frame
    /// response. Without a challenge handler nothing can satisfy it, so the app refuses it like any
    /// other HTTP failure, with the fixed root GET. WebKit's terminal report of that refusal, the
    /// policy-change error, is not a new outcome and adds no event.
    @MainActor
    func testAuthChallengeIsRefusedAsAnHTTPFailureWithRootRetry() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        try await canary(fixture)
        let web = try Browser(fixture, filter: .product)
        let failed = web.observe("WebKit reports the load this app refused") { $0.stage == .failure }
        web.load(fixture.url(.enrolled, "/__preview/basic-auth"))
        await fulfillment(of: [failed], timeout: hostedConditionTimeoutSeconds)
        let error = try XCTUnwrap(web.failure)
        print("HTTP Basic challenge on \(ProcessInfo.processInfo.operatingSystemVersionString): " +
              "\(error.domain) \(error.code) \(error.localizedDescription); events \(web.events)")
        await settle { false } // Any later callback about the refused load would have arrived.
        XCTAssertEqual(error.domain, "WebKitErrorDomain")
        XCTAssertEqual(error.code, 102, "The load ends by this app's refusal, not by a WebKit cancellation")
        XCTAssertEqual(web.events, [.acceptedMainDocumentNavigation, .failed(.http(status: 401), retry: .root)])
        XCTAssertFalse(web.trace.contains { $0.stage == .commit }, "A refused challenge must not commit a document")

        // WebKit reporting a cancelled navigation must not publish a second failure.
        for (path, refusal) in [("/__preview/attachment", GatewayNavigationRefusal.download),
                                ("/__preview/redirect-foreign", .outsideOrigin)] {
            let count = web.events.count
            let expected: [GatewayNavigationEvent] = [.acceptedMainDocumentNavigation, .failed(.refused(refusal), retry: nil)]
            let traceStart = web.trace.count
            let navigation = try XCTUnwrap(web.load(fixture.url(.enrolled, path)))
            // Policy can publish the refusal before WebKit processes the cancellation.
            // Wait for this navigation's terminal callback, not a previous load's failure.
            func receivedFailure() -> Bool {
                web.trace.dropFirst(traceStart).contains { $0.stage == .failure && $0.identity == ObjectIdentifier(navigation) }
            }
            try await waitForPreview({
                web.events.dropFirst(count).elementsEqual(expected) && receivedFailure()
            }, message: {
                "\(path): expected \(expected), got \(Array(web.events.dropFirst(count))); matching WebKit failure: \(receivedFailure())"
            })
            await settle { false } // Leave room for a late callback about the cancelled load.
            XCTAssertEqual(Array(web.events.dropFirst(count)), expected)
        }
    }

    /// A held response for an older navigation must not take over a newer
    /// provisional load of the exact same URL, even on WebKit without response identity.
    @MainActor
    func testLiveSameURLNavigationOwnsItsCommitAndFailure() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        try await canary(fixture)
        let web = try Browser(fixture, filter: .product)
        try await visit(fixture.url(), expecting: "/", in: web)
        let path = "/mobile-access/pair"
        let url = fixture.url(.enrolled, path)

        for (oldStatus, liveStatus) in [(404, 200), (200, 404)] {
            defer { web.cancelHeldResponses() } // An early exit must not leave a WebKit handler unanswered.
            // Give each status to a real WebKit response and hold both before
            // forwarding either decision to the production delegate.
            try await fixture.setPairingOpen(oldStatus == 200)
            web.holdResponsePath = path
            let oldHeld = web.observe("Hold older \(oldStatus)") { $0.stage == .queuedResponse && $0.status == oldStatus }
            web.load(url)
            await fulfillment(of: [oldHeld], timeout: 8)

            try await fixture.setPairingOpen(liveStatus == 200)
            let beforeLive = web.events.count
            let liveHeld = web.observe("Hold live \(liveStatus)") { $0.stage == .queuedResponse && $0.status == liveStatus }
            let live = try XCTUnwrap(web.load(url))
            let terminal = web.observe("Live navigation finishes or reports its refused response") {
                ($0.stage == .finish || $0.stage == .failure) && $0.identity == ObjectIdentifier(live)
            }
            await fulfillment(of: [liveHeld], timeout: 8)
            XCTAssertTrue(web.lastStarted === live, "The replacement is already provisionally associated")
            XCTAssertEqual(Array(web.events.dropFirst(beforeLive)), [.acceptedMainDocumentNavigation])

            let beforeRelease = web.trace.count
            try web.releaseHeldResponse()
            let oldDecision = try XCTUnwrap(web.trace.dropFirst(beforeRelease).first { $0.stage == .response })
            XCTAssertEqual(oldDecision.status, oldStatus, "The older response must reach policy first")
            if oldStatus == 404 {
                XCTAssertFalse(oldDecision.allowed, "Even a stale 404 body must be refused")
            }
            XCTAssertEqual(Array(web.events.dropFirst(beforeLive)), [.acceptedMainDocumentNavigation],
                           "The older response must not publish a failure or end the provisional replacement")

            web.holdResponsePath = nil
            try web.releaseHeldResponse()
            await fulfillment(of: [terminal], timeout: 8)
            let title = try await web.view.evaluateJavaScript("document.title") as? String
            XCTAssertEqual(title, "Pairing Open", "Keep the live 200 document; never display a 404 body")
            let outcome: GatewayNavigationEvent = liveStatus == 200 ? .committedMainDocument : .failed(.http(status: 404), retry: .pairingPage)
            XCTAssertEqual(Array(web.events.dropFirst(beforeLive)), [.acceptedMainDocumentNavigation, outcome])
        }
    }

    @MainActor
    func testAcceptedTransitionPrecedesCommitAndLateResponseCannotOfferRetry() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        try await canary(fixture)
        try await fixture.setPairingOpen(false)
        let web = try Browser(fixture, filter: .product)
        defer { web.cancelHeldResponses() } // An early exit must not leave a WebKit handler unanswered.
        try await visit(fixture.url(), expecting: "/", in: web)
        let initial = web.events.count
        let changed = XCTestExpectation(description: "Fragment-only transition completes without document replacement")
        let observation = web.view.observe(\.url, options: .new) { _, change in
            if change.newValue??.fragment == "fixture" { changed.fulfill() }
        }
        _ = try await web.view.evaluateJavaScript("location.hash = 'fixture'; null")
        await fulfillment(of: [changed], timeout: 8)
        observation.invalidate()
        let fragment = try await web.view.evaluateJavaScript("location.hash") as? String
        XCTAssertEqual(fragment, "#fixture")
        XCTAssertEqual(web.events.count, initial)

        web.holdResponsePath = "/mobile-access/pair"
        let held = web.observe("Hold the eligible 404 before production receives it") { $0.stage == .queuedResponse }
        web.load(fixture.url(.enrolled, "/mobile-access/pair"))
        await fulfillment(of: [held], timeout: 8)
        // Do not also hold the replacement's response.
        web.holdResponsePath = nil
        XCTAssertEqual(Array(web.events.dropFirst(initial)), [.acceptedMainDocumentNavigation])
        XCTAssertEqual(web.prepareToAllowEvents.last, .acceptedMainDocumentNavigation,
                       "Accepted event is synchronous before the policy decision is delivered to WebKit")

        try await visit(fixture.url(.enrolled, "/__preview/local"), expecting: "/__preview/local", in: web)
        let accepted = Array(web.events.dropFirst(initial))
        XCTAssertEqual(accepted, [.acceptedMainDocumentNavigation, .acceptedMainDocumentNavigation, .committedMainDocument])
        try web.releaseHeldResponse()
        XCTAssertEqual(Array(web.events.dropFirst(initial)), accepted, "The old pairing 404 must not surface a failure or retry")
        let title = try await web.view.evaluateJavaScript("document.title") as? String
        XCTAssertEqual(title, "Same Origin")
    }

    /// Same-document is only when the destination carries a fragment and equals the
    /// current item with fragments removed (WebKit `shouldReload`: no fragment
    /// means reload; fragment on a different URL means reload). From `/page#one`,
    /// `/page` must load a new document (accepted then committed) and `/page#one`
    /// emits nothing.
    @MainActor
    func testSameDocumentRequiresDestinationFragment() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        try await canary(fixture)
        let web = try Browser(fixture, filter: .product)
        // Land on /__preview/local#one via a real fragment navigation.
        try await visit(fixture.url(.enrolled, "/__preview/local#one"), expecting: "/__preview/local", in: web)
        await settle(.seconds(1)) { false }
        let before = try await fixture.requests(.enrolled, "/__preview/local").count

        // Removing the fragment: no destination fragment, so a new document.
        let start = web.events.count
        try await visit(fixture.url(.enrolled, "/__preview/local"), expecting: "/__preview/local", in: web)
        let after = try await fixture.requests(.enrolled, "/__preview/local").count
        XCTAssertEqual(after - before, 1, "Dropping the fragment must fetch a new document")
        XCTAssertEqual(Array(web.events.dropFirst(start)), [.acceptedMainDocumentNavigation, .committedMainDocument])

        // Re-add the same anchor: fragment-only, must emit nothing and fetch nothing.
        let mid = web.events.count
        _ = try await web.view.evaluateJavaScript("location.hash = 'one'; null")
        await settle(.seconds(1)) { false } // Keep observing for late fetches and events even after the hash changes.
        await settle(.seconds(hostedConditionTimeoutSeconds)) { web.view.url?.fragment == "one" }
        let hash = try await web.view.evaluateJavaScript("location.hash") as? String
        XCTAssertEqual(hash, "#one", "A cancelled fragment navigation would also emit and fetch nothing")
        let afterAnchor = try await fixture.requests(.enrolled, "/__preview/local").count
        XCTAssertEqual(afterAnchor, after, "Same-anchor must not fetch")
        XCTAssertEqual(web.events.count, mid, "Same-anchor must emit nothing")
    }

    /// B2 measurement and pin. pushState to another path, then history.back and forward:
    /// measured on iOS 27.2 and 26.5, WebKit traverses between the pushState entries of the live
    /// document without asking the navigation policy or reporting a navigation event
    /// (events [], no action in the trace). A different-path entry
    /// therefore never reaches the product's classifier and needs no fix. The
    /// fragment-only case is pinned the same way: after a hash change (which
    /// itself reaches the policy once as a same-document .other action), history.back()
    /// never reaches decidePolicyFor, reports nothing, commits nothing, and leaves the URL
    /// and the document's state intact.
    @MainActor
    func testHistoryTraversalMeasurement() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        try await canary(fixture)
        let web = try Browser(fixture, filter: .product)
        try await visit(fixture.url(.enrolled, "/__preview/local"), expecting: "/__preview/local", in: web)
        let startEvents = web.events.count
        let startTrace = web.trace.count
        let reloaded = XCTestExpectation(description: "pushState to another path updates URL without a new document")
        let obs = web.view.observe(\.url, options: .new) { _, c in if c.newValue??.path() == "/__preview/pushed" { reloaded.fulfill() } }
        defer { obs.invalidate() }
        _ = try await web.view.evaluateJavaScript("""
            window.fixtureMarker = 'pushed';
            history.pushState(null, '', '/__preview/pushed');
            null
            """)
        await fulfillment(of: [reloaded], timeout: 8)
        // history.back() is a backForward traversal; record events + view.
        _ = try await web.view.evaluateJavaScript("history.back(); null")
        await settle(.seconds(2)) { false }
        print("B2 after back: url=\(web.view.url?.absoluteString ?? "?"), title=\(web.view.title ?? "?"), hash=\(try await web.view.evaluateJavaScript("location.hash") as? String ?? "?") events=\(Array(web.events.dropFirst(startEvents)))")
        let markerAfterBack = try await web.view.evaluateJavaScript("window.fixtureMarker") as? String
        print("B2 marker after back=\(markerAfterBack ?? "nil"), actions=\(web.trace.dropFirst(startTrace).filter { $0.stage == .action }.count)")
        // The different-path traversal stays in the same document: WebKit allows it, the
        // marker survives and nothing reaches the policy or the delegate.
        XCTAssertEqual(markerAfterBack, "pushed", "A pushState history entry is traversed in the same document")
        XCTAssertEqual(web.view.url?.path(), "/__preview/local")
        XCTAssertEqual(Array(web.events.dropFirst(startEvents)), [], "A same-document traversal reports no navigation event")
        XCTAssertFalse(web.trace.dropFirst(startTrace).contains { $0.stage == .action || $0.stage == .commit },
                       "A traversal between pushState entries never reaches decidePolicyFor or commits")
        _ = try await web.view.evaluateJavaScript("history.forward(); null")
        await settle(.seconds(2)) { false }
        print("B2 after forward: url=\(web.view.url?.absoluteString ?? "?"), events=\(Array(web.events.dropFirst(startEvents)))")

        let markerBefore = try await web.view.evaluateJavaScript("window.fixtureMarker") as? String
        let urlBefore = web.view.url
        XCTAssertEqual(urlBefore?.path(), "/__preview/pushed")
        XCTAssertEqual(markerBefore, "pushed")
        XCTAssertFalse(web.trace.dropFirst(startTrace).contains { $0.stage == .action || $0.stage == .commit })
        _ = try await web.view.evaluateJavaScript("location.hash = 'b2'; null")
        await settle(.seconds(1)) { false }
        XCTAssertEqual(web.view.url?.fragment, "b2")
        XCTAssertEqual(web.events.count, startEvents, "The hash change reports no navigation event")
        let traceBefore = web.trace.count
        _ = try await web.view.evaluateJavaScript("history.back(); null")
        await settle(.seconds(2)) { false }
        // The traversal differs from the current item by nothing but its fragment. WebKit
        // performs it inside the document: no policy question, no commit, no event.
        let fragmentTrace = web.trace.dropFirst(traceBefore)
        print("B2 fragment-only back: url=\(web.view.url?.absoluteString ?? "?") trace=\(fragmentTrace.count) events=\(web.events.count - startEvents)")
        let markerAfterFragmentBack = try await web.view.evaluateJavaScript("window.fixtureMarker") as? String
        XCTAssertEqual(web.view.url, urlBefore, "history.back() returns to the entry before the hash change")
        XCTAssertEqual(markerAfterFragmentBack, markerBefore,
                       "Same-document state must survive a fragment-only back traversal")
        XCTAssertEqual(web.events.count, startEvents, "A fragment-only traversal reports no navigation event")
        XCTAssertFalse(fragmentTrace.contains { $0.stage == .action || $0.stage == .commit },
                       "A fragment-only traversal never reaches decidePolicyFor or commits")
    }

    @MainActor
    func testFragmentAfterHistoryRewriteKeepsLiveDocument() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        try await canary(fixture)
        let web = try Browser(fixture, filter: .product)
        try await visit(fixture.url(.enrolled, "/__preview/local"), expecting: "/__preview/local", in: web)
        let initialEvents = web.events
        try await rewriteHistory(in: web)

        let action = web.observe("Observe policy for anchor on rewritten document") {
            $0.stage == .action && $0.path == "/__preview/history-route" && $0.main == true
        }
        let changed = XCTestExpectation(description: "Fragment applies to rewritten document")
        let observation = web.view.observe(\.url, options: .new) { _, change in
            if change.newValue??.fragment == "fixture-history-anchor" { changed.fulfill() }
        }
        defer { observation.invalidate() }
        _ = try await web.view.evaluateJavaScript("location.hash = 'fixture-history-anchor'; null")
        await fulfillment(of: [action], timeout: 8)
        assertTrace(web, stage: .action, path: "/__preview/history-route", main: true, allowed: true)
        if web.trace.contains(where: { $0.stage == .action && $0.path == "/__preview/history-route" && $0.allowed }) {
            await fulfillment(of: [changed], timeout: 8)
        }
        let live = try await web.view.evaluateJavaScript("[location.hash, window.fixtureHistoryMarker]") as? [String]
        XCTAssertEqual(live, ["#fixture-history-anchor", "original document"])
        XCTAssertEqual(web.events, initialEvents, "History rewrite and anchor replace no document")
    }

    @MainActor
    func testReturningToOriginalURLWithFragmentAfterHistoryRewriteReplacesDocument() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        try await canary(fixture)
        let web = try Browser(fixture, filter: .product)
        let originalPath = "/__preview/local"
        try await visit(fixture.url(.enrolled, originalPath), expecting: originalPath, in: web)
        let initialEvents = web.events.count
        try await rewriteHistory(in: web)
        let before = try await fixture.requests(.enrolled, originalPath).count

        try await visit(fixture.url(.enrolled, originalPath + "#fixture-history-replacement"), expecting: originalPath, in: web)
        let after = try await fixture.requests(.enrolled, originalPath).count
        XCTAssertEqual(after - before, 1, "A new main document was actually fetched")
        let oldDocument = try await web.view.evaluateJavaScript("window.fixtureHistoryMarker === 'original document'") as? Bool
        XCTAssertEqual(oldDocument, false, "The old JavaScript document was replaced")
        XCTAssertEqual(web.prepareToAllowEvents.last, .acceptedMainDocumentNavigation,
                       "Replacement must be reported synchronously before allowing the action")
        XCTAssertEqual(Array(web.events.dropFirst(initialEvents)), [.acceptedMainDocumentNavigation, .committedMainDocument])
    }

    @MainActor
    private func rewriteHistory(in web: Browser) async throws {
        let updated = XCTestExpectation(description: "History API updates the represented URL without a new document")
        let observation = web.view.observe(\.url, options: .new) { _, change in
            if change.newValue??.path() == "/__preview/history-route" { updated.fulfill() }
        }
        defer { observation.invalidate() }
        _ = try await web.view.evaluateJavaScript("""
            window.fixtureHistoryMarker = 'original document';
            history.replaceState(null, '', '/__preview/history-route?fixture=1');
            null
            """)
        await fulfillment(of: [updated], timeout: 8)
        XCTAssertEqual(web.view.url?.query(), "fixture=1")
    }

    @MainActor
    func testFoundationAndWebKitHostRepresentations() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        let web = try Browser(fixture, filter: .platformDefault)
        try await visit(fixture.url(.enrolled, "/__preview/canary"), expecting: "/__preview/canary", in: web)
        for (input, expected) in [("https://bücher.example/", "xn--bcher-kva.example"), ("https://example.com./", "example.com.")] {
            let foundation = try XCTUnwrap(URL(string: input))
            XCTAssertEqual(URLComponents(url: foundation, resolvingAgainstBaseURL: false)?.encodedHost, expected)
            let quoted = String(decoding: try JSONEncoder().encode(input), as: UTF8.self)
            let webKit = try await web.view.evaluateJavaScript("new URL(\(quoted)).hostname") as? String
            XCTAssertEqual(webKit, expected)
            XCTAssertNil(GatewayOrigin(rootInput: input), "Refuse ambiguous/raw alias spellings at enrollment")
        }
    }

    @MainActor
    private func canary(_ fixture: LoopbackHTTPSFixture, file: StaticString = #filePath, line: UInt = #line) async throws {
        let web = try Browser(fixture, filter: .product)
        try await visit(fixture.url(.enrolled, "/__preview/canary"), expecting: "/__preview/canary", in: web, file: file, line: line)
        XCTAssertNil(web.failure)
        let title = try await web.view.evaluateJavaScript("document.title") as? String
        _ = try XCTUnwrap(title == "TLS Canary" ? title : nil, "Missing trusted WebKit document; do not make TLS fault claims")
        XCTAssertEqual(web.events.last, .committedMainDocument)
    }

    @MainActor
    private func visit(_ url: URL, expecting path: String, in browser: Browser,
                       file: StaticString = #filePath, line: UInt = #line) async throws {
        let finished = browser.observe("Finish the known document at \(path) (\(file):\(line))") { $0.stage == .finish && $0.path == path }
        browser.load(url)
        await fulfillment(of: [finished], timeout: hostedConditionTimeoutSeconds)
    }

    /// Bounded wait that reports nothing; assert the state afterwards so a miss names the real expectation.
    @MainActor
    private func settle(_ seconds: Duration = .seconds(1), until ready: @escaping @MainActor () -> Bool) async {
        let deadline = ContinuousClock.now + seconds
        while !ready(), ContinuousClock.now < deadline { try? await Task.sleep(for: .milliseconds(20)) }
    }

    @MainActor
    private func assertTrace(_ browser: Browser, stage: Browser.Stage, path: String, main: Bool?, allowed: Bool,
                             file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertTrue(browser.trace.contains { $0.stage == stage && $0.path == path && $0.main == main && $0.allowed == allowed },
                      "Missing \(stage) for fixture document \(path) (main: \(String(describing: main)), allow: \(allowed))",
                      file: file, line: line)
    }
}

@MainActor
private final class Browser: NSObject, WKNavigationDelegate, WKUIDelegate {
    enum Stage { case action, response, queuedResponse, newWindow, commit, finish, failure }
    enum Filter { case product, responseOnly, platformDefault }

    struct Trace {
        let stage: Stage
        let path: String
        let main: Bool?
        let allowed: Bool
        var url: URL? = nil
        /// The action's navigation type; nil for every other stage.
        var type: WKNavigationType? = nil
        var status: Int? = nil
        var identity: ObjectIdentifier? = nil
    }

    let view: WKWebView
    private let enrolledPort: Int?
    private let filter: Filter
    private var waiters: [(XCTestExpectation, (Trace) -> Bool)] = []
    private(set) var trace: [Trace] = []
    private(set) var failure: NSError?
    private(set) var events: [GatewayNavigationEvent] = []
    private(set) var prepareToAllowEvents: [GatewayNavigationEvent] = []
    private(set) var openedExternalURLs: [URL] = []
    var holdResponsePath: String?
    private struct HeldResponse {
        let webView: WKWebView
        let response: WKNavigationResponse
        let decisionHandler: (WKNavigationResponsePolicy) -> Void
    }
    // FIFO so two held responses for one URL can coexist.
    // Each leaves the array before its handler is answered, so none can be answered twice.
    private var heldResponses: [HeldResponse] = []
    private var navigation: GatewayWebNavigation?
    private var lastFinished: WKNavigation?
    private(set) var lastStarted: WKNavigation?

    init(_ fixture: LoopbackHTTPSFixture, filter: Filter, enrolled: LoopbackHTTPSFixture.Server = .enrolled) throws {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = true
        view = WKWebView(frame: .zero, configuration: configuration)
        enrolledPort = fixture.url().port
        self.filter = filter
        super.init()
        if filter == .product {
            let origin = try XCTUnwrap(GatewayOrigin(rootInput: fixture.url(enrolled).absoluteString))
            let navigation = GatewayWebNavigation(origin: origin, openExternalURL: { [weak self] in
                self?.openedExternalURLs.append($0)
            }) { [weak self] in
                self?.events.append($0)
            }
            navigation.attach(to: view)
            self.navigation = navigation
        }
        view.navigationDelegate = self
    }

    /// Forwards the oldest held response to the production delegate.
    func releaseHeldResponse() throws {
        let held = try XCTUnwrap(heldResponses.first)
        heldResponses.removeFirst()
        forwardResponse(held.webView, held.response, held.decisionHandler)
    }

    /// Clears response holding and cancels every unreleased held handler once.
    /// Drains the queue before invoking callbacks so reentrancy cannot answer any handler twice.
    func cancelHeldResponses() {
        holdResponsePath = nil
        let pending = heldResponses
        heldResponses.removeAll()
        pending.forEach { $0.decisionHandler(.cancel) }
    }

    @discardableResult
    func load(_ url: URL) -> WKNavigation? {
        view.load(URLRequest(url: url))
    }

    func observe(_ description: String, where predicate: @escaping (Trace) -> Bool) -> XCTestExpectation {
        let expectation = XCTestExpectation(description: description)
        waiters.append((expectation, predicate))
        return expectation
    }

    private func record(_ stage: Stage, _ url: URL?, main: Bool? = true, allowed: Bool = true,
                        type: WKNavigationType? = nil, status: Int? = nil, navigation: WKNavigation? = nil) {
        let event = Trace(stage: stage, path: url?.path() ?? "", main: main, allowed: allowed, url: url, type: type,
                          status: status, identity: navigation.map(ObjectIdentifier.init))
        trace.append(event)
        waiters.removeAll { expectation, predicate in
            if predicate(event) {
                expectation.fulfill()
                return true
            }
            return false
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        if let navigation {
            if let requested = action.request.url, requested.fragment?.hasPrefix("fixture-history-") == true {
                let previous = webView.url
                let source = action.sourceFrame.request.url
                let currentItem = webView.backForwardList.currentItem?.url
                let finishedIdentity: Bool
                if #available(iOS 27.0, *) { finishedIdentity = action.mainFrameNavigation.map { $0 === lastFinished } ?? false }
                else { finishedIdentity = false }
                print("History fixture policy entry: \(requested.path()), viewRewritten=\(previous?.path() == "/__preview/history-route"), viewAtDestination=\(previous == requested), sourceRewritten=\(source?.path() == "/__preview/history-route"), itemRewritten=\(currentItem?.path() == "/__preview/history-route"), loading=\(webView.isLoading), repeatsFinishedIdentity=\(finishedIdentity)")
            }
            navigation.webView(webView, decidePolicyFor: action) { policy in
                if #available(iOS 27.0, *), action.request.url?.fragment == "fixture" {
                    let belongedToFinished = action.mainFrameNavigation.map { $0 === self.lastFinished } ?? false
                    print("Fragment fixture action: main=\(action.targetFrame?.isMainFrame == true), type=\(action.navigationType.rawValue), repeatsFinishedIdentity=\(belongedToFinished), allowed=\(policy == .allow)")
                }
                self.record(.action, action.request.url, main: action.targetFrame?.isMainFrame, allowed: policy == .allow,
                            type: action.navigationType)
                if policy == .allow, action.targetFrame?.isMainFrame == true, let event = self.events.last {
                    self.prepareToAllowEvents.append(event)
                }
                decisionHandler(policy)
            }
        } else {
            record(.action, action.request.url, main: action.targetFrame?.isMainFrame)
            decisionHandler(.allow)
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        if let path = holdResponsePath, response.isForMainFrame, response.response.url?.path() == path {
            heldResponses.append(HeldResponse(webView: webView, response: response, decisionHandler: decisionHandler))
            record(.queuedResponse, response.response.url, status: (response.response as? HTTPURLResponse)?.statusCode)
            return
        }
        forwardResponse(webView, response, decisionHandler)
    }

    private func forwardResponse(_ webView: WKWebView, _ response: WKNavigationResponse,
                                 _ decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        if let navigation {
            navigation.webView(webView, decidePolicyFor: response) { policy in
                self.record(.response, response.response.url, main: response.isForMainFrame, allowed: policy == .allow,
                            status: (response.response as? HTTPURLResponse)?.statusCode)
                decisionHandler(policy)
            }
        } else {
            let deny = filter == .responseOnly && response.isForMainFrame && response.response.url?.port != enrolledPort
            record(.response, response.response.url, main: response.isForMainFrame, allowed: !deny)
            decisionHandler(deny ? .cancel : .allow)
        }
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        record(.newWindow, navigationAction.request.url, main: navigationAction.targetFrame?.isMainFrame, allowed: false)
        // Match the production default: the preview has no window-creation delegate.
        return nil
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        self.navigation?.webView(webView, didStartProvisionalNavigation: navigation)
        lastStarted = navigation
    }
    func webView(_ webView: WKWebView, didReceiveServerRedirectForProvisionalNavigation navigation: WKNavigation!) {
        self.navigation?.webView(webView, didReceiveServerRedirectForProvisionalNavigation: navigation)
    }
    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        self.navigation?.webView(webView, didCommit: navigation)
        record(.commit, webView.url)
    }
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        self.navigation?.webView(webView, didFinish: navigation)
        lastFinished = navigation
        record(.finish, webView.url, navigation: navigation)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: any Error) {
        self.navigation?.webView(webView, didFail: navigation, withError: error)
        fail(error, navigation: navigation)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: any Error) {
        self.navigation?.webView(webView, didFailProvisionalNavigation: navigation, withError: error)
        fail(error, navigation: navigation)
    }

    private func fail(_ error: any Error, navigation: WKNavigation?) {
        failure = error as NSError
        record(.failure, nil, allowed: false, navigation: navigation)
    }
}
