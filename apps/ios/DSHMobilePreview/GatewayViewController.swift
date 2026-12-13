import UIKit
import WebKit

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

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        let isBlank = action.targetFrame?.isMainFrame == true && action.request.url == Self.blank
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
    private(set) var webView: WKWebView?
    private var navigation: GatewayWebNavigation?
    private var filePanel: GatewayFilePanel?
    private var fileStorage: FilePanelStorage?
    private let makeFilePanel: ((GatewayOrigin, UIViewController) -> GatewayFilePanel)?
    private var recovery: GatewayRecovery?
    private var loadedEnrollment: GatewayEnrollment?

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
    private var active = false
    private var retired = false
    private var cleaning = false
    private var canRetryStorage = false
    private var storageNotice: String?
    private weak var retiringWebView: WKWebView?
    private var settingsRequested = false
    private weak var settings: GatewaySettingsViewController?

    init(store: GatewayEnrollmentStore, makeFilePanel: ((GatewayOrigin, UIViewController) -> GatewayFilePanel)? = nil) {
        self.store = store
        self.makeFilePanel = makeFilePanel
        super.init(nibName: nil, bundle: nil)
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
        if !retired { restoreEnrollment() }
    }

    func coverForInactivity() {
        active = false
        updateShield()
    }

    func uncoverAfterActivation() {
        guard !retired else { return }
        active = true
        updateShield()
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

    private func restoreEnrollment() {
        storageNotice = nil
        canRetryStorage = false
        do {
            switch try store.state() {
            case .setup:
                setup.isHidden = false
            case let .enrolled(enrollment):
                try showEnrollment(enrollment)
            case .retiring:
                setup.isHidden = true
                cleanUpRetirement()
            }
        } catch {
            // Corrupt or inaccessible state is not permission to overwrite an unknown enrollment.
            setup.isHidden = true
            storageNotice = String(localized: "Could not read the saved gateway setup.")
            canRetryStorage = true
        }
        renderNotice()
    }

    private func showEnrollment(_ enrollment: GatewayEnrollment) throws {
        let browser = try store.makeWebView()
        let recovery = GatewayRecovery(origin: enrollment.origin) { [weak browser] request in
            browser?.load(request)
        }
        let navigation = GatewayWebNavigation(origin: enrollment.origin) { [weak self] event in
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
        navigation.attach(to: browser)
        panel.attach(to: browser)
        // One UI delegate per live view: a refused new window reports through the
        // navigation owner so the already-localized refusal notice appears.
        panel.onNewWindowRefused = { [weak navigation] in navigation?.refuseNewWindow() }
        setup.isHidden = true
        pin(browser, inside: webHost)
        browser.load(URLRequest(url: enrollment.origin.rootURL))
    }

    private func receive(_ event: GatewayNavigationEvent) {
        if event == .acceptedMainDocumentNavigation || event == .processTerminated {
            filePanel?.invalidate()
            onDocumentInvalidated?()
        } else if event == .committedMainDocument {
            // A provisional navigation can leave the old document live. If it did open
            // a new panel in that interval, the actual replacement also fences that result.
            filePanel?.invalidate()
        }
        // B1: an old informational storage notice must not mask a later navigation
        // failure (and its Retry). Clear it on the next accepted navigation so the
        // navigation notice and its Retry show. Keep a notice carrying a storage
        // retry (canRetryStorage) until that Retry succeeds.
        if event == .acceptedMainDocumentNavigation, !canRetryStorage, storageNotice != nil {
            storageNotice = nil
        }
        recovery?.receive(event)
        renderNotice()
    }

    /// `about:blank` is a fixed, valid URL, so this literal cannot fail to parse.
    private static let emptyDocument = URLRequest(url: URL(string: "about:blank")!)

    private func retireWebView() {
        // Install the deny-all guard BEFORE detaching: each detach() only clears a
        // delegate that is still itself, so neither removes the guard.
        if let retiring = webView {
            let guardDelegate = RetiredWebViewGuard()
            objc_setAssociatedObject(retiring, "DSHRetiredWebViewGuard", guardDelegate, .OBJC_ASSOCIATION_RETAIN_NONATOMIC)
            retiring.navigationDelegate = guardDelegate
            // GatewayFilePanel is the UI delegate; keep its single-pending completion
            // exactly once via invalidate(), then hand the slot to the guard which
            // refuses everything without presenting anything.
            filePanel?.invalidate()
            retiring.uiDelegate = guardDelegate
        }
        filePanel = nil
        if webView != nil {
            onDocumentInvalidated?()
            retiringWebView = webView
        }
        recovery?.reset()
        recovery = nil
        navigation?.detach()
        navigation = nil
        // An empty document, not a stopped load. WebKit keeps a retired view alive in some cases
        // (iOS 26.5: after a page's location request is left unanswered), and a view that is
        // still retained would otherwise keep running its page's script and loading from the
        // gateway. The guard denies everything but the fixed blank until the view dies.
        webView?.load(Self.emptyDocument)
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
        guard !retired, !cleaning, settings?.presentingViewController == nil,
              presentedViewController == nil else { return }
        settingsRequested = true
        presentRequestedSettings()
    }

    private func presentRequestedSettings() {
        guard settingsRequested, active, viewIfLoaded?.window != nil else { return }
        settingsRequested = false
        guard !retired, !cleaning, presentedViewController == nil, let enrollment = loadedEnrollment,
              (try? store.state()) == .enrolled(enrollment) else { return }
        let sheet = GatewaySettingsViewController(enrollment: enrollment) { [weak self] sheet in
            self?.confirmForget(from: sheet)
        }
        settings = sheet
        present(sheet, animated: true)
    }

    private func confirmForget(from sheet: GatewaySettingsViewController) {
        guard active, !retired, !cleaning, presentedViewController === sheet,
              loadedEnrollment == sheet.enrollment else { return }
        do {
            guard try store.state() == .enrolled(sheet.enrollment) else {
                sheet.dismiss(animated: true)
                return
            }
            try store.beginForget()
        } catch {
            storageNotice = String(localized: "Could not save this change. The gateway is still enrolled.")
            renderNotice()
            sheet.dismiss(animated: true)
            return
        }
        retireWebView()
        cleanUpRetirement()
    }

    private func cleanUpRetirement() {
        guard !cleaning else { return }
        cleaning = true
        canRetryStorage = false
        storageNotice = String(localized: "Removing this gateway’s website data…")
        renderNotice()

        let start: () -> Void = { [weak self, store] in
            Task { @MainActor in
                do {
                    try await self?.awaitRetiredViewRelease()
                    try await store.finishForget()
                    if let self, !self.retired {
                        self.cleaning = false
                        self.restoreEnrollment()
                    }
                } catch {
                    if let self, !self.retired {
                        self.cleaning = false
                        self.canRetryStorage = true
                        self.storageNotice = String(localized: "Could not remove this gateway’s website data. Try again.")
                        self.renderNotice()
                    }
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
    private func awaitRetiredViewRelease() async throws {
        let clock = ContinuousClock()
        let deadline = clock.now + Self.retiredViewReleaseWait
        while retiringWebView != nil {
            guard clock.now < deadline else { throw RetirementError.viewStillInUse }
            try await Task.sleep(for: .milliseconds(20))
        }
    }

    @objc private func retry() {
        guard active, !retired else { return }
        if canRetryStorage {
            restoreEnrollment()
        } else if let recovery, let target = recovery.retry {
            recovery.explicitRetry(target)
            renderNotice()
        }
    }

    private func renderNotice() {
        let previous = status.text
        status.text = storageNotice ?? recovery?.notice
        status.isHidden = status.text == nil
        retryButton.isHidden = !canRetryStorage && (storageNotice != nil || recovery?.retry == nil)
        settingsButton.isHidden = cleaning || loadedEnrollment == nil || storageNotice != nil || recovery?.retry == nil
        recoveryActions.isHidden = retryButton.isHidden && settingsButton.isHidden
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
        [retryButton, settingsButton].forEach { recoveryActions.addArrangedSubview($0) }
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
