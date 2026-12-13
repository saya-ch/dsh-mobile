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
    private let openExternalURL: (URL) -> Void
    private weak var view: WKWebView?
    private var retired = false
    private var load: MainLoad?
    private var interruptedLegacyDocument: URL?
    private var hasCommittedDocument = false
    private let obsolete = NSHashTable<WKNavigation>.weakObjects()

    private struct MainLoad {
        var navigation: WKNavigation?
        var url: URL
        var method: String?
        var committed = false
        var awaitingLegacyAssociation = false
        var overlapsLegacySameURL = false
        var deferredResponseFailure: GatewayNavigationEvent?
    }

    private var hasMainFrameNavigationIdentity: Bool {
        if #available(iOS 27.0, *) { return true }
        return false
    }

    init(origin: GatewayOrigin,
         openExternalURL: @escaping (URL) -> Void = { _ in },
         onEvent: @escaping (GatewayNavigationEvent) -> Void) {
        self.policy = GatewayNavigationPolicy(origin: origin)
        self.openExternalURL = openExternalURL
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
        interruptedLegacyDocument = nil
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

        let isLinkActivated = action.navigationType == .linkActivated
        // On iOS 27+, a server redirect reuses the live provisional load's mainFrameNavigation identity.
        // On legacy WebKit (no action identity), a server redirect from a tapped link can preserve
        // .linkActivated while the provisional main-frame load is uncommitted, so fail closed.
        let isServerRedirect: Bool
        if let identity {
            isServerRedirect = load?.navigation === identity && load?.committed == false
        } else {
            isServerRedirect = main == true && load?.committed == false
        }
        let linkFromEnrolledMain = isLinkActivated && !isServerRedirect && isEnrolledMainFrame(action.sourceFrame)

        switch policy.action(url: url, isMainFrame: main, isLinkActivated: isLinkActivated && !isServerRedirect,
                             isSourceMainFrame: linkFromEnrolledMain,
                             isFormResubmitted: action.navigationType == .formResubmitted,
                             shouldPerformDownload: action.shouldPerformDownload) {
        case let .openExternal(externalURL):
            decisionHandler(.cancel)
            openExternalURL(externalURL)
            return
        case let .refuse(reason):
            if let identity, load?.navigation === identity { endLoad() }
            if !hasMainFrameNavigationIdentity, main == true { load?.deferredResponseFailure = nil }
            onEvent(.failed(.refused(reason), retry: nil))
            decisionHandler(.cancel)
            return
        case .allow:
            break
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
            // Legacy WebKit can end the old provisional navigation with 102
            // before it asks policy about the replacement. Its response may
            // still be pending, so include that URL for the next action.
            let document = documentURL(url)
            let overlapsSameURL = !hasMainFrameNavigationIdentity && (
                (interruptedLegacyDocument != nil && interruptedLegacyDocument == document) ||
                load.map { !$0.committed && documentURL($0.url) == document } == true
            )
            interruptedLegacyDocument = nil
            if identity == nil, var previous = load, !previous.committed, action.navigationType == .other {
                // Legacy WebKit does not identify a redirect action. didStart or didReceiveServerRedirect
                // will identify the live provisional load; until then, prevent an earlier failure from winning.
                previous.url = url
                previous.method = method
                previous.awaitingLegacyAssociation = true
                previous.overlapsLegacySameURL = overlapsSameURL
                previous.deferredResponseFailure = nil
                load = previous
            } else {
                endLoad()
                load = MainLoad(navigation: identity, url: url, method: method, overlapsLegacySameURL: overlapsSameURL)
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
        let correlation = responseCorrelation(response.response.url, identity: identity)
        switch policy.response(response.response, canShowMIMEType: response.canShowMIMEType,
                               requestMethod: correlation == .unrelated ? nil : load?.method) {
        case .allow:
            decisionHandler(.allow)
        case let .failure(failure, retry):
            // Admission does not depend on correlation: never display a refused response.
            // A late response must not overwrite the current native state or become a retry target.
            switch correlation {
            case .legacyProvisional:
                // The URL identifies only a candidate. A commit discards it; an
                // interrupted-policy error for the live identity confirms a refusal.
                let candidate = GatewayNavigationEvent.failed(failure, retry: retry)
                if let previous = load?.deferredResponseFailure, previous != candidate {
                    load?.deferredResponseFailure = .failed(.load, retry: .root)
                } else {
                    load?.deferredResponseFailure = candidate
                }
            case .live:
                endLoad()
                onEvent(.failed(failure, retry: retry))
            case .unrelated:
                break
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
            let overlapsSameURL = interruptedLegacyDocument != nil && interruptedLegacyDocument == documentURL(url)
            interruptedLegacyDocument = nil
            load = MainLoad(navigation: navigation, url: url, overlapsLegacySameURL: overlapsSameURL)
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
        self.load?.deferredResponseFailure = nil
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
        interruptedLegacyDocument = nil
        hasCommittedDocument = false
        onEvent(.processTerminated)
    }

    private func didFail(_ webView: WKWebView, _ navigation: WKNavigation?, _ error: any Error) {
        guard view === webView, let navigation, let load, load.navigation === navigation, !load.awaitingLegacyAssociation else { return }
        let error = error as NSError
        endLoad()
        // WebKitErrors.h names the legacy NSError value reported on iOS for an interrupted
        // policy check. It can arrive before the replacement navigation's action callback.
        let interruptedPolicy = error.domain == "WebKitErrorDomain" && error.code == 102
        let cancelled = error.domain == NSURLErrorDomain && error.code == NSURLErrorCancelled
        if interruptedPolicy, let deferred = load.deferredResponseFailure {
            onEvent(deferred)
            return
        }
        if interruptedPolicy || cancelled {
            if !hasMainFrameNavigationIdentity, !load.committed { interruptedLegacyDocument = documentURL(load.url) }
            return
        }
        guard error.domain == NSURLErrorDomain else {
            onEvent(.failed(.load, retry: .root))
            return
        }
        let code = error.code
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

    private enum ResponseCorrelation { case unrelated, live, legacyProvisional }

    private func responseCorrelation(_ url: URL?, identity: WKNavigation?) -> ResponseCorrelation {
        guard let load else { return .unrelated }
        if let identity { return load.navigation === identity ? .live : .unrelated }
        guard let url, let document = documentURL(url), documentURL(load.url) == document else { return .unrelated }
        if !hasMainFrameNavigationIdentity {
            guard !load.committed else { return .unrelated }
            if load.navigation == nil || load.awaitingLegacyAssociation || load.overlapsLegacySameURL {
                return .legacyProvisional
            }
        }
        return .live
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

    private func isEnrolledMainFrame(_ frame: WKFrameInfo) -> Bool {
        guard frame.isMainFrame else { return false }
        let securityOrigin = frame.securityOrigin
        return policy.origin.admits(scheme: securityOrigin.protocol, host: securityOrigin.host, port: securityOrigin.port)
    }
}
