import UIKit
import WebKit
import os

/// Deny-all guard that stays on a retired view from the moment retirement begins until the
/// view dies. WebKit treats scheduling `about:blank` as not-a-commit: the old document is
/// still under WebKit's default policy until the blank commits. This guard admits only
/// the fixed main-frame blank document and refuses every other navigation, response and
/// UI request without presenting anything; pending work completes exactly once. It is
/// tied to the view's lifetime (associated object on the view), not to the scene, so it
/// outlives a scene controller that is never released on pre-27 WebKit.
@MainActor
final class RetiredWebViewGuard: NSObject, WKNavigationDelegate, WKUIDelegate {
    private static let blank = URL(string: "about:blank")!
    private weak var replacement: WKNavigation?
    private var recovery = BlankRecovery()

    // WebKit can admit our blank, then drop it before any provisional callback
    // when the old document issues more navigations. Even denied actions can do
    // this. Coalesce that burst instead of reloading on every denied action.
    enum BlankRecovery {
        case awaitingAdmission, admitted, done
        case coalescing(until: ContinuousClock.Instant, limit: ContinuousClock.Instant)

        init() { self = .awaitingAdmission }

        var deadline: ContinuousClock.Instant? {
            guard case let .coalescing(until, _) = self else { return nil }
            return until
        }

        mutating func admit() {
            if case .awaitingAdmission = self { self = .admitted }
        }

        /// Only the first denial should schedule a task. Later ones shift its
        /// wake-up until 100 ms of quiet, never beyond 500 ms from that denial.
        mutating func deniedMain(at now: ContinuousClock.Instant) -> Bool {
            let quiet = now + .milliseconds(100)
            switch self {
            case .admitted:
                self = .coalescing(until: quiet, limit: now + .milliseconds(500))
                return true
            case let .coalescing(_, limit):
                self = .coalescing(until: min(quiet, limit), limit: limit)
                return false
            case .awaitingAdmission, .done:
                return false
            }
        }

        mutating func finish() { self = .done }
    }

    func replaceDocument(in view: WKWebView) {
        replacement = view.load(URLRequest(url: Self.blank))
    }

    private func recoverAfterBurst(in view: WKWebView) {
        Task { @MainActor [weak self, weak view] in
            while let deadline = self?.recovery.deadline, ContinuousClock.now < deadline {
                try await Task.sleep(until: deadline, clock: .continuous)
            }
            guard let self, let view, view.navigationDelegate === self, self.recovery.deadline != nil else { return }
            // Best effort only. Spend the single backup before any reentrant callbacks;
            // the deny-all guard remains installed even if this blank also loses.
            self.recovery.finish()
            view.stopLoading()
            self.replaceDocument(in: view)
        }
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        // Once our own provisional load starts, it is no longer the missing-start
        // race. Do not stop a slow but live blank or mistake an older load for it.
        if navigation != nil && navigation === replacement { recovery.finish() }
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        if webView.url == Self.blank { recovery.finish() }
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        let isBlank = action.targetFrame?.isMainFrame == true && action.request.url == Self.blank
        if isBlank {
            if #available(iOS 27.0, *) {
                if let replacement, action.mainFrameNavigation === replacement { recovery.admit() }
            } else {
                recovery.admit() // Older WebKit exposes no action identity.
            }
        } else if action.targetFrame?.isMainFrame == true && recovery.deniedMain(at: .now) {
            recoverAfterBurst(in: webView)
        }
        decisionHandler(isBlank ? .allow : .cancel)
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        decisionHandler(response.response.url == Self.blank ? .allow : .cancel)
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        completionHandler(nil)
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        completionHandler(false)
    }

    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (String?) -> Void) {
        completionHandler(nil)
    }

    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin,
                 initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType,
                 decisionHandler: @escaping (WKPermissionDecision) -> Void) {
        decisionHandler(.deny)
    }

    func webView(_ webView: WKWebView, requestDeviceOrientationAndMotionPermissionFor origin: WKSecurityOrigin,
                 initiatedByFrame frame: WKFrameInfo, decisionHandler: @escaping (WKPermissionDecision) -> Void) {
        decisionHandler(.deny)
    }

    @available(iOS 27.0, *)
    func webView(_ webView: WKWebView, requestGeolocationPermissionFor origin: WKSecurityOrigin,
                 initiatedByFrame frame: WKFrameInfo, decisionHandler: @escaping (WKPermissionDecision) -> Void) {
        decisionHandler(.deny)
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        // Retired views never create windows; no notice (the owner is gone).
        return nil
    }

    func webView(_ webView: WKWebView, contextMenuConfigurationForElement elementInfo: WKContextMenuElementInfo,
                 completionHandler: @escaping (UIContextMenuConfiguration?) -> Void) {
        completionHandler(nil)
    }
}

@MainActor
final class GatewayViewController: UIViewController, UITextFieldDelegate {
    private let store: GatewayEnrollmentStore
    private let notificationRouter: GatewayNotificationRouter
    private let pushRegistration: GatewayPushRegistration
    private var detachPendingNavigate: (() -> Void)?
    private(set) var webView: WKWebView?
    private var navigation: GatewayWebNavigation?
    private var filePanel: GatewayFilePanel?
    private var pushBridge: GatewayPushBridge?
    private var pushConsent: GatewayPushConsentPresenter?
    private var externalLinkConfirmation: GatewayExternalLinkConfirmationPresenter?
    private var pendingExternalLink: (id: UUID, task: Task<Void, Never>)?
    private var fileStorage: FilePanelStorage?
    private let makeFilePanel: ((GatewayOrigin, UIViewController) -> GatewayFilePanel)?
    private let confirmPushGrant: ((GatewayOrigin) async -> Bool)?
    private let confirmExternalOpen: ((URL) async -> Bool)?
    private let openExternalURL: (URL) -> Void
    private let askPage: (WKWebView, String, @escaping (Any?, (any Error)?) -> Void) -> Void
    /// Observers a hosted test injects; production passes neither and retains neither. The first sees
    /// every fallback load of a validated path that `routePendingNotification` starts, the second every
    /// page reply its completion handler handles on the main actor, superseded ones included.
    private let onFallbackLoad: ((URL) -> Void)?
    private let onReplyHandled: (() -> Void)?
    private var recovery: GatewayRecovery?
    private var loadedEnrollment: GatewayEnrollment?
    private var hasCommittedDocument = false
    private var notificationReplySequence: UInt = 0

    /// Synchronous retirement of document-scoped native work. Use a weak owner capture.
    /// A scene cover/uncover does not change the document or retire its work.
    var onDocumentInvalidated: (() -> Void)?

    private let content = UIView()
    private let shield = UIView()
    private let webHost = UIView()
    private let chromeScroll = UIScrollView()
    private let chrome = UIStackView()
    private let setup = UIStackView()
    private let input = UITextField()
    private let status = UILabel()
    private let recoveryActions = UIStackView()
    private lazy var retryButton = gatewayButton(String(localized: "Try Again"), "gateway.retry", self, #selector(retry))
    private lazy var settingsButton = gatewayButton(String(localized: "Gateway Settings"), "gateway.settings", self, #selector(requestGatewaySettings))
    private lazy var dismissButton = gatewayButton(String(localized: "Dismiss"), "gateway.dismiss", self, #selector(dismissNotice))
    private var active = false
    private var retired = false
    private var cleaning = false
    private var canRetryStorage = false
    private var storageNotice: String?
    private weak var retiringWebView: WKWebView?
    private var retiringStoreID: UUID?
    private var settingsRequested = false
    private weak var settings: GatewaySettingsViewController?

    /// Process-wide weak tracking of retiring WKWebViews keyed by `storeID`.
    /// When a scene disconnects and reconnects in the same process while the old
    /// view is still retained (for instance, iOS 26.5 after an unanswered location
    /// request), the new controller waits on the same release condition before
    /// deleting the store, while a cold launch with no live view cleans directly.
    private static var retiringViewsByStoreID: [UUID: [WeakWebViewBox]] = [:]

    private final class WeakWebViewBox {
        weak var webView: WKWebView?
        init(_ webView: WKWebView) { self.webView = webView }
    }

    private static func registerRetiringView(_ webView: WKWebView, for storeID: UUID) {
        var entries = retiringViewsByStoreID[storeID] ?? []
        entries.removeAll { $0.webView == nil }
        if !entries.contains(where: { $0.webView === webView }) {
            entries.append(WeakWebViewBox(webView))
        }
        retiringViewsByStoreID[storeID] = entries
    }

    private static func hasLiveRetiringView(for storeID: UUID?) -> Bool {
        guard let storeID, var entries = retiringViewsByStoreID[storeID] else { return false }
        entries.removeAll { $0.webView == nil }
        if entries.isEmpty {
            retiringViewsByStoreID.removeValue(forKey: storeID)
            return false
        }
        retiringViewsByStoreID[storeID] = entries
        return true
    }

    init(store: GatewayEnrollmentStore, notificationRouter: GatewayNotificationRouter? = nil,
         pushRegistration: GatewayPushRegistration? = nil,
         makeFilePanel: ((GatewayOrigin, UIViewController) -> GatewayFilePanel)? = nil,
         confirmPushGrant: ((GatewayOrigin) async -> Bool)? = nil,
         confirmExternalOpen: ((URL) async -> Bool)? = nil,
         openExternalURL: ((URL) -> Void)? = nil,
         askPage: ((WKWebView, String, @escaping (Any?, (any Error)?) -> Void) -> Void)? = nil,
         onFallbackLoad: ((URL) -> Void)? = nil,
         onReplyHandled: (() -> Void)? = nil) {
        let notificationRouter = notificationRouter ?? .shared
        self.store = store
        self.notificationRouter = notificationRouter
        self.pushRegistration = pushRegistration ?? AppDelegate.pushRegistration
        self.makeFilePanel = makeFilePanel
        self.confirmPushGrant = confirmPushGrant
        self.confirmExternalOpen = confirmExternalOpen
        self.onFallbackLoad = onFallbackLoad
        self.onReplyHandled = onReplyHandled
        self.openExternalURL = openExternalURL ?? { url in
            UIApplication.shared.open(url, options: [:]) { success in
                if !success { Logger().warning("The system declined to open an external link.") }
            }
        }
        self.askPage = askPage ?? { webView, script, completion in
            webView.evaluateJavaScript(script) { result, error in completion(result, error) }
        }
        super.init(nibName: nil, bundle: nil)
        detachPendingNavigate = notificationRouter.observePendingNavigate(owner: self, currentRecipient: { [weak self] in
            guard let self, !self.retired, !self.cleaning, let enrollment = self.loadedEnrollment else { return nil }
            return self.store.pushGrantID(for: enrollment)
        }) { [weak self] in
            self?.routePendingNotification()
        }
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("Programmatic view only") }

    override func loadView() {
        let root = WindowObservingView()
        root.onWindowChange = { [weak self] in self?.windowDidChange() }
        view = root
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        FilePanelStorage.sweepOrphansOnLaunch()
        buildInterface()
        updateShield()
        if !retired { restoreEnrollment(allowColdTap: true) }
    }

    func coverForInactivity() {
        active = false
        updateShield()
    }

    func uncoverAfterActivation() {
        guard !retired else { return }
        LaunchTrace.log(.uncover)
        active = true
        updateShield()
        if webView != nil, let enrollment = loadedEnrollment, store.pushGrantID(for: enrollment) != nil {
            // Returning from Settings can restore permission after the startup check for an already-granted enrollment.
            Task { [pushRegistration] in await pushRegistration.refreshIfAuthorized() }
        }
        routePendingNotification()
        presentRequestedSettings()
    }

    override func viewDidAppear(_ animated: Bool) {
        super.viewDidAppear(animated)
        presentRequestedSettings()
        updateShield()
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        privacyOverlay.layoutIfNeeded()
    }

    private func windowDidChange() {
        if viewIfLoaded?.window == nil {
            privacyOverlay.teardown()
        } else {
            updateShield()
        }
    }

    /// Ends the scene's view lifetime, not its durable enrollment.
    func retireOwner() {
        guard !retired else { return }
        retired = true
        discardOwnedPendingNotification()
        detachPendingNavigate?()
        detachPendingNavigate = nil
        settingsRequested = false
        privacyOverlay.teardown()
        coverForInactivity()
        retireWebView()
        onDocumentInvalidated = nil
    }

    /// Public, scene/window-owned overlay covering the browser, settings, and
    /// shell-owned alerts during inactivity without touching UIKit-private
    /// alert subviews or dismissing/answering pending modals.
    private let privacyOverlay = ScenePrivacyOverlay()
    private weak var shellAlert: UIAlertController?

    private var shouldCoverWithOverlay: Bool {
        guard !active, !retired else { return false }
        guard let presented = presentedViewController else { return true }
        if let shellAlert, presented === shellAlert { return true }
        if let settings, presented === settings { return true }
        return false
    }

    private func updateShield() {
        shield.isHidden = active
        content.accessibilityElementsHidden = !active
        // These shell-owned presentations are above the root shield. Cover them
        // without dismissing or answering them; system/other presentations are untouched.
        settings?.setCovered(!active)
        privacyOverlay.update(covered: shouldCoverWithOverlay, hostWindow: viewIfLoaded?.window)
    }

    /// Present a shell-owned alert and immediately cover it when the scene is
    /// inactive. A page can call window.confirm() while the scene is inactive, so
    /// coverage must also apply at presentation time, not only in `coverForInactivity`.
    /// The scene/window overlay is installed before presentation starts, so the alert
    /// is never seen uncovered and UIAlertController's view hierarchy is never modified.
    func presentShellAlert(_ alert: UIAlertController, animated: Bool) {
        guard presentedViewController == nil else { return }
        shellAlert = alert
        if !active { updateShield() }
        present(alert, animated: animated) { [weak self] in
            guard let self else { return }
            if !self.active { self.updateShield() }
        }
        if !active { updateShield() }
    }

    private func restoreEnrollment(allowColdTap: Bool = false) {
        storageNotice = nil
        canRetryStorage = false
        do {
            switch try store.state() {
            case .setup:
                discardOwnedPendingNotification()
                LaunchTrace.restore(.setup)
                setup.isHidden = false
            case let .enrolled(enrollment):
                // Only a launch's first document takes a cold tap; a reconnect or retry discards a waiting one.
                let waiting = notificationRouter.hasPendingNavigate
                if !allowColdTap { discardOwnedPendingNotification() }
                let outcome = try showEnrollment(enrollment, allowColdTap: allowColdTap)
                LaunchTrace.restore(waiting && outcome == .noTap ? .discarded : outcome)
            case let .retiring(id):
                discardOwnedPendingNotification()
                LaunchTrace.restore(.retiring)
                setup.isHidden = true
                retiringStoreID = id
                cleanUpRetirement(for: id)
            }
        } catch {
            discardOwnedPendingNotification()
            LaunchTrace.restore(.storageRetry)
            // Corrupt or inaccessible state is not permission to overwrite an unknown enrollment.
            setup.isHidden = true
            storageNotice = String(localized: "Could not read the saved gateway setup.")
            canRetryStorage = true
        }
        renderNotice()
    }

    /// Returns the launch trace's restore outcome: whether the first document is a matched tap.
    private func showEnrollment(_ enrollment: GatewayEnrollment, allowColdTap: Bool) throws -> LaunchTrace.Restore {
        let browser = try store.makeWebView()
        let pushConsent = GatewayPushConsentPresenter(owner: self) { [weak self] in
            guard let self else { return false }
            return self.active && self.hasCurrentEnrollment(enrollment)
                && self.viewIfLoaded?.window != nil && self.presentedViewController == nil
        }
        let grantAccess = GatewayPushBridge.GrantAccess(
            isEnrollmentCurrent: { [weak self] in
                self?.hasCurrentEnrollment(enrollment) == true
            },
            currentGrantID: { [weak self, store] in
                guard let self, self.hasCurrentEnrollment(enrollment), let loaded = self.loadedEnrollment else { return nil }
                return store.pushGrantID(for: loaded)
            },
            confirmGrant: { [weak self, pushConsent] in
                guard let self, self.hasCurrentEnrollment(enrollment) else { return false }
                if let custom = self.confirmPushGrant { return await custom(enrollment.origin) }
                return await pushConsent.confirm(origin: enrollment.origin)
            },
            cancelConfirmation: { [weak pushConsent] in
                pushConsent?.cancel()
            },
            persistGrant: { [weak self, store] in
                guard let self, self.hasCurrentEnrollment(enrollment), let loaded = self.loadedEnrollment else {
                    throw GatewayPushBridge.GrantError.unavailable
                }
                let updated = try store.grantPush(for: loaded)
                guard let grantID = updated.pushGrantID else {
                    throw GatewayPushBridge.GrantError.unavailable
                }
                if self.loadedEnrollment?.matchesIdentity(updated) == true {
                    self.loadedEnrollment = updated
                }
                return grantID
            }
        )
        let pushBridge = GatewayPushBridge(origin: enrollment.origin, registration: pushRegistration, grantAccess: grantAccess)
        let recovery = GatewayRecovery(origin: enrollment.origin) { [weak browser] request in
            browser?.load(request)
        }
        let externalLinkConfirmation = GatewayExternalLinkConfirmationPresenter(owner: self) { [weak self, weak browser] in
            guard let self, let browser else { return false }
            return self.active && !self.retired && !self.cleaning
                && self.webView === browser
                && self.viewIfLoaded?.window != nil && self.presentedViewController == nil
        }
        let openExternal: (URL) -> Void = { [weak self, weak browser] url in
            guard let self, let browser else { return }
            self.requestExternalLinkOpen(url, from: browser)
        }
        let navigation = GatewayWebNavigation(origin: enrollment.origin, openExternalURL: openExternal) { [weak self] event in
            self?.receive(event)
        }
        let panel: GatewayFilePanel
        if let makeFilePanel {
            panel = makeFilePanel(enrollment.origin, self)
        } else {
            let storage = FilePanelStorage()
            fileStorage = storage
            panel = GatewayFilePanel(origin: enrollment.origin, presenter: FilePanelPresenter(owner: self, storage: storage),
                                     confirmations: GatewayConfirmationPresenter(owner: self))
        }
        self.webView = browser
        self.loadedEnrollment = enrollment
        self.recovery = recovery
        self.navigation = navigation
        self.filePanel = panel
        self.pushConsent = pushConsent
        self.externalLinkConfirmation = externalLinkConfirmation
        self.pushBridge = pushBridge
        navigation.attach(to: browser)
        panel.attach(to: browser)
        pushBridge.attach(to: browser)
        if enrollment.pushGrantID != nil {
            Task { [pushRegistration] in await pushRegistration.refreshIfAuthorized() }
        }
        // One UI delegate per live view: a refused new window reports through the
        // navigation owner so the already-localized refusal notice appears.
        panel.onNewWindowRefused = { [weak navigation] in navigation?.refuseNewWindow() }
        panel.onOpenExternalURL = openExternal
        setup.isHidden = true
        pin(browser, inside: webHost)
        let target = allowColdTap ? takePendingNotificationURL(for: enrollment) : nil
        LaunchTrace.log(.firstLoad)
        browser.load(URLRequest(url: target ?? enrollment.origin.rootURL))
        return target == nil ? .noTap : .matchedTap
    }

    private func hasCurrentEnrollment(_ enrollment: GatewayEnrollment) -> Bool {
        guard !retired, !cleaning, let loaded = loadedEnrollment, loaded.matchesIdentity(enrollment) else { return false }
        return store.hasCurrentEnrollment(loaded)
    }

    private func routePendingNotification() {
        // Before the initial view loads, let restoreEnrollment choose the first document.
        guard isViewLoaded, notificationRouter.observesPendingNavigate(for: self), notificationRouter.hasPendingNavigate else { return }
        guard !retired, !cleaning, let enrollment = loadedEnrollment,
              let grantID = store.pushGrantID(for: enrollment) else {
            notificationRouter.discardPendingNavigate()
            return
        }
        // When active, match against the whole queue; its first tap may be stale.
        guard active, let webView, let url = takePendingNotificationURL(for: enrollment) else { return }
        invalidatePendingNotificationReply()
        guard let reference = GatewayPushReference.reference(in: url),
              canOpenNotificationInPlace(webView, enrollment: enrollment) else {
            // The shell takes this tap over without asking the page to open it. That page may still
            // hold an older accepted tap, so a committed, idle document on the enrolled origin is first
            // asked to drop it. Best effort: the reply is not awaited and never delays the load. A
            // script queued just before a load is not proven to run; it matters only if the load fails
            // and the old document stays alive.
            if hasCommittedDocument, !webView.isLoading, webView.url.map(enrollment.origin.admits) == true {
                askPage(webView, "window.__dshMobileOpenNotification && window.__dshMobileOpenNotification(null)") { _, _ in }
            }
            onFallbackLoad?(url)
            webView.load(URLRequest(url: url))
            return
        }
        let sequence = notificationReplySequence
        // The script itself must answer the boolean `true`: a missing call, any other value
        // (truthy non-Booleans included) or a thrown error is a decline.
        askPage(webView, "typeof window.__dshMobileOpenNotification === 'function' && window.__dshMobileOpenNotification(\(GatewayPushReference.jsonLiteral(reference))) === true") { result, error in
            let accepted = error == nil && (result as? Bool) == true
            Task { @MainActor [weak self, weak webView] in
                guard let self else { return }
                self.onReplyHandled?()
                guard sequence == self.notificationReplySequence else { return }
                if accepted { return }
                // The fallback needs a live enrolled view of the owner that still observes the
                // router, and never runs over a newer validated tap waiting for the same grant.
                // `webView` is the view that was asked, so while it is still this owner's view the
                // retirement, cleaning and identity requirements of `hasCurrentEnrollment` hold as
                // well; the durable record is the one that can change while that view lives.
                guard self.notificationRouter.observesPendingNavigate(for: self), let webView, self.webView === webView,
                      self.hasCurrentEnrollment(enrollment),
                      !self.notificationRouter.hasPendingNavigate(matching: grantID) else { return }
                self.onFallbackLoad?(url)
                webView.load(URLRequest(url: url))
            }
        }
    }

    private func invalidatePendingNotificationReply() {
        notificationReplySequence &+= 1
    }

    private func canOpenNotificationInPlace(_ webView: WKWebView, enrollment: GatewayEnrollment) -> Bool {
        hasCommittedDocument && !webView.isLoading && recovery?.retry == nil
            && presentedViewController == nil && webView.url.map(enrollment.origin.admits) == true
    }

    private func takePendingNotificationURL(for enrollment: GatewayEnrollment) -> URL? {
        guard notificationRouter.observesPendingNavigate(for: self) else { return nil }
        guard let grantID = store.pushGrantID(for: enrollment) else {
            notificationRouter.discardPendingNavigate()
            return nil
        }
        guard let path = notificationRouter.takePendingNavigate(matching: grantID),
              let url = URL(string: path, relativeTo: enrollment.origin.rootURL)?.absoluteURL,
              enrollment.origin.admits(url) else { return nil }
        return url
    }

    private func discardOwnedPendingNotification() {
        if notificationRouter.observesPendingNavigate(for: self) { notificationRouter.discardPendingNavigate() }
    }

    private var refusalNotice: String?

    private func receive(_ event: GatewayNavigationEvent) {
        if event == .processTerminated { hasCommittedDocument = false }
        if event == .acceptedMainDocumentNavigation || event == .processTerminated {
            // A newer navigation wins even if it later fails and leaves the old document visible.
            invalidatePendingNotificationReply()
            pushBridge?.invalidate()
            filePanel?.invalidate()
            cancelExternalLinkConfirmation()
            onDocumentInvalidated?()
        } else if event == .committedMainDocument {
            hasCommittedDocument = true
            refusalNotice = nil
            // A provisional navigation can leave the old document live. If it did open
            // a panel or receive a warm tap in that interval, commit fences that result too.
            invalidatePendingNotificationReply()
            pushBridge?.invalidate()
            filePanel?.invalidate()
            cancelExternalLinkConfirmation()
        }
        // Discard informational storage notices when navigation starts or the page stops.
        // A notice carrying a storage retry must still take precedence.
        if (event == .acceptedMainDocumentNavigation || event == .processTerminated), !canRetryStorage {
            storageNotice = nil
        }
        if event == .acceptedMainDocumentNavigation {
            refusalNotice = nil
        }
        // Keep a refused new window separate from an active main-document retry so
        // refusing a popup on a retained page never wipes a pending Try Again target.
        if case .failed(.refused(.newWindow), nil) = event, recovery?.retry != nil {
            renderNotice()
            return
        }
        if case let .failed(.refused(reason), nil) = event {
            if recovery?.retry == nil {
                recovery?.receive(event)
            } else {
                refusalNotice = reason.notice ?? String(localized: "This page could not be opened in the preview.")
            }
            renderNotice()
            return
        }
        refusalNotice = nil
        recovery?.receive(event)
        renderNotice()
    }

    private func retireWebView() {
        hasCommittedDocument = false
        pushBridge?.detach()
        pushBridge = nil
        pushConsent?.cancel()
        pushConsent = nil
        cancelExternalLinkConfirmation()
        externalLinkConfirmation = nil
        // Install the deny-all guard before detaching navigation and the file panel:
        // a detach only clears a delegate that is still itself, not the new guard.
        let guardDelegate = RetiredWebViewGuard()
        if let retiring = webView {
            objc_setAssociatedObject(retiring, "DSHRetiredWebViewGuard", guardDelegate, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
            retiring.navigationDelegate = guardDelegate
            // GatewayFilePanel is the UI delegate; keep its single-pending completion
            // exactly once via invalidate(), then hand the slot to the guard which
            // refuses everything without presenting anything.
            filePanel?.invalidate()
            retiring.uiDelegate = guardDelegate
            filePanel?.detach()
        }
        filePanel = nil
        if let retiring = webView {
            onDocumentInvalidated?()
            retiringWebView = retiring
            if let storeID = loadedEnrollment?.storeID ?? retiringStoreID {
                retiringStoreID = storeID
                Self.registerRetiringView(retiring, for: storeID)
            }
        }
        recovery?.reset()
        recovery = nil
        refusalNotice = nil
        navigation?.detach()
        navigation = nil
        // An empty document, not a stopped load. WebKit keeps a retired view alive in some cases
        // (iOS 26.5: after a page's location request is left unanswered), and a view that is
        // still retained would otherwise keep running its page's script and loading from the
        // gateway. The guard denies everything but the fixed blank until the view dies.
        if let webView { guardDelegate.replaceDocument(in: webView) }
        webView?.removeFromSuperview()
        webView = nil
        loadedEnrollment = nil
        fileStorage?.removeOwnedFiles()
        fileStorage = nil
    }

    @objc private func connect() {
        guard active, !retired, !setup.isHidden, webView == nil else { return }
        let text = (input.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard let origin = GatewayOrigin(rootInput: text) else {
            storageNotice = String(localized: "Enter an HTTPS gateway address without a path, query, or sign-in details.")
            renderNotice()
            return
        }
        view.endEditing(true)
        do {
            try store.enroll(origin)
            input.text = nil
            restoreEnrollment()
        } catch {
            storageNotice = String(localized: "Could not save the gateway setup.")
            renderNotice()
        }
    }

    func textFieldShouldReturn(_ textField: UITextField) -> Bool {
        connect()
        return false
    }

    @objc func requestGatewaySettings() {
        acceptGatewaySettingsRequest()
    }

    @discardableResult
    func acceptGatewaySettingsRequest() -> Bool {
        guard !retired, !cleaning else { return false }
        if settings?.presentingViewController != nil { return true }
        guard presentedViewController == nil else { return false }
        settingsRequested = true
        presentRequestedSettings()
        return true
    }

    private func presentRequestedSettings() {
        guard settingsRequested, active, viewIfLoaded?.window != nil else { return }
        settingsRequested = false
        guard !retired, !cleaning, presentedViewController == nil, let enrollment = loadedEnrollment,
              case let .enrolled(current) = try? store.state(), current.matchesIdentity(enrollment) else { return }
        let sheet = GatewaySettingsViewController(enrollment: enrollment) { [weak self] sheet in
            self?.confirmForget(from: sheet)
        }
        settings = sheet
        present(sheet, animated: true)
    }

    private func confirmForget(from sheet: GatewaySettingsViewController) {
        guard active, !retired, !cleaning, presentedViewController === sheet,
              let loaded = loadedEnrollment, loaded.matchesIdentity(sheet.enrollment) else { return }
        do {
            guard case let .enrolled(current) = try store.state(), current.matchesIdentity(sheet.enrollment) else {
                sheet.dismiss(animated: true)
                return
            }
            try store.beginForget()
            retiringStoreID = sheet.enrollment.storeID
        } catch {
            storageNotice = String(localized: "Could not save this change. The gateway is still enrolled.")
            renderNotice()
            sheet.dismiss(animated: true)
            return
        }
        discardOwnedPendingNotification()
        retireWebView()
        cleanUpRetirement(for: sheet.enrollment.storeID)
    }

    private func cleanUpRetirement(for targetStoreID: UUID) {
        guard !cleaning else { return }
        cleaning = true
        canRetryStorage = false
        storageNotice = String(localized: "Removing this gateway’s website data…")
        renderNotice()

        let start: () -> Void = { [weak self, store, targetStoreID] in
            Task { @MainActor in
                do {
                    if try store.state() == .retiring(targetStoreID) {
                        try await Self.awaitRetiredViewRelease(
                            hasLiveLocalView: { [weak self] in self?.retiringWebView != nil },
                            storeID: targetStoreID
                        )
                        try await store.finishForget(for: targetStoreID)
                    }
                } catch {
                    // A different owner may have completed this Forget during the wait or removal.
                    // Do not assume completion if the record is unchanged or cannot be read.
                    guard let current = try? store.state(), current != .retiring(targetStoreID) else {
                        if let self, !self.retired {
                            self.cleaning = false
                            self.canRetryStorage = true
                            self.storageNotice = String(localized: "Could not remove this gateway’s website data. Try again.")
                            self.renderNotice()
                        }
                        return
                    }
                }
                if let self, !self.retired {
                    self.cleaning = false
                    self.retiringStoreID = nil
                    self.restoreEnrollment()
                }
            }
        }
        if presentedViewController != nil {
            dismiss(animated: false) { start() }
        } else {
            start()
        }
    }

    private enum RetirementError: Error { case viewStillInUse }

    /// How long a retired view is given to be released before its data is removed. WebKit releases
    /// it a turn or more after its owner lets go (measured 0.03 s, 0.13 s with two simulators under
    /// full load). One second is about eight times that, and short enough that a view which never
    /// releases (pre-27 WebKit after a page's location request is left unanswered) reaches its
    /// Retry notice promptly instead of hanging.
    private static let retiredViewReleaseWait = Duration.seconds(1)

    /// Returns at once when the retired view is already gone; otherwise sleeps in short intervals
    /// until it is, and never past the bound. While this waits the owner may be retired and a
    /// second cleanup stays a no-op: both are checked by the caller and by `cleanUpRetirement`.
    private static func awaitRetiredViewRelease(
        hasLiveLocalView: @MainActor () -> Bool,
        storeID: UUID?
    ) async throws {
        let clock = ContinuousClock()
        let deadline = clock.now + Self.retiredViewReleaseWait
        while hasLiveLocalView() || hasLiveRetiringView(for: storeID) {
            guard clock.now < deadline else { throw RetirementError.viewStillInUse }
            try await Task.sleep(for: .milliseconds(20))
        }
    }

    @objc private func retry() {
        guard active, !retired else { return }
        if canRetryStorage {
            restoreEnrollment()
        } else if let recovery, let target = recovery.retry {
            storageNotice = nil
            refusalNotice = nil
            recovery.explicitRetry(target)
            renderNotice()
        }
    }

    @objc private func dismissNotice() {
        guard active, !retired, !cleaning, hasCommittedDocument, !dismissButton.isHidden else { return }
        if refusalNotice != nil {
            refusalNotice = nil
            renderNotice()
            return
        }
        guard storageNotice == nil, recovery?.isRefusal == true else { return }
        recovery?.reset()
        renderNotice()
    }

    private func requestExternalLinkOpen(_ url: URL, from browser: WKWebView) {
        guard pendingExternalLink == nil, active, !retired, !cleaning,
              webView === browser, viewIfLoaded?.window != nil,
              presentedViewController == nil else { return }
        let id = UUID()
        let presenter = externalLinkConfirmation
        let task = Task { @MainActor [weak self, weak browser] in
            defer {
                if self?.pendingExternalLink?.id == id {
                    self?.pendingExternalLink = nil
                }
            }
            guard !Task.isCancelled, self?.pendingExternalLink?.id == id else { return }
            let confirmed: Bool
            if let custom = self?.confirmExternalOpen {
                confirmed = await custom(url)
            } else if let presenter {
                confirmed = await presenter.confirm(url: url)
            } else {
                confirmed = false
            }
            guard !Task.isCancelled, confirmed, let self, let browser,
                  self.pendingExternalLink?.id == id,
                  self.active, !self.retired, !self.cleaning,
                  self.webView === browser else { return }
            self.openExternalURL(url)
        }
        pendingExternalLink = (id, task)
    }

    private func cancelExternalLinkConfirmation() {
        pendingExternalLink?.task.cancel()
        pendingExternalLink = nil
        externalLinkConfirmation?.cancel()
    }

    private func renderNotice() {
        let previous = status.text
        status.text = storageNotice ?? refusalNotice ?? recovery?.notice
        status.isHidden = status.text == nil
        let hasNavigationRetry = recovery?.retry != nil
        let canUseEnrollmentControls = !cleaning && loadedEnrollment != nil
        retryButton.isHidden = !(canRetryStorage || hasNavigationRetry)
        settingsButton.isHidden = !(canUseEnrollmentControls &&
            (!hasCommittedDocument || hasNavigationRetry))
        dismissButton.isHidden = !(canUseEnrollmentControls && hasCommittedDocument && storageNotice == nil &&
            (refusalNotice != nil || (retryButton.isHidden && recovery?.isRefusal == true)) && setup.isHidden)
        recoveryActions.isHidden = retryButton.isHidden && settingsButton.isHidden && dismissButton.isHidden
        chromeScroll.isHidden = setup.isHidden && status.isHidden && recoveryActions.isHidden
        if active, let notice = status.text, notice != previous {
            UIAccessibility.post(notification: .announcement, argument: notice)
        }
    }

    private func buildInterface() {
        view.backgroundColor = .systemBackground
        content.accessibilityIdentifier = "gateway.content"
        pin(content, inside: view)

        let layout = UIStackView(arrangedSubviews: [chromeScroll, webHost])
        layout.axis = .vertical
        pin(layout, inside: content, guide: content.safeAreaLayoutGuide)
        chromeScroll.keyboardDismissMode = .interactive
        chrome.axis = .vertical
        chrome.spacing = 8
        chrome.isLayoutMarginsRelativeArrangement = true
        chrome.directionalLayoutMargins = NSDirectionalEdgeInsets(top: 12, leading: 16, bottom: 12, trailing: 16)
        pin(chrome, inside: chromeScroll, guide: chromeScroll.contentLayoutGuide)
        let naturalHeight = chromeScroll.heightAnchor.constraint(equalTo: chrome.heightAnchor)
        naturalHeight.priority = .defaultHigh
        NSLayoutConstraint.activate([
            chrome.widthAnchor.constraint(equalTo: chromeScroll.frameLayoutGuide.widthAnchor),
            naturalHeight,
            chromeScroll.heightAnchor.constraint(lessThanOrEqualTo: layout.heightAnchor, multiplier: 0.75),
        ])

        setup.axis = .vertical
        setup.spacing = 6
        setup.isHidden = true
        let addressLabel = String(localized: "Gateway address")
        let title = UILabel()
        configureGatewayLabel(title, style: .headline, text: addressLabel)
        let help = UILabel()
        configureGatewayLabel(help, style: .body, text: String(localized: "Enter the HTTPS address of your gateway. Sign-in and pairing happen on the gateway."))
        let operatorTrust = UILabel()
        configureGatewayLabel(operatorTrust, style: .body, text: String(localized: "Connect only to a gateway whose operator you trust."))
        operatorTrust.accessibilityIdentifier = "gateway.operatorTrustNotice"
        operatorTrust.isAccessibilityElement = true
        input.accessibilityLabel = addressLabel
        input.accessibilityIdentifier = "gateway.addressInput"
        input.keyboardType = .URL
        input.autocapitalizationType = .none
        input.autocorrectionType = .no
        input.spellCheckingType = .no
        input.returnKeyType = .go
        input.borderStyle = .roundedRect
        input.font = .preferredFont(forTextStyle: .body)
        input.adjustsFontForContentSizeCategory = true
        input.delegate = self
        [title, help, operatorTrust, input, gatewayButton(String(localized: "Connect"), "gateway.connect", self, #selector(connect))]
            .forEach { setup.addArrangedSubview($0) }

        recoveryActions.spacing = 8
        [retryButton, settingsButton, dismissButton].forEach { recoveryActions.addArrangedSubview($0) }
        updateRecoveryLayout()
        registerForTraitChanges([UITraitPreferredContentSizeCategory.self]) { (self: Self, _) in
            self.updateRecoveryLayout()
        }
        configureGatewayLabel(status, style: .body)
        status.accessibilityIdentifier = "gateway.notice"
        status.isAccessibilityElement = true
        [setup, status, recoveryActions].forEach { chrome.addArrangedSubview($0) }

        // This is part of the root view, not a window or a modal, so UIKit-presented
        // controllers stay above it. It covers the URL, notices, and web content.
        shield.backgroundColor = .systemBackground
        shield.isOpaque = true
        shield.accessibilityIdentifier = "gateway.privacyShield"
        pin(shield, inside: view)
    }

    private func updateRecoveryLayout() {
        recoveryActions.axis = traitCollection.preferredContentSizeCategory.isAccessibilityCategory ? .vertical : .horizontal
        recoveryActions.distribution = recoveryActions.axis == .horizontal ? .fillEqually : .fill
    }
}

@MainActor
final class GatewayExternalLinkConfirmationPresenter {
    private weak var owner: UIViewController?
    private let canPresent: () -> Bool
    private weak var alert: UIAlertController?
    private var completion: ((Bool) -> Void)?

    init(owner: UIViewController, canPresent: @escaping () -> Bool) {
        self.owner = owner
        self.canPresent = canPresent
    }

    func confirm(url: URL) async -> Bool {
        await withCheckedContinuation { continuation in
            present(url: url) { allowed in
                continuation.resume(returning: allowed)
            }
        }
    }

    func present(url: URL, completion: @escaping (Bool) -> Void) {
        guard self.completion == nil, canPresent(), let owner, owner.viewIfLoaded?.window != nil,
              owner.presentedViewController == nil,
              let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let address = components.string, let hostRange = components.rangeOfHost, !hostRange.isEmpty else {
            completion(false)
            return
        }
        // Use the serialized host (including IPv6 brackets and IDN A-labels), not decoded text.
        let host = address[hostRange].lowercased()
        let defaultPort = components.scheme?.lowercased() == "https" ? 443 : 80
        let hostPort = components.port.flatMap { $0 == defaultPort ? nil : "\(host):\($0)" } ?? host
        let alert = UIAlertController(
            title: String(localized: "Open external link?"),
            message: "\(hostPort)\n\n\(url.absoluteString)",
            preferredStyle: .alert
        )
        alert.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel) { [weak self, weak alert] _ in
            guard let alert, self?.alert === alert else { return }
            self?.finish(false)
        })
        alert.addAction(UIAlertAction(title: String(localized: "Open"), style: .default) { [weak self, weak alert] _ in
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
private final class GatewaySettingsViewController: UIViewController {
    let enrollment: GatewayEnrollment
    private let onForget: (GatewaySettingsViewController) -> Void
    private let scroll = UIScrollView()
    private let cover = UIView()
    private var isCovered = false
    private let confirmation = UIStackView()
    private let explanation = UILabel()
    private lazy var forget = gatewayButton(String(localized: "Forget Gateway…"), "gateway.forget", self, #selector(askToForget), destructive: true)
    private lazy var confirm = gatewayButton(String(localized: "Forget Gateway"), "gateway.confirmForget", self, #selector(confirmForget), destructive: true)

    init(enrollment: GatewayEnrollment, onForget: @escaping (GatewaySettingsViewController) -> Void) {
        self.enrollment = enrollment
        self.onForget = onForget
        super.init(nibName: nil, bundle: nil)
        modalPresentationStyle = .pageSheet
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("Programmatic view only") }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        view.accessibilityViewIsModal = true
        let title = UILabel()
        configureGatewayLabel(title, style: .title2, text: String(localized: "Gateway Settings"))
        title.accessibilityTraits.insert(.header)
        let address = UILabel()
        configureGatewayLabel(address, style: .body, text: enrollment.origin.rootURL.absoluteString)
        address.accessibilityIdentifier = "gateway.address"
        address.lineBreakMode = .byCharWrapping
        configureGatewayLabel(explanation, style: .body,
            text: String(localized: "Remove this gateway and its website data from this app? This does not change your account on the gateway."))
        let cancel = gatewayButton(String(localized: "Cancel"), "gateway.cancelForget", self, #selector(cancelForget))
        let done = gatewayButton(String(localized: "Done"), "gateway.settingsDone", self, #selector(close))
        confirmation.axis = .vertical
        confirmation.spacing = 12
        [explanation, cancel, confirm].forEach { confirmation.addArrangedSubview($0) }
        confirmation.isHidden = true

        let stack = UIStackView(arrangedSubviews: [title, address, forget, confirmation, done])
        stack.axis = .vertical
        stack.spacing = 16
        stack.isLayoutMarginsRelativeArrangement = true
        stack.directionalLayoutMargins = NSDirectionalEdgeInsets(top: 24, leading: 20, bottom: 20, trailing: 20)
        pin(scroll, inside: view, guide: view.safeAreaLayoutGuide)
        pin(stack, inside: scroll, guide: scroll.contentLayoutGuide)
        stack.widthAnchor.constraint(equalTo: scroll.frameLayoutGuide.widthAnchor).isActive = true

        cover.backgroundColor = .systemBackground
        cover.isOpaque = true
        cover.accessibilityIdentifier = "gateway.settingsCover"
        cover.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        updateCover()
    }

    func setCovered(_ covered: Bool) {
        isCovered = covered
        guard isViewLoaded else { return }
        updateCover()
    }

    private func updateCover() {
        scroll.accessibilityElementsHidden = isCovered
        if isCovered {
            // Cover synchronously: a scene snapshot need not wait for Auto Layout.
            cover.frame = view.bounds
            if cover.superview == nil { view.addSubview(cover) }
            view.bringSubviewToFront(cover)
        } else {
            cover.removeFromSuperview()
        }
    }

    private var acceptsInput: Bool { !isCovered && !isBeingDismissed }

    @objc private func close() {
        guard acceptsInput else { return }
        dismiss(animated: true)
    }

    @objc private func askToForget() {
        guard acceptsInput, confirmation.isHidden else { return }
        forget.isHidden = true
        confirmation.isHidden = false
        UIAccessibility.post(notification: .layoutChanged, argument: explanation)
    }

    @objc private func cancelForget() {
        guard acceptsInput, !confirmation.isHidden, confirm.isEnabled else { return }
        confirmation.isHidden = true
        forget.isHidden = false
        UIAccessibility.post(notification: .layoutChanged, argument: forget)
    }

    @objc private func confirmForget() {
        guard acceptsInput, !confirmation.isHidden, confirm.isEnabled else { return }
        confirm.isEnabled = false
        onForget(self)
    }
}

@MainActor
private func configureGatewayLabel(_ label: UILabel, style: UIFont.TextStyle, text: String? = nil) {
    label.font = .preferredFont(forTextStyle: style)
    label.adjustsFontForContentSizeCategory = true
    label.numberOfLines = 0
    label.text = text
}

@MainActor
private func gatewayButton(_ title: String, _ id: String, _ target: AnyObject, _ action: Selector, destructive: Bool = false) -> UIButton {
    var configuration = UIButton.Configuration.tinted()
    configuration.title = title
    configuration.titleLineBreakMode = .byWordWrapping
    if destructive { configuration.baseForegroundColor = .systemRed }
    let button = UIButton(configuration: configuration)
    button.titleLabel?.adjustsFontForContentSizeCategory = true
    button.accessibilityIdentifier = id
    button.addTarget(target, action: action, for: .touchUpInside)
    let hitHeight = button.heightAnchor.constraint(greaterThanOrEqualToConstant: 44)
    hitHeight.priority = UILayoutPriority(999) // Let a hidden arranged subview collapse.
    hitHeight.isActive = true
    return button
}

@MainActor
private func pin(_ child: UIView, inside container: UIView, guide: UILayoutGuide? = nil) {
    child.translatesAutoresizingMaskIntoConstraints = false
    container.addSubview(child)
    NSLayoutConstraint.activate([
        child.topAnchor.constraint(equalTo: guide?.topAnchor ?? container.topAnchor),
        child.leadingAnchor.constraint(equalTo: guide?.leadingAnchor ?? container.leadingAnchor),
        child.bottomAnchor.constraint(equalTo: guide?.bottomAnchor ?? container.bottomAnchor),
        child.trailingAnchor.constraint(equalTo: guide?.trailingAnchor ?? container.trailingAnchor),
    ])
}

@MainActor
private final class WindowObservingView: UIView {
    var onWindowChange: (() -> Void)?

    override func didMoveToWindow() {
        super.didMoveToWindow()
        onWindowChange?()
    }
}

/// Public, scene/window-owned privacy overlay for inactive intervals.
/// Uses a separate `UIWindow` on the host's `UIWindowScene` (above `.alert`, never key)
/// and hides the host window from AssistiveTech; falls back to a frontmost modal-accessibility
/// subview on the host window itself when unsigned hosted tests mount a window without a scene.
@MainActor
private final class ScenePrivacyOverlay {
    private static let overlayIdentifier = "gateway.privacyOverlay"

    private final class OverlayViewController: UIViewController {
        override func loadView() {
            let shield = UIView()
            shield.backgroundColor = .systemBackground
            shield.isOpaque = true
            shield.alpha = 1
            shield.isUserInteractionEnabled = true
            shield.accessibilityIdentifier = ScenePrivacyOverlay.overlayIdentifier
            shield.isAccessibilityElement = true
            shield.accessibilityViewIsModal = true
            view = shield
        }
    }

    private var overlayWindow: UIWindow?
    private var fallbackView: UIView?
    private weak var coveredWindow: UIWindow?
    private var priorAccessibilityElementsHidden: Bool?
    private var isCovering = false

    func update(covered: Bool, hostWindow: UIWindow?) {
        guard covered, let hostWindow else {
            let wasCovering = isCovering
            if let hostWindow {
                hide(for: hostWindow)
            } else {
                teardown()
            }
            if wasCovering {
                UIAccessibility.post(notification: .screenChanged, argument: nil)
            }
            return
        }

        let wasCovering = isCovering
        if coveredWindow !== hostWindow {
            teardown()
        }

        if let scene = hostWindow.windowScene {
            removeFallback()
            installWindowOverlay(in: scene, covering: hostWindow)
        } else {
            removeWindowOverlay()
            restoreHostWindowAccessibility()
            installFallbackOverlay(in: hostWindow)
        }
        coveredWindow = hostWindow
        isCovering = true
        if !wasCovering {
            let focusTarget: Any? = overlayWindow?.rootViewController?.view ?? fallbackView
            UIAccessibility.post(notification: .screenChanged, argument: focusTarget)
        }
    }

    func layoutIfNeeded() {
        guard isCovering, let hostWindow = coveredWindow else { return }
        if let overlayWindow, let scene = hostWindow.windowScene {
            let targetLevel = overlayLevel(for: hostWindow)
            if overlayWindow.windowLevel != targetLevel { overlayWindow.windowLevel = targetLevel }
            if overlayWindow.bounds.isEmpty { overlayWindow.frame = scene.coordinateSpace.bounds }
        }
        if let fallbackView {
            fallbackView.frame = hostWindow.bounds
            hostWindow.bringSubviewToFront(fallbackView)
        }
    }

    func teardown() {
        removeWindowOverlay()
        removeFallback()
        restoreHostWindowAccessibility()
        coveredWindow = nil
        isCovering = false
    }

    private func hide(for hostWindow: UIWindow) {
        if coveredWindow !== hostWindow {
            teardown()
            return
        }
        overlayWindow?.isHidden = true
        removeFallback()
        restoreHostWindowAccessibility()
        isCovering = false
    }

    private func overlayLevel(for hostWindow: UIWindow) -> UIWindow.Level {
        UIWindow.Level(rawValue: max(hostWindow.windowLevel.rawValue, UIWindow.Level.alert.rawValue) + 1)
    }

    private func installWindowOverlay(in scene: UIWindowScene, covering hostWindow: UIWindow) {
        let window: UIWindow
        if let existing = overlayWindow, existing.windowScene === scene {
            window = existing
        } else {
            removeWindowOverlay()
            let created = UIWindow(windowScene: scene)
            created.backgroundColor = .systemBackground
            created.isOpaque = true
            created.alpha = 1
            let root = OverlayViewController()
            root.loadViewIfNeeded()
            created.rootViewController = root
            overlayWindow = created
            window = created
        }
        window.windowLevel = overlayLevel(for: hostWindow)
        if window.bounds.isEmpty { window.frame = scene.coordinateSpace.bounds }
        if priorAccessibilityElementsHidden == nil {
            priorAccessibilityElementsHidden = hostWindow.accessibilityElementsHidden
        }
        hostWindow.accessibilityElementsHidden = true
        // Show without making key so the host window retains key-window focus.
        window.isHidden = false
        window.layoutIfNeeded()
    }

    private func installFallbackOverlay(in hostWindow: UIWindow) {
        let view = fallbackView ?? {
            let cover = UIView()
            cover.backgroundColor = .systemBackground
            cover.isOpaque = true
            cover.alpha = 1
            cover.isUserInteractionEnabled = true
            cover.autoresizingMask = [.flexibleWidth, .flexibleHeight]
            cover.accessibilityIdentifier = Self.overlayIdentifier
            cover.isAccessibilityElement = true
            cover.accessibilityViewIsModal = true
            fallbackView = cover
            return cover
        }()
        view.frame = hostWindow.bounds
        if view.superview !== hostWindow { hostWindow.addSubview(view) }
        hostWindow.bringSubviewToFront(view)
        view.isHidden = false
    }

    private func removeWindowOverlay() {
        guard let overlayWindow else { return }
        overlayWindow.isHidden = true
        overlayWindow.windowScene = nil
        self.overlayWindow = nil
    }

    private func removeFallback() {
        fallbackView?.removeFromSuperview()
        fallbackView = nil
    }

    private func restoreHostWindowAccessibility() {
        if let prior = priorAccessibilityElementsHidden {
            coveredWindow?.accessibilityElementsHidden = prior
            priorAccessibilityElementsHidden = nil
        }
    }
}
