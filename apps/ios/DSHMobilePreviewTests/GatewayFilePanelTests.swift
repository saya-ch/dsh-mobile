import AVFoundation
import CoreImage
import CoreLocation
import Darwin
import ImageIO
import os
import UIKit
import UniformTypeIdentifiers
import WebKit
import XCTest
@testable import DSHMobilePreview

@MainActor
final class GatewayFilePanelTests: XCTestCase {
    func testOnlyEnrolledMainFrameCanChooseFiles() throws {
        let (panel, files, _) = try adapters()
        var results: [[URL]?] = []
        let good = frame(host: "EXAMPLE.test", port: 0)
        for (candidate, directory, current) in [
            (frame(main: false), false, true), (frame(port: 444), false, true),
            (frame(host: "foreign.test"), false, true), (frame(scheme: "http"), false, true),
            (frame(host: "example.test/injected"), false, true), (frame(host: ""), false, true),
            (good, true, true), (good, false, false),
        ] {
            panel.requestFiles(frame: candidate, multiple: false, directories: directory,
                               isCurrent: { current }) { results.append($0) }
        }
        XCTAssertEqual(results.count, 8)
        XCTAssertTrue(results.allSatisfy { $0 == nil })
        XCTAssertTrue(files.requests.isEmpty)

        panel.requestFiles(frame: good, multiple: true, directories: false, isCurrent: { true }) { results.append($0) }
        let first = try XCTUnwrap(files.requests.first)
        XCTAssertTrue(first.multiple)
        XCTAssertEqual(results.count, 8, "Selection must wait for the native choice")
        let selected = [URL(fileURLWithPath: "/fixture-one"), URL(fileURLWithPath: "/fixture-two")]
        first.complete(selected)
        XCTAssertEqual(results.count, 9)
        guard results.count == 9 else { return }
        XCTAssertEqual(results[8], selected)
    }

    /// New-window requests never create a second WKWebView or fetch the destination:
    /// a same-origin `window.open` shows the refusal notice ("This page could not be opened in the preview."),
    /// while an external http(s) `window.open(..., '_blank')` from the enrolled main frame presents the
    /// native "Open external link?" confirmation alert without opening externally until confirmed.
    func testProductionNewWindowShowsRefusalNotice() async throws {
        let (fixture, controller) = try mount(openExternalURL: { url in
            XCTFail("Unconfirmed new-window request must not invoke openExternalURL: \(url)")
        })
        defer { controller.retireOwner() }
        let view = try XCTUnwrap(controller.webView)
        let refusal = "This page could not be opened in the preview."

        func scenario(_ javaScript: String, server: LoopbackHTTPSFixture.Server = .enrolled) async throws {
            // Re-open the enrolled document so each case starts from a clean notice state.
            view.load(URLRequest(url: fixture.url(.enrolled, "/__preview/local")))
            try await waitForPreview { view.title == "Same Origin" && !view.isLoading }
            // A committed navigation clears the previous notice itself.
            XCTAssertNil(controller.notice)
            _ = try await view.evaluateJavaScript(javaScript)
            // The refusal must arrive as a notice; keep the page intact and fetch nothing.
            // Bounded settle catches "nothing happens" without an unbounded wait.
            let deadline = ContinuousClock.now + .seconds(3)
            while controller.notice != refusal, ContinuousClock.now < deadline {
                try await Task.sleep(for: .milliseconds(20))
            }
            XCTAssertEqual(controller.notice, refusal, "A new window attempt must surface the refusal notice")
            XCTAssertEqual(view.url?.path(), "/__preview/local")
        }
        // Warm the production open-panel path so WebKit's script context is up before any
        // window-open evaluation runs (the same reason existing tests open the file chooser).
        _ = try await view.evaluateJavaScript("document.title; null")

        // Same-origin window.open: the destination is admitted in principle, but a new
        // window is still refused without creating a view or fetching the document.
        let sameOriginBefore = try await fixture.requests(.enrolled, "/__preview/window-target").count
        try await scenario("window.open('/__preview/window-target'); null")
        let sameOriginAfter = try await fixture.requests(.enrolled, "/__preview/window-target").count
        XCTAssertEqual(sameOriginAfter, sameOriginBefore, "A refused new window must not be fetched")
        XCTAssertTrue(try controller.button("gateway.retry").isHidden, "A refused new window offers no retry")
        XCTAssertFalse(try controller.button("gateway.dismiss").isHidden, "A refused new window offers Dismiss")

        // Foreign http(s) window.open(..., '_blank'): presents the native confirmation alert
        // instead of the refusal notice, creates no view, and fetches nothing.
        view.load(URLRequest(url: fixture.url(.enrolled, "/__preview/local")))
        try await waitForPreview { view.title == "Same Origin" && !view.isLoading }
        XCTAssertNil(controller.notice)
        let foreignURL = fixture.url(.foreign, "/__preview/foreign").absoluteString
        let foreignBefore = try await fixture.requests(.foreign, "/__preview/foreign").count
        let quoted = try XCTUnwrap(foreignURL.data(using: .utf8)).base64EncodedString()
        _ = try await view.evaluateJavaScript("window.open(atob('\(quoted)'), '_blank'); null")
        try await waitForPreview { controller.presentedViewController is UIAlertController }
        let alert = try XCTUnwrap(controller.presentedViewController as? UIAlertController)
        try await waitForPreview { !alert.isBeingPresented && alert.transitionCoordinator == nil }
        XCTAssertEqual(alert.title, "Open external link?")
        let parsedForeign = try XCTUnwrap(URL(string: foreignURL))
        let foreignComponents = try XCTUnwrap(URLComponents(url: parsedForeign, resolvingAgainstBaseURL: false))
        let foreignAddress = try XCTUnwrap(foreignComponents.string)
        let foreignHostRange = try XCTUnwrap(foreignComponents.rangeOfHost)
        let foreignHost = foreignAddress[foreignHostRange].lowercased()
        let foreignHostPort = foreignComponents.port.flatMap { $0 == 443 ? nil : "\(foreignHost):\($0)" } ?? foreignHost
        XCTAssertEqual(alert.message, "\(foreignHostPort)\n\n\(foreignURL)")
        XCTAssertEqual(alert.actions.map(\.title), ["Cancel", "Open"])
        XCTAssertNil(controller.notice, "An external new window prompts for confirmation instead of showing a refusal notice")
        XCTAssertEqual(view.url?.path(), "/__preview/local")
        let foreignAfter = try await fixture.requests(.foreign, "/__preview/foreign").count
        XCTAssertEqual(foreignAfter, foreignBefore, "An external new window must not be fetched in WKWebView")

        // Cancel/dismiss the open confirmation cleanly via navigation.
        view.load(URLRequest(url: fixture.url(.enrolled, "/__preview/local")))
        try await waitForPreview { controller.presentedViewController == nil && view.title == "Same Origin" && !view.isLoading }
    }

    func testExternalLinkConfirmationPresenterRefusesInactiveBusyOrOffWindowOwner() async throws {
        let external = try XCTUnwrap(URL(string: "https://developer.apple.com/account/resources/authkeys/list"))
        let offWindowOwner = UIViewController()
        let presenter = GatewayExternalLinkConfirmationPresenter(owner: offWindowOwner, canPresent: { true })
        let offWindowAllowed = await presenter.confirm(url: external)
        XCTAssertFalse(offWindowAllowed)

        let inactivePresenter = GatewayExternalLinkConfirmationPresenter(owner: offWindowOwner, canPresent: { false })
        let inactiveAllowed = await inactivePresenter.confirm(url: external)
        XCTAssertFalse(inactiveAllowed)
        inactivePresenter.cancel()

        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let delegate = try XCTUnwrap(scene.delegate as? SceneDelegate)
        let window = try XCTUnwrap(delegate.window)
        let previous = window.rootViewController
        let host = UIViewController()
        window.rootViewController = host
        window.layoutIfNeeded()
        defer {
            host.dismiss(animated: false)
            window.rootViewController = previous
        }
        let livePresenter = GatewayExternalLinkConfirmationPresenter(owner: host, canPresent: { true })
        var answers: [Bool] = []
        livePresenter.present(url: external) { answers.append($0) }
        let alert = try XCTUnwrap(host.presentedViewController as? UIAlertController)
        XCTAssertEqual(alert.title, "Open external link?")
        XCTAssertEqual(alert.message, "developer.apple.com\n\n\(external.absoluteString)")
        XCTAssertEqual(alert.actions.map(\.title), ["Cancel", "Open"])
        XCTAssertEqual(alert.actions.map(\.style), [.cancel, .default])
        // Overlapping presentation while the confirmation alert is open fails closed without disturbing it.
        let secondAllowed = await GatewayExternalLinkConfirmationPresenter(owner: host, canPresent: { true }).confirm(url: external)
        XCTAssertFalse(secondAllowed)
        XCTAssertTrue(host.presentedViewController === alert)
        livePresenter.cancel()
        try await waitForPreview { host.presentedViewController == nil }
        XCTAssertEqual(answers, [false])
    }

    /// External http(s) link activations and enrolled main-frame external new-window requests
    /// (`window.open(..., '_blank', 'noopener,noreferrer')`) pass through a native shell confirmation alert
    /// (covered by ScenePrivacyOverlay while inactive) before calling the injected external opener
    /// (`UIApplication.shared.open` in production, which hands off to iOS's default browser or linked app).
    /// Neither scripted `a.click()` nor `window.open` ever opens an external URL without confirmation,
    /// while same-window programmatic `location.href`, same-origin new windows, and non-http(s) schemes
    /// still refuse directly.
    func testProductionExternalLinksHandOffToSafariWhileProgrammaticAndNonWebRefuse() async throws {
        let fixture = try LoopbackHTTPSFixture.load()
        let refusal = "This page could not be opened in the preview."

        func clickLink(in view: WKWebView, _ urlString: String, target: String? = nil, rel: String? = nil) async throws {
            let quotedURL = String(decoding: try JSONEncoder().encode(urlString), as: UTF8.self)
            let quotedTarget = try target.map { String(decoding: try JSONEncoder().encode($0), as: UTF8.self) } ?? "null"
            let quotedRel = try rel.map { String(decoding: try JSONEncoder().encode($0), as: UTF8.self) } ?? "null"
            _ = try await view.evaluateJavaScript("""
                (() => {
                    const a = document.createElement('a');
                    a.href = \(quotedURL);
                    const target = \(quotedTarget);
                    if (target) { a.target = target; }
                    const rel = \(quotedRel);
                    if (rel) { a.rel = rel; }
                    document.body.appendChild(a);
                    a.click();
                })();
                null
                """)
        }

        let sameWindowURL = fixture.url(.foreign, "/__preview/foreign?case=same")
        let blankURL = fixture.url(.foreign, "/__preview/foreign?case=blank")
        let windowOpenURL = fixture.url(.foreign, "/__preview/foreign?case=window-open")
        let httpBlankURL = fixture.url(.cleartext, "/__preview/canary?case=http-blank")
        let foreignBefore = try await fixture.requests(.foreign, "/__preview/foreign").count
        let cleartextBefore = try await fixture.requests(.cleartext, "/__preview/canary").count
        let windowBefore = try await fixture.requests(.enrolled, "/__preview/window-target").count
        let quotedWindowOpen = String(decoding: try JSONEncoder().encode(windowOpenURL.absoluteString), as: UTF8.self)

        // Part A: Production GatewayExternalLinkConfirmationPresenter (no injected confirmExternalOpen).
        // Scripted `a.click()` (same-window and target=_blank) presents the native confirmation alert,
        // is covered by ScenePrivacyOverlay while inactive, cancels on navigation/retirement, and
        // never invokes openExternalURL without confirmation.
        do {
            var realOpened: [URL] = []
            let state = try PreviewStateFixture(self)
            let store = GatewayEnrollmentStore(fileURL: state.file)
            let enrollment = try store.enroll(state.origin(fixture))
            let controller = GatewayViewController(store: store, openExternalURL: { realOpened.append($0) })
            let installed = try mountPreview(controller)
            defer { installed.restore() }
            state.cleanUp(enrollment.storeID, store: controller.webView?.configuration.websiteDataStore, in: self)
            let scene = try XCTUnwrap(installed.window.windowScene)
            controller.uncoverAfterActivation()
            let view = try XCTUnwrap(controller.webView)
            try await load("/__preview/local", title: "Same Origin", in: view, from: fixture)

            try await clickLink(in: view, sameWindowURL.absoluteString)
            try await waitForPreview { controller.presentedViewController is UIAlertController }
            let alert = try XCTUnwrap(controller.presentedViewController as? UIAlertController)
            try await waitForPreview { !alert.isBeingPresented && alert.transitionCoordinator == nil }
            XCTAssertEqual(alert.title, "Open external link?")
            XCTAssertEqual(alert.message, "127.0.0.1:\(try XCTUnwrap(sameWindowURL.port))\n\n\(sameWindowURL.absoluteString)")
            XCTAssertEqual(alert.actions.map(\.title), ["Cancel", "Open"])
            XCTAssertEqual(alert.actions.map(\.style), [.cancel, .default])
            XCTAssertTrue(realOpened.isEmpty, "Scripted a.click() must never open externally without confirmation")
            XCTAssertNil(controller.notice)

            // ScenePrivacyOverlay covers the external-link alert during inactivity without mutating its hierarchy.
            controller.coverForInactivity()
            let overlay = try XCTUnwrap(scenePrivacyOverlayWindow(in: scene),
                                        "ScenePrivacyOverlay must cover an open external-link confirmation alert")
            XCTAssertGreaterThan(overlay.windowLevel.rawValue, installed.window.windowLevel.rawValue)
            XCTAssertTrue(installed.window.accessibilityElementsHidden)
            XCTAssertTrue(controller.presentedViewController === alert)
            XCTAssertNil(alert.view.previewSubview("gateway.alertCover", of: UIView.self))

            controller.uncoverAfterActivation()
            XCTAssertNil(scenePrivacyOverlayWindow(in: scene))
            XCTAssertFalse(installed.window.accessibilityElementsHidden)
            XCTAssertTrue(controller.presentedViewController === alert)
            XCTAssertTrue(realOpened.isEmpty)

            // Overlapping external link click while an alert is already up does not stack or open.
            try await clickLink(in: view, blankURL.absoluteString, target: "_blank", rel: "noopener noreferrer")
            await settle(within: .milliseconds(300)) { false }
            XCTAssertTrue(controller.presentedViewController === alert)
            XCTAssertTrue(realOpened.isEmpty)

            // Main-frame navigation cancels the open external-link alert without opening.
            view.load(URLRequest(url: fixture.url(.enrolled, "/__preview/local")))
            try await waitForPreview { controller.presentedViewController == nil && view.title == "Same Origin" && !view.isLoading }
            XCTAssertTrue(realOpened.isEmpty)

            // External window.open(..., '_blank', 'noopener,noreferrer') (DSH Chat Markdown link pattern)
            // presents the same native shell confirmation alert and cancels cleanly on navigation.
            _ = try await view.evaluateJavaScript("window.open(\(quotedWindowOpen), '_blank', 'noopener,noreferrer'); null")
            try await waitForPreview { controller.presentedViewController is UIAlertController }
            let windowOpenAlert = try XCTUnwrap(controller.presentedViewController as? UIAlertController)
            try await waitForPreview { !windowOpenAlert.isBeingPresented && windowOpenAlert.transitionCoordinator == nil }
            XCTAssertEqual(windowOpenAlert.title, "Open external link?")
            XCTAssertEqual(windowOpenAlert.message, "127.0.0.1:\(try XCTUnwrap(windowOpenURL.port))\n\n\(windowOpenURL.absoluteString)")
            XCTAssertEqual(windowOpenAlert.actions.map(\.title), ["Cancel", "Open"])
            XCTAssertTrue(realOpened.isEmpty)
            XCTAssertNil(controller.notice)
            view.load(URLRequest(url: fixture.url(.enrolled, "/__preview/local")))
            try await waitForPreview { controller.presentedViewController == nil && view.title == "Same Origin" && !view.isLoading }
            XCTAssertTrue(realOpened.isEmpty)

            // target=_blank external link also presents the native shell confirmation alert, and retirement cancels it.
            try await clickLink(in: view, blankURL.absoluteString, target: "_blank", rel: "noopener noreferrer")
            try await waitForPreview { controller.presentedViewController is UIAlertController }
            let blankAlert = try XCTUnwrap(controller.presentedViewController as? UIAlertController)
            try await waitForPreview { !blankAlert.isBeingPresented && blankAlert.transitionCoordinator == nil }
            XCTAssertEqual(blankAlert.title, "Open external link?")
            XCTAssertEqual(blankAlert.message, "127.0.0.1:\(try XCTUnwrap(blankURL.port))\n\n\(blankURL.absoluteString)")
            XCTAssertEqual(blankAlert.actions.map(\.title), ["Cancel", "Open"])
            XCTAssertTrue(realOpened.isEmpty)

            controller.retireOwner()
            try await waitForPreview { controller.presentedViewController == nil }
            XCTAssertTrue(realOpened.isEmpty, "Retiring while confirmation is open must not open externally")
        }

        // Part B: Confirmed vs cancelled external handoff via confirmExternalOpen test seam,
        // plus refusal boundaries and mid-confirmation retirement.
        var opened: [URL] = []
        var prompted: [URL] = []
        var shouldApprove = false
        var pendingConfirmation: CheckedContinuation<Bool, Never>?
        var suspendNextConfirmation = false
        let (_, controller) = try mount(openExternalURL: { opened.append($0) }, confirmExternalOpen: { url in
            prompted.append(url)
            if suspendNextConfirmation {
                suspendNextConfirmation = false
                return await withCheckedContinuation { pendingConfirmation = $0 }
            }
            return shouldApprove
        })
        defer { controller.retireOwner() }
        let view = try XCTUnwrap(controller.webView)
        try await load("/__preview/local", title: "Same Origin", in: view, from: fixture)
        _ = try await view.evaluateJavaScript("window.fixtureMarker = 'stay-enrolled'; null")

        // 1. Cancelled confirmation (same-window, target=_blank, and window.open) never invokes openExternalURL.
        try await clickLink(in: view, sameWindowURL.absoluteString)
        try await waitForPreview { prompted == [sameWindowURL] }
        await settle(within: .milliseconds(400)) { false }
        XCTAssertTrue(opened.isEmpty, "Cancelled same-window external link must not call openExternalURL")
        XCTAssertNil(controller.notice)

        try await clickLink(in: view, blankURL.absoluteString, target: "_blank", rel: "noopener noreferrer")
        try await waitForPreview { prompted == [sameWindowURL, blankURL] }
        await settle(within: .milliseconds(400)) { false }
        XCTAssertTrue(opened.isEmpty, "Cancelled target=_blank external link must not call openExternalURL")
        XCTAssertNil(controller.notice)

        _ = try await view.evaluateJavaScript("window.open(\(quotedWindowOpen), '_blank', 'noopener,noreferrer'); null")
        try await waitForPreview { prompted == [sameWindowURL, blankURL, windowOpenURL] }
        await settle(within: .milliseconds(400)) { false }
        XCTAssertTrue(opened.isEmpty, "Cancelled external window.open must not call openExternalURL")
        XCTAssertNil(controller.notice)

        // 2. Confirmed same-window external HTTPS link hands off with no fetch and no notice.
        shouldApprove = true
        try await clickLink(in: view, sameWindowURL.absoluteString)
        try await waitForPreview { opened == [sameWindowURL] }
        await settle(within: .milliseconds(500)) { false }
        XCTAssertEqual(opened, [sameWindowURL])
        XCTAssertNil(controller.notice)
        XCTAssertTrue(try controller.button("gateway.dismiss").isHidden)
        let foreignAfterSame = try await fixture.requests(.foreign, "/__preview/foreign").count
        XCTAssertEqual(foreignAfterSame, foreignBefore)

        // 3. Confirmed target=_blank external HTTPS link hands off with no fetch and no notice.
        try await clickLink(in: view, blankURL.absoluteString, target: "_blank", rel: "noopener noreferrer")
        try await waitForPreview { opened == [sameWindowURL, blankURL] }
        await settle(within: .milliseconds(500)) { false }
        XCTAssertEqual(opened, [sameWindowURL, blankURL])
        XCTAssertNil(controller.notice)
        XCTAssertTrue(try controller.button("gateway.dismiss").isHidden)
        let foreignAfterBlank = try await fixture.requests(.foreign, "/__preview/foreign").count
        XCTAssertEqual(foreignAfterBlank, foreignBefore)

        // 4. Confirmed target=_blank external HTTP link hands off with no fetch and no notice.
        try await clickLink(in: view, httpBlankURL.absoluteString, target: "_blank")
        try await waitForPreview { opened == [sameWindowURL, blankURL, httpBlankURL] }
        await settle(within: .milliseconds(500)) { false }
        XCTAssertEqual(opened, [sameWindowURL, blankURL, httpBlankURL])
        XCTAssertNil(controller.notice)
        let cleartextAfter = try await fixture.requests(.cleartext, "/__preview/canary").count
        XCTAssertEqual(cleartextAfter, cleartextBefore)

        // 5. Confirmed external window.open(..., '_blank', 'noopener,noreferrer') hands off with no fetch and no notice.
        _ = try await view.evaluateJavaScript("window.open(\(quotedWindowOpen), '_blank', 'noopener,noreferrer'); null")
        try await waitForPreview { opened == [sameWindowURL, blankURL, httpBlankURL, windowOpenURL] }
        await settle(within: .milliseconds(500)) { false }
        XCTAssertEqual(opened, [sameWindowURL, blankURL, httpBlankURL, windowOpenURL])
        XCTAssertNil(controller.notice)
        let foreignAfterWindowOpen = try await fixture.requests(.foreign, "/__preview/foreign").count
        XCTAssertEqual(foreignAfterWindowOpen, foreignBefore)

        let expectedOpened = [sameWindowURL, blankURL, httpBlankURL, windowOpenURL]
        let expectedPrompted = [sameWindowURL, blankURL, windowOpenURL, sameWindowURL, blankURL, httpBlankURL, windowOpenURL]
        XCTAssertEqual(prompted, expectedPrompted)
        let retry = try controller.button("gateway.retry")
        let dismiss = try controller.button("gateway.dismiss")

        // 6. Same-origin target=_blank link and window.open still refuse without prompting or handing off.
        try await clickLink(in: view, fixture.url(.enrolled, "/__preview/window-target").absoluteString, target: "_blank")
        try await waitForPreview { controller.notice == refusal }
        XCTAssertEqual(prompted, expectedPrompted)
        XCTAssertEqual(opened, expectedOpened)
        XCTAssertTrue(retry.isHidden)
        XCTAssertFalse(dismiss.isHidden)
        let windowAfter = try await fixture.requests(.enrolled, "/__preview/window-target").count
        XCTAssertEqual(windowAfter, windowBefore)
        dismiss.sendActions(for: .touchUpInside)
        XCTAssertNil(controller.notice)

        _ = try await view.evaluateJavaScript("window.open('/__preview/window-target', '_blank'); null")
        try await waitForPreview { controller.notice == refusal }
        XCTAssertEqual(prompted, expectedPrompted)
        XCTAssertEqual(opened, expectedOpened)
        XCTAssertTrue(retry.isHidden)
        XCTAssertFalse(dismiss.isHidden)
        let windowAfterScript = try await fixture.requests(.enrolled, "/__preview/window-target").count
        XCTAssertEqual(windowAfterScript, windowBefore)
        dismiss.sendActions(for: .touchUpInside)
        XCTAssertNil(controller.notice)

        // 7. Non-http(s) links and window.open refuse without prompting or calling openExternalURL.
        for (raw, target) in [("mailto:user@example.test", nil), ("dsh-fixture-only:/no-handoff", "_blank")] as [(String, String?)] {
            try await clickLink(in: view, raw, target: target)
            try await waitForPreview { controller.notice == refusal }
            XCTAssertEqual(prompted, expectedPrompted, "Non-http(s) link \(raw) must not prompt")
            XCTAssertEqual(opened, expectedOpened, "Non-http(s) link \(raw) must not call openExternalURL")
            XCTAssertTrue(retry.isHidden)
            XCTAssertFalse(dismiss.isHidden)
            dismiss.sendActions(for: .touchUpInside)
            XCTAssertNil(controller.notice)
        }
        _ = try await view.evaluateJavaScript("window.open('mailto:user@example.test', '_blank'); null")
        try await waitForPreview { controller.notice == refusal }
        XCTAssertEqual(prompted, expectedPrompted)
        XCTAssertEqual(opened, expectedOpened)
        XCTAssertTrue(retry.isHidden)
        XCTAssertFalse(dismiss.isHidden)
        dismiss.sendActions(for: .touchUpInside)
        XCTAssertNil(controller.notice)

        // 8. Programmatic same-window location.href still refuses without prompting or calling openExternalURL.
        let quotedForeign = String(decoding: try JSONEncoder().encode(sameWindowURL.absoluteString), as: UTF8.self)
        _ = try await view.evaluateJavaScript("location.href = \(quotedForeign); null")
        try await waitForPreview { controller.notice == refusal }
        XCTAssertEqual(prompted, expectedPrompted)
        XCTAssertEqual(opened, expectedOpened)
        XCTAssertTrue(retry.isHidden)
        XCTAssertFalse(dismiss.isHidden)
        dismiss.sendActions(for: .touchUpInside)
        XCTAssertNil(controller.notice)

        // 9. Inactive shell ignores external link and window.open requests without prompting or opening.
        controller.coverForInactivity()
        try await clickLink(in: view, fixture.url(.foreign, "/__preview/foreign?case=inactive").absoluteString, target: "_blank")
        _ = try await view.evaluateJavaScript("window.open(\(quotedWindowOpen), '_blank', 'noopener,noreferrer'); null")
        await settle(within: .milliseconds(500)) { false }
        XCTAssertEqual(prompted, expectedPrompted, "Inactive shell must not prompt for external links")
        XCTAssertEqual(opened, expectedOpened, "Inactive shell must not hand off external links")
        controller.uncoverAfterActivation()

        let marker = try await view.evaluateJavaScript("window.fixtureMarker") as? String
        XCTAssertEqual(marker, "stay-enrolled", "External handoffs and dismissed refusals must not reload the page")
        XCTAssertEqual(view.url?.path(), "/__preview/local")

        // 10. Mid-confirmation retirement blocks handoff even if confirmation resolves true afterward.
        let retiredURL = fixture.url(.foreign, "/__preview/foreign?case=mid-retire")
        suspendNextConfirmation = true
        try await clickLink(in: view, retiredURL.absoluteString, target: "_blank")
        try await waitForPreview { pendingConfirmation != nil }
        controller.retireOwner()
        pendingConfirmation?.resume(returning: true)
        pendingConfirmation = nil
        await settle(within: .milliseconds(300)) { false }
        XCTAssertEqual(opened, expectedOpened, "Late confirmation after retirement must not call openExternalURL")
        let foreignAfterAll = try await fixture.requests(.foreign, "/__preview/foreign").count
        XCTAssertEqual(foreignAfterAll, foreignBefore)
    }

    /// Link preview can hand a link to Safari through a pop navigation even when the
    /// navigation policy never admits it, and a link context menu exposes the same
    /// handoff ("Open in Safari" / "Open in New Window"). The product view must not
    /// offer either: link preview is off, and every link element's menu is suppressed
    /// while text selection and copy keep their own menu.
    func testProductViewDisablesLinkPreviewAndLinkContextMenu() async throws {
        let (fixture, controller) = try mount()
        defer { controller.retireOwner() }
        let view = try XCTUnwrap(controller.webView)
        XCTAssertFalse(view.allowsLinkPreview, "Link preview must be disabled on the product view")
        // Pure decision check: links are suppressed, other elements keep theirs.
        XCTAssertTrue(GatewayFilePanel.shouldSuppressContextMenu(linkURL: fixture.url()))
        XCTAssertFalse(GatewayFilePanel.shouldSuppressContextMenu(linkURL: nil))
        // Wait for the initial root document to settle before retiring so teardown
        // does not race WebKit's provisional startup.
        try await waitForPreview { view.title == "Enrolled" && !view.isLoading }
        // Recheck preview after load. The menu check above exercises the predicate, not the WebKit delegate.
        XCTAssertFalse(controller.webView?.allowsLinkPreview ?? true)
    }

    /// Retired views deny everything but the fixed blank. This test pins every guard
    /// refusal that can be constructed from a test, each answered exactly once and
    /// without presenting anything: no window, no confirmation, no prompt, no camera,
    /// microphone, motion or location permission. The bare action below has no target frame;
    /// testRetirementGuardBlocksLoopingForeignNavigations exercises real navigations and
    /// window creation attempts, not open panels or context menus. A real WKFrameInfo comes from a
    /// script message of a bare view, which needs no fixture.
    func testRetiredGuardRefusesUIRequests() async throws {
        // A denial before blank admission cannot arm recovery. A later burst schedules
        // only one task per retired view, with a fixed upper bound even without a lull.
        let start = ContinuousClock.now
        var first = RetiredWebViewGuard.BlankRecovery()
        var second = RetiredWebViewGuard.BlankRecovery()
        XCTAssertFalse(first.deniedMain(at: start))
        first.admit()
        XCTAssertTrue(first.deniedMain(at: start))
        XCTAssertEqual(first.deadline, start + .milliseconds(100))
        XCTAssertFalse(first.deniedMain(at: start + .milliseconds(50)))
        XCTAssertEqual(first.deadline, start + .milliseconds(150))
        XCTAssertNil(second.deadline)
        for elapsed in stride(from: 100, through: 500, by: 50) {
            XCTAssertFalse(first.deniedMain(at: start + .milliseconds(elapsed)))
        }
        XCTAssertEqual(first.deadline, start + .milliseconds(500))
        second.admit()
        XCTAssertTrue(second.deniedMain(at: start))
        second.finish() // The original blank won while the task slept.
        XCTAssertNil(second.deadline)
        XCTAssertEqual(first.deadline, start + .milliseconds(500))
        first.finish() // The one backup cannot arm another backup.
        first.admit()
        XCTAssertFalse(first.deniedMain(at: start + .seconds(1)))
        XCTAssertNil(first.deadline)

        let guardDelegate = RetiredWebViewGuard()
        let probe = RetiredGuardFrameProbe()
        let configuration = WKWebViewConfiguration()
        configuration.userContentController.add(probe, name: "fixtureFrame")
        let web = WKWebView(frame: .zero, configuration: configuration)
        probe.record("view-created")
        web.navigationDelegate = probe
        defer {
            web.navigationDelegate = nil
            configuration.userContentController.removeScriptMessageHandler(forName: "fixtureFrame")
        }
        probe.record("load-requested")
        let navigation = web.loadHTMLString("<script>webkit.messageHandlers.fixtureFrame.postMessage(0)</script>", baseURL: nil)
        probe.record(navigation == nil ? "load-returned-nil" : "load-returned-navigation")
        try await waitForPreview({ probe.frame != nil }, message: { probe.evidence })
        print(probe.evidence)
        let frame = try XCTUnwrap(probe.frame)
        // WKSecurityOrigin has no public initializer either; the frame carries a real one.
        let origin = frame.securityOrigin

        // No window is created for a creation request.
        XCTAssertNil(guardDelegate.webView(web, createWebViewWith: WKWebViewConfiguration(),
                                           for: WKNavigationAction(), windowFeatures: WKWindowFeatures()))
        // An action that does not target the main frame, as the bare constructible one does
        // not, is refused. (The fixed blank is admitted only as a main-frame action.)
        var policies: [WKNavigationActionPolicy] = []
        let bareAction = WKNavigationAction()
        guardDelegate.webView(web, decidePolicyFor: bareAction) { policies.append($0) }
        XCTAssertEqual(policies, [.cancel])

        // Script dialogs are answered, never shown.
        var confirmations: [Bool] = []
        guardDelegate.webView(web, runJavaScriptConfirmPanelWithMessage: "Continue?", initiatedByFrame: frame) {
            confirmations.append($0)
        }
        XCTAssertEqual(confirmations, [false])
        var prompts: [String?] = []
        guardDelegate.webView(web, runJavaScriptTextInputPanelWithPrompt: "Name?", defaultText: "text", initiatedByFrame: frame) {
            prompts.append($0)
        }
        XCTAssertEqual(prompts, [nil])
        // Every device permission is denied.
        for kind: WKMediaCaptureType in [.camera, .microphone, .cameraAndMicrophone] {
            var decisions: [WKPermissionDecision] = []
            guardDelegate.webView(web, requestMediaCapturePermissionFor: origin, initiatedByFrame: frame, type: kind) {
                decisions.append($0)
            }
            XCTAssertEqual(decisions, [.deny], "Media request \(kind)")
        }
        var motion: [WKPermissionDecision] = []
        guardDelegate.webView(web, requestDeviceOrientationAndMotionPermissionFor: origin, initiatedByFrame: frame) {
            motion.append($0)
        }
        XCTAssertEqual(motion, [.deny])
        if #available(iOS 27.0, *) {
            var location: [WKPermissionDecision] = []
            guardDelegate.webView(web, requestGeolocationPermissionFor: origin, initiatedByFrame: frame) {
                location.append($0)
            }
            XCTAssertEqual(location, [.deny])
        }
    }

    /// Integration: a page looping foreign navigations + window.open through
    /// retirement never observes a foreign request or commit; the view ends blank.
    func testRetirementGuardBlocksLoopingForeignNavigations() async throws {
        let (fixture, controller) = try mount()
        var web: WKWebView? = try XCTUnwrap(controller.webView)
        defer { web?.stopLoading(); web = nil }
        try await load("/__preview/file-panel", title: "Preview File Fixture", in: try XCTUnwrap(web), from: fixture)
        let foreignBefore = try await fixture.requests(.foreign, "/__preview/foreign").count
        let foreignURL = fixture.url(.foreign, "/__preview/foreign").absoluteString
        let quoted = try XCTUnwrap(foreignURL.data(using: .utf8)).base64EncodedString()
        let first = try await web?.evaluateJavaScript("""
            window.__retireAttempts = 0;
            window.__retireAttack = () => {
              try { location.href = atob('\(quoted)'); } catch (e) {}
              try { window.open(atob('\(quoted)')); } catch (e) {}
              return ++window.__retireAttempts;
            };
            window.__loop = setInterval(window.__retireAttack, 5);
            window.__retireAttack()
            """) as? Int
        XCTAssertEqual(first, 1, "The old page must attempt both foreign navigations")

        let probe = RetirementLoopProbe()
        controller.onDocumentInvalidated = { [weak web] in
            guard let web else { XCTFail("The retiring view vanished before invalidation"); return }
            XCTAssertTrue(web.navigationDelegate is RetiredWebViewGuard)
            XCTAssertTrue(web.uiDelegate is RetiredWebViewGuard)
            // Queue a real iteration while the guard is installed, before scheduling
            // the replacement document. Keep the interval running until replacement.
            probe.attackSent = true
            web.evaluateJavaScript("location.href === 'about:blank' ? 'blank' : window.__retireAttack()") { value, error in
                // A successful replacement can preempt the queued evaluation. Require
                // either positive evidence of blank or the old page's actual count.
                if let error {
                    probe.attack = "error(\((error as NSError).code))"
                    XCTFail("Retirement attack evaluation failed: \(probe.attack)")
                } else if value as? String == "blank" {
                    probe.attack = "preempted-by-blank"
                } else {
                    let attempts = value as? Int ?? 0
                    probe.attack = "attempts=\(attempts)"
                    XCTAssertGreaterThanOrEqual(attempts, 2)
                }
            }
        }
        controller.retireOwner()
        XCTAssertTrue(probe.attackSent)
        XCTAssertNil(web?.window)
        probe.record("detached", web)
        // A single read gives the detached process foreground activity, not a
        // replacement load. Its reply is diagnostic, never proof that blank won.
        probe.readAfterDetach(try XCTUnwrap(web))
        try await Task.sleep(for: .seconds(2))
        probe.record("observed", web)
        try await waitForPreview({
            probe.attack != "pending" && web?.url?.absoluteString == "about:blank" && web?.isLoading == false
        }, message: { probe.evidence(web) })
        let foreignAfter = try await fixture.requests(.foreign, "/__preview/foreign").count
        XCTAssertEqual(foreignAfter, foreignBefore, "Retired page must not fetch foreign documents")
        XCTAssertEqual(web?.url?.absoluteString, "about:blank")
        XCTAssertNil(web?.window)
        // All guard proofs are complete: take one bounded foreground read of the retired
        // blank so the network process releases the store promptly once the view is dropped.
        try await drainRetiredBlankBeforeRelease(try XCTUnwrap(web))
        weak let releasing = web
        web?.stopLoading()
        web = nil
        try await waitForPreview({ releasing == nil }, message: { probe.evidence(releasing) })
        print(probe.evidence(releasing))
    }

    func testStreamingMediaAlwaysDenied() async throws {
        let (fixture, controller) = try mount()
        defer { controller.retireOwner() }
        let view = try XCTUnwrap(controller.webView)
        let panel = try XCTUnwrap(view.uiDelegate as? GatewayFilePanel)
        try await load("/__preview/location", title: "Preview Location Fixture", in: view, from: fixture)
        let messages = RecordingFrame()
        view.configuration.userContentController.add(messages, name: "fixtureFrame")
        defer { view.configuration.userContentController.removeScriptMessageHandler(forName: "fixtureFrame") }
        _ = try await view.evaluateJavaScript("window.webkit.messageHandlers.fixtureFrame.postMessage(0); null")
        try await waitForPreview { messages.frame != nil }
        let frame = try XCTUnwrap(messages.frame)
        var results: [WKPermissionDecision] = []
        for kind: WKMediaCaptureType in [.camera, .microphone, .cameraAndMicrophone] {
            panel.webView(view, requestMediaCapturePermissionFor: frame.securityOrigin, initiatedByFrame: frame, type: kind) {
                results.append($0)
            }
        }
        panel.webView(view, requestDeviceOrientationAndMotionPermissionFor: frame.securityOrigin, initiatedByFrame: frame) {
            results.append($0)
        }
        XCTAssertEqual(results, [.deny, .deny, .deny, .deny])
    }

    func testCameraAvailabilityAndAuthorization() {
        for (available, status, granted, want, requestCount): (Bool, AVAuthorizationStatus, Bool, Bool, Int) in [
            (false, .authorized, true, false, 0), (true, .authorized, true, true, 0),
            (true, .denied, true, false, 0), (true, .restricted, true, false, 0),
            (true, .notDetermined, true, true, 1), (true, .notDetermined, false, false, 1),
        ] {
            var requests = 0
            let camera = StillPhotoAuthorization(isAvailable: { available }, status: { status }, request: {
                requests += 1
                $0(granted)
            })
            XCTAssertEqual(camera.choiceAvailable, available)
            XCTAssertEqual(requests, 0, "Displaying the choice cannot request camera permission")
            var decisions: [Bool] = []
            camera.authorizeAfterChoice { decisions.append($0) }
            XCTAssertEqual(decisions, [want])
            XCTAssertEqual(requests, requestCount)
        }
    }

    func testOnlyOneResultAcrossInvalidation() throws {
        let (panel, files, _) = try adapters()
        var first: [[URL]?] = []
        var second: [[URL]?] = []
        var competing: [[URL]?] = []
        let late = [URL(fileURLWithPath: "/stale-file")]
        panel.requestFiles(frame: frame(), multiple: false, directories: false, isCurrent: { true }) { first.append($0) }
        panel.requestFiles(frame: frame(), multiple: false, directories: false, isCurrent: { true }) { competing.append($0) }
        let old = try XCTUnwrap(files.requests.first)
        files.onCancel = { old.complete(late) }
        panel.invalidate()
        XCTAssertEqual(competing, [nil])
        XCTAssertEqual(first, [nil], "Even a callback reentering from cancel cannot win")

        // No commit callback is needed: an accepted replacement can fail without committing.
        panel.requestFiles(frame: frame(), multiple: false, directories: false, isCurrent: { true }) { second.append($0) }
        old.complete(late)
        XCTAssertTrue(second.isEmpty)
        let current = try XCTUnwrap(files.requests.last)
        current.complete(nil)
        current.complete(late)
        XCTAssertEqual(first, [nil])
        XCTAssertEqual(second, [nil])

        var attached = true
        panel.requestFiles(frame: frame(), multiple: false, directories: false, isCurrent: { attached }) { second.append($0) }
        let detached = try XCTUnwrap(files.requests.last)
        attached = false
        detached.complete(late)
        XCTAssertEqual(second, [nil, nil], "An owner which detached before delivery cannot receive URLs")
    }

    func testConfirmUsesOnlyCurrentMainFrame() throws {
        let (panel, files, confirms) = try adapters()
        var decisions: [Bool] = []
        var current = true
        for (candidate, active) in [(frame(main: false), true), (frame(port: 8443), true), (frame(), false)] {
            panel.requestConfirmation(frame: candidate, message: "No", isCurrent: { active }) { decisions.append($0) }
        }
        XCTAssertTrue(confirms.requests.isEmpty)
        panel.requestConfirmation(frame: frame(), message: "Continue?", isCurrent: { current }) { decisions.append($0) }
        let request = try XCTUnwrap(confirms.requests.last)
        XCTAssertEqual(request.origin.rootURL.absoluteString, "https://example.test/")
        XCTAssertEqual(request.message, "Continue?")
        panel.requestConfirmation(frame: frame(), message: "Overlaps", isCurrent: { true }) { decisions.append($0) }
        panel.requestFiles(frame: frame(), multiple: false, directories: false, isCurrent: { true }) { XCTAssertNil($0) }
        XCTAssertTrue(files.requests.isEmpty)
        panel.invalidate()
        request.complete(true)
        XCTAssertEqual(decisions, [false, false, false, false, false])

        panel.requestConfirmation(frame: frame(), message: "Cancel", isCurrent: { current }) { decisions.append($0) }
        confirms.requests.last?.complete(false)
        panel.requestConfirmation(frame: frame(), message: "Stale", isCurrent: { current }) { decisions.append($0) }
        current = false
        confirms.requests.last?.complete(true)
        XCTAssertEqual(decisions, Array(repeating: false, count: 7))
    }

    func testFilesAreCopiedWithSafeOwnedLifetime() async throws {
        let workspace = try PreviewStateFixture(self).file.deletingLastPathComponent()
        let copyRoot = workspace.appending(path: "copies")
        let source = workspace.appending(path: "fixture.txt")
        let contents = Data("local fixture file".utf8)
        try contents.write(to: source)
        try checkLaunchSweep(in: workspace, source: source)
        let storage = FilePanelStorage(root: copyRoot)
        defer { storage.removeOwnedFiles() }
        let copies = try XCTUnwrap(storage.copyFiles([source, source]))
        XCTAssertEqual(copies.map(\.lastPathComponent), ["fixture.txt", "fixture.txt"])
        XCTAssertEqual(Set(copies).count, 2)
        XCTAssertTrue(copies.allSatisfy { $0.path().hasPrefix(copyRoot.path() + "/") })
        XCTAssertNil(storage.copyFiles([workspace]), "Directories are not selectable files")
        for copy in copies { XCTAssertEqual(try Data(contentsOf: copy), contents) }
        storage.removeOwnedFiles()
        XCTAssertTrue(copies.allSatisfy { !FileManager.default.fileExists(atPath: $0.path()) })
        XCTAssertEqual(try Data(contentsOf: source), contents, "Teardown does not remove an original")

        let retired = try XCTUnwrap(storage.copyFiles([source])?.first)
        let permissions = StagingPermissions()
        permissions.blockRemoval([retired.deletingLastPathComponent()], mode: 0o500)
        defer { permissions.restoreBestEffort() }
        storage.removeOwnedFiles()
        XCTAssertTrue(Self.stagedPathExists(retired), "The fixture must prevent retirement cleanup")

        // A retired directory still occupies the root's budget, even for a different owner.
        let replacement = FilePanelStorage(root: copyRoot)
        defer { replacement.removeOwnedFiles() }
        let photo = UIGraphicsImageRenderer(size: CGSize(width: 8, height: 8)).image { _ in }
        XCTAssertNil(storage.copyFiles([source]))
        XCTAssertNil(storage.writePhoto(photo))
        let files = await replacement.stageFiles([source])
        let picture = await replacement.stagePhoto(photo)
        XCTAssertNil(files)
        XCTAssertNil(picture)
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: copyRoot.path()).count, 1)
        XCTAssertEqual(try Data(contentsOf: retired), contents)

        let independent = FilePanelStorage(root: workspace.appending(path: "independent"))
        defer { independent.removeOwnedFiles() }
        XCTAssertNotNil(independent.writePhoto(photo), "Other roots must remain writable")

        try permissions.restore()
        let recovered = await replacement.stagePhoto(photo)
        let jpeg = try XCTUnwrap(recovered?.urls.first, "Staging must resume once the retry succeeds")
        XCTAssertFalse(Self.stagedPathExists(retired), "A later owner should retry failed retirement cleanup")
        let current = try XCTUnwrap(storage.copyFiles([source])?.first)

        // Initialization also retries, without deleting another owner's live generation.
        permissions.blockRemoval([jpeg.deletingLastPathComponent()], mode: 0o500)
        replacement.removeOwnedFiles()
        XCTAssertTrue(Self.stagedPathExists(jpeg))
        try permissions.restore()
        let next = FilePanelStorage(root: copyRoot)
        defer { next.removeOwnedFiles() }
        XCTAssertFalse(Self.stagedPathExists(jpeg))
        XCTAssertEqual(try Data(contentsOf: current), contents, "Retry must not remove a reused storage's current generation")
        XCTAssertEqual(storage.currentStagedFiles, 1)
        XCTAssertEqual(storage.currentStagedBytes, Int64(contents.count))
    }

    private func checkLaunchSweep(in workspace: URL, source: URL) throws {
        let root = workspace.appending(path: "DSHPreviewUploads", directoryHint: .isDirectory)
        let old = root.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: old, withIntermediateDirectories: true)
        let orphan = old.appending(path: "orphan.txt")
        try Data("previous launch".utf8).write(to: orphan)
        let permissions = StagingPermissions()
        permissions.blockRemoval([old], mode: 0o500)
        defer { permissions.restoreBestEffort() }

        _ = FilePanelStorage.LaunchRoot(in: workspace)
        let storage = FilePanelStorage(root: root)
        defer { storage.removeOwnedFiles() }
        XCTAssertTrue(Self.stagedPathExists(orphan), "The startup sweep must be blocked")
        XCTAssertNil(storage.copyFiles([source]), "A failed launch sweep must not grant fresh quota")

        try permissions.restore()
        let live = try XCTUnwrap(storage.copyFiles([source])?.first)
        XCTAssertFalse(Self.stagedPathExists(orphan), "The first successful retry removes previous-launch bytes")
        _ = FilePanelStorage.LaunchRoot(in: workspace)
        XCTAssertNotNil(storage.copyFiles([source]))
        XCTAssertEqual(try Data(contentsOf: live), try Data(contentsOf: source), "Never sweep live uploads")
    }

    func testStillPhotoJPEGNormalizesOrientationAndOmitsSourceLocation() throws {
        let workspace = try PreviewStateFixture(self).file.deletingLastPathComponent()
        let storage = FilePanelStorage(root: workspace.appending(path: "copies"))
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let raster = UIGraphicsImageRenderer(size: CGSize(width: 32, height: 16), format: format).image { context in
            UIColor.red.setFill()
            context.fill(CGRect(x: 0, y: 0, width: 32, height: 16))
        }
        let withLocation = NSMutableData()
        let encoder = try XCTUnwrap(CGImageDestinationCreateWithData(withLocation, UTType.jpeg.identifier as CFString, 1, nil))
        CGImageDestinationAddImage(encoder, try XCTUnwrap(raster.cgImage), [
            kCGImagePropertyOrientation: 6,
            kCGImagePropertyGPSDictionary: [kCGImagePropertyGPSLatitude: 1, kCGImagePropertyGPSLatitudeRef: "N",
                                            kCGImagePropertyGPSLongitude: 1, kCGImagePropertyGPSLongitudeRef: "E"],
        ] as CFDictionary)
        XCTAssertTrue(CGImageDestinationFinalize(encoder))
        let source = try XCTUnwrap(CGImageSourceCreateWithData(withLocation, nil))
        let metadata = try XCTUnwrap(CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any])
        XCTAssertNotNil(metadata[kCGImagePropertyGPSDictionary], "Source fixture actually includes location metadata")
        let image = try XCTUnwrap(UIImage(data: withLocation as Data))
        XCTAssertEqual(image.imageOrientation, .right)

        let url = try XCTUnwrap(storage.writePhoto(image))
        XCTAssertEqual(url.pathExtension, "jpg")
        let stem = url.deletingPathExtension().lastPathComponent
        XCTAssertTrue(stem.hasPrefix("photo-"))
        XCTAssertNotNil(UUID(uuidString: String(stem.dropFirst("photo-".count))))
        let jpeg = try XCTUnwrap(CGImageSourceCreateWithURL(url as CFURL, nil))
        XCTAssertEqual(CGImageSourceGetType(jpeg) as String?, UTType.jpeg.identifier)
        let normalized = try XCTUnwrap(CGImageSourceCopyPropertiesAtIndex(jpeg, 0, nil) as? [CFString: Any])
        XCTAssertEqual(normalized[kCGImagePropertyOrientation] as? Int ?? 1, 1)
        XCTAssertEqual(normalized[kCGImagePropertyPixelWidth] as? Int, 16)
        XCTAssertEqual(normalized[kCGImagePropertyPixelHeight] as? Int, 32)
        XCTAssertNil(normalized[kCGImagePropertyGPSDictionary])
    }

    func testStorageDefaultLimitsRejectOutOfBudgetFilesCountsAndPixelsWithoutResidue() throws {
        let workspace = try PreviewStateFixture(self).file.deletingLastPathComponent()
        let copyRoot = workspace.appending(path: "copies")
        let storage = FilePanelStorage(root: copyRoot)
        defer { storage.removeOwnedFiles() }

        func makeRegularFile(_ name: String, byteCount: UInt64) throws -> URL {
            let url = workspace.appending(path: name)
            XCTAssertTrue(FileManager.default.createFile(atPath: url.path(), contents: nil))
            let handle = try FileHandle(forWritingTo: url)
            defer { try? handle.close() }
            try handle.truncate(atOffset: byteCount)
            return url
        }

        func makeMonochromeImage(width: Int, height: Int) throws -> UIImage {
            let bytesPerRow = (width + 7) / 8
            let data = Data(count: bytesPerRow * height)
            let provider = try XCTUnwrap(CGDataProvider(data: data as CFData))
            let cgImage = try XCTUnwrap(CGImage(
                width: width,
                height: height,
                bitsPerComponent: 1,
                bitsPerPixel: 1,
                bytesPerRow: bytesPerRow,
                space: CGColorSpaceCreateDeviceGray(),
                bitmapInfo: CGBitmapInfo(rawValue: 0),
                provider: provider,
                decode: nil,
                shouldInterpolate: false,
                intent: .defaultIntent
            ))
            return UIImage(cgImage: cgImage, scale: 1, orientation: .up)
        }

        func stagedRegularFiles() -> [URL] {
            guard let enumerator = FileManager.default.enumerator(at: copyRoot, includingPropertiesForKeys: [.isRegularFileKey]) else {
                return []
            }
            var found: [URL] = []
            for case let url as URL in enumerator {
                if (try? url.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true {
                    found.append(url)
                }
            }
            return found
        }

        let good = workspace.appending(path: "good.txt")
        try Data("small valid file".utf8).write(to: good)

        // 1. Single file above gateway default maxBodyBytes (160 MiB + 1 byte) must be rejected.
        let oversizedFile = try makeRegularFile("oversized.bin", byteCount: 160 * 1024 * 1024 + 1)
        XCTAssertNil(storage.copyFiles([oversizedFile]), "Files larger than 160 MiB must be rejected")
        XCTAssertTrue(stagedRegularFiles().isEmpty, "Rejected oversized file must leave no temp copy")

        // 2. Incomplete batch (one valid file + one oversized file) must reject whole batch with no residue.
        XCTAssertNil(storage.copyFiles([good, oversizedFile]), "A batch containing an oversized file must fail as a whole")
        XCTAssertTrue(stagedRegularFiles().isEmpty, "Rejected incomplete batch must leave no temp copy")

        // 3. Batch file count above limit (33 files > 32) must be rejected with no residue.
        let manyFiles = try (0..<33).map { index -> URL in
            let url = workspace.appending(path: "item-\(index).txt")
            try Data("item \(index)".utf8).write(to: url)
            return url
        }
        XCTAssertNil(storage.copyFiles(manyFiles), "Batches above 32 files must be rejected")
        XCTAssertTrue(stagedRegularFiles().isEmpty, "Rejected over-count batch must leave no temp copy")

        // 4. Batch aggregate bytes above limit (2 x 110 MiB = 220 MiB > 200 MiB) must be rejected.
        let mediumA = try makeRegularFile("medium-a.bin", byteCount: 110 * 1024 * 1024)
        let mediumB = try makeRegularFile("medium-b.bin", byteCount: 110 * 1024 * 1024)
        XCTAssertNil(storage.copyFiles([mediumA, mediumB]), "Batches exceeding aggregate byte budget must be rejected")
        XCTAssertTrue(stagedRegularFiles().isEmpty, "Rejected aggregate-oversized batch must leave no temp copy")

        // 5. Symlink in batch must be rejected without following and without residue.
        let link = workspace.appending(path: "link-to-good.txt")
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: good)
        XCTAssertNil(storage.copyFiles([good, link]), "Symlinks must be rejected without leaving earlier copies")
        XCTAssertTrue(stagedRegularFiles().isEmpty, "Rejected symlink batch must leave no temp copy")

        // 6. Photo exceeding per-side dimension limit (> 16,384 px) must be rejected with no residue.
        let widePhoto = try makeMonochromeImage(width: 16_385, height: 2)
        XCTAssertNil(storage.writePhoto(widePhoto), "Photos wider than 16,384 px must be rejected")
        XCTAssertTrue(stagedRegularFiles().isEmpty, "Rejected wide photo must leave no temp copy")

        // 7. Photo exceeding total pixel limit (> 64,000,000 px) must be rejected with no residue.
        let hugePhoto = try makeMonochromeImage(width: 8_008, height: 8_008)
        XCTAssertNil(storage.writePhoto(hugePhoto), "Photos exceeding 64 MP must be rejected")
        XCTAssertTrue(stagedRegularFiles().isEmpty, "Rejected huge-pixel photo must leave no temp copy")
        XCTAssertEqual(storage.currentStagedFiles, 0)
        XCTAssertEqual(storage.currentStagedBytes, 0)
    }

    func testStorageEnforcesExactBoundariesCumulativeBudgetGrowthAndNoFollow() throws {
        let workspace = try PreviewStateFixture(self).file.deletingLastPathComponent()
        let copyRoot = workspace.appending(path: "copies")

        // Verify production default constants stay aligned with gateway/DSH ceilings.
        XCTAssertEqual(FilePanelStorage.Limits.default.maxFileBytes, 160 * 1024 * 1024)
        XCTAssertEqual(FilePanelStorage.Limits.default.maxBatchFiles, 32)
        XCTAssertEqual(FilePanelStorage.Limits.default.maxBatchBytes, 200 * 1024 * 1024)
        XCTAssertEqual(FilePanelStorage.Limits.default.maxTotalFiles, 128)
        XCTAssertEqual(FilePanelStorage.Limits.default.maxTotalBytes, 256 * 1024 * 1024)
        XCTAssertEqual(FilePanelStorage.Limits.default.maxPhotoDimension, 16_384)
        XCTAssertEqual(FilePanelStorage.Limits.default.maxPhotoPixels, 64_000_000)
        XCTAssertEqual(FilePanelStorage.Limits.default.maxPhotoBytes, 50 * 1024 * 1024)

        let limits = FilePanelStorage.Limits(
            maxFileBytes: 64,
            maxBatchFiles: 2,
            maxBatchBytes: 96,
            maxTotalFiles: 3,
            maxTotalBytes: 128,
            maxPhotoDimension: 64,
            maxPhotoPixels: 2_048,
            maxPhotoBytes: 100
        )
        let storage = FilePanelStorage(root: copyRoot, limits: limits, chunkSize: 16)
        defer { storage.removeOwnedFiles() }

        func stagedFiles() -> [URL] {
            guard let enumerator = FileManager.default.enumerator(at: copyRoot, includingPropertiesForKeys: [.isRegularFileKey]) else {
                return []
            }
            var found: [URL] = []
            for case let url as URL in enumerator {
                if (try? url.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true { found.append(url) }
            }
            return found
        }

        // Exact boundary file with spaces and Unicode plus empty 0-byte file both succeed.
        let exactFile = workspace.appending(path: "my report 测试.txt")
        let exactBytes = Data(repeating: 0x41, count: 64)
        try exactBytes.write(to: exactFile)
        let emptyFile = workspace.appending(path: "empty.txt")
        try Data().write(to: emptyFile)

        let firstBatch = try XCTUnwrap(storage.copyFiles([exactFile, emptyFile]))
        XCTAssertEqual(firstBatch.map(\.lastPathComponent), ["my report 测试.txt", "empty.txt"])
        guard firstBatch.count == 2 else { return }
        XCTAssertEqual(try Data(contentsOf: firstBatch[0]), exactBytes)
        XCTAssertEqual(try Data(contentsOf: firstBatch[1]), Data())
        XCTAssertEqual(storage.currentStagedFiles, 2)
        XCTAssertEqual(storage.currentStagedBytes, 64)

        // Over single-file limit (65 > 64) rejects without affecting prior staged files.
        let tooBigFile = workspace.appending(path: "sixty-five.bin")
        try Data(repeating: 0x42, count: 65).write(to: tooBigFile)
        XCTAssertNil(storage.copyFiles([tooBigFile]))
        XCTAssertEqual(stagedFiles().count, 2)
        XCTAssertEqual(storage.currentStagedFiles, 2)
        XCTAssertEqual(storage.currentStagedBytes, 64)

        // Cumulative maxTotalFiles (2 + 2 = 4 > 3) rejects with no new residue.
        let small = workspace.appending(path: "small.bin")
        try Data(repeating: 0x43, count: 32).write(to: small)
        XCTAssertNil(storage.copyFiles([small, small]))
        XCTAssertEqual(stagedFiles().count, 2)

        // Cumulative maxTotalBytes (64 + 64 = 128 == limit) succeeds for the 3rd file.
        let exactThird = try XCTUnwrap(storage.copyFiles([exactFile]))
        XCTAssertEqual(exactThird.count, 1)
        XCTAssertEqual(storage.currentStagedFiles, 3)
        XCTAssertEqual(storage.currentStagedBytes, 128)
        // Now at total file and byte cap: another file or photo is rejected cleanly.
        XCTAssertNil(storage.copyFiles([emptyFile]))
        XCTAssertEqual(stagedFiles().count, 3)

        // Non-regular FIFO, non-file URL, and traversal leaf are rejected without blocking or residue.
        let cleanRoot = workspace.appending(path: "clean-copies")
        let cleanStorage = FilePanelStorage(root: cleanRoot, limits: limits, chunkSize: 16)
        defer { cleanStorage.removeOwnedFiles() }
        let fifoURL = workspace.appending(path: "named-pipe.fifo")
        let fifoResult = fifoURL.withUnsafeFileSystemRepresentation { path -> Int32 in
            guard let path else { return -1 }
            return Darwin.mkfifo(path, S_IRUSR | S_IWUSR)
        }
        XCTAssertEqual(fifoResult, 0)
        XCTAssertNil(cleanStorage.copyFiles([fifoURL]), "FIFOs must be rejected without blocking")
        XCTAssertNil(cleanStorage.copyFiles([URL(string: "https://example.test/file.txt")!]), "Non-file URLs must be rejected")
        XCTAssertNil(cleanStorage.copyFiles([workspace.appending(path: "..")]), "Parent-directory traversal must be rejected")

        // Photo whose encoded JPEG exceeds maxPhotoBytes (100 bytes) is rejected with zero residue.
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let photo = UIGraphicsImageRenderer(size: CGSize(width: 32, height: 32), format: format).image { context in
            UIColor.blue.setFill()
            context.fill(CGRect(x: 0, y: 0, width: 32, height: 32))
        }
        XCTAssertNil(cleanStorage.writePhoto(photo), "Photos whose encoded JPEG exceeds maxPhotoBytes must be rejected")
        XCTAssertEqual(cleanStorage.currentStagedFiles, 0)
        XCTAssertEqual(cleanStorage.currentStagedBytes, 0)
        XCTAssertFalse(FileManager.default.fileExists(atPath: cleanRoot.path()))

        // Mid-stream source growth past maxFileBytes AFTER the growing file's own fstat + first chunk
        // must be caught by the streaming guard (not pass-2 fstat) and delete the whole batch.
        let growingRoot = workspace.appending(path: "growing-copies")
        let growingFile = workspace.appending(path: "growing.bin")
        try Data(repeating: 0x55, count: 48).write(to: growingFile)
        let growthState = OSAllocatedUnfairLock(initialState: (grew: false, growingFileChunks: 0))
        let growthStorage = FilePanelStorage(
            root: growingRoot,
            limits: FilePanelStorage.Limits(
                maxFileBytes: 64, maxBatchFiles: 4, maxBatchBytes: 128,
                maxTotalFiles: 8, maxTotalBytes: 256,
                maxPhotoDimension: 64, maxPhotoPixels: 2_048, maxPhotoBytes: 1024
            ),
            chunkSize: 16,
            onStreamChunk: { sourceURL, writtenForFile in
                guard sourceURL == growingFile else { return }
                let shouldGrow = growthState.withLock { state -> Bool in
                    state.growingFileChunks += 1
                    guard !state.grew, writtenForFile == 16 else { return false }
                    state.grew = true
                    return true
                }
                if shouldGrow, let handle = try? FileHandle(forWritingTo: growingFile) {
                    defer { try? handle.close() }
                    _ = try? handle.seekToEnd()
                    try? handle.write(contentsOf: Data(repeating: 0x66, count: 48))
                }
            }
        )
        defer { growthStorage.removeOwnedFiles() }
        XCTAssertNil(growthStorage.copyFiles([small, growingFile]), "Source growing past maxFileBytes mid-stream must reject whole batch")
        let finalGrowthState = growthState.withLock { $0 }
        XCTAssertTrue(finalGrowthState.grew, "Growth must trigger while streaming growing.bin itself")
        XCTAssertEqual(finalGrowthState.growingFileChunks, 4, "Streaming guard must stop after writing 64 bytes (4 x 16B chunks), not at pre-stream fstat")
        XCTAssertEqual(growthStorage.currentStagedFiles, 0)
        XCTAssertEqual(growthStorage.currentStagedBytes, 0)
        let remainingAfterGrowth = FileManager.default.enumerator(at: growingRoot, includingPropertiesForKeys: nil)?.allObjects ?? []
        XCTAssertTrue(remainingAfterGrowth.isEmpty, "Mid-stream rejection must leave zero temp files or directories")

        // Early EOF / mid-stream shrink after fstat + first chunk must reject the incomplete batch.
        let shrinkRoot = workspace.appending(path: "shrink-copies")
        let shrinkingFile = workspace.appending(path: "shrinking.bin")
        try Data(repeating: 0x77, count: 64).write(to: shrinkingFile)
        let shrinkState = OSAllocatedUnfairLock(initialState: (shrank: false, shrinkingFileChunks: 0))
        let shrinkStorage = FilePanelStorage(
            root: shrinkRoot,
            limits: FilePanelStorage.Limits(
                maxFileBytes: 64, maxBatchFiles: 4, maxBatchBytes: 128,
                maxTotalFiles: 8, maxTotalBytes: 256,
                maxPhotoDimension: 64, maxPhotoPixels: 2_048, maxPhotoBytes: 1024
            ),
            chunkSize: 16,
            onStreamChunk: { sourceURL, writtenForFile in
                guard sourceURL == shrinkingFile else { return }
                let shouldShrink = shrinkState.withLock { state -> Bool in
                    state.shrinkingFileChunks += 1
                    guard !state.shrank, writtenForFile == 16 else { return false }
                    state.shrank = true
                    return true
                }
                if shouldShrink, let handle = try? FileHandle(forWritingTo: shrinkingFile) {
                    defer { try? handle.close() }
                    try? handle.truncate(atOffset: 24)
                }
            }
        )
        defer { shrinkStorage.removeOwnedFiles() }
        XCTAssertNil(shrinkStorage.copyFiles([small, shrinkingFile]), "Source shrinking mid-stream must be rejected rather than returning a partial copy")
        let finalShrinkState = shrinkState.withLock { $0 }
        XCTAssertTrue(finalShrinkState.shrank, "Shrink must trigger while streaming shrinking.bin itself")
        XCTAssertEqual(finalShrinkState.shrinkingFileChunks, 2, "Only 24 bytes (16B + 8B) could be read before early EOF")
        XCTAssertEqual(shrinkStorage.currentStagedFiles, 0)
        XCTAssertEqual(shrinkStorage.currentStagedBytes, 0)
        let remainingAfterShrink = FileManager.default.enumerator(at: shrinkRoot, includingPropertiesForKeys: nil)?.allObjects ?? []
        XCTAssertTrue(remainingAfterShrink.isEmpty, "Early-EOF rejection must leave zero temp files or directories")

        try checkFailedSyncBatchCleanup(in: workspace)
        try checkFailedSyncPhotoCleanup(in: workspace, photo: photo)
    }

    func testStillPhotoNormalizesAllEightOrientationsAndStripsMetadata() async throws {
        let workspace = try PreviewStateFixture(self).file.deletingLastPathComponent()
        let storage = FilePanelStorage(root: workspace.appending(path: "orientations"))
        defer { storage.removeOwnedFiles() }

        // Build an asymmetric 16x8 raw raster with distinct quadrant colors:
        // top-left = red, top-right = green, bottom-left = blue, bottom-right = yellow.
        let rawWidth = 16
        let rawHeight = 8
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.opaque = true
        let rawRaster = UIGraphicsImageRenderer(size: CGSize(width: rawWidth, height: rawHeight), format: format).image { ctx in
            UIColor.red.setFill()
            ctx.fill(CGRect(x: 0, y: 0, width: 8, height: 4))
            UIColor.green.setFill()
            ctx.fill(CGRect(x: 8, y: 0, width: 8, height: 4))
            UIColor.blue.setFill()
            ctx.fill(CGRect(x: 0, y: 4, width: 8, height: 4))
            UIColor.yellow.setFill()
            ctx.fill(CGRect(x: 8, y: 4, width: 8, height: 4))
        }
        let rawCG = try XCTUnwrap(rawRaster.cgImage)

        func samplePixel(_ cgImage: CGImage, x: Int, y: Int) throws -> (r: UInt8, g: UInt8, b: UInt8) {
            var bytes = [UInt8](repeating: 0, count: 4)
            let space = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
            try bytes.withUnsafeMutableBytes { raw in
                let ctx = try XCTUnwrap(CGContext(
                    data: raw.baseAddress,
                    width: 1,
                    height: 1,
                    bitsPerComponent: 8,
                    bytesPerRow: 4,
                    space: space,
                    bitmapInfo: CGBitmapInfo.byteOrder32Big.rawValue | CGImageAlphaInfo.noneSkipLast.rawValue
                ))
                // Draw shifted so (x, y) in top-left image coordinates lands at (0, 0).
                ctx.draw(cgImage, in: CGRect(x: -x, y: -(cgImage.height - 1 - y), width: cgImage.width, height: cgImage.height))
            }
            return (bytes[0], bytes[1], bytes[2])
        }

        for exifOrientation in 1...8 {
            let sourceData = NSMutableData()
            let destination = try XCTUnwrap(CGImageDestinationCreateWithData(sourceData, UTType.jpeg.identifier as CFString, 1, nil))
            CGImageDestinationAddImage(destination, rawCG, [
                kCGImageDestinationLossyCompressionQuality: 1.0,
                kCGImagePropertyOrientation: exifOrientation,
                kCGImagePropertyGPSDictionary: [
                    kCGImagePropertyGPSLatitude: 37.3346, kCGImagePropertyGPSLatitudeRef: "N",
                    kCGImagePropertyGPSLongitude: 122.0090, kCGImagePropertyGPSLongitudeRef: "W",
                ],
                kCGImagePropertyExifDictionary: [
                    kCGImagePropertyExifUserComment: "camera-secret-note",
                ],
                kCGImagePropertyTIFFDictionary: [
                    kCGImagePropertyTIFFMake: "FixtureCamera",
                    kCGImagePropertyTIFFModel: "ModelX",
                ],
            ] as CFDictionary)
            XCTAssertTrue(CGImageDestinationFinalize(destination))

            // Confirm the source fixture actually retained every sensitive tag before cleaning.
            let inputSource = try XCTUnwrap(CGImageSourceCreateWithData(sourceData, nil))
            let inputProps = try XCTUnwrap(CGImageSourceCopyPropertiesAtIndex(inputSource, 0, nil) as? [CFString: Any])
            XCTAssertNotNil(inputProps[kCGImagePropertyGPSDictionary], "Source fixture must contain GPS metadata")
            let inputExif = try XCTUnwrap(inputProps[kCGImagePropertyExifDictionary] as? [CFString: Any])
            XCTAssertEqual(inputExif[kCGImagePropertyExifUserComment] as? String, "camera-secret-note")
            let inputTiff = try XCTUnwrap(inputProps[kCGImagePropertyTIFFDictionary] as? [CFString: Any])
            XCTAssertEqual(inputTiff[kCGImagePropertyTIFFMake] as? String, "FixtureCamera")
            XCTAssertEqual(inputTiff[kCGImagePropertyTIFFModel] as? String, "ModelX")

            let sourceImage = try XCTUnwrap(UIImage(data: sourceData as Data))
            let stagedResult = await storage.stagePhoto(sourceImage)
            let staged = try XCTUnwrap(stagedResult, "Orientation \(exifOrientation) must stage")
            let url = try XCTUnwrap(staged.urls.first)
            let outputSource = try XCTUnwrap(CGImageSourceCreateWithURL(url as CFURL, nil))
            let props = try XCTUnwrap(CGImageSourceCopyPropertiesAtIndex(outputSource, 0, nil) as? [CFString: Any])
            let expectedW = exifOrientation >= 5 ? rawHeight : rawWidth
            let expectedH = exifOrientation >= 5 ? rawWidth : rawHeight
            XCTAssertEqual(props[kCGImagePropertyOrientation] as? Int ?? 1, 1, "Orientation \(exifOrientation) must bake to .up")
            XCTAssertEqual(props[kCGImagePropertyPixelWidth] as? Int, expectedW, "Orientation \(exifOrientation) width")
            XCTAssertEqual(props[kCGImagePropertyPixelHeight] as? Int, expectedH, "Orientation \(exifOrientation) height")
            XCTAssertNil(props[kCGImagePropertyGPSDictionary], "GPS must be stripped for orientation \(exifOrientation)")
            let exifOut = props[kCGImagePropertyExifDictionary] as? [CFString: Any]
            XCTAssertNil(exifOut?[kCGImagePropertyExifUserComment], "EXIF UserComment must be stripped")
            let tiffOut = props[kCGImagePropertyTIFFDictionary] as? [CFString: Any]
            XCTAssertNil(tiffOut?[kCGImagePropertyTIFFMake], "TIFF camera make must be stripped")
            XCTAssertNil(tiffOut?[kCGImagePropertyTIFFModel], "TIFF camera model must be stripped")

            // Compare quadrant centers against UIKit's own rendered reference image.
            let refSize = CGSize(width: expectedW, height: expectedH)
            let reference = UIGraphicsImageRenderer(size: refSize, format: format).image { _ in
                sourceImage.draw(in: CGRect(origin: .zero, size: refSize))
            }
            let refCG = try XCTUnwrap(reference.cgImage)
            let outCG = try XCTUnwrap(CGImageSourceCreateImageAtIndex(outputSource, 0, nil))
            for (px, py) in [
                (expectedW / 4, expectedH / 4),
                (expectedW * 3 / 4, expectedH / 4),
                (expectedW / 4, expectedH * 3 / 4),
                (expectedW * 3 / 4, expectedH * 3 / 4),
            ] {
                let got = try samplePixel(outCG, x: px, y: py)
                let want = try samplePixel(refCG, x: px, y: py)
                XCTAssertLessThanOrEqual(abs(Int(got.r) - Int(want.r)), 15, "R mismatch at (\(px),\(py)) for orientation \(exifOrientation)")
                XCTAssertLessThanOrEqual(abs(Int(got.g) - Int(want.g)), 15, "G mismatch at (\(px),\(py)) for orientation \(exifOrientation)")
                XCTAssertLessThanOrEqual(abs(Int(got.b) - Int(want.b)), 15, "B mismatch at (\(px),\(py)) for orientation \(exifOrientation)")
            }
        }
    }

    func testCIImageBackedPhotoRendersOffMainNormalizesOrientationStripsMetadataAndEnforcesBounds() async throws {
        let workspace = try PreviewStateFixture(self).file.deletingLastPathComponent()
        let ciRoot = workspace.appending(path: "ci-photos")
        let ciRenderThreads = OSAllocatedUnfairLock(initialState: [Bool]())
        let storage = FilePanelStorage(
            root: ciRoot,
            onBeforeCIRender: { ciRenderThreads.withLock { $0.append(Thread.isMainThread) } }
        )
        defer { storage.removeOwnedFiles() }

        // Build a 16x8 raster JPEG with orientation 6 (.right) and GPS/EXIF/TIFF metadata.
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.opaque = true
        let rawRaster = UIGraphicsImageRenderer(size: CGSize(width: 16, height: 8), format: format).image { ctx in
            UIColor.red.setFill()
            ctx.fill(CGRect(x: 0, y: 0, width: 8, height: 4))
            UIColor.green.setFill()
            ctx.fill(CGRect(x: 8, y: 0, width: 8, height: 4))
            UIColor.blue.setFill()
            ctx.fill(CGRect(x: 0, y: 4, width: 8, height: 4))
            UIColor.yellow.setFill()
            ctx.fill(CGRect(x: 8, y: 4, width: 8, height: 4))
        }
        let jpegWithMetadata = NSMutableData()
        let destination = try XCTUnwrap(CGImageDestinationCreateWithData(jpegWithMetadata, UTType.jpeg.identifier as CFString, 1, nil))
        CGImageDestinationAddImage(destination, try XCTUnwrap(rawRaster.cgImage), [
            kCGImageDestinationLossyCompressionQuality: 1.0,
            kCGImagePropertyOrientation: 6,
            kCGImagePropertyGPSDictionary: [
                kCGImagePropertyGPSLatitude: 37.3346, kCGImagePropertyGPSLatitudeRef: "N",
                kCGImagePropertyGPSLongitude: 122.0090, kCGImagePropertyGPSLongitudeRef: "W",
            ],
            kCGImagePropertyExifDictionary: [kCGImagePropertyExifUserComment: "ci-secret-note"],
            kCGImagePropertyTIFFDictionary: [
                kCGImagePropertyTIFFMake: "FixtureCamera",
                kCGImagePropertyTIFFModel: "ModelCI",
            ],
        ] as CFDictionary)
        XCTAssertTrue(CGImageDestinationFinalize(destination))

        // Verify the CIImage source actually carries GPS/EXIF/TIFF metadata.
        let ciOriented = try XCTUnwrap(CIImage(data: jpegWithMetadata as Data, options: [.applyOrientationProperty: true]))
        XCTAssertNotNil(ciOriented.properties[kCGImagePropertyGPSDictionary as String])
        let ciBackedOrientedUI = UIImage(ciImage: ciOriented, scale: 1, orientation: .up)
        XCTAssertNil(ciBackedOrientedUI.cgImage, "Test fixture must exercise the CIImage-backed path")
        XCTAssertNotNil(ciBackedOrientedUI.ciImage)

        let staged1Result = await storage.stagePhoto(ciBackedOrientedUI)
        let staged1 = try XCTUnwrap(staged1Result, "CIImage-backed photo must stage off-main")
        let out1 = try XCTUnwrap(staged1.urls.first)
        let src1 = try XCTUnwrap(CGImageSourceCreateWithURL(out1 as CFURL, nil))
        let props1 = try XCTUnwrap(CGImageSourceCopyPropertiesAtIndex(src1, 0, nil) as? [CFString: Any])
        XCTAssertEqual(props1[kCGImagePropertyOrientation] as? Int ?? 1, 1)
        XCTAssertEqual(props1[kCGImagePropertyPixelWidth] as? Int, 8)
        XCTAssertEqual(props1[kCGImagePropertyPixelHeight] as? Int, 16)
        XCTAssertNil(props1[kCGImagePropertyGPSDictionary])
        XCTAssertNil((props1[kCGImagePropertyExifDictionary] as? [CFString: Any])?[kCGImagePropertyExifUserComment])
        XCTAssertNil((props1[kCGImagePropertyTIFFDictionary] as? [CFString: Any])?[kCGImagePropertyTIFFMake])

        // CIImage with explicit UIImage.Orientation.right + non-zero origin crop also renders off-main.
        let ciRaw = CIImage(cgImage: try XCTUnwrap(rawRaster.cgImage)).transformed(by: CGAffineTransform(translationX: 10, y: 20))
        let ciBackedRightUI = UIImage(ciImage: ciRaw, scale: 1, orientation: .right)
        XCTAssertNil(ciBackedRightUI.cgImage)
        let staged2Result = await storage.stagePhoto(ciBackedRightUI)
        let staged2 = try XCTUnwrap(staged2Result)
        let out2 = try XCTUnwrap(staged2.urls.first)
        let src2 = try XCTUnwrap(CGImageSourceCreateWithURL(out2 as CFURL, nil))
        let props2 = try XCTUnwrap(CGImageSourceCopyPropertiesAtIndex(src2, 0, nil) as? [CFString: Any])
        XCTAssertEqual(props2[kCGImagePropertyOrientation] as? Int ?? 1, 1)
        XCTAssertEqual(props2[kCGImagePropertyPixelWidth] as? Int, 8)
        XCTAssertEqual(props2[kCGImagePropertyPixelHeight] as? Int, 16)
        XCTAssertEqual(ciRenderThreads.withLock { $0 }, [false, false], "CIContext rendering must execute off @MainActor")

        // Infinite and out-of-budget CIImages must be rejected before CIContext rendering with zero residue.
        ciRenderThreads.withLock { $0.removeAll() }
        let infiniteUI = UIImage(ciImage: CIImage(color: .red))
        let infiniteResult = await storage.stagePhoto(infiniteUI)
        XCTAssertNil(infiniteResult, "Infinite-extent CIImage must be rejected")

        let wideCI = CIImage(color: .red).cropped(to: CGRect(x: 0, y: 0, width: 16_385, height: 2))
        let wideResult = await storage.stagePhoto(UIImage(ciImage: wideCI))
        XCTAssertNil(wideResult, "CIImage exceeding maxPhotoDimension must be rejected")

        let hugeCI = CIImage(color: .red).cropped(to: CGRect(x: 0, y: 0, width: 8_008, height: 8_008))
        let hugeResult = await storage.stagePhoto(UIImage(ciImage: hugeCI))
        XCTAssertNil(hugeResult, "CIImage exceeding maxPhotoPixels must be rejected")
        XCTAssertTrue(ciRenderThreads.withLock { $0 }.isEmpty, "Out-of-budget or infinite CIImages must fail before CIContext rendering")
        XCTAssertEqual(storage.currentStagedFiles, 2)
    }

    func testAttachmentPickerOpensOriginalDocuments() {
        let host = UIViewController()
        let presenter = FilePanelPresenter(owner: host, storage: FilePanelStorage())
        var requestedCopy: Bool?
        let picker = presenter.makeDocumentPicker(allowsMultipleSelection: true) { types, asCopy in
            requestedCopy = asCopy
            return UIDocumentPickerViewController(forOpeningContentTypes: types, asCopy: asCopy)
        }
        XCTAssertEqual(requestedCopy, false, "Budget checks must run before the preview creates any copies")
        XCTAssertTrue(picker.allowsMultipleSelection)
        XCTAssertTrue(picker.delegate === presenter)
    }

    func testSecurityScopedResourceLifetimeAcrossSuccessErrorAndCancellation() async throws {
        let workspace = try PreviewStateFixture(self).file.deletingLastPathComponent()
        let fileA = workspace.appending(path: "scoped-a.txt")
        let fileB = workspace.appending(path: "scoped-b.txt")
        try Data(repeating: 0x31, count: 64).write(to: fileA)
        try Data(repeating: 0x32, count: 64).write(to: fileB)
        let link = workspace.appending(path: "scoped-link.txt")
        try FileManager.default.createSymbolicLink(at: link, withDestinationURL: fileA)

        let events = OSAllocatedUnfairLock(initialState: [String]())
        let grantScope = OSAllocatedUnfairLock(initialState: true)
        let access = SecurityScopeAccess(
            start: { url in
                let granted = grantScope.withLock { $0 }
                events.withLock { $0.append("start:\(url.lastPathComponent):\(granted)") }
                return granted
            },
            stop: { url in
                events.withLock { $0.append("stop:\(url.lastPathComponent)") }
            }
        )

        let copyRoot = workspace.appending(path: "scope-copies")
        let storage = FilePanelStorage(
            root: copyRoot,
            limits: FilePanelStorage.Limits(
                maxFileBytes: 128, maxBatchFiles: 2, maxBatchBytes: 96,
                maxTotalFiles: 8, maxTotalBytes: 512,
                maxPhotoDimension: 64, maxPhotoPixels: 4_096, maxPhotoBytes: 4_096
            ),
            securityScope: access,
            chunkSize: 32,
            onStreamChunk: { _, _ in
                events.withLock { $0.append("chunk") }
            }
        )
        defer { storage.removeOwnedFiles() }

        // Two individually valid files exceed the aggregate budget (128 > 96 bytes).
        let overBudget = await storage.stageFiles([fileA, fileB])
        XCTAssertNil(overBudget)
        XCTAssertEqual(events.withLock { $0 }, [
            "start:scoped-a.txt:true", "start:scoped-b.txt:true", "stop:scoped-a.txt", "stop:scoped-b.txt",
        ])
        XCTAssertFalse(FileManager.default.fileExists(atPath: copyRoot.path()), "A rejected batch must leave no owned copies")
        XCTAssertEqual(storage.currentStagedFiles, 0)
        XCTAssertEqual(storage.currentStagedBytes, 0)

        // 1. Success: start before read, active during chunk streaming, stop after finish.
        events.withLock { $0.removeAll() }
        let stagedResult = await storage.stageFiles([fileA])
        let staged = try XCTUnwrap(stagedResult)
        XCTAssertEqual(staged.urls.count, 1)
        let log1 = events.withLock { $0 }
        XCTAssertEqual(log1, ["start:scoped-a.txt:true", "chunk", "chunk", "stop:scoped-a.txt"])

        // 2. When start returns false, stop must never be called.
        events.withLock { $0.removeAll() }
        grantScope.withLock { $0 = false }
        let ungrantedResult = await storage.stageFiles([fileA])
        let ungranted = try XCTUnwrap(ungrantedResult)
        XCTAssertEqual(ungranted.urls.count, 1)
        XCTAssertEqual(events.withLock { $0 }, ["start:scoped-a.txt:false", "chunk", "chunk"])

        // 3. Rejection (symlink in batch): every acquired scope is released.
        events.withLock { $0.removeAll() }
        grantScope.withLock { $0 = true }
        let rejected = await storage.stageFiles([fileA, link])
        XCTAssertNil(rejected)
        let log3 = events.withLock { $0 }
        XCTAssertEqual(log3.filter { $0.hasPrefix("start:") }.count, 2)
        XCTAssertEqual(log3.filter { $0.hasPrefix("stop:") }.count, 2)

        // 4. Pre-flight over-count rejection (3 > maxBatchFiles 2): never calls start at all.
        events.withLock { $0.removeAll() }
        let overCount = await storage.stageFiles([fileA, fileB, fileA])
        XCTAssertNil(overCount)
        XCTAssertTrue(events.withLock { $0 }.isEmpty, "Pre-flight rejection must not acquire security scopes")

        // 5. Mid-stream cancellation releases ALL acquired scopes including unvisited trailing files.
        events.withLock { $0.removeAll() }
        let chunkEntered = AsyncStream<Void>.makeStream()
        let allowContinue = DispatchSemaphore(value: 0)
        let pausedOnce = OSAllocatedUnfairLock(initialState: false)
        let cancelStorage = FilePanelStorage(
            root: workspace.appending(path: "scope-cancel"),
            securityScope: access,
            chunkSize: 16,
            onStreamChunk: { _, _ in
                let shouldSignal = pausedOnce.withLock { done -> Bool in
                    guard !done else { return false }
                    done = true
                    return true
                }
                if shouldSignal {
                    chunkEntered.continuation.yield()
                    _ = allowContinue.wait(timeout: .now() + .seconds(5))
                }
            }
        )
        defer { cancelStorage.removeOwnedFiles() }
        let task = Task { @MainActor in
            await cancelStorage.stageFiles([fileA, fileB])
        }
        defer {
            task.cancel()
            allowContinue.signal()
        }
        try await awaitStreamEvent(chunkEntered.stream, description: "chunkEntered") {
            allowContinue.signal()
            task.cancel()
        }
        task.cancel()
        allowContinue.signal()
        let cancelledResult = await task.value
        XCTAssertNil(cancelledResult)
        let log5 = events.withLock { $0 }
        XCTAssertEqual(log5.filter { $0.hasPrefix("start:") }.count, 2)
        XCTAssertEqual(log5.filter { $0.hasPrefix("stop:") }.count, 2, "Cancellation must release every acquired scope")

        try await checkCoordinatedStaging(in: workspace, firstSource: fileA, access: access, events: events)
        for retire in [false, true] {
            try await checkPendingReadCancellation(retire: retire, access: access, events: events)
        }
    }

    private func checkPendingReadCancellation(
        retire: Bool, access: SecurityScopeAccess, events: OSAllocatedUnfairLock<[String]>
    ) async throws {
        let workspace = try HandoffWorkspace()
        defer { workspace.close() }
        let source = workspace.directory.appending(path: "pending.bin").resolvingSymlinksInPath()
        let next = workspace.directory.appending(path: "next.bin")
        try Data([1]).write(to: source)
        try Data([2]).write(to: next)
        let root = workspace.directory.appending(path: "copies")
        let storage = FilePanelStorage(root: root, securityScope: access)
        let waiting = AsyncStream<Bool>.makeStream()
        let release = DispatchGroup()
        release.enter()
        let presenter = StagingFilePresenter(source, action: .holdReader {
            waiting.continuation.yield(true)
            if release.wait(timeout: .now() + .seconds(15)) == .timedOut {
                XCTFail("Timed out holding the pending read")
            }
        })
        NSFileCoordinator.addFilePresenter(presenter)
        workspace.cleanup = {
            NSFileCoordinator.removeFilePresenter(presenter)
            storage.removeOwnedFiles()
        }
        events.withLock { $0.removeAll() }
        let result = AsyncStream<FilePanelStorage.StagedResult?>.makeStream()
        let exited = AsyncStream<Void>.makeStream()
        let exit = workspace.startWorker()
        let worker = Task { @MainActor in
            defer { exit(); exited.continuation.yield() }
            result.continuation.yield(await storage.stageFiles([source]))
            waiting.continuation.yield(false)
        }
        do {
            let pending = try await awaitStreamEvent(waiting.stream, description: "read awaiting presenter")
            guard pending else {
                XCTFail("Staging bypassed the pending file presenter")
                throw CancellationError()
            }
            if retire { storage.removeOwnedFiles() } else { worker.cancel() }
            let cancelled = try await awaitStreamEvent(result.stream, description: "cancelled pending read (retire: \(retire))")
            XCTAssertNil(cancelled)
            XCTAssertEqual(events.withLock { $0 }, ["start:pending.bin:true", "stop:pending.bin"])
            XCTAssertTrue(stagedRegularFiles(under: root).isEmpty)
            XCTAssertNotNil(storage.copyFiles([next]), "The gate must reopen before the old presenter grants access")
        } catch {
            worker.cancel()
            release.leave()
            try? await awaitStreamEvent(exited.stream, description: "pending read exit")
            throw error
        }
        release.leave()
    }

    private func checkCoordinatedStaging(
        in workspace: URL, firstSource: URL, access: SecurityScopeAccess, events: OSAllocatedUnfairLock<[String]>
    ) async throws {
        let limits = FilePanelStorage.Limits(
            maxFileBytes: 128, maxBatchFiles: 2, maxBatchBytes: 128,
            maxTotalFiles: 2, maxTotalBytes: 128,
            maxPhotoDimension: 64, maxPhotoPixels: 4_096, maxPhotoBytes: 4_096
        )
        let deniedSource = workspace.appending(path: "coordination-denied.bin").resolvingSymlinksInPath()
        try Data(repeating: 0x31, count: 64).write(to: deniedSource)
        let deniedRoot = workspace.appending(path: "coordination-denied-copies")
        let denyingPresenter = StagingFilePresenter(deniedSource, action: .refuseSave)
        NSFileCoordinator.addFilePresenter(denyingPresenter)
        defer { NSFileCoordinator.removeFilePresenter(denyingPresenter) }
        let deniedStorage = FilePanelStorage(root: deniedRoot, limits: limits, securityScope: access,
                                             onStreamChunk: { _, _ in events.withLock { $0.append("chunk") } })
        defer { deniedStorage.removeOwnedFiles() }

        events.withLock { $0.removeAll() }
        let denied = await deniedStorage.stageFiles([firstSource, deniedSource])
        XCTAssertNil(denied, "A coordinator refusal must reject the whole otherwise readable batch")
        XCTAssertTrue(denyingPresenter.saveWasRefused, "Staging must encounter the presenter's refusal")
        XCTAssertEqual(events.withLock { $0 }, [
            "start:scoped-a.txt:true", "start:coordination-denied.bin:true", "stop:scoped-a.txt", "stop:coordination-denied.bin",
        ], "Preflight denial must write no chunks and release both original scopes")
        XCTAssertTrue(stagedRegularFiles(under: deniedRoot).isEmpty)
        XCTAssertEqual(deniedStorage.currentStagedFiles, 0)
        XCTAssertEqual(deniedStorage.currentStagedBytes, 0)

        let source = workspace.appending(path: "coordination-rewrite.bin").resolvingSymlinksInPath()
        try Data(repeating: 0x43, count: 129).write(to: source)
        let expected = Data(repeating: 0x65, count: 64)
        let rewritingPresenter = StagingFilePresenter(source, action: .rewriteBeforeReading(expected))
        NSFileCoordinator.addFilePresenter(rewritingPresenter)
        defer { NSFileCoordinator.removeFilePresenter(rewritingPresenter) }
        let rewriteRoot = workspace.appending(path: "coordination-rewrite-copies")
        let chunkGrants = OSAllocatedUnfairLock(initialState: [Int]())
        let rewriteStorage = FilePanelStorage(
            root: rewriteRoot, limits: limits, securityScope: access, chunkSize: 32,
            onStreamChunk: { _, _ in
                let grant = rewritingPresenter.latestActiveGrant
                if let grant { chunkGrants.withLock { $0.append(grant) } }
                events.withLock { $0.append(grant != nil ? "coordinated chunk" : "uncoordinated chunk") }
            }
        )
        defer { rewriteStorage.removeOwnedFiles() }
        events.withLock { $0.removeAll() }
        let staged = await rewriteStorage.stageFiles([source])
        XCTAssertEqual(staged?.urls.count, 1, "Preflight must see the fitting version supplied by the presenter")
        if let copy = staged?.urls.first { XCTAssertEqual(try Data(contentsOf: copy), expected) }
        XCTAssertEqual(events.withLock { $0 }, [
            "start:coordination-rewrite.bin:true", "coordinated chunk", "coordinated chunk", "stop:coordination-rewrite.bin",
        ], "Both chunks must be coordinated while the original scope is active")
        let grants = chunkGrants.withLock { $0 }
        let copyGrant = try XCTUnwrap(grants.first)
        XCTAssertGreaterThan(copyGrant, 1, "The copy needs its own grant after the preflight probe")
        XCTAssertEqual(grants, [copyGrant, copyGrant], "Both chunks must use the same copy grant")
    }

    nonisolated private final class StagingFilePresenter: NSObject, NSFilePresenter, @unchecked Sendable {
        enum Action: Sendable { case refuseSave, rewriteBeforeReading(Data), holdReader(@Sendable () -> Void) }

        let presentedItemURL: URL?
        let presentedItemOperationQueue: OperationQueue
        private let action: Action
        private let state = OSAllocatedUnfairLock(initialState: (refused: false, triedRewrite: false))
        private let readers = OSAllocatedUnfairLock(initialState: (lastGrant: 0, activeGrants: Set<Int>()))
        var saveWasRefused: Bool { state.withLock { $0.refused } }
        // An older probe's reacquirer may still be pending when a new grant starts.
        var latestActiveGrant: Int? { readers.withLock { $0.activeGrants.max() } }

        init(_ source: URL, action: Action) {
            self.presentedItemURL = source
            self.action = action
            self.presentedItemOperationQueue = OperationQueue()
            self.presentedItemOperationQueue.maxConcurrentOperationCount = 1
        }

        func savePresentedItemChanges(completionHandler: @escaping (Error?) -> Void) {
            if case .refuseSave = action {
                state.withLock { $0.refused = true }
                completionHandler(NSError(domain: "GatewayStagingFilePresenter", code: 1))
            } else {
                completionHandler(nil)
            }
        }

        func relinquishPresentedItem(toReader reader: @escaping @Sendable ((@Sendable () -> Void)?) -> Void) {
            if case let .holdReader(hold) = action { hold() }
            if case let .rewriteBeforeReading(data) = action, let presentedItemURL {
                let first = state.withLock { state in
                    guard !state.triedRewrite else { return false }
                    state.triedRewrite = true
                    return true
                }
                if first {
                    do { try data.write(to: presentedItemURL) }
                    catch { XCTFail("Presenter could not supply the fitting version: \(error)") }
                }
            }
            let grant = readers.withLock { state in
                state.lastGrant += 1
                state.activeGrants.insert(state.lastGrant)
                return state.lastGrant
            }
            reader { [readers] in _ = readers.withLock { $0.activeGrants.remove(grant) } }
        }
    }

    func testAsyncStagingRunsOffMainActorAndHandlesCancellationAndRetirementCleanly() async throws {
        let workspace = try PreviewStateFixture(self).file.deletingLastPathComponent()
        let source = workspace.appending(path: "offmain.bin")
        try Data(repeating: 0x7A, count: 128).write(to: source)

        // 1. Verify file streaming and photo rendering actually execute off the main thread.
        let fileObservedMain = OSAllocatedUnfairLock(initialState: [Bool]())
        let fileRoot = workspace.appending(path: "offmain-files")
        let fileStorage = FilePanelStorage(
            root: fileRoot,
            chunkSize: 32,
            onStreamChunk: { _, _ in fileObservedMain.withLock { $0.append(Thread.isMainThread) } }
        )
        defer { fileStorage.removeOwnedFiles() }
        let stagedFileResult = await fileStorage.stageFiles([source])
        let stagedFile = try XCTUnwrap(stagedFileResult)
        XCTAssertEqual(stagedFile.urls.count, 1)
        let fileThreadSamples = fileObservedMain.withLock { $0 }
        XCTAssertEqual(fileThreadSamples.count, 4)
        XCTAssertTrue(fileThreadSamples.allSatisfy { !$0 }, "File streaming must execute off the main thread")

        let photoObservedMain = OSAllocatedUnfairLock(initialState: [Bool]())
        let photoRoot = workspace.appending(path: "offmain-photo")
        let photoStorage = FilePanelStorage(
            root: photoRoot,
            onBeforePhotoEncode: { photoObservedMain.withLock { $0.append(Thread.isMainThread) } }
        )
        defer { photoStorage.removeOwnedFiles() }
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let sampleImage = UIGraphicsImageRenderer(size: CGSize(width: 24, height: 16), format: format).image { ctx in
            UIColor.green.setFill()
            ctx.fill(CGRect(x: 0, y: 0, width: 24, height: 16))
        }
        let stagedPhotoResult = await photoStorage.stagePhoto(sampleImage)
        let stagedPhoto = try XCTUnwrap(stagedPhotoResult)
        XCTAssertEqual(stagedPhoto.urls.count, 1)
        XCTAssertEqual(photoObservedMain.withLock { $0 }, [false], "Photo rendering/encoding must execute off the main thread")

        // 2. Late completion after removeOwnedFiles() must leave zero orphan residue.
        let enteredReturn = AsyncStream<Void>.makeStream()
        let resumeReturn = AsyncStream<Void>.makeStream()
        let retireRoot = workspace.appending(path: "retire-race")
        let retireStorage = FilePanelStorage(
            root: retireRoot,
            chunkSize: 32,
            onBeforeOffMainReturn: {
                enteredReturn.continuation.yield()
                for await _ in resumeReturn.stream { break }
            }
        )
        defer { retireStorage.removeOwnedFiles() }
        let lateTask = Task { @MainActor in
            await retireStorage.stageFiles([source])
        }
        defer {
            lateTask.cancel()
            resumeReturn.continuation.yield()
            resumeReturn.continuation.finish()
        }
        try await awaitStreamEvent(enteredReturn.stream, description: "enteredReturn") {
            resumeReturn.continuation.yield()
            resumeReturn.continuation.finish()
        }
        retireStorage.removeOwnedFiles()
        resumeReturn.continuation.yield()
        resumeReturn.continuation.finish()
        let lateResult = await lateTask.value
        XCTAssertNil(lateResult, "Staged files finishing after removeOwnedFiles must be discarded")
        XCTAssertEqual(retireStorage.currentStagedFiles, 0)
        XCTAssertEqual(retireStorage.currentStagedBytes, 0)
        let survivors = FileManager.default.enumerator(at: retireRoot, includingPropertiesForKeys: nil)?.allObjects ?? []
        XCTAssertTrue(survivors.isEmpty, "Late completion after retirement must leave no temp files or directories")

        // 3. Concurrent staging on the same storage serializes via the staging gate and never overruns budget.
        let totalRegularFileBytes: @Sendable (URL) -> Int64 = { root in
            guard let enumerator = FileManager.default.enumerator(at: root, includingPropertiesForKeys: [.isRegularFileKey, .fileSizeKey]) else {
                return 0
            }
            var sum: Int64 = 0
            for case let url as URL in enumerator {
                guard let vals = try? url.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey]),
                      vals.isRegularFile == true else { continue }
                sum += Int64(vals.fileSize ?? 0)
            }
            return sum
        }

        let handoffs = try HandoffWorkspace()
        defer { handoffs.close() }
        let file96 = handoffs.directory.appending(path: "ninety-six.bin")
        try Data(repeating: 0x5B, count: 96).write(to: file96)
        let tightLimits = FilePanelStorage.Limits(
            maxFileBytes: 128, maxBatchFiles: 4, maxBatchBytes: 128,
            maxTotalFiles: 4, maxTotalBytes: 128,
            maxPhotoDimension: 64, maxPhotoPixels: 4_096, maxPhotoBytes: 4_096
        )
        let concurrentRoot = handoffs.directory.appending(path: "concurrent-gate")
        let concurrentEntered = AsyncStream<Void>.makeStream()
        let concurrentRelease = AsyncStream<Void>.makeStream()
        let concurrentGateOnce = OSAllocatedUnfairLock(initialState: false)
        let concurrentChunks = OSAllocatedUnfairLock(initialState: 0)
        let concurrentPeakBytes = OSAllocatedUnfairLock(initialState: Int64(0))
        let concurrentStorage = FilePanelStorage(
            root: concurrentRoot,
            limits: tightLimits,
            chunkSize: 32,
            onStreamChunk: { _, _ in
                concurrentChunks.withLock { $0 += 1 }
                let live = totalRegularFileBytes(concurrentRoot)
                concurrentPeakBytes.withLock { $0 = max($0, live) }
            },
            onBeforeOffMainReturn: {
                let shouldPause = concurrentGateOnce.withLock { done -> Bool in
                    guard !done else { return false }
                    done = true
                    return true
                }
                if shouldPause {
                    concurrentEntered.continuation.yield()
                    for await _ in concurrentRelease.stream { break }
                }
            }
        )
        let firstConcurrent = try await holdStage(in: handoffs, at: concurrentEntered.stream,
                                                  release: { concurrentRelease.continuation.finish() }, description: "concurrent worker") {
            await concurrentStorage.stageFiles([file96])
        }
        XCTAssertEqual(concurrentChunks.withLock { $0 }, 3, "Worker 1 wrote 96B (3 x 32B) and holds the gate")
        // Sync copy while gate is held must fail closed without writing any bytes.
        XCTAssertNil(concurrentStorage.copyFiles([file96]), "Sync copy must fail closed while async staging holds gate")
        // Second concurrent async worker queues behind Worker 1 and must not start streaming yet.
        let (firstRes, secondRes) = try await finishHandoff(in: handoffs, holder: firstConcurrent, release: {
            XCTAssertEqual(concurrentChunks.withLock { $0 }, 3, "Queued Worker 2 must not stream before Worker 1 finishes")
            concurrentRelease.continuation.finish()
        }) { await concurrentStorage.stageFiles([file96]) }
        XCTAssertNotNil(firstRes, "Worker 1 must commit 96B")
        XCTAssertNil(secondRes, "Worker 2 must observe remaining 32B after Worker 1 commits and reject 96B without writing")
        XCTAssertEqual(concurrentChunks.withLock { $0 }, 3, "Rejected Worker 2 must write zero bytes")
        XCTAssertLessThanOrEqual(concurrentPeakBytes.withLock { $0 }, tightLimits.maxTotalBytes, "Live disk usage must never overrun maxTotalBytes")
        XCTAssertEqual(concurrentStorage.currentStagedFiles, 1)
        XCTAssertEqual(concurrentStorage.currentStagedBytes, 96)

        // 4. Cancelled-then-restarted staging waits until the draining worker deletes its temp copy before writing.
        let restartRoot = handoffs.directory.appending(path: "cancel-restart-gate")
        let restartEntered = AsyncStream<Void>.makeStream()
        // Cancelling a task ends an AsyncStream iteration. Keep the old worker
        // behind a separate barrier until the restarted request has started.
        let restartRelease = DispatchGroup()
        restartRelease.enter()
        let restartPauseOnce = OSAllocatedUnfairLock(initialState: false)
        let restartChunks = OSAllocatedUnfairLock(initialState: 0)
        let restartPeakBytes = OSAllocatedUnfairLock(initialState: Int64(0))
        let restartStorage = FilePanelStorage(
            root: restartRoot,
            limits: tightLimits,
            chunkSize: 32,
            onStreamChunk: { _, _ in
                restartChunks.withLock { $0 += 1 }
                let live = totalRegularFileBytes(restartRoot)
                restartPeakBytes.withLock { $0 = max($0, live) }
            },
            onBeforeOffMainReturn: {
                let shouldPause = restartPauseOnce.withLock { done -> Bool in
                    guard !done else { return false }
                    done = true
                    return true
                }
                if shouldPause {
                    restartEntered.continuation.yield()
                    await withCheckedContinuation { (resume: CheckedContinuation<Void, Never>) in
                        restartRelease.notify(queue: .global()) { resume.resume() }
                    }
                }
            }
        )
        let draining = try await holdStage(in: handoffs, at: restartEntered.stream,
                                           release: { restartRelease.leave() }, description: "draining worker") {
            await restartStorage.stageFiles([file96])
        }
        draining.task.cancel()
        let (drainedResult, restartedResult) = try await finishHandoff(in: handoffs, holder: draining, release: {
            XCTAssertEqual(restartChunks.withLock { $0 }, 3, "Restarted worker must not start writing while cancelled worker still holds temp bytes")
            restartRelease.leave()
        }) { await restartStorage.stageFiles([file96]) }
        XCTAssertNil(drainedResult)
        let committedRestart = try XCTUnwrap(restartedResult)
        XCTAssertEqual(committedRestart.urls.count, 1)
        XCTAssertLessThanOrEqual(restartPeakBytes.withLock { $0 }, tightLimits.maxTotalBytes, "Restarted worker must never coexist on disk over maxTotalBytes")
        XCTAssertEqual(restartStorage.currentStagedFiles, 1)
        XCTAssertEqual(restartStorage.currentStagedBytes, 96)
        let restartFiles = (FileManager.default.enumerator(at: restartRoot, includingPropertiesForKeys: [.isRegularFileKey])?.allObjects as? [URL] ?? [])
            .filter { (try? $0.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true }
        XCTAssertEqual(restartFiles.count, 1, "Only the restarted batch's file may exist on disk")

        // 5. Cross-owner turnover sharing one staging root waits until the retired owner's draining worker finishes cleanup,
        // even when Owner 1 was instantiated before `sharedRoot` existed on disk and Owner 2 is created post-mkdir (or with trailing `/`).
        let sharedRoot = handoffs.directory.appending(path: "shared-owner-root")
        XCTAssertFalse(FileManager.default.fileExists(atPath: sharedRoot.path(percentEncoded: false)))
        let owner1Entered = AsyncStream<Void>.makeStream()
        let owner1Release = AsyncStream<Void>.makeStream()
        let owner2Chunks = OSAllocatedUnfairLock(initialState: 0)
        let sharedPeakBytes = OSAllocatedUnfairLock(initialState: Int64(0))
        let owner1Storage = FilePanelStorage(
            root: sharedRoot,
            limits: tightLimits,
            chunkSize: 32,
            onBeforeOffMainReturn: {
                owner1Entered.continuation.yield()
                for await _ in owner1Release.stream { break }
            }
        )
        let owner1 = try await holdStage(in: handoffs, at: owner1Entered.stream,
                                         release: { owner1Release.continuation.finish() }, description: "first owner's worker") {
            await owner1Storage.stageFiles([file96])
        }
        owner1Storage.removeOwnedFiles()
        XCTAssertTrue(FileManager.default.fileExists(atPath: sharedRoot.path(percentEncoded: false)), "sharedRoot now exists on disk after Owner 1 mkdir")
        // Instantiate Owner 2 AFTER sharedRoot exists on disk (and check trailing-slash URL variant too).
        let owner2Storage = FilePanelStorage(
            root: sharedRoot,
            limits: tightLimits,
            chunkSize: 32,
            onStreamChunk: { _, _ in
                owner2Chunks.withLock { $0 += 1 }
                let live = totalRegularFileBytes(sharedRoot)
                sharedPeakBytes.withLock { $0 = max($0, live) }
            }
        )
        let trailingSlashRoot = URL(filePath: sharedRoot.path(percentEncoded: false) + "/", directoryHint: .isDirectory)
        let trailingSlashStorage = FilePanelStorage(root: trailingSlashRoot, limits: tightLimits)
        defer { trailingSlashStorage.removeOwnedFiles() }
        XCTAssertNil(owner2Storage.copyFiles([file96]), "Post-mkdir Owner 2 must share Owner 1's held staging gate")
        XCTAssertNil(trailingSlashStorage.copyFiles([file96]), "Trailing-slash root URL must share the exact same staging gate")
        let (owner1Result, owner2Result) = try await finishHandoff(in: handoffs, holder: owner1, release: {
            XCTAssertEqual(owner2Chunks.withLock { $0 }, 0, "New owner must not begin writing until retired owner's draining worker releases shared root gate")
            owner1Release.continuation.finish()
        }) { await owner2Storage.stageFiles([file96]) }
        XCTAssertNil(owner1Result)
        XCTAssertNotNil(owner2Result)
        XCTAssertEqual(owner2Chunks.withLock { $0 }, 3)
        XCTAssertLessThanOrEqual(sharedPeakBytes.withLock { $0 }, tightLimits.maxTotalBytes, "Cross-owner turnover must never overlap writes over maxTotalBytes")
        XCTAssertEqual(owner2Storage.currentStagedFiles, 1)
        XCTAssertEqual(owner2Storage.currentStagedBytes, 96)

        // 6. A partial discard must refund only the missing 64B, even across repeated attempts.
        let file64 = workspace.appending(path: "sixty-four.bin")
        try Data(repeating: 0x5B, count: 64).write(to: file64)
        let discardRoot = workspace.appending(path: "discard-accounting")
        let discardStorage = FilePanelStorage(root: discardRoot, limits: tightLimits)
        defer { discardStorage.removeOwnedFiles() }
        let discardPermissions = StagingPermissions()
        defer { discardPermissions.restoreBestEffort() }
        let discardable = await discardStorage.stageFiles([file64, file64])
        let batch = try XCTUnwrap(discardable)
        let survivor = try removeOneOutput(from: batch.urls, keeping: discardPermissions)
        for _ in 0..<2 {
            discardStorage.discard(batch)
            XCTAssertTrue(Self.stagedPathExists(survivor))
            XCTAssertEqual(discardStorage.currentStagedFiles, 1, "Partial discard must retain only the survivor")
            XCTAssertEqual(discardStorage.currentStagedBytes, 64)
        }
        let unrelated = await discardStorage.stageFiles([file64])
        XCTAssertNotNil(unrelated, "Partial discard must free 64B for a separate batch")
        try discardPermissions.restore()
        discardStorage.discard(batch)
        discardStorage.discard(batch)
        XCTAssertFalse(Self.stagedPathExists(survivor))
        if let unrelated, let url = unrelated.urls.first {
            XCTAssertTrue(Self.stagedPathExists(url))
            XCTAssertEqual(discardStorage.currentStagedFiles, 1, "Replaying discard must not refund unrelated output")
            XCTAssertEqual(discardStorage.currentStagedBytes, 64)
            discardStorage.discard(unrelated)
        }
        XCTAssertEqual(discardStorage.currentStagedFiles, 0)
        XCTAssertEqual(discardStorage.currentStagedBytes, 0)

        // 7. Rollback must retain only the failed removal, including on retries.
        let rollbackRoot = workspace.appending(path: "rollback-accounting")
        let rollbackEntered = AsyncStream<Void>.makeStream()
        let rollbackRelease = AsyncStream<Void>.makeStream()
        let rollbackStorage = FilePanelStorage(
            root: rollbackRoot,
            limits: tightLimits,
            onBeforeOffMainReturn: {
                rollbackEntered.continuation.yield()
                for await _ in rollbackRelease.stream { break }
            }
        )
        defer { rollbackStorage.removeOwnedFiles() }
        let rollbackPermissions = StagingPermissions()
        defer { rollbackPermissions.restoreBestEffort() }
        let rollbackTask = Task { @MainActor in
            await rollbackStorage.stageFiles([file64, file64])
        }
        try await awaitStagingReady(rollbackEntered.stream, worker: rollbackTask,
                                    release: rollbackRelease.continuation, description: "rollback worker")
        let rollbackSetup = Result {
            try removeOneOutput(from: stagedRegularFiles(under: rollbackRoot), keeping: rollbackPermissions)
        }
        rollbackTask.cancel()
        rollbackRelease.continuation.finish()
        let rolledBack = await rollbackTask.value
        let rollbackSurvivor = try rollbackSetup.get()
        XCTAssertNil(rolledBack)
        XCTAssertTrue(Self.stagedPathExists(rollbackSurvivor))
        XCTAssertEqual(rollbackStorage.currentStagedFiles, 1, "Partial rollback must retain only the survivor")
        XCTAssertEqual(rollbackStorage.currentStagedBytes, 64)
        // Next stage while still blocked cannot exceed quota.
        let blockedNext = await rollbackStorage.stageFiles([file96])
        XCTAssertNil(blockedNext, "Retained failed rollback debit must block over-quota staging")
        XCTAssertEqual(rollbackStorage.currentStagedFiles, 1)
        XCTAssertEqual(rollbackStorage.currentStagedBytes, 64, "A retry cannot refund the missing output a second time")
        // Restore write permission; next stage retries deletion, refunds, and succeeds.
        try rollbackPermissions.restore()
        let recoveredRollback = await rollbackStorage.stageFiles([file96])
        let recovered = try XCTUnwrap(recoveredRollback, "Next stage must retry failed rollback deletion and refund quota")
        XCTAssertFalse(Self.stagedPathExists(rollbackSurvivor))
        XCTAssertEqual(rollbackStorage.currentStagedFiles, 1)
        XCTAssertEqual(rollbackStorage.currentStagedBytes, 96)
        rollbackStorage.discard(recovered)
        XCTAssertEqual(rollbackStorage.currentStagedFiles, 0)
        XCTAssertEqual(rollbackStorage.currentStagedBytes, 0)

        try await checkFailedBatchRegistration(in: workspace, limits: tightLimits)
        try await checkFailedAsyncBatchCleanup(limits: tightLimits)
        try await checkFailedAsyncPhotoCleanup(photo: sampleImage)
    }

    private func removeOneOutput(from outputs: [URL], keeping permissions: StagingPermissions) throws -> URL {
        XCTAssertEqual(outputs.count, 2)
        let missing = try XCTUnwrap(outputs.first)
        let survivor = try XCTUnwrap(outputs.dropFirst().first)
        try FileManager.default.removeItem(at: missing)
        let leaf = survivor.deletingLastPathComponent()
        permissions.blockRemoval([leaf.deletingLastPathComponent(), leaf], mode: 0o500)
        return survivor
    }

    private func checkFailedSyncBatchCleanup(in workspace: URL) throws {
        let limits = FilePanelStorage.Limits(
            maxFileBytes: 64, maxBatchFiles: 4, maxBatchBytes: 128,
            maxTotalFiles: 4, maxTotalBytes: 128,
            maxPhotoDimension: 64, maxPhotoPixels: 2_048, maxPhotoBytes: 1024
        )
        for (label, mode) in [("readable", 0o500), ("unreadable", 0o000)] {
            let fixture = try PartialBatchFixture(
                root: workspace.appending(path: "partial-sync-\(label)"), limits: limits, mode: mode
            ) { source in
                guard let handle = try? FileHandle(forWritingTo: source) else { return }
                defer { try? handle.close() }
                try? handle.truncate(atOffset: 24)
            }
            defer { fixture.cleanup() }
            let storage = fixture.storage
            XCTAssertNil(storage.copyFiles(fixture.sources), "Early EOF (\(label)) must reject the whole batch")
            let batch = try XCTUnwrap(fixture.permissions.root)
            XCTAssertTrue(Self.stagedPathExists(batch), "Failed cleanup (\(label)) must leave the batch on disk")
            let files = storage.currentStagedFiles
            let bytes = storage.currentStagedBytes
            if mode == 0o500 {
                XCTAssertEqual(files, 2)
                XCTAssertEqual(bytes, 88, "Readable batch retains 64 + 24 bytes")
            } else {
                XCTAssertGreaterThanOrEqual(files, 2)
                XCTAssertGreaterThanOrEqual(bytes, 88)
                XCTAssertLessThanOrEqual(bytes, 128, "Unreadable batch reservation stays within budget")
            }

            // The storage directory is writable; only quota should block the next stream.
            XCTAssertNil(storage.copyFiles([fixture.next]), "Retained batch (\(label)) must block the next copy")
            XCTAssertFalse(fixture.nextStreamed)
            XCTAssertEqual(storage.currentStagedFiles, files)
            XCTAssertEqual(storage.currentStagedBytes, bytes)

            if mode == 0o500 { try checkPartialBatchRetries(batch, fixture: fixture) }
            try fixture.permissions.restore()
            if let recovered = storage.copyFiles([fixture.next]) {
                XCTAssertEqual(recovered.count, 1)
                XCTAssertFalse(Self.stagedPathExists(batch))
                XCTAssertEqual(storage.currentStagedFiles, 1)
                XCTAssertEqual(storage.currentStagedBytes, 64)
            } else {
                XCTFail("Retry (\(label)) must remove the batch and refund quota")
            }
            if let second = storage.copyFiles([fixture.next]) {
                XCTAssertEqual(second.count, 1)
                XCTAssertEqual(storage.currentStagedFiles, 2)
                XCTAssertEqual(storage.currentStagedBytes, 128)
            } else {
                XCTFail("Exact remaining quota (64 bytes) must still be available (\(label))")
            }
        }
    }

    private func checkPartialBatchRetries(_ batch: URL, fixture: PartialBatchFixture) throws {
        let fm = FileManager.default
        let leaves = try fm.contentsOfDirectory(at: batch, includingPropertiesForKeys: nil)
        let outputs = try leaves.flatMap { try fm.contentsOfDirectory(at: $0, includingPropertiesForKeys: nil) }
        XCTAssertEqual(outputs.count, 2)
        try fixture.permissions.restore(keepingRootLocked: true)

        var survivors = outputs
        // Empty input retries pending cleanup without creating a batch. A retry may process
        // more than one leaf; neither the number removed per call nor their order is a contract.
        for _ in outputs {
            XCTAssertNil(fixture.storage.copyFiles([]))
            XCTAssertTrue(Self.stagedPathExists(batch), "The read-only batch must remain pending")
            survivors = outputs.filter { Self.stagedPathExists($0) }
            let bytes = try survivors.reduce(Int64(0)) { $0 + Int64(try Data(contentsOf: $1).count) }
            XCTAssertEqual(fixture.storage.currentStagedFiles, survivors.count, "Retry debit must match files still on disk")
            XCTAssertEqual(fixture.storage.currentStagedBytes, bytes, "Retry debit must match bytes still on disk")
        }
        XCTAssertLessThan(survivors.count, outputs.count, "Restoring only the leaves must enable partial removal")
    }

    private func checkFailedBatchRegistration(in workspace: URL, limits: FilePanelStorage.Limits) async throws {
        let entered = AsyncStream<Void>.makeStream()
        let release = AsyncStream<Void>.makeStream()
        let fixture = try PartialBatchFixture(
            root: workspace.appending(path: "partial-registration"), limits: limits, mode: 0o500,
            onBeforeOffMainReturn: {
                entered.continuation.yield()
                for await _ in release.stream { break }
            }
        ) { source in
            guard let handle = try? FileHandle(forWritingTo: source) else { return }
            defer { try? handle.close() }
            try? handle.truncate(atOffset: 24)
        }
        defer { fixture.cleanup() }
        let storage = fixture.storage
        let task = Task { @MainActor in await storage.stageFiles(fixture.sources) }
        try await awaitStagingReady(entered.stream, worker: task, release: release.continuation,
                                    description: "failed worker before registration")
        let setup = Result {
            let batch = try XCTUnwrap(fixture.permissions.root)
            let outputs = stagedRegularFiles(under: batch)
            let missing = try XCTUnwrap(outputs.first { $0.lastPathComponent == fixture.sources[0].lastPathComponent })
            let survivor = try XCTUnwrap(outputs.first { $0.lastPathComponent == fixture.sources[1].lastPathComponent })
            XCTAssertEqual(Self.stagedFileSize(missing), 64)
            XCTAssertEqual(Self.stagedFileSize(survivor), 24)
            let fm = FileManager.default
            try fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: missing.deletingLastPathComponent().path(percentEncoded: false))
            try fm.removeItem(at: missing)
            try fm.setAttributes([.posixPermissions: 0o000], ofItemAtPath: survivor.deletingLastPathComponent().path(percentEncoded: false))
            let inaccessible = survivor.withUnsafeFileSystemRepresentation { path in
                guard let path else { return false }
                var info = stat()
                return Darwin.lstat(path, &info) == -1 && errno == EACCES
            }
            XCTAssertTrue(inaccessible, "Remaining output must be inaccessible, not absent")
        }
        release.continuation.finish()
        let result = await task.value
        try setup.get()
        XCTAssertNil(result)
        XCTAssertEqual(storage.currentStagedFiles, 1)
        XCTAssertEqual(storage.currentStagedBytes, 24, "Registration must charge the inaccessible survivor but not the vanished 64B leaf")
    }

    private typealias Stage = @MainActor () async -> FilePanelStorage.StagedResult?

    private struct StageWorker {
        let description: String
        let task: Task<Void, Never>
        let done: AsyncStream<FilePanelStorage.StagedResult?>
        let exited: AsyncStream<Void>
    }

    // The normal XCTest workspace is removed at teardown. Give a handoff its own
    // workspace so even an undrained task cannot race fixture removal/restoration.
    @MainActor private final class HandoffWorkspace {
        let directory: URL
        var cleanup: (@MainActor () -> Void)?
        private var workers = 0
        private var closing = false

        init() throws {
            directory = URL.temporaryDirectory.appending(path: "PreviewHandoff-\(UUID().uuidString)", directoryHint: .isDirectory)
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
        }

        func startWorker() -> @MainActor () -> Void {
            workers += 1
            return {
                self.workers -= 1
                self.cleanupWhenIdle()
            }
        }

        func start(_ description: String, _ stage: @escaping Stage) -> StageWorker {
            let done = AsyncStream<FilePanelStorage.StagedResult?>.makeStream()
            // Timing out cancels the result iterator. Drain on a separate signal.
            let exited = AsyncStream<Void>.makeStream()
            let exit = startWorker()
            let task = Task { @MainActor in
                defer {
                    exit()
                    exited.continuation.yield()
                    exited.continuation.finish()
                }
                done.continuation.yield(await stage())
                done.continuation.finish()
            }
            return StageWorker(description: description, task: task, done: done.stream, exited: exited.stream)
        }

        func close() {
            closing = true
            cleanupWhenIdle()
        }

        private func cleanupWhenIdle() {
            guard closing, workers == 0 else { return }
            cleanup?()
            cleanup = nil
            do { try FileManager.default.removeItem(at: directory) }
            catch { XCTFail("Could not remove the owned handoff workspace: \(error)") }
        }
    }

    private func drain(_ workers: StageWorker...) async {
        for worker in workers {
            try? await awaitStreamEvent(worker.exited, description: "\(worker.description) exit")
        }
    }

    private func holdStage(
        in workspace: HandoffWorkspace, at entered: AsyncStream<Void>, release: () -> Void,
        description: String, _ stage: @escaping Stage
    ) async throws -> StageWorker {
        let holder = workspace.start(description, stage)
        do {
            try await awaitStreamEvent(entered, description: "\(description) ready")
            return holder
        } catch {
            holder.task.cancel()
            release()
            await drain(holder)
            throw error
        }
    }

    private func finishHandoff(
        in workspace: HandoffWorkspace, holder: StageWorker, release: () -> Void, _ stage: @escaping Stage
    ) async throws -> (FilePanelStorage.StagedResult?, FilePanelStorage.StagedResult?) {
        let starting = AsyncStream<Void>.makeStream()
        let queued = workspace.start("\(holder.description) follower") {
            starting.continuation.yield()
            return await stage()
        }
        var released = false
        do {
            try await awaitStreamEvent(starting.stream, description: "\(queued.description) starting")
            release()
            released = true
            let first = try await awaitStreamEvent(holder.done, description: "\(holder.description) completion")
            let second = try await awaitStreamEvent(queued.done, description: "\(queued.description) completion")
            return (first, second)
        } catch {
            queued.task.cancel()
            holder.task.cancel()
            if !released { release() }
            await drain(holder, queued)
            throw error
        }
    }

    // A separate owner holds the real shared gate without altering the queued owner's debit.
    private func stageAfterGateHandoff(
        at root: URL, workspace: HandoffWorkspace, _ stage: @escaping Stage
    ) async throws -> FilePanelStorage.StagedResult? {
        let source = root.deletingLastPathComponent().appending(path: "\(root.lastPathComponent)-empty.bin")
        try Data().write(to: source)
        let held = AsyncStream<Void>.makeStream()
        let release = AsyncStream<Void>.makeStream()
        let holder = FilePanelStorage(root: root, onBeforeOffMainReturn: {
            held.continuation.yield()
            for await _ in release.stream { break }
        })
        let holding = try await holdStage(in: workspace, at: held.stream,
                                          release: { release.continuation.finish() }, description: "gate handoff holder") {
            await holder.stageFiles([source])
        }
        let (heldResult, queuedResult) = try await finishHandoff(in: workspace, holder: holding, release: {
            holding.task.cancel()
            release.continuation.finish()
        }, stage)
        XCTAssertNil(heldResult)
        return queuedResult
    }

    private func restoreOnFirstCommitCheck(_ permissions: StagingPermissions) -> @MainActor () -> Bool {
        var restored = false
        return {
            if !restored {
                restored = true
                do { try permissions.restore() }
                catch {
                    XCTFail("Could not restore staging permissions at handoff: \(error)")
                    return false
                }
            }
            return true
        }
    }

    private func checkFailedAsyncBatchCleanup(limits: FilePanelStorage.Limits) async throws {
        let workspace = try HandoffWorkspace()
        defer { workspace.close() }
        let root = workspace.directory.appending(path: "partial-async-files")
        let entered = AsyncStream<Void>.makeStream()
        let release = DispatchGroup()
        let fixture = try PartialBatchFixture(
            root: root, limits: limits, mode: 0o500
        ) { _ in
            guard !Thread.isMainThread else { XCTFail("File worker reached write hook on the main thread"); return }
            entered.continuation.yield()
            if release.wait(timeout: .now() + .seconds(15)) == .timedOut { XCTFail("Timed out holding partial file write") }
        }
        workspace.cleanup = fixture.cleanup
        let storage = fixture.storage
        let cancelled = try await cancelStaging(in: workspace, at: entered.stream, release: release, description: "partial file write") {
            await storage.stageFiles(fixture.sources)
        }
        XCTAssertNil(cancelled, "Mid-stream cancellation must reject delivery")
        let batch = try XCTUnwrap(fixture.permissions.root)
        XCTAssertTrue(Self.stagedPathExists(batch))
        XCTAssertEqual(storage.currentStagedFiles, 2)
        XCTAssertEqual(storage.currentStagedBytes, 80, "Cancelled batch retains 64 + 16 bytes")
        let blocked = try await completion(of: workspace.start("blocked file retry") { await storage.stageFiles([fixture.next]) })
        XCTAssertNil(blocked, "Retained batch must block the next stage")
        XCTAssertFalse(fixture.nextStreamed)
        XCTAssertEqual(storage.currentStagedFiles, 2)
        XCTAssertEqual(storage.currentStagedBytes, 80)

        let restore = restoreOnFirstCommitCheck(fixture.permissions)
        let retried = try await stageAfterGateHandoff(at: root, workspace: workspace) {
            await storage.stageFiles([fixture.next], shouldCommit: restore)
        }
        XCTAssertNil(fixture.permissions.root, "Cleanup became possible at the handoff")
        XCTAssertNotNil(retried, "The queued 64B file must fit once the retained 80B is removed from the 128B budget")
        guard let recovered = retried else { return }
        XCTAssertFalse(Self.stagedPathExists(batch))
        XCTAssertEqual(storage.currentStagedFiles, 1)
        XCTAssertEqual(storage.currentStagedBytes, 64)
        storage.discard(recovered)
        XCTAssertEqual(storage.currentStagedFiles, 0)
        XCTAssertEqual(storage.currentStagedBytes, 0)
    }

    private func checkFailedSyncPhotoCleanup(in workspace: URL, photo: UIImage) throws {
        let fixture = PartialPhotoFixture(root: workspace.appending(path: "partial-photo-sync")) {
            throw CancellationError()
        }
        defer { fixture.cleanup() }
        let storage = fixture.storage
        XCTAssertNil(storage.writePhoto(photo), "A thrown write hook must reject the staged photo")
        let leftover = try fixture.checkRetainedPhoto()
        XCTAssertNil(storage.writePhoto(photo), "Retained JPEG must block the next write before encoding")
        XCTAssertEqual(fixture.encodeCount, 1)
        _ = try fixture.checkRetainedPhoto()

        try fixture.permissions.restore()
        let recovered = try XCTUnwrap(storage.writePhoto(photo), "Retry must remove the JPEG and refund quota")
        XCTAssertFalse(Self.stagedPathExists(leftover))
        XCTAssertTrue(Self.stagedPathExists(recovered))
        XCTAssertEqual(fixture.encodeCount, 2)
        XCTAssertEqual(storage.currentStagedFiles, 1)
        XCTAssertEqual(storage.currentStagedBytes, Self.stagedFileSize(recovered))
    }

    private func checkFailedAsyncPhotoCleanup(photo: UIImage) async throws {
        let workspace = try HandoffWorkspace()
        defer { workspace.close() }
        let root = workspace.directory.appending(path: "partial-async-photo")
        let entered = AsyncStream<Void>.makeStream()
        let release = DispatchGroup()
        let fixture = PartialPhotoFixture(root: root) {
            guard !Thread.isMainThread else { XCTFail("Photo worker reached write hook on the main thread"); throw CancellationError() }
            entered.continuation.yield()
            if release.wait(timeout: .now() + .seconds(15)) == .timedOut {
                XCTFail("Timed out holding JPEG write")
                throw CancellationError()
            }
        }
        workspace.cleanup = fixture.cleanup
        let storage = fixture.storage
        let cancelled = try await cancelStaging(in: workspace, at: entered.stream, release: release, description: "JPEG write") {
            await storage.stagePhoto(photo)
        }
        XCTAssertNil(cancelled, "Cancellation after writing must reject the staged photo")
        let leftover = try fixture.checkRetainedPhoto()
        let blocked = try await completion(of: workspace.start("blocked photo retry") { await storage.stagePhoto(photo) })
        XCTAssertNil(blocked, "Retained JPEG must block the next stage before encoding")
        XCTAssertEqual(fixture.encodeCount, 1)
        _ = try fixture.checkRetainedPhoto()

        let prepared = try XCTUnwrap(storage.preparePhoto(photo))
        let restore = restoreOnFirstCommitCheck(fixture.permissions)
        let retried = try await stageAfterGateHandoff(at: root, workspace: workspace) {
            await storage.stagePreparedPhoto(prepared, shouldCommit: restore)
        }
        XCTAssertNil(fixture.permissions.root, "JPEG removal became possible at the handoff")
        XCTAssertNotNil(retried, "The queued photo must use the slot recovered at handoff")
        guard let recovered = retried else { return }
        XCTAssertFalse(Self.stagedPathExists(leftover))
        XCTAssertEqual(fixture.encodeCount, 2)
        XCTAssertEqual(storage.currentStagedFiles, 1)
        XCTAssertGreaterThan(storage.currentStagedBytes, 0)
        storage.discard(recovered)
        XCTAssertEqual(storage.currentStagedFiles, 0)
        XCTAssertEqual(storage.currentStagedBytes, 0)
    }

    private func cancelStaging(
        in workspace: HandoffWorkspace, at entered: AsyncStream<Void>, release: DispatchGroup,
        description: String, _ stage: @escaping Stage
    ) async throws -> FilePanelStorage.StagedResult? {
        release.enter()
        let worker = try await holdStage(in: workspace, at: entered, release: { release.leave() }, description: description, stage)
        worker.task.cancel()
        release.leave()
        return try await completion(of: worker)
    }

    private func completion(of worker: StageWorker) async throws -> FilePanelStorage.StagedResult? {
        do {
            return try await awaitStreamEvent(worker.done, description: "\(worker.description) completion")
        } catch {
            worker.task.cancel()
            await drain(worker)
            throw error
        }
    }

    nonisolated private final class StagingPermissions: Sendable {
        private let directories = OSAllocatedUnfairLock(initialState: [URL]())
        var root: URL? { directories.withLock { $0.first } }

        func blockRemoval(_ topDown: [URL], mode: Int) {
            directories.withLock { $0 = topDown }
            for directory in topDown.reversed() { try? setMode(mode, on: directory) }
        }

        func restore(keepingRootLocked: Bool = false) throws {
            let topDown = directories.withLock { $0 }
            for directory in topDown.dropFirst(keepingRootLocked ? 1 : 0) {
                try setMode(0o700, on: directory)
            }
            if !keepingRootLocked { directories.withLock { $0.removeAll() } }
        }

        func restoreBestEffort() {
            for directory in directories.withLock({ $0 }) { try? setMode(0o700, on: directory) }
        }

        private func setMode(_ mode: Int, on directory: URL) throws {
            try FileManager.default.setAttributes([.posixPermissions: mode], ofItemAtPath: directory.path(percentEncoded: false))
        }
    }

    @MainActor private struct PartialBatchFixture {
        let storage: FilePanelStorage
        let sources: [URL]
        let next: URL
        let permissions: StagingPermissions
        private let streamed: OSAllocatedUnfairLock<Bool>
        var nextStreamed: Bool { streamed.withLock { $0 } }

        init(
            root: URL, limits: FilePanelStorage.Limits, mode: Int,
            onBeforeOffMainReturn: (@Sendable () async -> Void)? = nil,
            onPartialWrite: @escaping @Sendable (URL) -> Void
        ) throws {
            let workspace = root.deletingLastPathComponent()
            let files = ["first", "partial", "next"].map { workspace.appending(path: "\(root.lastPathComponent)-\($0).bin") }
            for file in files { try Data(repeating: 0x42, count: 64).write(to: file) }
            sources = Array(files.prefix(2))
            next = files[2]
            let partial = files[1], followUp = files[2]
            let permissions = StagingPermissions()
            let streamed = OSAllocatedUnfairLock(initialState: false)
            self.permissions = permissions
            self.streamed = streamed
            storage = FilePanelStorage(root: root, limits: limits, chunkSize: 16, onStreamChunk: { source, written in
                if source == followUp { streamed.withLock { $0 = true } }
                guard source == partial, written == 16 else { return }
                let fm = FileManager.default
                if let owner = (try? fm.contentsOfDirectory(at: root, includingPropertiesForKeys: nil))?.first,
                   let batch = (try? fm.contentsOfDirectory(at: owner, includingPropertiesForKeys: nil))?.first,
                   let leaves = try? fm.contentsOfDirectory(at: batch, includingPropertiesForKeys: nil) {
                    permissions.blockRemoval([batch] + leaves, mode: mode)
                }
                onPartialWrite(source)
            }, onBeforeOffMainReturn: onBeforeOffMainReturn)
        }

        func cleanup() {
            permissions.restoreBestEffort()
            storage.removeOwnedFiles()
        }
    }

    @MainActor private struct PartialPhotoFixture {
        let storage: FilePanelStorage
        let permissions: StagingPermissions
        private let state: OSAllocatedUnfairLock<(first: (url: URL, bytes: Int64)?, encodeCount: Int)>
        var encodeCount: Int { state.withLock { $0.encodeCount } }

        init(root: URL, afterFirstWrite: @escaping @Sendable () throws -> Void) {
            let permissions = StagingPermissions()
            let state = OSAllocatedUnfairLock(initialState: (first: Optional<(url: URL, bytes: Int64)>.none, encodeCount: 0))
            self.permissions = permissions
            self.state = state
            storage = FilePanelStorage(
                root: root,
                limits: .init(
                    maxFileBytes: 8_192, maxBatchFiles: 4, maxBatchBytes: 8_192,
                    maxTotalFiles: 1, maxTotalBytes: 8_192,
                    maxPhotoDimension: 64, maxPhotoPixels: 4_096, maxPhotoBytes: 8_192
                ),
                onBeforePhotoEncode: { state.withLock { $0.encodeCount += 1 } },
                onPhotoWritten: { target in
                    let firstWrite = state.withLock { state -> Bool in
                        guard state.first == nil else { return false }
                        state.first = (target, GatewayFilePanelTests.stagedFileSize(target))
                        return true
                    }
                    guard firstWrite else { return }
                    permissions.blockRemoval([target.deletingLastPathComponent()], mode: 0o500)
                    try afterFirstWrite()
                }
            )
        }

        func checkRetainedPhoto(file: StaticString = #filePath, line: UInt = #line) throws -> URL {
            let first = try XCTUnwrap(state.withLock { $0.first }, file: file, line: line)
            XCTAssertGreaterThan(first.bytes, 0, file: file, line: line)
            XCTAssertTrue(GatewayFilePanelTests.stagedPathExists(first.url), file: file, line: line)
            XCTAssertEqual(storage.currentStagedFiles, 1, file: file, line: line)
            XCTAssertEqual(storage.currentStagedBytes, first.bytes, file: file, line: line)
            return first.url
        }

        func cleanup() {
            permissions.restoreBestEffort()
            storage.removeOwnedFiles()
        }
    }

    nonisolated private static func stagedPathExists(_ url: URL) -> Bool {
        FileManager.default.fileExists(atPath: url.path(percentEncoded: false))
    }

    nonisolated private static func stagedFileSize(_ url: URL) -> Int64 {
        url.withUnsafeFileSystemRepresentation { path in
            guard let path else { return 0 }
            var st = stat()
            return Darwin.lstat(path, &st) == 0 ? Int64(st.st_size) : 0
        }
    }

    private func stagedRegularFiles(under root: URL) -> [URL] {
        let entries = FileManager.default.enumerator(at: root, includingPropertiesForKeys: [.isRegularFileKey])
        return (entries?.allObjects as? [URL] ?? []).filter {
            (try? $0.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true
        }
    }

    @MainActor private final class HeldPickerDismissal: NSObject, UIViewControllerTransitioningDelegate, UIViewControllerAnimatedTransitioning {
        private var transition: (any UIViewControllerContextTransitioning)?
        private var released = false
        private(set) var started = false

        func animationController(forDismissed dismissed: UIViewController) -> (any UIViewControllerAnimatedTransitioning)? {
            self
        }

        func transitionDuration(using transitionContext: (any UIViewControllerContextTransitioning)?) -> TimeInterval { 0.25 }

        func animateTransition(using transitionContext: any UIViewControllerContextTransitioning) {
            started = true
            if released { transitionContext.completeTransition(true) }
            else { transition = transitionContext }
        }

        func release() {
            released = true
            let held = transition
            transition = nil
            held?.completeTransition(true)
        }
    }

    private func awaitStagingReady<Value: Sendable>(
        _ entered: AsyncStream<Void>, worker: Task<Value, Never>,
        release: AsyncStream<Void>.Continuation, description: String
    ) async throws {
        do {
            try await awaitStreamEvent(entered, description: description)
        } catch {
            worker.cancel()
            release.finish()
            _ = await worker.value
            throw error
        }
    }

    private func awaitPresenterStagingReady(
        _ entered: AsyncStream<Void>, presenter: FilePanelPresenter, release: AsyncStream<Void>.Continuation,
        exited: AsyncStream<Void>, description: String
    ) async throws {
        do {
            try await awaitStreamEvent(entered, description: description)
        } catch {
            presenter.cancel()
            release.finish()
            try? await awaitStreamEvent(exited, description: "\(description) worker exit")
            throw error
        }
    }

    @discardableResult
    private func awaitStreamEvent<Event: Sendable>(
        _ stream: AsyncStream<Event>,
        timeout: Duration = .seconds(5),
        description: String,
        onTimeout: @escaping @Sendable () -> Void = {}
    ) async throws -> Event {
        try await withThrowingTaskGroup(of: Event.self) { group in
            group.addTask {
                for await event in stream { return event }
                throw CancellationError()
            }
            group.addTask {
                try await Task.sleep(for: timeout)
                onTimeout()
                XCTFail("Timed out waiting for staging hook event: \(description)")
                throw CancellationError()
            }
            guard let first = try await group.next() else { throw CancellationError() }
            group.cancelAll()
            return first
        }
    }

    func testFilePanelPresenterAsyncStagingAndCancellationLeaveNoResidue() async throws {
        let workspace = try PreviewStateFixture(self).file.deletingLastPathComponent()
        let fileA = workspace.appending(path: "picked-a.txt")
        let fileB = workspace.appending(path: "picked-b.txt")
        try Data("picked payload A".utf8).write(to: fileA)
        try Data("picked payload B".utf8).write(to: fileB)

        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let delegate = try XCTUnwrap(scene.delegate as? SceneDelegate)
        let window = try XCTUnwrap(delegate.window)
        let originalRoot = window.rootViewController
        let host = UIViewController()
        window.rootViewController = host
        window.makeKeyAndVisible()
        addTeardownBlock { @MainActor in
            host.dismiss(animated: false)
            window.rootViewController = originalRoot
        }

        let noCamera = StillPhotoAuthorization(isAvailable: { false }, status: { .denied }, request: { $0(false) })

        // 1. Cancel while off-main file staging is in flight: completes once with nil and leaves zero temp copies.
        let cancelRoot = workspace.appending(path: "presenter-cancel")
        let enteredOffMain = AsyncStream<Void>.makeStream()
        let releaseOffMain = AsyncStream<Void>.makeStream()
        let cancelWorkerExited = AsyncStream<Void>.makeStream()
        let cancelStorage = FilePanelStorage(
            root: cancelRoot,
            onBeforeOffMainReturn: {
                enteredOffMain.continuation.yield()
                for await _ in releaseOffMain.stream { break }
            },
            onStagingComplete: {
                cancelWorkerExited.continuation.yield()
            }
        )
        defer { cancelStorage.removeOwnedFiles() }
        defer {
            releaseOffMain.continuation.yield()
            releaseOffMain.continuation.finish()
        }
        let cancelPresenter = FilePanelPresenter(owner: host, storage: cancelStorage, camera: noCamera)
        var cancelResults: [[URL]?] = []
        let picker = cancelPresenter.makeDocumentPicker(allowsMultipleSelection: true)
        cancelPresenter.presentPickerDirectly(picker, allowsMultipleSelection: true) { cancelResults.append($0) }
        try await waitForPreview { host.presentedViewController === picker && !picker.isBeingPresented && picker.transitionCoordinator == nil }

        cancelPresenter.documentPicker(picker, didPickDocumentsAt: [fileA, fileB])
        try await awaitPresenterStagingReady(enteredOffMain.stream, presenter: cancelPresenter,
                                             release: releaseOffMain.continuation, exited: cancelWorkerExited.stream,
                                             description: "enteredOffMain")
        cancelPresenter.cancel()
        let cancelCompletedOnce = cancelResults.count == 1
        XCTAssertEqual(cancelResults.count, 1, "Cancel must complete synchronously exactly once")
        if cancelCompletedOnce { XCTAssertNil(cancelResults[0], "Cancelled selection must deliver nil") }
        releaseOffMain.continuation.yield()
        releaseOffMain.continuation.finish()
        // Wait on actual worker + cleanup completion instead of a sleep heuristic.
        try await awaitStreamEvent(cancelWorkerExited.stream, description: "cancelWorkerExited")
        guard cancelCompletedOnce else { return }
        try await waitForPreview { host.presentedViewController == nil }
        XCTAssertEqual(cancelResults.count, 1, "Late off-main staging result must be discarded after cancel")
        XCTAssertTrue(stagedRegularFiles(under: cancelRoot).isEmpty, "Cancelled async staging must leave zero temp residue")
        XCTAssertEqual(cancelStorage.currentStagedFiles, 0)
        XCTAssertEqual(cancelStorage.currentStagedBytes, 0)

        // 2. Normal async file selection delivers staged copies only AFTER picker dismissal.
        let okRoot = workspace.appending(path: "presenter-ok")
        let okStorage = FilePanelStorage(root: okRoot)
        defer { okStorage.removeOwnedFiles() }
        let okPresenter = FilePanelPresenter(owner: host, storage: okStorage, camera: noCamera)
        var okResults: [[URL]?] = []
        var okPresentedAtCallback: UIViewController?
        let picker2 = okPresenter.makeDocumentPicker(allowsMultipleSelection: true)
        okPresenter.presentPickerDirectly(picker2, allowsMultipleSelection: true) { files in
            okPresentedAtCallback = host.presentedViewController
            okResults.append(files)
        }
        try await waitForPreview { host.presentedViewController === picker2 && !picker2.isBeingPresented && picker2.transitionCoordinator == nil }

        okPresenter.documentPicker(picker2, didPickDocumentsAt: [fileA, fileB])
        try await waitForPreview { okResults.count == 1 && host.presentedViewController == nil }
        XCTAssertNil(okPresentedAtCallback, "Completion must not run while picker is still presented")
        XCTAssertEqual(okResults.count, 1)
        guard okResults.count == 1 else { return }
        let delivered = try XCTUnwrap(okResults[0])
        XCTAssertEqual(delivered.map(\.lastPathComponent), ["picked-a.txt", "picked-b.txt"])
        guard delivered.count == 2 else { return }
        XCTAssertEqual(try Data(contentsOf: delivered[0]), Data("picked payload A".utf8))
        XCTAssertEqual(try Data(contentsOf: delivered[1]), Data("picked payload B".utf8))
        XCTAssertEqual(okStorage.currentStagedFiles, 2)
        XCTAssertEqual(okStorage.currentStagedBytes, Int64("picked payload A".utf8.count + "picked payload B".utf8.count))

        // 3. Single-selection mode rejects multiple URLs without staging anything.
        let singleRoot = workspace.appending(path: "presenter-single")
        let singleStorage = FilePanelStorage(root: singleRoot)
        defer { singleStorage.removeOwnedFiles() }
        let singlePresenter = FilePanelPresenter(owner: host, storage: singleStorage, camera: noCamera)
        var singleResults: [[URL]?] = []
        let picker3 = singlePresenter.makeDocumentPicker(allowsMultipleSelection: false)
        singlePresenter.presentPickerDirectly(picker3, allowsMultipleSelection: false) { singleResults.append($0) }
        try await waitForPreview { host.presentedViewController === picker3 && !picker3.isBeingPresented && picker3.transitionCoordinator == nil }
        singlePresenter.documentPicker(picker3, didPickDocumentsAt: [fileA, fileB])
        try await waitForPreview { singleResults.count == 1 && host.presentedViewController == nil }
        XCTAssertEqual(singleResults.count, 1)
        guard singleResults.count == 1 else { return }
        XCTAssertNil(singleResults[0])
        XCTAssertTrue(stagedRegularFiles(under: singleRoot).isEmpty)

        // 4. Async photo staging and mid-staging cancellation via UIImagePickerController delegate.
        let photoRoot = workspace.appending(path: "presenter-photo-cancel")
        let enteredPhotoOffMain = AsyncStream<Void>.makeStream()
        let releasePhotoOffMain = AsyncStream<Void>.makeStream()
        let photoWorkerExited = AsyncStream<Void>.makeStream()
        let photoStorage = FilePanelStorage(
            root: photoRoot,
            onBeforeOffMainReturn: {
                enteredPhotoOffMain.continuation.yield()
                for await _ in releasePhotoOffMain.stream { break }
            },
            onStagingComplete: {
                photoWorkerExited.continuation.yield()
            }
        )
        defer { photoStorage.removeOwnedFiles() }
        defer {
            releasePhotoOffMain.continuation.yield()
            releasePhotoOffMain.continuation.finish()
        }
        let photoPresenter = FilePanelPresenter(owner: host, storage: photoStorage, camera: noCamera)
        var photoResults: [[URL]?] = []
        let imagePicker = UIImagePickerController()
        imagePicker.delegate = photoPresenter
        photoPresenter.presentPickerDirectly(imagePicker, allowsMultipleSelection: false) { photoResults.append($0) }
        try await waitForPreview { host.presentedViewController === imagePicker && !imagePicker.isBeingPresented && imagePicker.transitionCoordinator == nil }
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let captured = UIGraphicsImageRenderer(size: CGSize(width: 24, height: 16), format: format).image { ctx in
            UIColor.orange.setFill()
            ctx.fill(CGRect(x: 0, y: 0, width: 24, height: 16))
        }
        photoPresenter.imagePickerController(imagePicker, didFinishPickingMediaWithInfo: [.originalImage: captured])
        try await awaitPresenterStagingReady(enteredPhotoOffMain.stream, presenter: photoPresenter,
                                             release: releasePhotoOffMain.continuation, exited: photoWorkerExited.stream,
                                             description: "enteredPhotoOffMain")
        photoPresenter.cancel()
        let photoCompletedOnce = photoResults.count == 1
        XCTAssertEqual(photoResults.count, 1)
        if photoCompletedOnce { XCTAssertNil(photoResults[0]) }
        releasePhotoOffMain.continuation.yield()
        releasePhotoOffMain.continuation.finish()
        try await awaitStreamEvent(photoWorkerExited.stream, description: "photoWorkerExited")
        guard photoCompletedOnce else { return }
        try await waitForPreview { host.presentedViewController == nil }
        XCTAssertEqual(photoResults.count, 1, "Late off-main photo staging result must be discarded after cancel")
        XCTAssertTrue(stagedRegularFiles(under: photoRoot).isEmpty, "Cancelled async photo staging must leave zero temp residue")
        XCTAssertEqual(photoStorage.currentStagedFiles, 0)
        XCTAssertEqual(photoStorage.currentStagedBytes, 0)

        // 5. Normal async photo staging via UIImagePickerController delegate delivers metadata-free JPEG after dismissal.
        let photoOkRoot = workspace.appending(path: "presenter-photo-ok")
        let photoOkStorage = FilePanelStorage(root: photoOkRoot)
        defer { photoOkStorage.removeOwnedFiles() }
        let photoOkPresenter = FilePanelPresenter(owner: host, storage: photoOkStorage, camera: noCamera)
        var photoOkResults: [[URL]?] = []
        var photoPresentedAtCallback: UIViewController?
        let imagePicker2 = UIImagePickerController()
        imagePicker2.delegate = photoOkPresenter
        photoOkPresenter.presentPickerDirectly(imagePicker2, allowsMultipleSelection: false) { files in
            photoPresentedAtCallback = host.presentedViewController
            photoOkResults.append(files)
        }
        try await waitForPreview { host.presentedViewController === imagePicker2 && !imagePicker2.isBeingPresented && imagePicker2.transitionCoordinator == nil }
        photoOkPresenter.imagePickerController(imagePicker2, didFinishPickingMediaWithInfo: [.originalImage: captured])
        try await waitForPreview { photoOkResults.count == 1 && host.presentedViewController == nil }
        XCTAssertNil(photoPresentedAtCallback, "Photo completion must not run while image picker is still presented")
        XCTAssertEqual(photoOkResults.count, 1)
        guard photoOkResults.count == 1 else { return }
        let deliveredPhoto = try XCTUnwrap(photoOkResults[0]?.first)
        XCTAssertEqual(deliveredPhoto.pathExtension, "jpg")
        XCTAssertTrue(FileManager.default.fileExists(atPath: deliveredPhoto.path()))
        XCTAssertEqual(photoOkStorage.currentStagedFiles, 1)
        XCTAssertGreaterThan(photoOkStorage.currentStagedBytes, 0)

        // 6. Cancel AFTER off-main staging has committed into Flow.staged but BEFORE picker dismissal finishes
        // must discard the committed batch on disk and refund its storage budget.
        let postCommitRoot = workspace.appending(path: "presenter-cancel-after-commit")
        let postCommitDone = AsyncStream<Void>.makeStream()
        // A timed-out iterator can terminate its stream; keep worker drain independent.
        let postCommitExited = AsyncStream<Void>.makeStream()
        let postCommitStorage = FilePanelStorage(
            root: postCommitRoot,
            onStagingComplete: {
                postCommitDone.continuation.yield()
                postCommitExited.continuation.yield()
            }
        )
        defer { postCommitStorage.removeOwnedFiles() }
        let postCommitPresenter = FilePanelPresenter(owner: host, storage: postCommitStorage, camera: noCamera)
        var postCommitResults: [[URL]?] = []
        let dismissal = HeldPickerDismissal()
        let picker4 = postCommitPresenter.makeDocumentPicker(allowsMultipleSelection: false) { types, asCopy in
            let picker = UIDocumentPickerViewController(forOpeningContentTypes: types, asCopy: asCopy)
            picker.modalPresentationStyle = .custom
            picker.transitioningDelegate = dismissal
            return picker
        }
        defer { postCommitPresenter.cancel(); dismissal.release() }
        postCommitPresenter.presentPickerDirectly(picker4, allowsMultipleSelection: false) { postCommitResults.append($0) }
        try await waitForPreview { host.presentedViewController === picker4 && !picker4.isBeingPresented && picker4.transitionCoordinator == nil }
        postCommitPresenter.documentPicker(picker4, didPickDocumentsAt: [fileA])
        do {
            try await awaitStreamEvent(postCommitDone.stream, description: "postCommitDone")
        } catch {
            postCommitPresenter.cancel()
            dismissal.release()
            try? await awaitStreamEvent(postCommitExited.stream, description: "post-commit worker exit")
            throw error
        }
        try await waitForPreview { dismissal.started }
        // A real UIKit dismissal has started, but the animator holds its completion.
        XCTAssertEqual(postCommitStorage.currentStagedFiles, 1, "Staging must commit before dismissal completes")
        XCTAssertTrue(host.presentedViewController === picker4, "Picker dismissal must still be in flight")
        XCTAssertTrue(postCommitResults.isEmpty, "Completion must still be waiting for picker dismissal")
        postCommitPresenter.cancel()
        dismissal.release()
        try await waitForPreview { host.presentedViewController == nil && picker4.transitionCoordinator == nil }
        XCTAssertEqual(postCommitResults.count, 1)
        XCTAssertEqual(postCommitResults, [nil])
        XCTAssertTrue(stagedRegularFiles(under: postCommitRoot).isEmpty, "Cancel after commit and before dismissal must discard committed files")
        XCTAssertEqual(postCommitStorage.currentStagedFiles, 0)
        XCTAssertEqual(postCommitStorage.currentStagedBytes, 0)
    }

    /// While inactive, shell-owned alerts (confirmation + chooser) are obscured
    /// by a scene-owned public privacy overlay window above the host window,
    /// without mutating UIAlertController's private view hierarchy, dismissing,
    /// cancelling or reloading. While covered, the host window is hidden from
    /// AssistiveTech and retains key-window focus; activation removes the cover
    /// and restores touch and accessibility so a later answer reaches the page.
    func testShellAlertsAreCoveredWhileInactive() async throws {
        let (fixture, controller) = try mount()
        defer { controller.retireOwner() }
        let web = try XCTUnwrap(controller.webView)
        let hostWindow = try XCTUnwrap(controller.view.window)
        let scene = try XCTUnwrap(hostWindow.windowScene)
        try await load("/__preview/file-panel", title: "Preview File Fixture", in: web, from: fixture)
        // Both answers must survive a covered interval and reach the page.
        for (message, action, expected) in [("Fixture covered confirmation", String(localized: "Continue"), true),
                                            ("Fixture covered cancellation", String(localized: "Cancel"), false)] {
            let alert = try await presentConfirmation(message, in: controller, from: web)
            XCTAssertFalse(hostWindow.accessibilityElementsHidden,
                           "An active alert's host window remains exposed to accessibility")
            XCTAssertNil(scenePrivacyOverlayWindow(in: scene))
            let alertCenter = alert.view.convert(CGPoint(x: alert.view.bounds.midX, y: alert.view.bounds.midY), to: hostWindow)

            // Inactivity covers the alert via a scene-owned overlay window above the host
            // window and hides the host window from accessibility, without touching
            // UIAlertController's private subviews or dismissing it.
            controller.coverForInactivity()
            let overlayWindow = try XCTUnwrap(scenePrivacyOverlayWindow(in: scene),
                                              "The presented shell alert must be covered by a scene-owned overlay window on inactivity")
            let overlayView = try XCTUnwrap(overlayWindow.previewSubview("gateway.privacyOverlay", of: UIView.self))
            XCTAssertFalse(overlayWindow === hostWindow)
            XCTAssertFalse(overlayWindow.isHidden)
            XCTAssertTrue(overlayWindow.isOpaque && overlayView.isOpaque)
            XCTAssertEqual(overlayWindow.alpha, 1)
            XCTAssertEqual(overlayView.alpha, 1)
            XCTAssertGreaterThan(overlayWindow.windowLevel.rawValue, hostWindow.windowLevel.rawValue)
            XCTAssertGreaterThanOrEqual(overlayWindow.windowLevel.rawValue, UIWindow.Level.alert.rawValue)
            XCTAssertTrue(hostWindow.isKeyWindow && !overlayWindow.isKeyWindow, "Overlay must not steal key window focus")
            XCTAssertTrue(hostWindow.accessibilityElementsHidden, "Host window must be hidden from accessibility while covered")
            XCTAssertTrue(overlayView.isAccessibilityElement && overlayView.accessibilityViewIsModal)
            let centerInOverlay = overlayWindow.convert(alertCenter, from: hostWindow)
            XCTAssertTrue(overlayWindow.bounds.contains(centerInOverlay))
            XCTAssertTrue(overlayWindow.hitTest(centerInOverlay, with: nil) === overlayView,
                          "The scene overlay sits above and intercepts input over the alert")
            XCTAssertNil(alert.view.previewSubview("gateway.alertCover", of: UIView.self),
                         "Privacy cover must not inject subviews into UIAlertController")
            XCTAssertFalse(alert.view.accessibilityElementsHidden,
                           "Privacy cover must not mutate UIAlertController's view accessibility")
            XCTAssertTrue(controller.presentedViewController === alert, "Covering does not dismiss the alert")

            // Activation hides the overlay and restores the host window's accessibility
            // and active touch routing, still without dismissing the alert.
            controller.uncoverAfterActivation()
            try await waitForPreview { self.scenePrivacyOverlayWindow(in: scene) == nil }
            XCTAssertTrue(overlayWindow.isHidden, "The overlay is hidden on activation")
            XCTAssertFalse(hostWindow.accessibilityElementsHidden,
                           "Activation must restore host window accessibility")
            XCTAssertTrue(hostWindow.isKeyWindow, "Activation must keep key window focus on the host window")
            XCTAssertTrue(controller.presentedViewController === alert, "Uncovering does not dismiss the alert")
            XCTAssertTrue(hostWindow.hitTest(alertCenter, with: nil)?.isDescendant(of: alert.view) == true,
                          "Active touch must reach the restored alert")
            // Activate the real UIKit button, not the presenter completion.
            try await activate(action, in: alert)
            try await waitForPreview { controller.presentedViewController == nil }
            // evaluateJavaScript blocks while a dialog is open; read the page after.
            let answer = try await web.evaluateJavaScript("window.confirmAnswer") as? Bool
            XCTAssertEqual(answer, expected, "The answer given after a covered interval reaches the page")
        }
        XCTAssertEqual(web.title, "Preview File Fixture", "Covering must not reload the page")
    }

    /// A page can call window.confirm() while the scene is already inactive. That
    /// alert must be covered from the moment it is presented by the scene-owned
    /// overlay window, without touching UIAlertController's view hierarchy, and
    /// must still answer after activation.
    func testShellAlertPresentedWhileInactiveIsCoveredImmediately() async throws {
        let (fixture, controller) = try mount()
        defer { controller.retireOwner() }
        let web = try XCTUnwrap(controller.webView)
        let hostWindow = try XCTUnwrap(controller.view.window)
        let scene = try XCTUnwrap(hostWindow.windowScene)
        try await load("/__preview/file-panel", title: "Preview File Fixture", in: web, from: fixture)
        controller.coverForInactivity()
        let initialOverlay = try XCTUnwrap(scenePrivacyOverlayWindow(in: scene),
                                           "Inactivity must already have the scene overlay up before a late alert arrives")
        _ = try await web.evaluateJavaScript("""
            window.confirmAnswer = null;
            setTimeout(() => { window.confirmAnswer = window.confirm('Fixture inactive confirmation'); }, 0);
            null
            """)
        try await waitForPreview { controller.presentedViewController is UIAlertController }
        let alert = try XCTUnwrap(controller.presentedViewController as? UIAlertController)
        XCTAssertEqual(alert.message, "Fixture inactive confirmation")
        // Read the state while the presentation is still running.
        XCTAssertTrue(alert.isBeingPresented || alert.transitionCoordinator != nil,
                      "Observed during the presentation, not after it")
        let duringOverlay = try XCTUnwrap(scenePrivacyOverlayWindow(in: scene),
                                          "An alert presented while inactive is covered before it can be seen")
        XCTAssertTrue(duringOverlay === initialOverlay)
        XCTAssertFalse(duringOverlay.isHidden)
        XCTAssertTrue(duringOverlay.isOpaque)
        XCTAssertEqual(duringOverlay.alpha, 1)
        XCTAssertGreaterThan(duringOverlay.windowLevel.rawValue, hostWindow.windowLevel.rawValue)
        XCTAssertTrue(hostWindow.isKeyWindow && !duringOverlay.isKeyWindow)
        XCTAssertTrue(hostWindow.accessibilityElementsHidden,
                      "Host window remains hidden from accessibility while a late alert presents")
        XCTAssertNil(alert.view.previewSubview("gateway.alertCover", of: UIView.self),
                     "Privacy cover must not inject subviews into UIAlertController")
        try await waitForPreview { !alert.isBeingPresented && alert.transitionCoordinator == nil }
        XCTAssertTrue(scenePrivacyOverlayWindow(in: scene) === initialOverlay,
                      "The finished presentation stays covered while inactive")
        let alertCenter = alert.view.convert(CGPoint(x: alert.view.bounds.midX, y: alert.view.bounds.midY), to: hostWindow)
        let overlayView = try XCTUnwrap(initialOverlay.previewSubview("gateway.privacyOverlay", of: UIView.self))
        XCTAssertTrue(initialOverlay.hitTest(initialOverlay.convert(alertCenter, from: hostWindow), with: nil) === overlayView)
        XCTAssertTrue(controller.presentedViewController === alert)

        controller.uncoverAfterActivation()
        try await waitForPreview { self.scenePrivacyOverlayWindow(in: scene) == nil }
        XCTAssertFalse(hostWindow.accessibilityElementsHidden,
                       "Activation restores host window accessibility")
        XCTAssertTrue(hostWindow.isKeyWindow)
        XCTAssertTrue(hostWindow.hitTest(alertCenter, with: nil)?.isDescendant(of: alert.view) == true)
        try await activate(String(localized: "Cancel"), in: alert)
        try await waitForPreview { controller.presentedViewController == nil }
        let answer = try await web.evaluateJavaScript("window.confirmAnswer") as? Bool
        XCTAssertEqual(answer, false)
        XCTAssertEqual(web.title, "Preview File Fixture", "Covering must not reload the page")
    }

    private func scenePrivacyOverlayWindow(in scene: UIWindowScene) -> UIWindow? {
        scene.windows.first { !$0.isHidden && $0.previewSubview("gateway.privacyOverlay", of: UIView.self) != nil }
    }

    /// B3: a page that asks for a second confirmation from the first one's
    /// continuation must get a dialog, not an automatic answer. Measured with a real
    /// activation of the first action: the alert is still the owner's presented
    /// controller while UIKit dismisses it, and UIKit runs the action handler only
    /// once it is gone, so the owner is free when the page asks again. The presenters
    /// need no ordering change for this; a runtime that ran the handler earlier would
    /// fail here by auto-answering the second request.
    func testConsecutiveConfirmationsEachPresentTheirOwnAlert() async throws {
        let (fixture, controller) = try mount()
        defer { controller.retireOwner() }
        let web = try XCTUnwrap(controller.webView)
        try await load("/__preview/file-panel", title: "Preview File Fixture", in: web, from: fixture)
        _ = try await web.evaluateJavaScript("""
            window.firstAnswer = null; window.secondAnswer = null;
            setTimeout(() => {
              window.firstAnswer = window.confirm('B3 first');
              window.secondAnswer = window.confirm('B3 second');
            }, 0);
            null
            """)
        let first = try await presentedAlert("B3 first", in: controller)
        try await activate(String(localized: "Continue"), in: first)
        // Measurement: right after the action ran, UIKit is still dismissing the
        // alert and it is still the owner's presented controller.
        print("B3 after activating the first confirmation: beingDismissed=\(first.isBeingDismissed), " +
              "stillPresented=\(controller.presentedViewController === first)")
        let dismissed = ContinuousClock.now
        while controller.presentedViewController === first, ContinuousClock.now < dismissed + .seconds(5) {
            try await Task.sleep(for: .milliseconds(20))
        }
        print("B3 the first alert remained the presented controller for \(dismissed.duration(to: .now)) after activation")
        let second = try await presentedAlert("B3 second", in: controller, replacing: first)
        XCTAssertFalse(second === first, "The second confirmation is a new dialog, not the first one lingering")
        try await activate(String(localized: "Cancel"), in: second)
        try await waitForPreview { controller.presentedViewController == nil }
        // evaluateJavaScript blocks while a dialog is open; read the page after,
        // through the bounded reader so an unexpected dialog cannot hang the test.
        let answers = await answer(from: web, to: "[window.firstAnswer, window.secondAnswer]") as? [Bool]
        XCTAssertEqual(answers, [true, false], "Each confirmation is answered from its own dialog")
        XCTAssertEqual(web.title, "Preview File Fixture")
    }

    /// B3: the chooser's Cancel ends the same way as a confirmation's answer, so a
    /// confirmation the page asks for from its cancel handler must be presented.
    /// Measured: the cancel handler runs after the chooser is gone.
    func testChooserCancelThenConfirmationPresentsTheConfirmation() async throws {
        let (fixture, controller) = try mount()
        defer { controller.retireOwner() }
        let web = try XCTUnwrap(controller.webView)
        try await load("/__preview/file-panel", title: "Preview File Fixture", in: web, from: fixture)
        _ = try await web.evaluateJavaScript("""
            window.chooserCancels = 0; window.afterChooser = null;
            const input = document.getElementById('files');
            input.oncancel = () => { window.chooserCancels++; window.afterChooser = window.confirm('B3 after chooser cancel'); };
            input.click(); null
            """)
        try await waitForPreview { controller.presentedViewController is UIAlertController }
        let chooser = try XCTUnwrap(controller.presentedViewController as? UIAlertController)
        XCTAssertNil(chooser.title, "The chooser is the shell's own, with no page text")
        XCTAssertNil(chooser.message)
        try await waitForPreview { !chooser.isBeingPresented && chooser.transitionCoordinator == nil }
        try await activate(String(localized: "Cancel"), in: chooser)
        let confirmation = try await presentedAlert("B3 after chooser cancel", in: controller, replacing: chooser)
        XCTAssertFalse(confirmation === chooser)
        try await activate(String(localized: "Continue"), in: confirmation)
        try await waitForPreview { controller.presentedViewController == nil }
        let result = await answer(from: web, to: "[window.chooserCancels, window.afterChooser]") as? [Any]
        XCTAssertEqual(result?.count, 2)
        XCTAssertEqual(result?.first as? Int, 1, "The page's cancel handler ran exactly once")
        XCTAssertEqual(result?.last as? Bool, true, "The confirmation after the chooser is answered from its own dialog")
    }

    /// B3: a confirmation's answer must leave the owner free for the chooser the
    /// page opens from the confirmation's continuation. Measured: the action handler
    /// runs after the confirmation is gone.
    func testConfirmationThenChooserPresentsTheChooser() async throws {
        let (fixture, controller) = try mount()
        defer { controller.retireOwner() }
        let web = try XCTUnwrap(controller.webView)
        try await load("/__preview/file-panel", title: "Preview File Fixture", in: web, from: fixture)
        _ = try await web.evaluateJavaScript("""
            window.chooserCancels = 0; window.beforeChooser = null;
            const input = document.getElementById('files');
            input.oncancel = () => { window.chooserCancels++; };
            setTimeout(() => {
              window.beforeChooser = window.confirm('B3 before chooser');
              document.getElementById('files').click();
            }, 0);
            null
            """)
        let confirmation = try await presentedAlert("B3 before chooser", in: controller)
        try await activate(String(localized: "Continue"), in: confirmation)
        // The chooser must be a new presentation after the confirmation is gone.
        try await waitForPreview {
            guard let presented = controller.presentedViewController else { return false }
            return presented is UIAlertController && presented !== confirmation
        }
        let chooser = try XCTUnwrap(controller.presentedViewController as? UIAlertController)
        XCTAssertNil(chooser.title, "The chooser follows the confirmation; it is not the confirmation lingering")
        XCTAssertNil(chooser.message)
        XCTAssertEqual(Set(chooser.actions.compactMap(\.title)), expectedChooserTitles)
        try await waitForPreview { !chooser.isBeingPresented && chooser.transitionCoordinator == nil }
        try await activate(String(localized: "Cancel"), in: chooser)
        try await waitForPreview { controller.presentedViewController == nil }
        let result = await answer(from: web, to: "[window.beforeChooser, window.chooserCancels, document.getElementById('files').files.length]") as? [Any]
        XCTAssertEqual(result?.count, 3)
        XCTAssertEqual(result?[0] as? Bool, true)
        XCTAssertEqual(result?[1] as? Int, 1, "The chooser was presented for the page and cancelled once")
        XCTAssertEqual(result?[2] as? Int, 0)
    }

    func testConfiguredWebViewUsesNativeFileDelegate() async throws {
        let files = RecordingFiles()
        let confirms = RecordingConfirmations()
        let (fixture, controller) = try mount { origin, _ in
            GatewayFilePanel(origin: origin, presenter: files, confirmations: confirms)
        }
        defer { controller.retireOwner() }
        let web = try XCTUnwrap(controller.webView)
        try await load("/__preview/file-panel", title: "Preview File Fixture", in: web, from: fixture)
        let workspace = try PreviewStateFixture(self).file.deletingLastPathComponent()
        let sample = workspace.appending(path: "fixture.txt")
        try Data("fixture from native chooser".utf8).write(to: sample)
        _ = try await web.evaluateJavaScript("document.getElementById('files').click(); null")
        try await waitForPreview { !files.requests.isEmpty }
        let request = try XCTUnwrap(files.requests.first)
        XCTAssertTrue(request.multiple)
        request.complete([sample])
        let text = try await web.callAsyncJavaScript("""
            const files = document.getElementById('files');
            for (let i = 0; i < 100 && !files.files.length; i++) await new Promise(resolve => setTimeout(resolve, 10));
            return files.files.length ? await files.files[0].text() : 'no file delivered';
            """, arguments: [:], in: nil, contentWorld: .page) as? String
        XCTAssertEqual(text, "fixture from native chooser")

        // Reject WebKit's default Files fallback for a real same-origin subframe.
        let refused = try await web.callAsyncJavaScript("""
            const frame = window.frames[0];
            frame.chooseFromFrame();
            for (let i = 0; i < 100 && !frame.fileRefused; i++) await new Promise(resolve => setTimeout(resolve, 10));
            return frame.fileRefused === true && frame.document.getElementById('frame-file').files.length === 0;
            """, arguments: [:], in: nil, contentWorld: .page) as? Bool
        XCTAssertEqual(refused, true)
        XCTAssertEqual(files.requests.count, 1)
        XCTAssertNil(controller.presentedViewController)
    }

    func testConfiguredWebViewConfirmReturnsChosenBooleanAndRejectsSubframe() async throws {
        let confirms = RecordingConfirmations()
        let (fixture, controller) = try mount { origin, _ in
            GatewayFilePanel(origin: origin, presenter: RecordingFiles(), confirmations: confirms)
        }
        defer { controller.retireOwner() }
        let web = try XCTUnwrap(controller.webView)
        try await load("/__preview/file-panel", title: "Preview File Fixture", in: web, from: fixture)
        for (index, choice) in [true, false].enumerated() {
            _ = try await web.evaluateJavaScript("setTimeout(() => { window.answer = window.confirm('Fixture main confirmation'); }, 0); null")
            try await waitForPreview { confirms.requests.count == index + 1 }
            let request = try XCTUnwrap(confirms.requests.last)
            XCTAssertEqual(request.origin.rootURL, fixture.url())
            XCTAssertEqual(request.message, "Fixture main confirmation")
            request.complete(choice)
            let result = try await web.evaluateJavaScript("window.answer") as? Bool
            XCTAssertEqual(result, choice)
        }
        let rejected = try await web.evaluateJavaScript("window.frames[0].askFromFrame()") as? Bool
        XCTAssertEqual(rejected, false)
        XCTAssertEqual(confirms.requests.count, 2)
        let promptRefused = try await web.evaluateJavaScript("window.prompt('Fixture text request') === null") as? Bool
        XCTAssertEqual(promptRefused, true)
        XCTAssertNil(controller.presentedViewController)
    }

    func testProductionFileChooserCancelsOnProvisionalNavigation() async throws {
        let (fixture, controller) = try mount()
        defer { controller.retireOwner() }
        let web = try XCTUnwrap(controller.webView)
        try await load("/__preview/file-panel", title: "Preview File Fixture", in: web, from: fixture)
        _ = try await web.evaluateJavaScript("""
            window.chooserCancels = 0;
            const input = document.getElementById('files');
            input.oncancel = () => window.chooserCancels++;
            input.click(); null
            """)
        try await waitForPreview { controller.presentedViewController is UIAlertController }
        let chooser = try XCTUnwrap(controller.presentedViewController as? UIAlertController)
        let cameraExists = UIImagePickerController.isSourceTypeAvailable(.camera) && AVCaptureDevice.default(for: .video) != nil
        var actions = [String(localized: "Choose Files"), String(localized: "Cancel")]
        if cameraExists { actions.append(String(localized: "Take Photo")) }
        XCTAssertEqual(Set(chooser.actions.compactMap(\.title)), Set(actions))
        XCTAssertEqual(chooser.actions.filter { $0.style == .cancel }.map(\.title), [String(localized: "Cancel")])
        // Don't activate camera or request permission. Only the presented choice is under observation.
        try await waitForPreview { !chooser.isBeingPresented && chooser.transitionCoordinator == nil }
        try await rejectPairingNavigation(in: web, controller: controller, fixture: fixture)
        let result = try await web.callAsyncJavaScript("""
            for (let i = 0; i < 125 && !window.chooserCancels; i++) await new Promise(resolve => setTimeout(resolve, 20));
            return [window.chooserCancels, document.getElementById('files').files.length];
            """, arguments: [:], in: nil, contentWorld: .page) as? [Int]
        XCTAssertEqual(result, [1, 0], "WebKit receives one cancel and no files in the retained document")
    }

    func testProductionConfirmationLabelsOriginAndRetirementEndsTheDocument() async throws {
        let (fixture, controller) = try mount()
        defer { controller.retireOwner() }
        let web = try XCTUnwrap(controller.webView)
        try await load("/__preview/file-panel", title: "Preview File Fixture", in: web, from: fixture)
        try await waitForPreview {
            controller.view.window?.isKeyWindow == true && controller.presentedViewController == nil
        }
        _ = try await web.evaluateJavaScript("""
            window.confirmAnswer = null;
            setTimeout(() => { window.confirmAnswer = window.confirm('Fixture production confirmation'); }, 0);
            null
            """)
        try await waitForPreview({
            controller.presentedViewController is UIAlertController
        }, message: {
            let presented = controller.presentedViewController.map { String(describing: type(of: $0)) } ?? "nil"
            return "windowAttached=\(controller.view.window != nil) isKeyWindow=\(controller.view.window?.isKeyWindow == true) presentedViewController=\(presented)"
        })
        let alert = try XCTUnwrap(controller.presentedViewController as? UIAlertController)
        XCTAssertEqual(alert.title, fixture.url().absoluteString)
        XCTAssertEqual(alert.message, "Fixture production confirmation")
        XCTAssertEqual(alert.actions.filter { $0.style == .cancel }.map(\.title), [String(localized: "Cancel")])
        XCTAssertEqual(alert.actions.filter { $0.style == .default }.map(\.title), [String(localized: "Continue")])
        try await waitForPreview { !alert.isBeingPresented && alert.transitionCoordinator == nil }
        // WebKit can queue navigation behind an outstanding JS confirm. Retire the real
        // scene owner directly: the panel is dismissed and the asking document is replaced by
        // the empty one, so no script of that page survives its owner.
        controller.retireOwner()
        try await waitForPreview { controller.presentedViewController == nil }
        XCTAssertNil(controller.webView)
        XCTAssertNil(web.window)
        await settle { web.url?.absoluteString == "about:blank" && !web.isLoading }
        let document = await answer(from: web, to: "[location.href, document.scripts.length, typeof window.confirmAnswer].join('|')") as? String
        XCTAssertEqual(document, "about:blank|0|undefined", "Retirement replaces the asking document with the empty one")
    }

    func testDocumentCommitCancelsPanelOpenedByTheOldPageDuringProvisionalLoad() async throws {
        let files = RecordingFiles()
        let (fixture, controller) = try mount { origin, _ in
            GatewayFilePanel(origin: origin, presenter: files, confirmations: RecordingConfirmations())
        }
        defer { controller.retireOwner() }
        let web = try XCTUnwrap(controller.webView)
        try await load("/__preview/file-panel", title: "Preview File Fixture", in: web, from: fixture)
        let pendingCount = try await fixture.requests(.enrolled, "/__preview/file-panel-held").count
        var canceled = 0
        files.onCancel = { canceled += 1 }
        var accepted = 0
        controller.onDocumentInvalidated = { accepted += 1 }

        _ = try await web.evaluateJavaScript("window.marker = 'old'; document.getElementById('files').click(); null")
        try await waitForPreview { files.requests.count == 1 }
        controller.coverForInactivity()
        controller.uncoverAfterActivation()
        XCTAssertEqual(accepted, 0, "A warm scene transition is not navigation")
        XCTAssertEqual(canceled, 0, "Warm cover does not cancel a live panel")

        web.load(URLRequest(url: fixture.url(.enrolled, "/__preview/file-panel-held")))
        try await waitForPreview { accepted == 1 && canceled == 1 }
        let clock = ContinuousClock()
        let deadline = clock.now + .seconds(8)
        var heldCount = pendingCount
        repeat {
            heldCount = try await fixture.requests(.enrolled, "/__preview/file-panel-held").count
            if heldCount != pendingCount { break }
            try await Task.sleep(for: .milliseconds(20))
        } while clock.now < deadline
        XCTAssertEqual(heldCount, pendingCount + 1, "Hold the actual replacement request")
        let oldMarker = try await web.evaluateJavaScript("window.marker") as? String
        XCTAssertEqual(oldMarker, "old")
        _ = try await web.evaluateJavaScript("document.getElementById('files').click(); null")
        try await waitForPreview { files.requests.count == 2 }
        XCTAssertEqual(canceled, 1, "Old visible page can open another panel without a commit")

        var release = URLRequest(url: fixture.url(.enrolled, "/__preview/file-panel-release"), timeoutInterval: 5)
        release.httpMethod = "POST"
        let (_, response) = try await URLSession.shared.data(for: release)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 204)
        try await waitForPreview { web.title == "Preview Replacement Fixture" && !web.isLoading }
        XCTAssertEqual(canceled, 2, "Actual commit must invalidate work opened after acceptance")
        files.requests[1].complete([URL(fileURLWithPath: "/fixture-stale")])
        let replacedMarker = try await web.evaluateJavaScript("typeof window.marker") as? String
        XCTAssertEqual(replacedMarker, "undefined")
        XCTAssertTrue(controller.webView === web)
    }

    /// Forget's promise is that the old page stops. Stopping a load does not end it: a retired
    /// view that anything still retains keeps running script and loading from the gateway. This
    /// test is one such retainer on every runtime; pre-27 WebKit is another, keeping a view alive
    /// after a page's location request is left unanswered.
    func testOwnerRetirementEndsThePagesScript() async throws {
        let (fixture, controller) = try mount(storeMayStayInUse: true)
        var web: WKWebView? = try XCTUnwrap(controller.webView)
        try await load("/__preview/location", title: "Preview Location Fixture", in: try XCTUnwrap(web), from: fixture)
        _ = try await web?.evaluateJavaScript("""
            window.marker = 'retired document';
            setInterval(() => fetch('/__preview/retirement-probe', { cache: 'no-store' }), 250);
            setTimeout(() => { location.href = '/__preview/retirement-navigation'; }, 4000);
            navigator.geolocation.getCurrentPosition(() => {}, () => {}, { timeout: 5000 });
            null
            """)
        func count(_ path: String) async throws -> Int { try await fixture.requests(.enrolled, path).count }
        var live = try await count("/__preview/retirement-probe")
        let deadline = ContinuousClock.now + .seconds(5)
        while live == 0 && ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(100))
            live = try await count("/__preview/retirement-probe")
        }
        XCTAssertGreaterThan(live, 0, "The page's script must be live before retirement")

        controller.retireOwner()
        XCTAssertNil(web?.window, "Retirement takes the view out of the hierarchy")
        await settle(within: .seconds(1)) { web?.url?.absoluteString == "about:blank" && web?.isLoading == false }
        XCTAssertEqual(web?.url?.absoluteString, "about:blank", "Retirement leaves the view on the empty document while something still retains it")
        let document = await answer(from: try XCTUnwrap(web), to: "[location.href, document.scripts.length, typeof window.marker].join('|')") as? String
        XCTAssertEqual(document, "about:blank|0|undefined", "The retired page's script and state must be gone")
        // Requests already in flight at retirement may still arrive. Then watch past the scripted
        // navigation, which is due four seconds after the script above ran.
        try await Task.sleep(for: .seconds(1))
        let settled = try await count("/__preview/retirement-probe")
        let navigations = try await count("/__preview/retirement-navigation")
        try await Task.sleep(for: .seconds(4))
        let after = try await count("/__preview/retirement-probe")
        let laterNavigations = try await count("/__preview/retirement-navigation")
        XCTAssertEqual(after, settled, "A page must not keep loading from the gateway after its owner retires the view")
        XCTAssertEqual(laterNavigations, navigations, "A retired page's scripted navigation must not start")
        // Every no-traffic proof is complete: wake the retired blank once (bounded foreground
        // read) so WebKit releases the store promptly, then drop the last reference to the view.
        try await drainRetiredBlankBeforeRelease(try XCTUnwrap(web))
        weak let releasing = web
        web?.stopLoading()
        web = nil
        if #available(iOS 27.0, *) {
            try await waitForPreview { releasing == nil }
        }
    }

    /// iOS 27+ denies through the public WKUIDelegate method. Older WebKit has no such method: it
    /// asks CoreLocation inside this host, which deliberately carries no location purpose string,
    /// so the request is neither granted nor answered. Only iOS 26.5 and 27.2 simulators are measured.
    func testGeolocationReportsPermissionDeniedAndGatewayRemainsUsable() async throws {
        // Pre-27 WebKit keeps the requesting view alive past its owner's retirement.
        let (fixture, controller) = try mount(storeMayStayInUse: true)
        defer { controller.retireOwner() }
        let web = try XCTUnwrap(controller.webView)
        try await load("/__preview/location", title: "Preview Location Fixture", in: web, from: fixture)
        let supported = try await web.evaluateJavaScript("""
            isSecureContext && !!navigator.geolocation &&
            document.getElementById('fixture-ready').textContent === 'Gateway document loaded'
            """) as? Bool
        XCTAssertEqual(supported, true, "Use the real secure gateway page and real browser API")
        let systemLocation = CLLocationManager()
        XCTAssertEqual(systemLocation.authorizationStatus, .notDetermined, "The host holds no location authorization")
        _ = try await web.evaluateJavaScript("""
            window.locationResult = null;
            navigator.geolocation.getCurrentPosition(
                () => { window.locationResult = { outcome: 'granted' }; },
                error => { window.locationResult = { outcome: 'error', code: error.code,
                    positionError: Object.prototype.toString.call(error) === '[object GeolocationPositionError]' }; },
                { timeout: 5000 });
            null
            """)
        // Observe for 8 s, past the page's own 5 s timeout: a timeout that had started would be seen.
        let result = try await web.callAsyncJavaScript("""
            for (let i = 0; i < 200 && !window.locationResult; i++) await new Promise(resolve => setTimeout(resolve, 40));
            return window.locationResult;
            """, arguments: [:], in: nil, contentWorld: .page) as? [String: Any]
        let runtime = UIDevice.current.systemVersion
        func report(_ branch: String) {
            print("Geolocation iOS \(runtime) (\(branch)): outcome=\(result?["outcome"] ?? "no result") code=\(result?["code"] ?? "none") type=\(result?["positionError"] ?? false)")
        }
        if #available(iOS 27.0, *) {
            report("public delegate")
            XCTAssertEqual(result?["outcome"] as? String, "error")
            XCTAssertEqual(result?["code"] as? Int, 1, "Must deny permission, not time out or report unavailable")
            XCTAssertEqual(result?["positionError"] as? Bool, true)
        } else {
            report("legacy WebKit")
            // Measured on iOS 26.5: neither a grant nor any callback, not even a timeout.
            XCTAssertNil(result, "Legacy WebKit must leave a location request unanswered: no grant and no callback")
            XCTAssertEqual(web.title, "Preview Location Fixture", "The requesting document stays loaded")
            XCTAssertNotNil(web.window, "The same view stays mounted")
        }
        XCTAssertEqual(systemLocation.authorizationStatus, .notDetermined, "No system location authorization was requested or granted")
        XCTAssertNil(controller.presentedViewController)
        XCTAssertNil(controller.notice)
        _ = try await web.evaluateJavaScript("document.querySelector('a').click(); null")
        try await waitForPreview { web.title == "Same Origin" && !web.isLoading }
        XCTAssertTrue(controller.webView === web)
        XCTAssertNil(controller.notice)
    }

    private func frame(main: Bool = true, scheme: String = "https", host: String = "example.test", port: Int = 443)
        -> GatewayFilePanel.Frame {
        .init(isMainFrame: main, scheme: scheme, host: host, port: port)
    }

    /// The page asks the production shell for a confirmation and the presented alert
    /// settles. The request is queued with setTimeout because evaluateJavaScript blocks
    /// while a JavaScript dialog is open.
    @discardableResult
    private func presentConfirmation(_ message: String, in controller: GatewayViewController,
                                     from web: WKWebView) async throws -> UIAlertController {
        _ = try await web.evaluateJavaScript("""
            window.confirmAnswer = null;
            setTimeout(() => { window.confirmAnswer = window.confirm('\(message)'); }, 0);
            null
            """)
        return try await presentedAlert(message, in: controller)
    }

    /// Waits for the shell's presented alert that carries a page message and lets its
    /// presentation settle. With `replacing`, an alert that is still being dismissed is
    /// not the one asked for.
    private func presentedAlert(_ message: String, in controller: GatewayViewController,
                                replacing previous: UIAlertController? = nil) async throws -> UIAlertController {
        // A dismissing alert is still the presented controller: wait for the new one.
        try await waitForPreview {
            guard let alert = controller.presentedViewController as? UIAlertController else { return false }
            return alert !== previous && alert.message == message && !alert.isBeingDismissed
        }
        let alert = try XCTUnwrap(controller.presentedViewController as? UIAlertController)
        try await waitForPreview { !alert.isBeingPresented && alert.transitionCoordinator == nil }
        return alert
    }

    /// Run the real UIKit action. On iOS 27.2 the action's wrapper accepts AT
    /// activation even when it is not an accessibility element and has no button trait.
    /// On legacy the strict runner synthesizes a tap at the observed label center.
    private func activate(_ title: String, in alert: UIAlertController) async throws {
        func findLabel(in view: UIView, matching matches: (UILabel) -> Bool) -> UILabel? {
            if let label = view as? UILabel, matches(label) { return label }
            for subview in view.subviews { if let found = findLabel(in: subview, matching: matches) { return found } }
            return nil
        }
        let label = try XCTUnwrap(findLabel(in: alert.view, matching: { $0.text == title }),
                                  "Missing alert action label: \(title)")
        if #unavailable(iOS 27.0) {
            let token = try XCTUnwrap(ProcessInfo.processInfo.environment["DSH_PREVIEW_LEGACY_TAP_TOKEN"],
                                      "Run the legacy hosted tests through the strict runner with idb")
            let window = try XCTUnwrap(label.window)
            let localPoint = CGPoint(x: label.bounds.midX, y: label.bounds.midY)
            let screen = window.screen.coordinateSpace
            let point = window.convert(label.convert(localPoint, to: window), to: screen)
            XCTAssertTrue(screen.bounds.contains(point), "The alert action must be on-screen before tapping it")
            let marker = "\nDSH_PREVIEW_TEST_TAP \(token) \(UUID().uuidString) \(Int(point.x.rounded())) \(Int(point.y.rounded()))\n"
            FileHandle.standardOutput.write(Data(marker.utf8))
            try await waitForPreview { alert.isBeingDismissed || alert.presentingViewController == nil }
            return
        }
        let actionTitles = Set(alert.actions.compactMap(\.title))
        var candidates: [UIView] = []
        var candidate = label.superview
        while let view = candidate, view !== alert.view {
            // Stop before an ancestor containing a second action-title label.
            let otherActionLabel = findLabel(in: view) { $0 !== label && $0.text.map(actionTitles.contains) == true }
            if otherActionLabel != nil { break }
            candidates.append(view)
            candidate = view.superview
        }
        _ = try XCTUnwrap(candidates.first { $0.accessibilityActivate() },
                          "The action's own view must accept assistive activation")
    }

    private func adapters() throws -> (GatewayFilePanel, RecordingFiles, RecordingConfirmations) {
        let origin = try XCTUnwrap(GatewayOrigin(rootInput: "https://example.test/"))
        let files = RecordingFiles()
        let confirms = RecordingConfirmations()
        return (GatewayFilePanel(origin: origin, presenter: files, confirmations: confirms), files, confirms)
    }

    /// The titles of the production chooser's actions on this host.
    private var expectedChooserTitles: Set<String> {
        var titles = Set([String(localized: "Choose Files"), String(localized: "Cancel")])
        if UIImagePickerController.isSourceTypeAvailable(.camera) && AVCaptureDevice.default(for: .video) != nil {
            titles.insert(String(localized: "Take Photo"))
        }
        return titles
    }

    private func mount(makeFilePanel: ((GatewayOrigin, UIViewController) -> GatewayFilePanel)? = nil,
                       openExternalURL: ((URL) -> Void)? = nil,
                       confirmExternalOpen: ((URL) async -> Bool)? = nil,
                       storeMayStayInUse: Bool = false) throws -> (LoopbackHTTPSFixture, GatewayViewController) {
        let fixture = try LoopbackHTTPSFixture.load()
        let state = try PreviewStateFixture(self)
        let store = GatewayEnrollmentStore(fileURL: state.file)
        let enrollment = try store.enroll(state.origin(fixture))
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let delegate = try XCTUnwrap(scene.delegate as? SceneDelegate)
        let window = try XCTUnwrap(delegate.window)
        let original = window.rootViewController
        let controller = GatewayViewController(store: store, makeFilePanel: makeFilePanel,
                                               confirmExternalOpen: confirmExternalOpen, openExternalURL: openExternalURL)
        window.rootViewController = controller
        window.makeKeyAndVisible()
        controller.uncoverAfterActivation()
        state.cleanUp(enrollment.storeID, store: controller.webView?.configuration.websiteDataStore, view: controller.webView,
                      in: self, mayStayInUse: storeMayStayInUse)
        addTeardownBlock { @MainActor in
            controller.retireOwner()
            window.rootViewController = original
        }
        return (fixture, controller)
    }

    private func load(_ path: String, title: String, in web: WKWebView, from fixture: LoopbackHTTPSFixture) async throws {
        try await waitForPreview { web.window != nil && web.title == "Enrolled" && !web.isLoading }
        web.load(URLRequest(url: fixture.url(.enrolled, path)))
        try await waitForPreview { web.title == title && !web.isLoading }
    }

    /// Bounded wait that reports nothing; assert the state afterwards so a miss names the real expectation.
    private func settle(within seconds: Duration = .seconds(5), until ready: @escaping @MainActor () -> Bool) async {
        let deadline = ContinuousClock.now + seconds
        while !ready() && ContinuousClock.now < deadline { try? await Task.sleep(for: .milliseconds(20)) }
    }

    /// Evaluates in a view WebKit may have suspended; nil when it gives no answer in time.
    private func answer(from view: WKWebView, to javaScript: String) async -> Any? {
        @MainActor final class Reply { var value: Any?; var done = false }
        let reply = Reply()
        Task { @MainActor in
            reply.value = try? await view.evaluateJavaScript(javaScript)
            reply.done = true
        }
        await settle { reply.done }
        return reply.value
    }

    private func rejectPairingNavigation(in web: WKWebView, controller: GatewayViewController,
                                         fixture: LoopbackHTTPSFixture) async throws {
        try await fixture.setPairingOpen(false)
        web.load(URLRequest(url: fixture.url(.enrolled, "/mobile-access/pair")))
        try await waitForPreview { controller.presentedViewController == nil && controller.notice != nil && !web.isLoading }
        XCTAssertEqual(web.title, "Preview File Fixture", "The refused provisional response must not replace the document")
        XCTAssertTrue(controller.webView === web)
    }
}

@MainActor
private final class RetirementLoopProbe {
    var attackSent = false
    var attack = "pending"
    private var read = "pending"
    private var phases: [String] = []

    func readAfterDetach(_ view: WKWebView) {
        view.evaluateJavaScript("location.href === 'about:blank'") { value, _ in
            self.read = (value as? Bool).map { $0 ? "blank" : "old" } ?? "error"
        }
    }

    private func state(_ view: WKWebView?) -> String {
        guard let view else { return "released" }
        let page = view.url?.absoluteString == "about:blank" ? "blank" : "other"
        return "\(page)/\(view.isLoading ? "loading" : "idle")"
    }

    func record(_ phase: String, _ view: WKWebView?) { phases.append("\(phase)=\(state(view))") }

    func evidence(_ view: WKWebView?) -> String {
        "Retirement: guardSent=\(attackSent) \(attack) read=\(read) \(phases.joined(separator: " ")) now=\(state(view))"
    }
}

@MainActor
private final class RecordingFiles: FilePanelPresenting {
    var requests: [(multiple: Bool, complete: ([URL]?) -> Void)] = []
    var onCancel: (() -> Void)?
    func present(allowsMultipleSelection: Bool, completion: @escaping ([URL]?) -> Void) {
        requests.append((allowsMultipleSelection, completion))
    }
    func cancel() { onCancel?() }
}

@MainActor
private final class RecordingConfirmations: GatewayConfirmationPresenting {
    var requests: [(origin: GatewayOrigin, message: String, complete: (Bool) -> Void)] = []
    func present(origin: GatewayOrigin, message: String, completion: @escaping (Bool) -> Void) {
        requests.append((origin, message, completion))
    }
    func cancel() {}
}

@MainActor
private final class RecordingFrame: NSObject, WKScriptMessageHandler {
    var frame: WKFrameInfo?
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        frame = message.frameInfo
    }
}

/// Observe the bare view without deciding its navigation policy or logging page data.
@MainActor
private final class RetiredGuardFrameProbe: NSObject, WKNavigationDelegate, WKScriptMessageHandler {
    private let started = ContinuousClock.now
    private var phases: [String] = []
    private(set) var frame: WKFrameInfo?

    var evidence: String {
        "fixtureFrame trace: budget=\(hostedConditionTimeoutSeconds); \(phases.joined(separator: ", ")); elapsed=\(started.duration(to: .now))"
    }

    func record(_ phase: String) {
        phases.append("\(phase)@\(started.duration(to: .now))")
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        record("provisional-start")
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        record("navigation-commit")
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        record("navigation-finish")
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: any Error) {
        record("provisional-failure")
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: any Error) {
        record("navigation-failure")
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        record("web-content-terminated")
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        record("frame-received")
        frame = message.frameInfo
    }
}
