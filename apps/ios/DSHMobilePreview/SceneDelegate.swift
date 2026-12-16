import Foundation
import UIKit
import UserNotifications

/// B7: test-host isolation resolver. When `DSH_PREVIEW_STATE_DIR` is non-empty
/// (the shared scheme sets it to `TestHost` for hosted tests), the enrollment
/// file stays at `Library/Application Support/<last-path-component>/enrollment.json`;
/// otherwise it is exactly today's `GatewayPreview/enrollment.json`. Pure and
/// unit-tested; never branches on XCTest detection.
nonisolated enum PreviewStateLocation {
    static func fileURL(stateDir: String?) -> URL {
        let base = URL.applicationSupportDirectory
        guard let stateDir, !stateDir.isEmpty else {
            return base.appending(path: "GatewayPreview/enrollment.json")
        }
        let leaf = (stateDir as NSString).lastPathComponent
        return base.appending(path: "\(leaf)/enrollment.json")
    }

    static var testHostFileURL: URL {
        fileURL(stateDir: ProcessInfo.processInfo.environment["DSH_PREVIEW_STATE_DIR"])
    }
}

final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    private static let gatewaySettingsShortcutType = "io.github.sayach.dshmobile.gateway-settings"
    var window: UIWindow?

    func scene(
        _ scene: UIScene,
        willConnectTo session: UISceneSession,
        options connectionOptions: UIScene.ConnectionOptions
    ) {
        LaunchTrace.log(connectionOptions.notificationResponse == nil ? .sceneConnect : .sceneConnectWithResponse)
        guard let windowScene = scene as? UIWindowScene else { return }
        connect(windowScene, shortcut: connectionOptions.shortcutItem, notificationResponse: connectionOptions.notificationResponse)
    }

    func connect(_ windowScene: UIWindowScene, shortcut: UIApplicationShortcutItem?, notificationResponse: UNNotificationResponse? = nil) {
        connect(windowScene, shortcut: shortcut, notificationTap: notificationResponse.map(GatewayNotificationTap.init))
    }

    func connect(_ windowScene: UIWindowScene, shortcut: UIApplicationShortcutItem?, notificationTap: GatewayNotificationTap?) {
        let window = UIWindow(windowScene: windowScene)
        let controller = GatewayViewController(store: GatewayEnrollmentStore(fileURL: PreviewStateLocation.testHostFileURL))
        // The controller now owns the observer, but has not loaded its root yet.
        if let notificationTap { GatewayNotificationRouter.shared.receive(notificationTap) }
        window.rootViewController = controller
        self.window = window
        window.makeKeyAndVisible()
        // A dynamic quick action is available after the app has first launched.
        UIApplication.shared.shortcutItems = [UIApplicationShortcutItem(
            type: Self.gatewaySettingsShortcutType, localizedTitle: String(localized: "Gateway Settings"),
            localizedSubtitle: nil, icon: UIApplicationShortcutIcon(systemImageName: "gearshape"), userInfo: nil
        )]
        if let shortcut { _ = handleGatewayShortcut(shortcut) }
    }

    func windowScene(_ windowScene: UIWindowScene, performActionFor shortcutItem: UIApplicationShortcutItem,
                     completionHandler: @escaping (Bool) -> Void) {
        completionHandler(handleGatewayShortcut(shortcutItem))
    }

    @discardableResult
    func handleGatewayShortcut(_ shortcutItem: UIApplicationShortcutItem) -> Bool {
        guard shortcutItem.type == Self.gatewaySettingsShortcutType,
              let controller = window?.rootViewController as? GatewayViewController else { return false }
        return controller.acceptGatewaySettingsRequest()
    }

    func sceneWillResignActive(_ scene: UIScene) {
        (window?.rootViewController as? GatewayViewController)?.coverForInactivity()
    }

    func sceneDidEnterBackground(_ scene: UIScene) {
        (window?.rootViewController as? GatewayViewController)?.coverForInactivity()
    }

    func sceneDidBecomeActive(_ scene: UIScene) {
        (window?.rootViewController as? GatewayViewController)?.uncoverAfterActivation()
    }

    func sceneDidDisconnect(_ scene: UIScene) {
        (window?.rootViewController as? GatewayViewController)?.retireOwner()
        window = nil
    }
}
