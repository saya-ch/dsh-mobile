import AVFoundation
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

    func testProductionConfirmationLabelsOriginAndResolvesFalseOnOwnerRetirement() async throws {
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
        // scene owner directly and retain only the test's view reference to read its answer.
        controller.retireOwner()
        try await waitForPreview { controller.presentedViewController == nil }
        XCTAssertNil(controller.webView)
        XCTAssertNil(web.window)
        let result = try await web.callAsyncJavaScript("""
            for (let i = 0; i < 125 && window.confirmAnswer === null; i++) await new Promise(resolve => setTimeout(resolve, 20));
            return window.confirmAnswer;
            """, arguments: [:], in: nil, contentWorld: .page) as? Bool
        XCTAssertEqual(result, false)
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

    func testGeolocationReportsPermissionDeniedAndGatewayRemainsUsable() async throws {
        let (fixture, controller) = try mount()
        defer { controller.retireOwner() }
        let web = try XCTUnwrap(controller.webView)
        try await load("/__preview/location", title: "Preview Location Fixture", in: web, from: fixture)
        let supported = try await web.evaluateJavaScript("""
            isSecureContext && !!navigator.geolocation &&
            document.getElementById('fixture-ready').textContent === 'Gateway document loaded'
            """) as? Bool
        XCTAssertEqual(supported, true, "Use the real secure gateway page and real browser API")
        _ = try await web.evaluateJavaScript("""
            window.locationResult = null;
            navigator.geolocation.getCurrentPosition(
                () => { window.locationResult = { outcome: 'granted' }; },
                error => { window.locationResult = { outcome: 'error', code: error.code,
                    positionError: Object.prototype.toString.call(error) === '[object GeolocationPositionError]' }; },
                { timeout: 5000 });
            null
            """)
        let result = try await web.callAsyncJavaScript("""
            for (let i = 0; i < 125 && !window.locationResult; i++) await new Promise(resolve => setTimeout(resolve, 40));
            return window.locationResult;
            """, arguments: [:], in: nil, contentWorld: .page) as? [String: Any]
        let runtime = UIDevice.current.systemVersion
        let branch: String
        if #available(iOS 27.0, *) { branch = "public delegate" } else { branch = "legacy WebKit" }
        print("Geolocation iOS \(runtime) (\(branch)): outcome=\(result?["outcome"] ?? "no result") code=\(result?["code"] ?? "none") type=\(result?["positionError"] ?? false)")
        XCTAssertEqual(result?["outcome"] as? String, "error")
        XCTAssertEqual(result?["code"] as? Int, 1, "Must deny permission, not time out or report unavailable")
        XCTAssertEqual(result?["positionError"] as? Bool, true)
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

    private func adapters() throws -> (GatewayFilePanel, RecordingFiles, RecordingConfirmations) {
        let origin = try XCTUnwrap(GatewayOrigin(rootInput: "https://example.test/"))
        let files = RecordingFiles()
        let confirms = RecordingConfirmations()
        return (GatewayFilePanel(origin: origin, presenter: files, confirmations: confirms), files, confirms)
    }

    private func mount(makeFilePanel: ((GatewayOrigin, UIViewController) -> GatewayFilePanel)? = nil) throws
        -> (LoopbackHTTPSFixture, GatewayViewController) {
        let fixture = try LoopbackHTTPSFixture.load()
        let state = try PreviewStateFixture(self)
        let store = GatewayEnrollmentStore(fileURL: state.file)
        let enrollment = try store.enroll(state.origin(fixture))
        state.cleanUp(enrollment.storeID, in: self)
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
