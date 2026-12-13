import Foundation
import UserNotifications

nonisolated enum GatewayPushReference {
    static func reference(in url: URL) -> String? {
        guard url.fragment == nil,
              let components = URLComponents(url: url, resolvingAgainstBaseURL: true),
              components.fragment == nil,
              components.path == "/",
              let items = components.percentEncodedQueryItems,
              items.count == 1,
              let item = items.first,
              item.name == "mobile-push",
              let value = item.value,
              isValid(value) else { return nil }
        return value
    }

    static func jsonLiteral(_ value: String) -> String {
        guard let data = try? JSONEncoder().encode(value) else { return "\"\"" }
        return String(decoding: data, as: UTF8.self)
    }

    private static func isValid(_ value: String) -> Bool {
        let bytes = value.utf8
        return (1...256).contains(bytes.count) && bytes.allSatisfy {
            switch $0 {
            case 45, 48...57, 65...90, 95, 97...122: true // -, 0-9, A-Z, _, a-z
            default: false
            }
        }
    }
}

/// Project the system response to Sendable values before crossing to the main actor.
nonisolated struct GatewayNotificationTap: Sendable {
    let actionIdentifier: String
    let requestIdentifier: String
    let navigate: String?
    let recipient: String?

    nonisolated init(actionIdentifier: String, requestIdentifier: String, navigate: String?, recipient: String? = nil) {
        self.actionIdentifier = actionIdentifier
        self.requestIdentifier = requestIdentifier
        self.navigate = navigate
        self.recipient = recipient
    }
}

extension GatewayNotificationTap {
    /// `UNNotificationResponse` has no public initialiser, so a hosted test feeds a real
    /// `UNNotificationRequest` through the same projection the system response takes.
    nonisolated init(actionIdentifier: String, request: UNNotificationRequest) {
        let userInfo = request.content.userInfo
        self.init(actionIdentifier: actionIdentifier, requestIdentifier: request.identifier,
                  navigate: userInfo["navigate"] as? String,
                  recipient: userInfo["recipient"] as? String)
    }

    nonisolated init(_ response: UNNotificationResponse) {
        self.init(actionIdentifier: response.actionIdentifier, request: response.notification.request)
    }
}

@MainActor
final class GatewayNotificationRouter: NSObject, UNUserNotificationCenterDelegate {
    static let shared = GatewayNotificationRouter()

    struct PendingNotification: Equatable {
        let navigate: String
        let recipient: UUID
    }

    private struct Delivery: Equatable {
        let identifier: String
        let navigate: String
        let recipient: UUID
    }

    private struct Observation {
        let id = UUID()
        let owner: ObjectIdentifier?
        let onPending: @MainActor () -> Void
    }

    private static let recentLimit = 64
    private static let pendingRecipientLimit = 8
    private var recent: [Delivery] = []
    private var pending: [PendingNotification] = []
    private var observation: Observation?

    var hasPendingNavigate: Bool { !pending.isEmpty }
    var pendingRecipient: UUID? { pending.first?.recipient }

    /// A validated tap carrying this recipient is waiting, even while the scene is inactive.
    func hasPendingNavigate(matching recipient: UUID) -> Bool {
        pending.contains { $0.recipient == recipient }
    }

    func receive(_ tap: GatewayNotificationTap) {
        guard tap.actionIdentifier == UNNotificationDefaultActionIdentifier,
              let navigate = tap.navigate,
              let recipient = tap.recipient else { return }
        receive(requestIdentifier: tap.requestIdentifier, navigate: navigate, recipient: recipient)
    }

    func receive(requestIdentifier: String, userInfo: [AnyHashable: Any]) {
        guard let navigate = userInfo["navigate"] as? String,
              let recipient = userInfo["recipient"] as? String else { return }
        receive(requestIdentifier: requestIdentifier, navigate: navigate, recipient: recipient)
    }

    private func receive(requestIdentifier: String, navigate: String, recipient: String) {
        guard Self.isValidNavigate(navigate),
              let recipientID = GatewayEnrollmentStore.parsePushRecipient(recipient) else { return }
        let delivery = Delivery(identifier: requestIdentifier, navigate: navigate, recipient: recipientID)
        guard !recent.contains(delivery) else { return }
        if recent.count == Self.recentLimit { recent.removeFirst() }
        recent.append(delivery)
        let notification = PendingNotification(navigate: navigate, recipient: recipientID)
        // Keep the first pending recipient stable for the current owner. A newer tap
        // may replace that recipient's path, but not a different recipient's slot.
        if let index = pending.firstIndex(where: { $0.recipient == recipientID }) {
            pending[index] = notification
        } else {
            guard pending.count < Self.pendingRecipientLimit else { return }
            pending.append(notification)
        }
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

    func takePendingNotification() -> PendingNotification? {
        pending.isEmpty ? nil : pending.removeFirst()
    }

    func takePendingNavigate(matching recipient: UUID) -> String? {
        // There is one current enrollment. Once it supplies its grant, drop stale taps.
        defer { discardPendingNavigate() }
        return pending.first(where: { $0.recipient == recipient })?.navigate
    }

    func discardPendingNavigate() { pending.removeAll() }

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

    // Foreground presentation remains unchanged without adding global enrollment state.
    // OS-level delivery from an unrevoked old gateway is separate from tap routing and
    // continues until push is disabled or the pairing is revoked on that old gateway.
    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter,
                                            willPresent notification: UNNotification) async -> UNNotificationPresentationOptions {
        [.banner, .list]
    }

    nonisolated func userNotificationCenter(_ center: UNUserNotificationCenter,
                                            didReceive response: UNNotificationResponse) async {
        await receive(GatewayNotificationTap(response))
    }
}
