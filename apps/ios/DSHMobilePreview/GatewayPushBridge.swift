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

    fileprivate func registerIfMissingToken() {
        guard token == nil else { return }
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

/// Shell-owned per-enrollment confirmation presented before requesting OS permission or persisting a push grant.
@MainActor
final class GatewayPushConsentPresenter {
    private weak var owner: UIViewController?
    private let canPresent: () -> Bool
    private weak var alert: UIAlertController?
    private var completion: ((Bool) -> Void)?

    init(owner: UIViewController, canPresent: @escaping () -> Bool) {
        self.owner = owner
        self.canPresent = canPresent
    }

    func confirm(origin: GatewayOrigin) async -> Bool {
        await withCheckedContinuation { continuation in
            present(origin: origin) { allowed in
                continuation.resume(returning: allowed)
            }
        }
    }

    func present(origin: GatewayOrigin, completion: @escaping (Bool) -> Void) {
        guard self.completion == nil, canPresent(), let owner, owner.viewIfLoaded?.window != nil,
              owner.presentedViewController == nil else {
            completion(false)
            return
        }
        let alert = UIAlertController(
            title: origin.rootURL.absoluteString,
            message: String(localized: "Allow push notifications from this gateway?"),
            preferredStyle: .alert
        )
        alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel) { [weak self, weak alert] _ in
            guard let alert, self?.alert === alert else { return }
            self?.finish(false)
        })
        alert.addAction(UIAlertAction(title: String(localized: "Continue"), style: .default) { [weak self, weak alert] _ in
            guard let alert, self?.alert === alert else { return }
            self?.finish(true)
        })
        self.completion = completion
        self.alert = alert
        if let shell = owner as? GatewayViewController { shell.presentShellAlert(alert, animated: true) }
        else { owner.present(alert, animated: true) }
    }

    func cancel() {
        let current = alert
        finish(false)
        current?.dismiss(animated: false)
    }

    private func finish(_ answer: Bool) {
        let handler = completion
        completion = nil
        alert = nil
        handler?(answer)
    }
}

@MainActor
final class GatewayPushBridge: NSObject, WKScriptMessageHandlerWithReply {
    static let handlerName = "dshMobilePush"
    private static let world = WKContentWorld.page
    private static let registrationDeadline = Duration.seconds(15)

    enum Action: String { case status, requestPermissionAndToken, retryRegistration }
    typealias Sleep = (Duration) async throws -> Void
    typealias ReplyHandler = @MainActor (Any?, String?) -> Void

    enum GrantError: Error { case unavailable }

    struct GrantAccess {
        let isEnrollmentCurrent: @MainActor () -> Bool
        let currentGrantID: @MainActor () -> UUID?
        let confirmGrant: @MainActor () async -> Bool
        let cancelConfirmation: @MainActor () -> Void
        let persistGrant: @MainActor () throws -> UUID

        static let denied = Self(
            isEnrollmentCurrent: { false },
            currentGrantID: { nil },
            confirmGrant: { false },
            cancelConfirmation: {},
            persistGrant: { throw GrantError.unavailable }
        )
    }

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

    private enum RequestError: String {
        case grantSaveFailed = "grant_save_failed"
        case authorizationRequestFailed = "authorization_request_failed"
        case registrationTimeout = "registration_timeout"
    }

    private struct PendingReply {
        let handler: ReplyHandler
        var permission: Permission = .default
        var installationId: UUID? = nil
        var deadline: Task<Void, Never>?
    }

    private let origin: GatewayOrigin
    private let registration: GatewayPushRegistration
    private let grantAccess: GrantAccess
    private let sleep: Sleep
    private let bundleId = Bundle.main.bundleIdentifier ?? ""
    private let environment = GatewayPushEnvironment.current
    private weak var view: WKWebView?
    private var generation = UUID()
    private var liveReplies: [UUID: PendingReply] = [:]
    private var permissionRequest: UUID?
    private var confirmingRequest: UUID?
    private var awaitingNativeConfirmation = false

    init(origin: GatewayOrigin, registration: GatewayPushRegistration,
         grantAccess: GrantAccess? = nil, sleep: Sleep? = nil) {
        self.origin = origin
        self.registration = registration
        self.grantAccess = grantAccess ?? .denied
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
        let hadConfirmation = awaitingNativeConfirmation
        awaitingNativeConfirmation = false
        confirmingRequest = nil
        generation = UUID()
        let pending = liveReplies
        liveReplies.removeAll()
        permissionRequest = nil
        if hadConfirmation { grantAccess.cancelConfirmation() }
        for (id, reply) in pending {
            settle(id, reply, installationId: reply.installationId, unavailable: reply.permission == .granted)
        }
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
        // WebKit does not certify a user gesture here. Per-enrollment grant creation
        // always passes through native UIKit confirmation before OS permission or persistence.
        handle(action, reply: replyHandler)
    }

    static func admits(_ origin: GatewayOrigin, scheme: String, host: String, port: Int) -> Bool {
        guard scheme.lowercased() == "https", (0...65535).contains(port),
              !host.contains(where: { "/?#@".contains($0) }) else { return false }
        let authority = host.contains(":") && !host.hasPrefix("[") ? "[\(host)]" : host
        return GatewayOrigin(rootInput: "https://\(authority):\(port == 0 ? 443 : port)") == origin
    }

    func handle(_ action: Action, reply: @escaping ReplyHandler) {
        if action == .requestPermissionAndToken, confirmingRequest != nil {
            // Do not dismiss or stack a second alert while native confirmation is active.
            settle(UUID(), PendingReply(handler: reply), unavailable: false)
            return
        }
        let id = UUID()
        let document = generation
        liveReplies[id] = PendingReply(handler: reply)
        if action == .requestPermissionAndToken {
            let previous = permissionRequest
            permissionRequest = id
            if let previous, let pending = liveReplies[previous] {
                finish(previous, installationId: pending.installationId, unavailable: pending.permission == .granted)
            }
        }
        Task { [weak self, registration] in
            guard self?.isLive(id, in: document) == true else { return }
            let status = await registration.authorizationStatus()
            guard let self, self.isLive(id, in: document) else { return }
            switch action {
            case .status:
                self.finishRead(for: id, osPermission: Permission(status), grantID: self.grantAccess.currentGrantID())
            case .retryRegistration:
                let osPermission = Permission(status)
                let grantID = self.grantAccess.currentGrantID()
                if osPermission == .granted, grantID != nil, self.registration.token == nil, self.permissionRequest == nil {
                    self.registration.registerIfMissingToken()
                }
                self.finishRead(for: id, osPermission: osPermission, grantID: grantID)
            case .requestPermissionAndToken:
                await self.handleRequestPermissionAndToken(id: id, document: document, initialStatus: status)
            }
        }
    }

    private func handleRequestPermissionAndToken(id: UUID, document: UUID, initialStatus: UNAuthorizationStatus) async {
        var osPermission = Permission(initialStatus)
        if osPermission == .denied {
            finishRead(for: id, osPermission: .denied, grantID: grantAccess.currentGrantID())
            return
        }
        var grantID = grantAccess.currentGrantID()
        if grantID == nil {
            guard grantAccess.isEnrollmentCurrent() else {
                finishRead(for: id, osPermission: .default, grantID: nil)
                return
            }
            confirmingRequest = id
            awaitingNativeConfirmation = true
            let confirmed = await grantAccess.confirmGrant()
            if confirmingRequest == id { awaitingNativeConfirmation = false }
            guard isLive(id, in: document) else { return }
            guard confirmed else {
                if confirmingRequest == id { confirmingRequest = nil }
                finishRead(for: id, osPermission: .default, grantID: grantAccess.currentGrantID())
                return
            }
            osPermission = Permission(await registration.authorizationStatus())
            guard isLive(id, in: document) else { return }
            guard grantAccess.isEnrollmentCurrent() else {
                if confirmingRequest == id { confirmingRequest = nil }
                finishRead(for: id, osPermission: .default, grantID: nil)
                return
            }
            if osPermission == .denied {
                if confirmingRequest == id { confirmingRequest = nil }
                finishRead(for: id, osPermission: .denied, grantID: grantAccess.currentGrantID())
                return
            }
            if osPermission == .default {
                guard let permission = await requestOSPermission(for: id, in: document),
                      isLive(id, in: document) else { return }
                osPermission = permission
                if osPermission != .granted {
                    if confirmingRequest == id { confirmingRequest = nil }
                    finishRead(for: id, osPermission: osPermission, grantID: grantAccess.currentGrantID())
                    return
                }
            }
            if confirmingRequest == id { confirmingRequest = nil }
            guard grantAccess.isEnrollmentCurrent() else {
                finishRead(for: id, osPermission: .default, grantID: nil)
                return
            }
            do {
                grantID = try grantAccess.persistGrant()
            } catch {
                finish(id, requestError: .grantSaveFailed)
                return
            }
        } else if osPermission == .default {
            guard grantAccess.isEnrollmentCurrent(), grantAccess.currentGrantID() == grantID else {
                finishRead(for: id, osPermission: .default, grantID: nil)
                return
            }
            confirmingRequest = id
            guard let permission = await requestOSPermission(for: id, in: document),
                  isLive(id, in: document) else { return }
            osPermission = permission
            if confirmingRequest == id { confirmingRequest = nil }
            if osPermission != .granted {
                finishRead(for: id, osPermission: osPermission, grantID: grantAccess.currentGrantID())
                return
            }
        }
        guard let activeGrantID = grantID, grantAccess.currentGrantID() == activeGrantID else {
            finishRead(for: id, osPermission: .default, grantID: nil)
            return
        }
        resolveGrantedToken(for: id, grantID: activeGrantID)
    }

    private func requestOSPermission(for id: UUID, in document: UUID) async -> Permission? {
        do {
            let granted = try await registration.requestAuthorization([.alert, .sound, .badge])
            guard isLive(id, in: document) else { return nil }
            guard granted else { return .denied }
            let status = await registration.authorizationStatus()
            guard isLive(id, in: document) else { return nil }
            return status == .authorized ? .granted : .denied
        } catch {
            guard isLive(id, in: document) else { return nil }
            finish(id, requestError: .authorizationRequestFailed)
            return nil
        }
    }

    private func isLive(_ id: UUID, in document: UUID) -> Bool {
        generation == document && liveReplies[id] != nil
    }

    private func finishRead(for id: UUID, osPermission: Permission, grantID: UUID?) {
        switch osPermission {
        case .denied:
            liveReplies[id]?.permission = .denied
            liveReplies[id]?.installationId = grantID
            finish(id, installationId: grantID)
        case .default:
            liveReplies[id]?.permission = .default
            liveReplies[id]?.installationId = grantID
            finish(id, installationId: grantID)
        case .granted:
            guard let grantID else {
                // App-wide OS authorization does not expose a token or grant to an ungranted enrollment.
                liveReplies[id]?.permission = .default
                liveReplies[id]?.installationId = nil
                finish(id)
                return
            }
            liveReplies[id]?.permission = .granted
            liveReplies[id]?.installationId = grantID
            finish(id, token: registration.token, installationId: grantID)
        }
    }

    private func resolveGrantedToken(for id: UUID, grantID: UUID) {
        liveReplies[id]?.permission = .granted
        liveReplies[id]?.installationId = grantID
        if let token = registration.token {
            finish(id, token: token, installationId: grantID)
            return
        }
        let complete: (String?) -> Void = { [weak self, weak registration] token in
            Task {
                guard let registration, self?.liveReplies[id] != nil else { return }
                // OS permission may have changed while APNs registration was pending.
                let status = await registration.authorizationStatus()
                guard let self, self.liveReplies[id] != nil else { return }
                guard self.grantAccess.currentGrantID() == grantID else {
                    self.finishRead(for: id, osPermission: .default, grantID: nil)
                    return
                }
                guard status == .authorized else {
                    self.finishRead(for: id, osPermission: .denied, grantID: grantID)
                    return
                }
                self.finish(id, token: token, installationId: grantID, unavailable: token == nil)
            }
        }
        liveReplies[id]?.deadline = Task { [weak self, sleep] in
            guard !Task.isCancelled else { return }
            do { try await sleep(Self.registrationDeadline) } catch { return }
            guard !Task.isCancelled, let self, self.liveReplies[id] != nil else { return }
            // Settle even if the OS settings read is stalled. The initial permission
            // may be stale, so do not return it, a grant ID or a token on timeout.
            guard self.grantAccess.currentGrantID() == grantID else {
                self.finishRead(for: id, osPermission: .default, grantID: nil)
                return
            }
            self.finish(id, requestError: .registrationTimeout)
        }
        registration.waitForToken(id, complete: complete)
    }

    private func finish(_ id: UUID, token: String? = nil, installationId: UUID? = nil, unavailable: Bool = false,
                        requestError: RequestError? = nil) {
        guard let reply = liveReplies.removeValue(forKey: id) else { return }
        if permissionRequest == id { permissionRequest = nil }
        if confirmingRequest == id {
            confirmingRequest = nil
            awaitingNativeConfirmation = false
        }
        settle(id, reply, token: token, installationId: installationId, unavailable: unavailable, requestError: requestError)
    }

    private func settle(_ id: UUID, _ reply: PendingReply, token: String? = nil, installationId: UUID? = nil, unavailable: Bool,
                        requestError: RequestError? = nil) {
        registration.cancel(id)
        reply.deadline?.cancel()
        var payload: [String: Any] = [
            "supported": true, "bundleId": bundleId, "environment": environment.rawValue,
        ]
        if let requestError {
            // These request failures do not authorize any grant or token, even if one is cached.
            payload["permission"] = Permission.default.rawValue
            payload["token"] = NSNull()
            payload["error"] = requestError.rawValue
        } else {
            payload["permission"] = reply.permission.rawValue
            payload["token"] = (token as Any?) ?? NSNull()
            if let installationId { payload["installationId"] = installationId.uuidString.lowercased() }
            if unavailable, reply.permission == .granted, token == nil { payload["error"] = "token_unavailable" }
        }
        reply.handler(payload, nil)
    }
}
