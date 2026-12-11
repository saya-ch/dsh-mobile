import WebKit

enum GatewayNavigationEvent: Equatable {
    /// A permitted main-frame action can replace the document; a commit is not yet implied.
    case acceptedMainDocumentNavigation
    case committedMainDocument
    case failed(GatewayNavigationFailure, retry: GatewayRetry?)
    case processTerminated
}

@MainActor
final class GatewayWebNavigation: NSObject, WKNavigationDelegate {
    private let policy: GatewayNavigationPolicy
    private let onEvent: (GatewayNavigationEvent) -> Void
    private weak var view: WKWebView?
    private var retired = false
    private var load: MainLoad?
    private var hasCommittedDocument = false
    private let obsolete = NSHashTable<WKNavigation>.weakObjects()

    private struct MainLoad {
        var navigation: WKNavigation?
        var url: URL
        var method: String?
        var committed = false
        var awaitingLegacyAssociation = false
    }

    init(origin: GatewayOrigin, onEvent: @escaping (GatewayNavigationEvent) -> Void) {
        self.policy = GatewayNavigationPolicy(origin: origin)
        self.onEvent = onEvent
        super.init()
    }

    /// The owner retains this delegate for just one web view lifetime.
    func attach(to webView: WKWebView) {
        precondition(view == nil && !retired)
        view = webView
        webView.navigationDelegate = self
    }

    /// A UI-delegate new-window refusal reports its notice through the same event path
    /// as a policy refusal, so the existing localized notice appears with no retry.
    /// Only while this delegate's view is still live; a detached delegate is silent.
    /// Keep one UI delegate per live view (the owner wires it in `showEnrollment`).
    func refuseNewWindow() {
        guard view != nil else { return }
        onEvent(.failed(.refused(.newWindow), retry: nil))
    }

    func detach() {
        if view?.navigationDelegate === self { view?.navigationDelegate = nil }
        view = nil
        retired = true
        endLoad()
        hasCommittedDocument = false
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard view === webView else { decisionHandler(.cancel); return }
        let main = action.targetFrame?.isMainFrame
        let url = action.request.url
        let method = action.request.httpMethod
        // The current history item follows pushState/replaceState, unlike a saved commit URL.
        // Unlike webView.url, it still identifies the visible document during a native provisional load.
        let sameDocument = main == true && fragmentOnly(from: webView.backForwardList.currentItem?.url,
                                                       to: url, method: method, type: action.navigationType)
        let identity: WKNavigation?
        if #available(iOS 27.0, *) { identity = action.mainFrameNavigation } else { identity = nil }
        // WebKit can associate an anchor transition with the already-finished document.
        if main == true, !sameDocument, let identity, obsolete.contains(identity) { decisionHandler(.cancel); return }

        if let reason = policy.action(url: url, isMainFrame: main, isFormResubmitted: action.navigationType == .formResubmitted,
                                      shouldPerformDownload: action.shouldPerformDownload) {
            if let identity, load?.navigation === identity { endLoad() }
            onEvent(.failed(.refused(reason), retry: nil))
            decisionHandler(.cancel)
            return
        }
        guard main == true, let url else { decisionHandler(.allow); return }
        if sameDocument {
            decisionHandler(.allow)
            return
        }

        if let identity, load?.navigation === identity, load?.committed == false {
            // A redirect is checked again but does not replace the lifetime of the provisional load.
            load?.url = url
            load?.method = method
        } else {
            if identity == nil, var previous = load, !previous.committed, action.navigationType == .other {
                // Legacy WebKit does not identify a redirect action. didStart or didReceiveServerRedirect
                // will identify the live provisional load; until then, prevent an earlier failure from winning.
                previous.url = url
                previous.method = method
                previous.awaitingLegacyAssociation = true
                load = previous
            } else {
                endLoad()
                load = MainLoad(navigation: identity, url: url, method: method)
            }
            onEvent(.acceptedMainDocumentNavigation)
        }
        decisionHandler(view === webView ? .allow : .cancel)
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        guard view === webView else { decisionHandler(.cancel); return }
        guard response.isForMainFrame else { decisionHandler(.allow); return }
        let identity: WKNavigation?
        if #available(iOS 27.0, *) { identity = response.mainFrameNavigation } else { identity = nil }
        if let identity, obsolete.contains(identity) { decisionHandler(.cancel); return }
        let matches = responseMatchesLoad(response.response.url, identity: identity)
        switch policy.response(response.response, canShowMIMEType: response.canShowMIMEType,
                               requestMethod: matches ? load?.method : nil) {
        case .allow:
            decisionHandler(.allow)
        case let .failure(failure, retry):
            // Admission does not depend on correlation: never display a refused response.
            // A late response must not overwrite the current native state or become a retry target.
            if matches {
                endLoad()
                onEvent(.failed(failure, retry: retry))
            }
            decisionHandler(.cancel)
        }
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        guard view === webView, let navigation, !obsolete.contains(navigation) else { return }
        // Fallback for a real load that never passed through our action path (e.g. a
        // same-document classifier edge that WebKit treats as a document load): an
        // untracked or superseded provisional load is accepted once here, with no
        // duplicate when the action already accepted it.
        if load == nil {
            guard webView.url != nil else { return }
            let url = webView.url!
            guard policy.origin.admits(url) else { return }
            load = MainLoad(navigation: navigation, url: url)
            onEvent(.acceptedMainDocumentNavigation)
            return
        }
        guard var load else { return }
        if let previous = load.navigation, previous !== navigation {
            guard load.awaitingLegacyAssociation else { return }
            obsolete.add(previous)
        }
        load.navigation = navigation
        load.awaitingLegacyAssociation = false
        self.load = load
    }

    func webView(_ webView: WKWebView, didReceiveServerRedirectForProvisionalNavigation navigation: WKNavigation!) {
        guard view === webView, let navigation, let load, load.navigation === navigation,
              let url = webView.url, documentURL(url) == documentURL(load.url) else { return }
        self.load?.awaitingLegacyAssociation = false
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        guard view === webView, let navigation, let load, load.navigation === navigation, !load.committed,
              let url = webView.url, policy.origin.admits(url) else { return }
        if load.awaitingLegacyAssociation, documentURL(url) != documentURL(load.url) { return }
        self.load?.committed = true
        self.load?.awaitingLegacyAssociation = false
        hasCommittedDocument = true
        onEvent(.committedMainDocument)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard view === webView, let navigation, load?.navigation === navigation else { return }
        endLoad()
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: any Error) {
        didFail(webView, navigation, error)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: any Error) {
        didFail(webView, navigation, error)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        guard view === webView else { return }
        endLoad()
        hasCommittedDocument = false
        onEvent(.processTerminated)
    }

    private func didFail(_ webView: WKWebView, _ navigation: WKNavigation?, _ error: any Error) {
        guard view === webView, let navigation, let load, load.navigation === navigation, !load.awaitingLegacyAssociation else { return }
        let error = error as NSError
        endLoad()
        // WebKitErrors.h names the legacy NSError value reported on iOS for an interrupted
        // policy check. It can arrive before the replacement navigation's action callback.
        if error.domain == "WebKitErrorDomain", error.code == 102 { return }
        guard error.domain == NSURLErrorDomain else {
            onEvent(.failed(.load, retry: .root))
            return
        }
        let code = error.code
        guard code != NSURLErrorCancelled else { return }
        if (NSURLErrorClientCertificateRequired...NSURLErrorSecureConnectionFailed).contains(code) {
            onEvent(.failed(.tls(code: code), retry: .root))
        } else {
            onEvent(.failed(.network(code: code), retry: .root))
        }
    }

    private func endLoad() {
        if let old = load?.navigation { obsolete.add(old) }
        load = nil
    }

    private func responseMatchesLoad(_ url: URL?, identity: WKNavigation?) -> Bool {
        guard let load else { return false }
        if let identity { return load.navigation === identity }
        guard let url, !load.awaitingLegacyAssociation else { return false }
        return documentURL(load.url) == documentURL(url)
    }

    private func fragmentOnly(from previous: URL?, to url: URL?, method: String?, type: WKNavigationType) -> Bool {
        // B2: a fragment-only .backForward traversal (pushState history entry
        // differing from the current one by nothing but its fragment) is
        // same-document; a different-path traversal is still a replacement.
        // Measured on iOS 27.2: WebKit settles a same-document history traversal
        // inside the live document without asking the policy (no decidePolicyFor,
        // no navigation event), for a different-path pushState entry and for a
        // fragment-only back alike. This rule records how such an action is
        // classified if a runtime does ask; it is not what keeps the traversal in
        // the document.
        guard hasCommittedDocument, let previous, let url, method == "GET",
              type == .linkActivated || type == .other || type == .backForward else { return false }
        // WebKit FrameLoader::shouldReload: reload unless the destination has a
        // fragment and equals the current URL ignoring fragments. Dropping the
        // fragment (destination has none) is a reload; a different fragment on the
        // same URL without the destination carrying a fragment edge is also reload.
        guard url.fragment != nil else { return false }
        return documentURL(previous) == documentURL(url)
    }

    private func documentURL(_ url: URL) -> URL? {
        var components = URLComponents(url: url, resolvingAgainstBaseURL: false)
        components?.fragment = nil
        return components?.url
    }
}
