import Foundation
import UIKit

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
    var window: UIWindow?

    func scene(
        _ scene: UIScene,
        willConnectTo session: UISceneSession,
        options connectionOptions: UIScene.ConnectionOptions
    ) {
        guard let windowScene = scene as? UIWindowScene else { return }

        let window = UIWindow(windowScene: windowScene)
        window.rootViewController = GatewayViewController(store: GatewayEnrollmentStore(fileURL: PreviewStateLocation.testHostFileURL))
        self.window = window
        window.makeKeyAndVisible()
    }

    func sceneWillResignActive(_ scene: UIScene) {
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
