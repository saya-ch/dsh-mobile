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
        try await visit(fixture.url(), expecting: "/", in: web)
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
        XCTAssertEqual(web.view.url?.path(), "/")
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
        await fulfillment(of: [reject], timeout: 8)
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
            await fulfillment(of: [failed], timeout: 8)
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
        let disconnected = web.observe("Loopback fixture closes the transport without an HTTP response") { $0.stage == .failure }
        web.load(fixture.url(.enrolled, "/__preview/disconnect"))
        await fulfillment(of: [disconnected], timeout: 8)
        let error = try XCTUnwrap(web.failure)
        XCTAssertEqual(error.domain, NSURLErrorDomain)
        XCTAssertEqual(error.code, NSURLErrorNetworkConnectionLost)
        XCTAssertEqual(web.events, [.acceptedMainDocumentNavigation, .failed(.network(code: error.code), retry: .root)])
        let receipts = try await fixture.requests(.enrolled, "/__preview/disconnect")
        XCTAssertTrue(receipts.contains { $0.method == "GET" && $0.destination == "document" })
    }

    @MainActor
    func testRefusalsDoNotReplaceAcceptedDocument() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        try await canary(fixture)
        let web = try Browser(fixture, filter: .product)
        try await visit(fixture.url(), expecting: "/", in: web)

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
        await fulfillment(of: [failed], timeout: 8)
        let error = try XCTUnwrap(web.failure)
        print("HTTP Basic challenge on \(ProcessInfo.processInfo.operatingSystemVersionString): " +
              "\(error.domain) \(error.code) \(error.localizedDescription); events \(web.events)")
        await settle { false } // Any later callback about the refused load would have arrived.
        XCTAssertEqual(error.domain, "WebKitErrorDomain")
        XCTAssertEqual(error.code, 102, "The load ends by this app's refusal, not by a WebKit cancellation")
        XCTAssertEqual(web.events, [.acceptedMainDocumentNavigation, .failed(.http(status: 401), retry: .root)])
        XCTAssertFalse(web.trace.contains { $0.stage == .commit }, "A refused challenge must not commit a document")

        // Silence stays for the loads this app ends itself: each refusal calls endLoad() before
        // WebKit reports the cancelled navigation, so nothing further may be reported for them.
        for (path, refusal) in [("/__preview/attachment", GatewayNavigationRefusal.download),
                                ("/__preview/redirect-foreign", .outsideOrigin)] {
            let count = web.events.count
            web.load(fixture.url(.enrolled, path))
            await settle { web.events.count > count }
            await settle { false } // Leave room for a late callback about the cancelled load.
            XCTAssertEqual(Array(web.events.dropFirst(count)), [.acceptedMainDocumentNavigation, .failed(.refused(refusal), retry: nil)])
        }
    }

    /// Legacy (pre-27) same-URL response correlation must fail closed: a held
    /// 404 from an older load must not publish its notice/retry or end the live
    /// load. The live commit wins; then a held 200 while the live is 404 keeps
    /// the live failure.
    @MainActor
    func testLegacySameURLResponseCorrelationFailsClosed() async throws {
        if #available(iOS 27.0, *) { throw XCTSkip("Legacy correlation is pre-27 only") }
        let fixture = try LoopbackHTTPSFixture.load()
        try await canary(fixture)
        let web = try Browser(fixture, filter: .product)
        try await visit(fixture.url(), expecting: "/", in: web)

        // Hold the older response for the same URL (pairing 404).
        try await fixture.setPairingOpen(false)
        web.holdResponsePath = "/mobile-access/pair"
        let held = web.observe("Hold older 404 response") { $0.stage == .queuedResponse }
        web.load(fixture.url(.enrolled, "/mobile-access/pair"))
        await fulfillment(of: [held], timeout: 8)
        // Record the older (held) 404 as live-at-the-time, then start the
        // replacement before releasing it: the replacement is the live load.
        let staleEventIndex = web.events.count
        // The old load's action already emitted accepted; its response is held.
        // Start the replacement navigation (same URL); it becomes the live load.
        // Use a second hold slot so the replacement's own response can also be
        // held if needed — here we drive the replacement to completion while the
        // stale response stays held (the single-slot shim holds only one).
        // The hold stays armed, so the replacement's own response is held too.
        // Disarm before driving the replacement to completion: the replacement
        // must be allowed to commit while the STALE one stays held.
        web.holdResponsePath = nil
        try await fixture.setPairingOpen(true)
        let liveCommit = web.observe("Live replacement commits") { $0.stage == .commit && $0.path == "/mobile-access/pair" }
        web.load(fixture.url(.enrolled, "/mobile-access/pair"))
        await fulfillment(of: [liveCommit], timeout: 8)
        // Release the held stale 404 AFTER the replacement committed.
        try web.releaseHeldResponse()
        await settle(.seconds(1)) { false }
        // Live commit wins: no pairing-404 failure may have been published from
        // the stale response (the only 404 pairing failure would be stale).
        let staleFailures = web.events.dropFirst(staleEventIndex).filter {
            if case let .failed(f, r) = $0 { return f == .http(status: 404) && r == .pairingPage } else { return false }
        }
        print("A8 stale-failure count after release: \(staleFailures.count), events=\(web.events)")
        XCTAssertEqual(staleFailures.count, 0, "Same-URL stale response must not publish its 404 pairing failure")
        let title = try await web.view.evaluateJavaScript("document.title") as? String
        XCTAssertEqual(title, "Pairing Open")

        // Reverse: older 200 held while the live response is 404 — the live failure wins.
        // (Two held responses need the queue: extend the shim to a FIFO.)
        // The reverse case is observed at the policy-response boundary: the
        // live 404 action is still accepted, and releasing the stale held 200
        // must not end the live load or publish a stale notice. The live 404's
        // failure is recorded by the product delegate's next failed event.
        web.holdResponsePath = "/mobile-access/pair"
        try await fixture.setPairingOpen(true)
        let held2 = web.observe("Hold older 200") { $0.stage == .queuedResponse }
        web.load(fixture.url(.enrolled, "/mobile-access/pair"))
        await fulfillment(of: [held2], timeout: 8)
        // Switch pairing closed and start the live 404 load; the held 200 stays held.
        web.holdResponsePath = nil
        try await fixture.setPairingOpen(false)
        let beforeLive = web.events.count
        web.load(fixture.url(.enrolled, "/mobile-access/pair"))
        await settle(.seconds(1)) { false }
        try web.releaseHeldResponse()
        await settle(.seconds(1)) { false }
        let liveEvents = Array(web.events.dropFirst(beforeLive))
        print("A8 reverse live events=\(liveEvents)")
        // The stale 200 must not have ended the live load silently: the live
        // action is accepted and its 404 failure is published by the live
        // navigation's own identity path (commit/fail), not by the stale response.
        // The live 404 response is delivered after the stale release; wait for
        // the live failure to publish.
        var hasLive404 = false
        let dl2 = ContinuousClock.now + .seconds(8)
        while !hasLive404, ContinuousClock.now < dl2 {
            await settle(.milliseconds(50)) { false }
            for event in web.events.dropFirst(beforeLive) { if case let .failed(.http(status: 404), _) = event { hasLive404 = true } }
        }
        print("A8 reverse live events (extended)=\([String(describing: web.events.dropFirst(beforeLive))])")
        XCTAssertTrue(hasLive404, "Live 404 failure must win over a held stale 200 response")
    }

    @MainActor
    func testAcceptedTransitionPrecedesCommitAndLateResponseCannotOfferRetry() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        try await canary(fixture)
        try await fixture.setPairingOpen(false)
        let web = try Browser(fixture, filter: .product)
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
        // The hold stays armed only until the queued response is released;
        // disarm so the next same-URL load is not held (single-slot shim).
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
        await settle(.seconds(1)) { false }
        let afterAnchor = try await fixture.requests(.enrolled, "/__preview/local").count
        XCTAssertEqual(afterAnchor, after, "Same-anchor must not fetch")
        XCTAssertEqual(web.events.count, mid, "Same-anchor must emit nothing")
    }

    /// B2 measurement and pin. pushState to another path, then history.back and forward:
    /// measured on iOS 27.2, WebKit traverses between the pushState entries of the live
    /// document without asking the navigation policy or reporting a navigation event
    /// (events [], no action in the trace); the empty events were also measured on iOS
    /// 26.5 in the earlier fix wave, the action trace was not. A different-path entry
    /// therefore never reaches the product's classifier and needs no fix. The
    /// fragment-only case is pinned the same way (iOS 27.2): after a hash change (which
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
        XCTAssertEqual(Array(web.events.dropFirst(startEvents)), [], "A same-document traversal reports no navigation event")
        XCTAssertFalse(web.trace.dropFirst(startTrace).contains { $0.stage == .action || $0.stage == .commit },
                       "A traversal between pushState entries never reaches decidePolicyFor or commits")
        _ = try await web.view.evaluateJavaScript("history.forward(); null")
        await settle(.seconds(2)) { false }
        print("B2 after forward: url=\(web.view.url?.absoluteString ?? "?"), events=\(Array(web.events.dropFirst(startEvents)))")

        let markerBefore = try await web.view.evaluateJavaScript("window.fixtureMarker") as? String
        let urlBefore = web.view.url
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
    private func canary(_ fixture: LoopbackHTTPSFixture) async throws {
        let web = try Browser(fixture, filter: .product)
        try await visit(fixture.url(.enrolled, "/__preview/canary"), expecting: "/__preview/canary", in: web)
        XCTAssertNil(web.failure)
        let title = try await web.view.evaluateJavaScript("document.title") as? String
        _ = try XCTUnwrap(title == "TLS Canary" ? title : nil, "Missing trusted WebKit document; do not make TLS fault claims")
        XCTAssertEqual(web.events.last, .committedMainDocument)
    }

    @MainActor
    private func visit(_ url: URL, expecting path: String, in browser: Browser) async throws {
        let finished = browser.observe("Finish the known document at \(path)") { $0.stage == .finish && $0.path == path }
        browser.load(url)
        await fulfillment(of: [finished], timeout: 8)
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
        /// The action's navigation type; nil for every other stage.
        var type: WKNavigationType? = nil
    }

    let view: WKWebView
    private let enrolledPort: Int?
    private let filter: Filter
    private var waiters: [(XCTestExpectation, (Trace) -> Bool)] = []
    private(set) var trace: [Trace] = []
    private(set) var failure: NSError?
    private(set) var events: [GatewayNavigationEvent] = []
    private(set) var prepareToAllowEvents: [GatewayNavigationEvent] = []
    var holdResponsePath: String?
    // FIFO so two held responses for one URL can coexist (A8 legacy case).
    private var heldResponses: [(() -> Void)] = []
    private var heldResponse: (() -> Void)? { heldResponses.first }
    private var navigation: GatewayWebNavigation?
    private var lastFinished: WKNavigation?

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
            let navigation = GatewayWebNavigation(origin: origin) { [weak self] in self?.events.append($0) }
            navigation.attach(to: view)
            self.navigation = navigation
        }
        view.navigationDelegate = self
    }

    func releaseHeldResponse() throws {
        let release = try XCTUnwrap(heldResponses.first)
        heldResponses.removeFirst()
        release()
    }

    func load(_ url: URL) {
        view.load(URLRequest(url: url))
    }

    func observe(_ description: String, where predicate: @escaping (Trace) -> Bool) -> XCTestExpectation {
        let expectation = XCTestExpectation(description: description)
        waiters.append((expectation, predicate))
        return expectation
    }

    private func record(_ stage: Stage, _ url: URL?, main: Bool? = true, allowed: Bool = true, type: WKNavigationType? = nil) {
        let event = Trace(stage: stage, path: url?.path() ?? "", main: main, allowed: allowed, type: type)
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
        if let path = holdResponsePath, response.response.url?.path() == path {
            // Arm stays set until the test disarms it, so two held responses
            // for one URL (A8) can be queued; disarming lets the live commit.
            heldResponses.append { [weak self] in
                guard let self else { decisionHandler(.cancel); return }
                self.webView(webView, decidePolicyFor: response, decisionHandler: decisionHandler)
            }
            record(.queuedResponse, response.response.url)
            return
        }
        if let navigation {
            navigation.webView(webView, decidePolicyFor: response) { policy in
                self.record(.response, response.response.url, main: response.isForMainFrame, allowed: policy == .allow)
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
        record(.finish, webView.url)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: any Error) {
        self.navigation?.webView(webView, didFail: navigation, withError: error)
        fail(error)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: any Error) {
        self.navigation?.webView(webView, didFailProvisionalNavigation: navigation, withError: error)
        fail(error)
    }

    private func fail(_ error: any Error) {
        failure = error as NSError
        record(.failure, nil, allowed: false)
    }
}
