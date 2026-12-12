import Foundation
import UserNotifications

/// Project the system response to Sendable values before crossing to the main actor.
nonisolated struct GatewayNotificationTap: Sendable {
    let actionIdentifier: String
    let requestIdentifier: String
    let navigate: String?
}

extension GatewayNotificationTap {
    nonisolated init(_ response: UNNotificationResponse) {
        let request = response.notification.request
        self.init(actionIdentifier: response.actionIdentifier, requestIdentifier: request.identifier,
                  navigate: request.content.userInfo["navigate"] as? String)
    }
}

@MainActor
final class GatewayNotificationRouter: NSObject, UNUserNotificationCenterDelegate {
    static let shared = GatewayNotificationRouter()

    private struct Delivery: Equatable {
        let identifier: String
        let navigate: String
    }

    private struct Observation {
        let id = UUID()
        let owner: ObjectIdentifier?
        let onPending: @MainActor () -> Void
    }

    private static let recentLimit = 64
    private var recent: [Delivery] = []
    private var pendingNavigate: String?
    private var observation: Observation?

    var hasPendingNavigate: Bool { pendingNavigate != nil }

    func receive(_ tap: GatewayNotificationTap) {
        guard tap.actionIdentifier == UNNotificationDefaultActionIdentifier, let navigate = tap.navigate else { return }
        receive(requestIdentifier: tap.requestIdentifier, navigate: navigate)
    }

    func receive(requestIdentifier: String, userInfo: [AnyHashable: Any]) {
        guard let navigate = userInfo["navigate"] as? String else { return }
        receive(requestIdentifier: requestIdentifier, navigate: navigate)
    }

    private func receive(requestIdentifier: String, navigate: String) {
        guard Self.isValidNavigate(navigate) else { return }
        let delivery = Delivery(identifier: requestIdentifier, navigate: navigate)
        guard !recent.contains(delivery) else { return }
        if recent.count == Self.recentLimit { recent.removeFirst() }
        recent.append(delivery)
        pendingNavigate = navigate
        observation?.onPending()
    }

    private static func isValidNavigate(_ path: String) -> Bool {
        if path == "/" { return true }
        let prefix = "/?mobile-push=".utf8
        guard path.utf8.starts(with: prefix) else { return false }
        let reference = path.utf8.dropFirst(prefix.count)
        return (1...256).contains(reference.count) && reference.allSatisfy {
            switch $0 {
            case 45, 48...57, 65...90, 95, 97...122: true // -, 0-9, A-Z, _, a-z
            default: false
            }
        }
    }

    func takePendingNavigate() -> String? {
        defer { pendingNavigate = nil }
        return pendingNavigate
    }

    func discardPendingNavigate() { pendingNavigate = nil }

    func observePendingNavigate(_ onPending: @escaping @MainActor () -> Void) -> () -> Void {
        observePendingNavigate(owner: nil, onPending)
    }

    func observePendingNavigate(owner: AnyObject?, _ onPending: @escaping @MainActor () -> Void) -> () -> Void {
        let next = Observation(owner: owner.map(ObjectIdentifier.init), onPending: onPending)
        observation = next
        return { [weak self, id = next.id] in
            guard let self, self.observation?.id == id else { return }
            self.observation = nil
        }
    }

    func observesPendingNavigate(for owner: AnyObject) -> Bool {
        observation?.owner == ObjectIdentifier(owner)
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter,
                                            willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        [.banner, .list]
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter,
                                            didReceive response: UNNotificationResponse) async {
        await receive(GatewayNotificationTap(response))
    }
}
