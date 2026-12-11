import AVFoundation
import CoreLocation
import ImageIO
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
        XCTAssertEqual(results[8], selected)
    }

    /// A page opening a new window must surface the refusal notice. With no UI-delegate
    /// creation request the tap does nothing, so this test is the RED gate: the production
    /// view controller must show "This page could not be opened in the preview." for both
    /// a same-origin `window.open` and a foreign `target="_blank"` link, and the new
    /// window must never be created or fetched.
    func testProductionNewWindowShowsRefusalNotice() async throws {
        let (fixture, controller) = try mount()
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

        // Foreign target=_blank: also refused, also never fetched, also a notice.
        let foreignURL = fixture.url(.foreign, "/__preview/foreign").absoluteString
        let foreignBefore = try await fixture.requests(.foreign, "/__preview/foreign").count
        let quoted = try XCTUnwrap(foreignURL.data(using: .utf8)).base64EncodedString()
        try await scenario("window.open(atob('\(quoted)'), '_blank'); null")
        let foreignAfter = try await fixture.requests(.foreign, "/__preview/foreign").count
        XCTAssertEqual(foreignAfter, foreignBefore, "A refused foreign new window must not be fetched")

        XCTAssertTrue(try controller.button("gateway.retry").isHidden, "A refused new window offers no retry")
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
        // The delegate itself returns nil only for links, leaving text selection intact.
        XCTAssertFalse(controller.webView?.allowsLinkPreview ?? true)
    }

    /// Retired views deny everything but the fixed blank. This test pins every guard
    /// refusal that can be constructed from a test, each answered exactly once and
    /// without presenting anything: no window, no confirmation, no prompt, no camera,
    /// microphone, motion or location permission. WKNavigationAction, WKNavigationResponse,
    /// WKOpenPanelParameters and WKContextMenuElementInfo have no public constructors, so
    /// the navigation and open-panel decisions are proven with a real view by
    /// testRetirementGuardBlocksLoopingForeignNavigations. A real WKFrameInfo comes from a
    /// script message of a bare view, which needs no fixture.
    func testRetiredGuardRefusesUIRequests() async throws {
        let guardDelegate = RetiredWebViewGuard()
        let web = WKWebView(frame: .zero)
        let messages = RecordingFrame()
        web.configuration.userContentController.add(messages, name: "fixtureFrame")
        web.loadHTMLString("<script>webkit.messageHandlers.fixtureFrame.postMessage(0)</script>", baseURL: nil)
        try await waitForPreview { messages.frame != nil }
        let frame = try XCTUnwrap(messages.frame)
        // WKSecurityOrigin has no public initializer either; the frame carries a real one.
        let origin = frame.securityOrigin
        var answers = 0

        // No window is created for a creation request.
        XCTAssertNil(guardDelegate.webView(web, createWebViewWith: WKWebViewConfiguration(),
                                           for: WKNavigationAction(), windowFeatures: WKWindowFeatures()))
        // An action that does not target the main frame, as the bare constructible one does
        // not, is refused. (The fixed blank is admitted only as a main-frame action.)
        var policy: WKNavigationActionPolicy?
        let bareAction = WKNavigationAction()
        guardDelegate.webView(web, decidePolicyFor: bareAction) { policy = $0 }
        XCTAssertEqual(policy, .cancel)

        // Script dialogs are answered, never shown.
        guardDelegate.webView(web, runJavaScriptConfirmPanelWithMessage: "Continue?", initiatedByFrame: frame) {
            answers += 1
            XCTAssertFalse($0)
        }
        guardDelegate.webView(web, runJavaScriptTextInputPanelWithPrompt: "Name?", defaultText: "text", initiatedByFrame: frame) {
            answers += 1
            XCTAssertNil($0)
        }
        // Every device permission is denied.
        for kind: WKMediaCaptureType in [.camera, .microphone, .cameraAndMicrophone] {
            guardDelegate.webView(web, requestMediaCapturePermissionFor: origin, initiatedByFrame: frame, type: kind) {
                answers += 1
                XCTAssertEqual($0, .deny)
            }
        }
        guardDelegate.webView(web, requestDeviceOrientationAndMotionPermissionFor: origin, initiatedByFrame: frame) {
            answers += 1
            XCTAssertEqual($0, .deny)
        }
        var expected = 6
        if #available(iOS 27.0, *) {
            guardDelegate.webView(web, requestGeolocationPermissionFor: origin, initiatedByFrame: frame) {
                answers += 1
                XCTAssertEqual($0, .deny)
            }
            expected += 1
        }
        // Each request completes exactly once.
        XCTAssertEqual(answers, expected)
    }

    /// Integration: a page looping foreign navigations + window.open through
    /// retirement never observes a foreign request or commit; the view ends blank.
    func testRetirementGuardBlocksLoopingForeignNavigations() async throws {
        let (fixture, controller) = try mount()
        let web = try XCTUnwrap(controller.webView)
        try await load("/__preview/file-panel", title: "Preview File Fixture", in: web, from: fixture)
        let foreignURL = fixture.url(.foreign, "/__preview/foreign").absoluteString
        let quoted = try XCTUnwrap(foreignURL.data(using: .utf8)).base64EncodedString()
        _ = try await web.evaluateJavaScript("""
            window.__retireGuardSeen = window.__retireGuardSeen || 0;
            window.__loop = setInterval(() => {
              try { location.href = atob('\(quoted)'); } catch (e) {}
              try { window.open(atob('\(quoted)')); } catch (e) {}
            }, 100);
            null
            """)
        let foreignBefore = try await fixture.requests(.foreign, "/__preview/foreign").count
        controller.retireOwner()
        // Wait past several loop iterations; the blank must win and foreign must stay zero.
        try await Task.sleep(for: .seconds(2))
        let foreignAfter = try await fixture.requests(.foreign, "/__preview/foreign").count
        XCTAssertEqual(foreignAfter, foreignBefore, "Retired page must not fetch foreign documents")
        XCTAssertEqual(web.url?.absoluteString, "about:blank")
        XCTAssertNil(web.window)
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

    func testFilesAreCopiedWithSafeOwnedLifetime() throws {
        let workspace = try PreviewStateFixture(self).file.deletingLastPathComponent()
        let copyRoot = workspace.appending(path: "copies")
        let source = workspace.appending(path: "fixture.txt")
        let contents = Data("local fixture file".utf8)
        try contents.write(to: source)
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

    /// While inactive, shell-owned alerts (confirmation + chooser) are obscured
    /// with an opaque cover over the alert's bounds, without dismissing,
    /// cancelling or reloading. While covered, the alert's own elements are
    /// hidden from accessibility; activation removes the cover and restores
    /// exactly that state, and a later answer still reaches the page. System
    /// sheets are left as they are.
    func testShellAlertsAreCoveredWhileInactive() async throws {
        let (fixture, controller) = try mount()
        defer { controller.retireOwner() }
        let web = try XCTUnwrap(controller.webView)
        try await load("/__preview/file-panel", title: "Preview File Fixture", in: web, from: fixture)
        // Both answers must survive a covered interval and reach the page.
        for (message, action, expected) in [("Fixture covered confirmation", String(localized: "Continue"), true),
                                            ("Fixture covered cancellation", String(localized: "Cancel"), false)] {
            let alert = try await presentConfirmation(message, in: controller, from: web)
            let elements = alert.view.subviews
            XCTAssertTrue(elements.allSatisfy { !$0.accessibilityElementsHidden },
                          "An active alert shows its own elements to accessibility")

            // Inactivity covers the alert visually (an opaque cover above its
            // content) and hides its elements from accessibility, without
            // dismissing it.
            controller.coverForInactivity()
            alert.view.layoutIfNeeded()
            let cover = try XCTUnwrap(alert.view.previewSubview("gateway.alertCover", of: UIView.self),
                                      "The presented shell alert must be covered on inactivity")
            XCTAssertFalse(cover.isHidden)
            XCTAssertTrue(cover.isOpaque)
            XCTAssertEqual(cover.alpha, 1)
            XCTAssertTrue(alert.view.frame.contains(cover.frame) || cover.frame == alert.view.bounds)
            XCTAssertTrue(alert.view.subviews.last === cover, "The cover sits above the alert's content")
            for element in elements {
                XCTAssertTrue(element.accessibilityElementsHidden, "A covered alert's elements are hidden from accessibility")
            }
            XCTAssertTrue(controller.presentedViewController === alert, "Covering does not dismiss the alert")

            // Activation removes the cover and restores exactly the accessibility
            // state the alert had before, still without dismissing it.
            controller.uncoverAfterActivation()
            try await waitForPreview { alert.view.previewSubview("gateway.alertCover", of: UIView.self) == nil }
            XCTAssertNil(cover.window, "The cover is removed on activation")
            XCTAssertTrue(controller.presentedViewController === alert, "Uncovering does not dismiss the alert")
            for element in elements {
                XCTAssertFalse(element.accessibilityElementsHidden,
                               "Activation must restore the alert's own elements to accessibility")
            }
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
    /// alert must be covered from the moment it is presented, not after the
    /// presentation animation, and must still answer after activation.
    func testShellAlertPresentedWhileInactiveIsCoveredImmediately() async throws {
        let (fixture, controller) = try mount()
        defer { controller.retireOwner() }
        let web = try XCTUnwrap(controller.webView)
        try await load("/__preview/file-panel", title: "Preview File Fixture", in: web, from: fixture)
        controller.coverForInactivity()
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
        let cover = try XCTUnwrap(alert.view.previewSubview("gateway.alertCover", of: UIView.self),
                                  "An alert presented while inactive is covered before it can be seen")
        XCTAssertFalse(cover.isHidden)
        XCTAssertTrue(cover.isOpaque)
        XCTAssertEqual(cover.alpha, 1)
        XCTAssertTrue(alert.view.subviews.last === cover, "The cover sits above the alert's content")
        XCTAssertTrue(alert.view.subviews.filter { $0 !== cover }.allSatisfy(\.accessibilityElementsHidden),
                      "A covered alert's elements are hidden from accessibility")
        try await waitForPreview { !alert.isBeingPresented && alert.transitionCoordinator == nil }
        XCTAssertTrue(alert.view.previewSubview("gateway.alertCover", of: UIView.self) === cover,
                      "The finished presentation stays covered while inactive")
        XCTAssertTrue(controller.presentedViewController === alert)

        controller.uncoverAfterActivation()
        try await waitForPreview { alert.view.previewSubview("gateway.alertCover", of: UIView.self) == nil }
        XCTAssertFalse(alert.view.subviews.contains { $0.accessibilityElementsHidden },
                       "Activation restores the alert's own elements to accessibility")
        try await activate(String(localized: "Cancel"), in: alert)
        try await waitForPreview { controller.presentedViewController == nil }
        let answer = try await web.evaluateJavaScript("window.confirmAnswer") as? Bool
        XCTAssertEqual(answer, false)
        XCTAssertEqual(web.title, "Preview File Fixture", "Covering must not reload the page")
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
        _ = try await web.evaluateJavaScript("""
            window.confirmAnswer = null;
            setTimeout(() => { window.confirmAnswer = window.confirm('Fixture production confirmation'); }, 0);
            null
            """)
        try await waitForPreview { controller.presentedViewController is UIAlertController }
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
        let web = try XCTUnwrap(controller.webView)
        try await load("/__preview/location", title: "Preview Location Fixture", in: web, from: fixture)
        _ = try await web.evaluateJavaScript("""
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
        XCTAssertNil(web.window, "Retirement takes the view out of the hierarchy")
        await settle(within: .seconds(1)) { web.url?.absoluteString == "about:blank" && !web.isLoading }
        XCTAssertEqual(web.url?.absoluteString, "about:blank", "Retirement leaves the view on the empty document while something still retains it")
        let document = await answer(from: web, to: "[location.href, document.scripts.length, typeof window.marker].join('|')") as? String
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

    /// Run the real UIKit action. On iOS 27+ the outermost accessible button
    /// above the label accepts AT activation; on 26.5 both returned false.
    /// On legacy the strict runner synthesizes a tap at the observed label center.
    private func activate(_ title: String, in alert: UIAlertController) async throws {
        func findLabel(in view: UIView) -> UILabel? {
            if let label = view as? UILabel, label.text == title { return label }
            for subview in view.subviews { if let found = findLabel(in: subview) { return found } }
            return nil
        }
        let label = try XCTUnwrap(findLabel(in: alert.view), "Missing alert action label: \(title)")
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
        var candidates: [UIView] = []
        var candidate = label.superview
        while let view = candidate, view !== alert.view {
            if view.isAccessibilityElement, view.accessibilityTraits.contains(.button),
               view.accessibilityLabel == title || view.accessibilityLabel == nil {
                candidates.append(view)
            }
            candidate = view.superview
        }
        _ = try XCTUnwrap(candidates.reversed().first { $0.accessibilityActivate() },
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
                       storeMayStayInUse: Bool = false) throws -> (LoopbackHTTPSFixture, GatewayViewController) {
        let fixture = try LoopbackHTTPSFixture.load()
        let state = try PreviewStateFixture(self)
        let store = GatewayEnrollmentStore(fileURL: state.file)
        let enrollment = try store.enroll(state.origin(fixture))
        state.cleanUp(enrollment.storeID, in: self, mayStayInUse: storeMayStayInUse)
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let delegate = try XCTUnwrap(scene.delegate as? SceneDelegate)
        let window = try XCTUnwrap(delegate.window)
        let original = window.rootViewController
        let controller = GatewayViewController(store: store, makeFilePanel: makeFilePanel)
        window.rootViewController = controller
        window.makeKeyAndVisible()
        controller.uncoverAfterActivation()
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
