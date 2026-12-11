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

    /// Synchronous retirement of document-scoped native work. Use a weak owner capture.
    /// A scene cover/uncover does not change the document or retire its work.
    var onDocumentInvalidated: (() -> Void)?

    private let content = UIView()
    private let shield = UIView()
    private let webHost = UIView()
    private let chromeScroll = UIScrollView()
    private let chrome = UIStackView()
    private let setup = UIStackView()
    private let enrolled = UIStackView()
    private let confirmation = UIStackView()
    private let input = UITextField()
    private let address = UILabel()
    private let status = UILabel()
    private lazy var retryButton = button(String(localized: "Try Again"), "gateway.retry", #selector(retry))
    private var active = false
    private var retired = false
    private var cleaning = false
    private var canRetryStorage = false
    private var storageNotice: String?
    private weak var retiringWebView: WKWebView?

    init(store: GatewayEnrollmentStore, makeFilePanel: ((GatewayOrigin, UIViewController) -> GatewayFilePanel)? = nil) {
        self.store = store
        self.makeFilePanel = makeFilePanel
        super.init(nibName: nil, bundle: nil)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("Programmatic view only") }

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
    }

    /// Ends the scene's view lifetime, not its durable enrollment.
    func retireOwner() {
        guard !retired else { return }
        retired = true
        coverForInactivity()
        retireWebView()
        onDocumentInvalidated = nil
    }

    private func updateShield() {
        shield.isHidden = active
        content.accessibilityElementsHidden = !active
        // Shell-owned alerts (the confirmation and the chooser) are gateway content
        // in the presentation layer: the inactivity shield lives in the root view and
        // a presented alert stays legible above it. Cover those alerts too without
        // dismissing or cancelling them; system sheets keep their own presentation.
        // No overlay window: the warm-resume gate requires a test-presented controller
        // to stay above the shield, and only shell alerts need covering.
        updateAlertCover()
    }

    /// Opaque cover installed over a shell-owned alert while inactive, so the page's
    /// confirmation text stops being legible in the app switcher. It goes up when the
    /// scene becomes inactive and before an alert is presented while inactive (see
    /// `presentShellAlert`). Activation removes it and restores the alert's own
    /// accessibility, so a pending answer is still delivered.
    private let alertCover = UIView()

    /// One covered alert with the accessibility-hiding state of each of its direct
    /// subviews as it was before the cover went up, so that activation restores exactly
    /// that state instead of leaving the alert's buttons hidden from AssistiveTech.
    private final class CoveredAlert {
        weak var alert: UIAlertController?
        /// Weak references: a dismissed alert's views must not be kept alive by this record.
        var elements: [(view: WeakView, wasHidden: Bool)] = []

        init(alert: UIAlertController) { self.alert = alert }
    }

    private final class WeakView {
        weak var view: UIView?

        init(_ view: UIView) { self.view = view }
    }

    private var coveredAlerts: [CoveredAlert] = []

    private func updateAlertCover() {
        guard !active, let presented = presentedViewController as? UIAlertController else {
            uncoverAlerts()
            return
        }
        cover(presented)
    }

    private func cover(_ alert: UIAlertController) {
        let alertView = alert.view!
        // An opaque cover as a child of the alert's view, above its buttons and labels:
        // the page cannot read it over. It is brought to the front again on every pass
        // because UIKit can add subviews while the alert is being presented.
        alertCover.frame = alertView.bounds
        alertCover.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        alertCover.backgroundColor = .systemBackground
        alertCover.isOpaque = true
        alertCover.alpha = 1
        alertCover.accessibilityIdentifier = "gateway.alertCover"
        if alertCover.superview !== alertView { alertView.addSubview(alertCover) }
        alertView.bringSubviewToFront(alertCover)
        alertCover.isAccessibilityElement = true
        alertCover.accessibilityElementsHidden = false
        alertCover.isHidden = false
        // Hide the alert's own elements from AssistiveTech while covered: the cover
        // sits above them and only the cover itself is an accessible element. Each
        // element keeps its prior state so activation restores it exactly; elements
        // UIKit builds after the first pass are recorded by the next one.
        alertView.accessibilityElementsHidden = false
        if !coveredAlerts.contains(where: { $0.alert === alert }) {
            coveredAlerts.append(CoveredAlert(alert: alert))
        }
        let record = coveredAlerts[coveredAlerts.count - 1]
        for subview in alertView.subviews where subview !== alertCover {
            if !record.elements.contains(where: { $0.view.view === subview }) {
                record.elements.append((WeakView(subview), subview.accessibilityElementsHidden))
            }
            subview.accessibilityElementsHidden = true
        }
    }

    /// Removes the cover and restores every hidden element to the state it had before
    /// it was covered, so a still-presented alert is visible and its buttons are
    /// reachable by AssistiveTech again.
    private func uncoverAlerts() {
        for covered in coveredAlerts {
            for element in covered.elements { element.view.view?.accessibilityElementsHidden = element.wasHidden }
        }
        coveredAlerts.removeAll()
        alertCover.removeFromSuperview()
        alertCover.isHidden = true
    }

    /// Present a shell-owned alert and immediately cover it when the scene is
    /// inactive. A page can call window.confirm() while the scene is inactive, so
    /// coverage must also apply at presentation time, not only in `coverForInactivity`.
    /// The cover goes up before the presentation starts, so the alert is never seen
    /// uncovered, not even during its presentation animation.
    func presentShellAlert(_ alert: UIAlertController, animated: Bool) {
        if !active { cover(alert) }
        present(alert, animated: animated) { [weak self] in
            guard let self else { return }
            if !self.active { self.updateAlertCover() }
        }
        if !active { updateAlertCover() }
    }

    private func restoreEnrollment() {
        storageNotice = nil
        canRetryStorage = false
        do {
            switch try store.state() {
            case .setup:
                setup.isHidden = false
                enrolled.isHidden = true
            case let .enrolled(enrollment):
                try showEnrollment(enrollment)
            case .retiring:
                setup.isHidden = true
                enrolled.isHidden = true
                cleanUpRetirement()
            }
        } catch {
            // Corrupt or inaccessible state is not permission to overwrite an unknown enrollment.
            setup.isHidden = true
            enrolled.isHidden = true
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
        self.recovery = recovery
        self.navigation = navigation
        self.filePanel = panel
        navigation.attach(to: browser)
        panel.attach(to: browser)
        // One UI delegate per live view: a refused new window reports through the
        // navigation owner so the already-localized refusal notice appears.
        panel.onNewWindowRefused = { [weak navigation] in navigation?.refuseNewWindow() }
        setup.isHidden = true
        enrolled.isHidden = false
        address.text = enrollment.origin.rootURL.absoluteString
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

    @objc private func askToForget() {
        guard active, !retired, webView != nil else { return }
        storageNotice = nil
        confirmation.isHidden = false
        renderNotice()
        UIAccessibility.post(notification: .layoutChanged, argument: confirmation.arrangedSubviews.first)
    }

    @objc private func cancelForget() {
        confirmation.isHidden = true
    }

    @objc private func confirmForget() {
        guard active, !retired, webView != nil, !confirmation.isHidden else { return }
        do {
            try store.beginForget()
        } catch {
            confirmation.isHidden = true
            storageNotice = String(localized: "Could not save this change. The gateway is still enrolled.")
            renderNotice()
            return
        }
        confirmation.isHidden = true
        enrolled.isHidden = true
        address.text = nil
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

        for group in [setup, enrolled, confirmation] {
            group.axis = .vertical
            group.spacing = 6
            group.isHidden = true
        }
        let addressLabel = String(localized: "Gateway address")
        let title = UILabel()
        configure(title, style: .headline, text: addressLabel)
        let help = UILabel()
        configure(help, style: .body, text: String(localized: "Enter the HTTPS address of your gateway."))
        let operatorTrust = UILabel()
        configure(operatorTrust, style: .body, text: String(localized: "Connect only to a gateway whose operator you trust."))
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
        [title, help, operatorTrust, input, button(String(localized: "Connect"), "gateway.connect", #selector(connect))]
            .forEach { setup.addArrangedSubview($0) }

        configure(address, style: .footnote)
        address.accessibilityIdentifier = "gateway.address"
        address.lineBreakMode = .byCharWrapping
        let forgetTitle = String(localized: "Forget Gateway")
        let explanation = UILabel()
        configure(explanation, style: .body,
                  text: String(localized: "Remove this gateway and its website data from this app? This does not change your account on the gateway."))
        [explanation, button(String(localized: "Cancel"), "gateway.cancelForget", #selector(cancelForget)),
         button(forgetTitle, "gateway.confirmForget", #selector(confirmForget), destructive: true)]
            .forEach { confirmation.addArrangedSubview($0) }
        [address, button(forgetTitle, "gateway.forget", #selector(askToForget)), confirmation]
            .forEach { enrolled.addArrangedSubview($0) }

        configure(status, style: .body)
        status.accessibilityIdentifier = "gateway.notice"
        status.isAccessibilityElement = true
        [setup, enrolled, status, retryButton].forEach { chrome.addArrangedSubview($0) }

        // This is part of the root view, not a window or a modal, so UIKit-presented
        // controllers stay above it. It covers the URL, notices, and web content.
        shield.backgroundColor = .systemBackground
        shield.isOpaque = true
        shield.accessibilityIdentifier = "gateway.privacyShield"
        pin(shield, inside: view)
    }

    private func configure(_ label: UILabel, style: UIFont.TextStyle, text: String? = nil) {
        label.font = .preferredFont(forTextStyle: style)
        label.adjustsFontForContentSizeCategory = true
        label.numberOfLines = 0
        label.text = text
    }

    private func button(_ title: String, _ id: String, _ action: Selector, destructive: Bool = false) -> UIButton {
        var configuration = UIButton.Configuration.tinted()
        configuration.title = title
        configuration.titleLineBreakMode = .byWordWrapping
        if destructive { configuration.baseForegroundColor = .systemRed }
        let button = UIButton(configuration: configuration)
        button.accessibilityIdentifier = id
        button.addTarget(self, action: action, for: .touchUpInside)
        let hitHeight = button.heightAnchor.constraint(greaterThanOrEqualToConstant: 44)
        hitHeight.priority = UILayoutPriority(999) // Let a hidden arranged subview collapse.
        hitHeight.isActive = true
        return button
    }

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
}
