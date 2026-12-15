import Foundation

/// Native recovery is one user-initiated GET to a fixed path on the enrolled origin.
/// It does not own website authentication, reloads, history, or form submissions.
@MainActor
final class GatewayRecovery {
    private let origin: GatewayOrigin
    private let load: (URLRequest) -> Void
    private(set) var notice: String?
    private(set) var retry: GatewayRetry?
    private(set) var isRefusal = false

    init(origin: GatewayOrigin, load: @escaping (URLRequest) -> Void) {
        self.origin = origin
        self.load = load
    }

    func receive(_ event: GatewayNavigationEvent) {
        switch event {
        case .acceptedMainDocumentNavigation, .committedMainDocument:
            reset()
        case .processTerminated:
            notice = String(localized: "The gateway page stopped. Try loading it again.")
            retry = .root
            isRefusal = false
        case let .failed(failure, retry):
            self.retry = retry
            isRefusal = false
            switch failure {
            case .http(status: 404) where retry == .pairingPage:
                notice = String(localized: "Open a pairing window in Mobile Access on a signed-in computer, then try again.")
            case .tls:
                notice = String(localized: "Could not establish a trusted HTTPS connection to the gateway.")
            case .network:
                notice = String(localized: "Could not reach the gateway. Check your connection and try again.")
            case .load, .http:
                notice = String(localized: "Could not load this gateway page.")
            case let .refused(reason):
                notice = reason.notice ?? String(localized: "This page could not be opened in the preview.")
                isRefusal = true
            }
        }
    }

    func explicitRetry(_ target: GatewayRetry) {
        guard target == retry else { return }
        reset() // Consume synchronously; a second tap cannot dispatch another request.
        let url = switch target {
        case .root: origin.rootURL
        case .pairingPage: origin.rootURL.appending(path: "mobile-access/pair")
        }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData)
        request.httpMethod = "GET"
        load(request)
    }

    func reset() {
        notice = nil
        retry = nil
        isRefusal = false
    }
}
