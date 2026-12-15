import WebKit

@MainActor
protocol FilePanelPresenting: AnyObject {
    func present(allowsMultipleSelection: Bool, completion: @escaping ([URL]?) -> Void)
    func cancel()
}

@MainActor
protocol GatewayConfirmationPresenting: AnyObject {
    func present(origin: GatewayOrigin, message: String, completion: @escaping (Bool) -> Void)
    func cancel()
}

@MainActor
final class GatewayFilePanel: NSObject, WKUIDelegate {
    /// A link element's context menu can hand the destination to Safari or open it
    /// in a new window, both outside the navigation policy. Text selection and copy
    /// carry no such handoff, so only links are suppressed; everything else keeps
    /// WebKit's own menu.
    static func shouldSuppressContextMenu(linkURL: URL?) -> Bool { linkURL != nil }

    struct Frame {
        let isMainFrame: Bool
        let scheme: String
        let host: String
        let port: Int

        var origin: GatewayOrigin? {
            // WebKit can report the default HTTPS port as zero and an IPv6 host without brackets.
            guard scheme.lowercased() == "https", (0...65535).contains(port),
                  !host.isEmpty, !host.contains(where: { "/?#@\\".contains($0) }) else { return nil }
            let authority = host.contains(":") && !host.hasPrefix("[") ? "[\(host)]" : host
            return GatewayOrigin(rootInput: "https://\(authority):\(port == 0 ? 443 : port)/")
        }
    }

    private struct Pending {
        let id: UUID
        let cancel: () -> Void
    }

    private let origin: GatewayOrigin
    private let presenter: any FilePanelPresenting
    private let confirmations: any GatewayConfirmationPresenting
    /// The navigation owner, notified of a refused new-window request. One UI delegate
    /// always serves one live view; the owner supplies the notice path (recovery).
    var onNewWindowRefused: (() -> Void)?
    /// External http(s) new-window requests (target="_blank" links or window.open from the
    /// enrolled main frame) delegate to the shell's confirmation-gated external opener
    /// instead of creating a new WKWebView or refusal notice.
    var onOpenExternalURL: ((URL) -> Void)?
    private weak var view: WKWebView?
    private var pending: Pending?
    private var invalidating = false

    init(origin: GatewayOrigin, presenter: any FilePanelPresenting, confirmations: any GatewayConfirmationPresenting) {
        self.origin = origin
        self.presenter = presenter
        self.confirmations = confirmations
    }

    func attach(to webView: WKWebView) {
        precondition(view == nil)
        // Link preview is on by default (iOS 10+). A deeper press "pops" the preview
        // into Safari regardless of the navigation policy, so it stays off.
        webView.allowsLinkPreview = false
        view = webView
        webView.uiDelegate = self
    }

    func detach() {
        if view?.uiDelegate === self { view?.uiDelegate = nil }
        view = nil
        onNewWindowRefused = nil
        onOpenExternalURL = nil
        invalidate()
    }

    func invalidate() {
        guard let interrupted = pending else { return }
        // Release the gate before the presenter can reenter from dismissal. Refuse new
        // work until cancellation has been delivered as well, even through synchronous callbacks.
        pending = nil
        invalidating = true
        interrupted.cancel()
        invalidating = false
    }

    func requestFiles(frame: Frame, multiple: Bool, directories: Bool, isCurrent: @escaping () -> Bool,
                      completion: @escaping ([URL]?) -> Void) {
        guard !directories, canBegin(frame, isCurrent: isCurrent) else { completion(nil); return }
        let id = UUID()
        pending = .init(id: id, cancel: { [presenter] in presenter.cancel(); completion(nil) })
        presenter.present(allowsMultipleSelection: multiple) { [weak self] files in
            guard let self, self.finish(id) else { return }
            completion(isCurrent() ? files : nil)
        }
    }

    func requestConfirmation(frame: Frame, message: String, isCurrent: @escaping () -> Bool,
                             completion: @escaping (Bool) -> Void) {
        guard canBegin(frame, isCurrent: isCurrent) else { completion(false); return }
        let id = UUID()
        pending = .init(id: id, cancel: { [confirmations] in confirmations.cancel(); completion(false) })
        confirmations.present(origin: origin, message: message) { [weak self] answer in
            guard let self, self.finish(id) else { return }
            completion(isCurrent() && answer)
        }
    }

    private func canBegin(_ frame: Frame, isCurrent: () -> Bool) -> Bool {
        !invalidating && pending == nil && frame.isMainFrame && frame.origin == origin && isCurrent()
    }

    private func finish(_ id: UUID) -> Bool {
        guard pending?.id == id else { return false }
        pending = nil
        return true
    }

    private func snapshot(_ frame: WKFrameInfo) -> Frame {
        let securityOrigin = frame.securityOrigin
        return Frame(isMainFrame: frame.isMainFrame, scheme: securityOrigin.protocol, host: securityOrigin.host,
                     port: securityOrigin.port)
    }

    private func attached(_ webView: WKWebView?) -> Bool {
        guard let webView, view === webView, webView.uiDelegate === self else { return false }
        return webView.window != nil
    }

    // The documented default is silent: window.open / target="_blank" never reach
    // decidePolicyFor. Returning nil creates no view and loads nothing; external
    // http(s) new-window requests (target="_blank" links or window.open from the
    // enrolled main frame) delegate to the shell's confirmation-gated external opener
    // (iOS default browser or linked app), while same-origin, subframe, form-submitted,
    // or non-http(s) new windows report through the refusal notice path.
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        guard view === webView else { return nil }
        let isLinkActivated = navigationAction.navigationType == .linkActivated
        let allowExternalNewWindow = navigationAction.navigationType == .other
        let sourceIsEnrolledMain = (isLinkActivated || allowExternalNewWindow) && {
            let source = snapshot(navigationAction.sourceFrame)
            return source.isMainFrame && source.origin == origin
        }()
        if let onOpenExternalURL,
           case let .openExternal(externalURL) = GatewayNavigationPolicy(origin: origin).action(
               url: navigationAction.request.url,
               isMainFrame: navigationAction.targetFrame?.isMainFrame,
               isLinkActivated: isLinkActivated,
               isSourceMainFrame: sourceIsEnrolledMain,
               allowExternalNewWindow: allowExternalNewWindow,
               isFormResubmitted: navigationAction.navigationType == .formResubmitted,
               shouldPerformDownload: navigationAction.shouldPerformDownload
           ) {
            onOpenExternalURL(externalURL)
            return nil
        }
        onNewWindowRefused?()
        return nil
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        requestFiles(frame: snapshot(frame), multiple: parameters.allowsMultipleSelection,
                     directories: parameters.allowsDirectories,
                     isCurrent: { [weak self, weak webView] in self?.attached(webView) == true }, completion: completionHandler)
    }

    // Suppress the context menu for links only (open / copy-link / open-in-new-window
    // would leave the shell): an element whose linkURL is nil keeps WebKit's own menu.
    // The decision is pinned by shouldSuppressContextMenu. Measured on the iOS 27.2
    // Simulator with a real 1.5 s touch: a long press on a link shows neither a preview
    // nor a link menu, and selects the link's text with the system text menu (Copy, Look
    // Up, Translate); a long press on plain text magnifies and selects the word. Whether
    // WebKit consults this method for anything but links was not measured.
    func webView(_ webView: WKWebView, contextMenuConfigurationForElement elementInfo: WKContextMenuElementInfo,
                 completionHandler: @escaping (UIContextMenuConfiguration?) -> Void) {
        if Self.shouldSuppressContextMenu(linkURL: elementInfo.linkURL) { completionHandler(nil) }
        else { completionHandler(UIContextMenuConfiguration()) }
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        requestConfirmation(frame: snapshot(frame), message: message,
                            isCurrent: { [weak self, weak webView] in self?.attached(webView) == true }, completion: completionHandler)
    }

    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (String?) -> Void) {
        completionHandler(nil)
    }

    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin,
                 initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType,
                 decisionHandler: @escaping (WKPermissionDecision) -> Void) {
        decisionHandler(.deny)
    }

    func webView(_ webView: WKWebView, requestDeviceOrientationAndMotionPermissionFor origin: WKSecurityOrigin,
                 initiatedByFrame frame: WKFrameInfo, decisionHandler: @escaping (WKPermissionDecision) -> Void) {
        decisionHandler(.deny)
    }

    @available(iOS 27.0, *)
    func webView(_ webView: WKWebView, requestGeolocationPermissionFor origin: WKSecurityOrigin,
                 initiatedByFrame frame: WKFrameInfo, decisionHandler: @escaping (WKPermissionDecision) -> Void) {
        decisionHandler(.deny)
    }
}
