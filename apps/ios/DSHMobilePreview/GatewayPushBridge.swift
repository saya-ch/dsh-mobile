import UIKit
import UserNotifications
import WebKit

@MainActor
final class GatewayPushRegistration {
    static let shared = GatewayPushRegistration(authorizationStatus: {
        await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
    }, requestAuthorization: { options in
        try await UNUserNotificationCenter.current().requestAuthorization(options: options)
    }, register: {
        UIApplication.shared.registerForRemoteNotifications()
    })

    fileprivate let authorizationStatus: () async -> UNAuthorizationStatus
    fileprivate let requestAuthorization: (UNAuthorizationOptions) async throws -> Bool
    private let register: () -> Void
    fileprivate private(set) var token: String?
    // UIKit delivers a process-level result, not a response tagged with a request ID.
    // The ID identifies who currently owns that result, not which call to UIKit caused it.
    private var waiter: (id: UUID, complete: (String?) -> Void)?

    init(authorizationStatus: @escaping () async -> UNAuthorizationStatus,
         requestAuthorization: @escaping (UNAuthorizationOptions) async throws -> Bool,
         register: @escaping () -> Void) {
        self.authorizationStatus = authorizationStatus
        self.requestAuthorization = requestAuthorization
        self.register = register
    }

    func refreshIfAuthorized() async {
        // The process may receive a token while the system settings read is suspended.
        guard token == nil, await authorizationStatus() == .authorized, token == nil else { return }
        register()
    }

    func didRegister(_ token: Data) {
        // Match the wire protocol's supported token range, not a fixed APNs token size.
        guard (32...64).contains(token.count) else { didFailToRegister(); return }
        let hex = token.map { String(format: "%02x", $0) }.joined()
        self.token = hex
        settle(hex)
    }

    func didFailToRegister() { settle(nil) }

    fileprivate func waitForToken(_ id: UUID, complete: @escaping (String?) -> Void) {
        let previous = waiter
        waiter = (id, complete)
        previous?.complete(nil)
        if waiter?.id == id { register() }
    }

    fileprivate func cancel(_ id: UUID) {
        if waiter?.id == id { waiter = nil }
    }

    private func settle(_ token: String?) {
        let callback = waiter?.complete
        waiter = nil
        callback?(token)
    }
}

enum GatewayPushEnvironment: String {
    case sandbox, production

    static let current: Self = {
        let profile = Bundle.main.url(forResource: "embedded", withExtension: "mobileprovision")
            .flatMap { try? Data(contentsOf: $0) }
        #if DEBUG
        return resolve(profile: profile, debug: true)
        #else
        return resolve(profile: profile, debug: false)
        #endif
    }()

    static func resolve(profile: Data?, debug: Bool) -> Self {
        let fallback: Self = debug ? .sandbox : .production
        // A CMS wrapper is binary. Extract the XML bytes before parsing the plist.
        guard let profile, let start = profile.range(of: Data("<plist".utf8)),
              let end = profile.range(of: Data("</plist>".utf8), in: start.upperBound..<profile.endIndex),
              let plist = try? PropertyListSerialization.propertyList(
                  from: profile.subdata(in: start.lowerBound..<end.upperBound), options: [], format: nil),
              let values = plist as? [String: Any], let entitlements = values["Entitlements"] as? [String: Any]
        else { return fallback }
        switch entitlements["aps-environment"] as? String {
        case "development": return .sandbox
        case "production": return .production
        default: return fallback
        }
    }
}

@MainActor
final class GatewayPushBridge: NSObject, WKScriptMessageHandlerWithReply {
    static let handlerName = "dshMobilePush"
    private static let world = WKContentWorld.page
    private static let registrationDeadline = Duration.seconds(15)

    enum Action: String { case status, requestPermissionAndToken }
    typealias Sleep = (Duration) async throws -> Void
    typealias ReplyHandler = @MainActor (Any?, String?) -> Void

    private enum Permission: String {
        case `default`, granted, denied

        init(_ status: UNAuthorizationStatus) {
            switch status {
            case .notDetermined: self = .default
            case .authorized: self = .granted
            case .denied, .provisional, .ephemeral: self = .denied
            @unknown default: self = .denied
            }
        }
    }

    private struct PendingReply {
        let handler: ReplyHandler
        var permission: Permission = .default
        var deadline: Task<Void, Never>?
    }

    private let origin: GatewayOrigin
    private let registration: GatewayPushRegistration
    private let sleep: Sleep
    private let bundleId = Bundle.main.bundleIdentifier ?? ""
    private let environment = GatewayPushEnvironment.current
    private weak var view: WKWebView?
    private var generation = UUID()
    private var liveReplies: [UUID: PendingReply] = [:]
    private var permissionRequest: UUID?

    init(origin: GatewayOrigin, registration: GatewayPushRegistration, sleep: Sleep? = nil) {
        self.origin = origin
        self.registration = registration
        self.sleep = sleep ?? { try await Task.sleep(for: $0) }
    }

    func attach(to view: WKWebView) {
        precondition(self.view == nil)
        self.view = view
        view.configuration.userContentController.addScriptMessageHandler(self, contentWorld: Self.world, name: Self.handlerName)
    }

    func detach() {
        let content = view?.configuration.userContentController
        view = nil
        invalidate()
        content?.removeScriptMessageHandler(forName: Self.handlerName, contentWorld: Self.world)
    }

    func invalidate() {
        generation = UUID()
        let pending = liveReplies
        liveReplies.removeAll()
        permissionRequest = nil
        for (id, reply) in pending { settle(id, reply, unavailable: reply.permission == .granted) }
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping ReplyHandler) {
        let sender = message.frameInfo.securityOrigin
        guard let view, message.webView === view,
              userContentController === view.configuration.userContentController,
              message.name == Self.handlerName, message.frameInfo.isMainFrame,
              Self.admits(origin, scheme: sender.protocol, host: sender.host, port: sender.port) else {
            replyHandler(nil, "Untrusted push message")
            return
        }
        guard let body = message.body as? [String: Any], body.count == 1,
              let name = body["action"] as? String, let action = Action(rawValue: name) else {
            replyHandler(nil, "Invalid push message")
            return
        }
        // WebKit does not certify a user gesture here. The enrolled main document owns
        // the Enable/Repair UI; only that document may request the system consent prompt.
        handle(action, reply: replyHandler)
    }

    static func admits(_ origin: GatewayOrigin, scheme: String, host: String, port: Int) -> Bool {
        guard scheme.lowercased() == "https", (0...65535).contains(port),
              !host.contains(where: { "/?#@".contains($0) }) else { return false }
        let authority = host.contains(":") && !host.hasPrefix("[") ? "[\(host)]" : host
        return GatewayOrigin(rootInput: "https://\(authority):\(port == 0 ? 443 : port)") == origin
    }

    func handle(_ action: Action, reply: @escaping ReplyHandler) {
        let id = UUID()
        let document = generation
        liveReplies[id] = PendingReply(handler: reply)
        if action == .requestPermissionAndToken {
            let previous = permissionRequest
            permissionRequest = id
            if let previous, let pending = liveReplies[previous] {
                finish(previous, unavailable: pending.permission == .granted)
            }
        }
        Task { [weak self, registration] in
            guard self?.isLive(id, in: document) == true else { return }
            let status = await registration.authorizationStatus()
            guard self?.isLive(id, in: document) == true else { return }
            var permission = Permission(status)
            if action == .requestPermissionAndToken, permission == .default {
                let granted = (try? await registration.requestAuthorization([.alert, .sound, .badge])) == true
                permission = granted ? .granted : .denied
            }
            guard let self, self.isLive(id, in: document) else { return }
            self.resolvePermission(permission, for: id, action: action)
        }
    }

    private func isLive(_ id: UUID, in document: UUID) -> Bool {
        generation == document && liveReplies[id] != nil
    }

    private func resolvePermission(_ permission: Permission, for id: UUID, action: Action) {
        liveReplies[id]?.permission = permission
        let token = permission == .granted ? registration.token : nil
        guard action == .requestPermissionAndToken, permission == .granted, token == nil else {
            finish(id, token: token)
            return
        }
        liveReplies[id]?.deadline = Task { [weak self, sleep] in
            guard !Task.isCancelled else { return }
            do { try await sleep(Self.registrationDeadline) } catch { return }
            guard !Task.isCancelled else { return }
            self?.finish(id, unavailable: true)
        }
        registration.waitForToken(id) { [weak self] token in
            self?.finish(id, token: token, unavailable: token == nil)
        }
    }

    private func finish(_ id: UUID, token: String? = nil, unavailable: Bool = false) {
        guard let reply = liveReplies.removeValue(forKey: id) else { return }
        if permissionRequest == id { permissionRequest = nil }
        settle(id, reply, token: token, unavailable: unavailable)
    }

    private func settle(_ id: UUID, _ reply: PendingReply, token: String? = nil, unavailable: Bool) {
        registration.cancel(id)
        reply.deadline?.cancel()
        var payload: [String: Any] = [
            "supported": true, "permission": reply.permission.rawValue, "token": (token as Any?) ?? NSNull(),
            "bundleId": bundleId, "environment": environment.rawValue,
        ]
        if unavailable { payload["error"] = "token_unavailable" }
        reply.handler(payload, nil)
    }
}
