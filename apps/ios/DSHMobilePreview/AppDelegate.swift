import UIKit
import UserNotifications

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
    static let pushRegistration: GatewayPushRegistration = {
        #if targetEnvironment(simulator)
        // The hosted Test action uses an isolated enrollment and no OS push calls.
        // Tests exercising push behavior inject their own system adapter at the controller.
        if ProcessInfo.processInfo.environment["DSH_PREVIEW_STATE_DIR"] == "TestHost" {
            return GatewayPushRegistration(authorizationStatus: { .notDetermined },
                                           requestAuthorization: { _ in false }, register: {})
        }
        #endif
        return .shared
    }()

    func application(_ application: UIApplication,
                     didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        let fromNotification = launchOptions?[.remoteNotification] != nil
        LaunchTrace.log(fromNotification ? .appDelegateEntryWithNotification : .appDelegateEntry)
        UNUserNotificationCenter.current().delegate = GatewayNotificationRouter.shared
        LaunchTrace.log(fromNotification ? .appDelegateReturnWithNotification : .appDelegateReturn)
        return true
    }

    func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
        Self.pushRegistration.didRegister(deviceToken)
    }

    func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: any Error) {
        Self.pushRegistration.didFailToRegister()
    }
}
