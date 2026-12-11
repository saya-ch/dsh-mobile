import Foundation

nonisolated enum GatewayRetry: Equatable {
    case root
    case pairingPage
}

nonisolated enum GatewayNavigationRefusal: Equatable {
    case newWindow
    case ambiguousDestination
    case outsideOrigin
    case formResubmission
    case download

    var notice: String? {
        guard self == .download else { return nil }
        return String(localized: "Downloads are not available in this preview. Use Safari or the Home Screen app to download this file.")
    }
}

nonisolated enum GatewayNavigationFailure: Equatable {
    case tls(code: Int)
    case network(code: Int)
    case load
    case http(status: Int)
    case refused(GatewayNavigationRefusal)
}

nonisolated struct GatewayNavigationPolicy {
    let origin: GatewayOrigin

    enum Response: Equatable {
        case allow
        case failure(GatewayNavigationFailure, retry: GatewayRetry?)
    }

    func action(url: URL?, isMainFrame: Bool?, isFormResubmitted: Bool, shouldPerformDownload: Bool) -> GatewayNavigationRefusal? {
        guard let isMainFrame else { return .newWindow }
        guard isMainFrame else { return nil }
        guard let url else { return .ambiguousDestination }
        guard origin.admits(url) else { return .outsideOrigin }
        if isFormResubmitted { return .formResubmission }
        return shouldPerformDownload ? .download : nil
    }

    func response(_ response: URLResponse, canShowMIMEType: Bool, requestMethod: String?) -> Response {
        guard let url = response.url else { return .failure(.refused(.ambiguousDestination), retry: nil) }
        guard origin.admits(url) else { return .failure(.refused(.outsideOrigin), retry: nil) }
        guard let http = response as? HTTPURLResponse else { return .failure(.refused(.ambiguousDestination), retry: nil) }
        let disposition = http.value(forHTTPHeaderField: "Content-Disposition")?.split(separator: ";", maxSplits: 1).first
        if disposition?.trimmingCharacters(in: .whitespaces).lowercased() == "attachment" {
            return .failure(.refused(.download), retry: nil)
        }
        if http.statusCode >= 400 {
            // One fixed root GET, which cannot replay a POST. Only the pairing page's plain 404
            // offers that page instead. No cause is read out of any other status.
            var retry: GatewayRetry? = .root
            if http.statusCode == 404, requestMethod == "GET",
               let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
               components.percentEncodedPath == "/mobile-access/pair", components.percentEncodedQuery == nil {
                retry = .pairingPage
            }
            return .failure(.http(status: http.statusCode), retry: retry)
        }
        return canShowMIMEType ? .allow : .failure(.refused(.download), retry: nil)
    }
}
