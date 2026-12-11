import AVFoundation
import UIKit
import UniformTypeIdentifiers

@MainActor
struct StillPhotoAuthorization {
    let isAvailable: () -> Bool
    let status: () -> AVAuthorizationStatus
    let request: (@escaping (Bool) -> Void) -> Void

    static let device = Self(isAvailable: {
                                 // UIKit can advertise camera UI even without a capture device (including Simulator).
                                 UIImagePickerController.isSourceTypeAvailable(.camera) && AVCaptureDevice.default(for: .video) != nil
                             },
                             status: { AVCaptureDevice.authorizationStatus(for: .video) },
                             request: { completion in
                                 AVCaptureDevice.requestAccess(for: .video) { granted in
                                     Task { @MainActor in completion(granted) }
                                 }
                             })

    var choiceAvailable: Bool { isAvailable() }

    func authorizeAfterChoice(_ completion: @escaping (Bool) -> Void) {
        guard choiceAvailable else { completion(false); return }
        switch status() {
        case .authorized: completion(true)
        case .notDetermined: request(completion)
        case .restricted, .denied: completion(false)
        @unknown default: completion(false)
        }
    }
}

/// Copies survive document changes while their owning view lives: WebKit reads upload URLs asynchronously.
@MainActor
final class FilePanelStorage {
    private static let launchRoot = URL.temporaryDirectory.appending(path: "DSHPreviewUploads", directoryHint: .isDirectory)
    private static let swept: Void = { try? FileManager.default.removeItem(at: launchRoot) }()
    private let directory: URL

    static func sweepOrphansOnLaunch() { _ = swept }

    init(root: URL? = nil) {
        Self.sweepOrphansOnLaunch()
        directory = (root ?? Self.launchRoot).appending(path: UUID().uuidString, directoryHint: .isDirectory)
    }

    func copyFiles(_ sources: [URL]) -> [URL]? {
        guard !sources.isEmpty else { return nil }
        let batch = directory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        do {
            return try sources.map { source in
                guard source.isFileURL else { throw InvalidFile.selection }
                let scoped = source.startAccessingSecurityScopedResource()
                defer { if scoped { source.stopAccessingSecurityScopedResource() } }
                let attributes = try source.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey])
                guard attributes.isRegularFile == true, attributes.isSymbolicLink != true else { throw InvalidFile.selection }
                let leaf = batch.appending(path: UUID().uuidString, directoryHint: .isDirectory)
                try FileManager.default.createDirectory(at: leaf, withIntermediateDirectories: true)
                let target = leaf.appending(path: source.lastPathComponent, directoryHint: .notDirectory)
                try FileManager.default.copyItem(at: source, to: target)
                return target
            }
        } catch {
            try? FileManager.default.removeItem(at: batch)
            return nil
        }
    }

    func writePhoto(_ image: UIImage) -> URL? {
        let dimensions = CGSize(width: image.size.width * image.scale, height: image.size.height * image.scale)
        guard dimensions.width.isFinite, dimensions.height.isFinite, dimensions.width > 0, dimensions.height > 0 else { return nil }
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.opaque = true
        // Render displayed pixels into a new bitmap: bake in orientation and copy no camera metadata.
        let jpeg = UIGraphicsImageRenderer(size: dimensions, format: format).jpegData(withCompressionQuality: 0.9) { _ in
            image.draw(in: CGRect(origin: .zero, size: dimensions))
        }
        let target = directory.appending(path: "photo-\(UUID().uuidString).jpg", directoryHint: .notDirectory)
        do {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            try jpeg.write(to: target, options: .atomic)
            return target
        } catch { return nil }
    }

    func removeOwnedFiles() { try? FileManager.default.removeItem(at: directory) }

    private enum InvalidFile: Error { case selection }
}

@MainActor
final class FilePanelPresenter: NSObject, FilePanelPresenting, UIDocumentPickerDelegate,
                                UIImagePickerControllerDelegate, UINavigationControllerDelegate,
                                UIAdaptivePresentationControllerDelegate {
    private weak var owner: UIViewController?
    private weak var modal: UIViewController?
    private let storage: FilePanelStorage
    private let camera: StillPhotoAuthorization
    private var flow: Flow?

    private struct Flow {
        let id = UUID()
        let multiple: Bool
        let complete: ([URL]?) -> Void
        var finishingFilePicker = false
    }

    init(owner: UIViewController, storage: FilePanelStorage, camera: StillPhotoAuthorization? = nil) {
        self.owner = owner
        self.storage = storage
        self.camera = camera ?? .device
    }

    func present(allowsMultipleSelection: Bool, completion: @escaping ([URL]?) -> Void) {
        guard flow == nil, let owner = availableOwner else { completion(nil); return }
        let new = Flow(multiple: allowsMultipleSelection, complete: completion)
        flow = new
        let id = new.id
        let chooser = UIAlertController(title: nil, message: nil, preferredStyle: .alert)
        chooser.addAction(UIAlertAction(title: String(localized: "Choose Files"), style: .default) { [weak self] _ in
            self?.leaveChooser(id) { $0.openFiles(id) }
        })
        if camera.choiceAvailable {
            chooser.addAction(UIAlertAction(title: String(localized: "Take Photo"), style: .default) { [weak self] _ in
                self?.leaveChooser(id) { $0.askForCamera(id) }
            })
        }
        chooser.addAction(UIAlertAction(title: String(localized: "Cancel"), style: .cancel) { [weak self] _ in
            self?.finish(id, files: nil)
        })
        modal = chooser
        // Route through the shell owner so inactivity coverage can apply at
        // presentation time as well as in coverForInactivity.
        presentedViaShell(owner: owner, alert: chooser)
    }

    func cancel() {
        guard let id = flow?.id else { return }
        if modal?.isBeingDismissed != true { dismissModal(animated: false) }
        finish(id, files: nil)
    }

    private var availableOwner: UIViewController? {
        guard let owner, owner.viewIfLoaded?.window != nil, owner.presentedViewController == nil else { return nil }
        return owner
    }

    /// Shell-owned (chooser/confirmation) presentation hook: when the owner is
    /// inactive the gateway controller covers the alert at presentation time so a
    /// `window.confirm()` issued while inactive is also obscured.
    private func presentedViaShell(owner: UIViewController, alert: UIAlertController) {
        if let shell = owner as? GatewayViewController { shell.presentShellAlert(alert, animated: true) }
        else { owner.present(alert, animated: true) }
    }

    private func leaveChooser(_ id: UUID, next: @escaping (FilePanelPresenter) -> Void) {
        guard flow?.id == id else { return }
        dismissModal(animated: true) { [weak self] in
            guard let self, self.flow?.id == id else { return }
            next(self)
        }
    }

    private func openFiles(_ id: UUID) {
        guard let flow, flow.id == id else { return }
        guard let owner = availableOwner else { finish(id, files: nil); return }
        let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.data], asCopy: true)
        picker.allowsMultipleSelection = flow.multiple
        picker.delegate = self
        present(picker, from: owner)
    }

    private func askForCamera(_ id: UUID) {
        camera.authorizeAfterChoice { [weak self] allowed in
            guard let self, self.flow?.id == id else { return }
            guard allowed, self.camera.choiceAvailable, let owner = self.availableOwner else {
                self.finish(id, files: nil)
                return
            }
            let picker = UIImagePickerController()
            picker.sourceType = .camera
            picker.mediaTypes = [UTType.image.identifier]
            picker.cameraCaptureMode = .photo
            picker.delegate = self
            self.present(picker, from: owner)
        }
    }

    private func present(_ picker: UIViewController, from owner: UIViewController) {
        modal = picker
        picker.presentationController?.delegate = self
        owner.present(picker, animated: true)
    }

    private func dismissModal(animated: Bool, completion: (() -> Void)? = nil) {
        guard let modal, modal.presentingViewController != nil else { completion?(); return }
        modal.dismiss(animated: animated, completion: completion)
    }

    private func finish(_ id: UUID, files: [URL]?) {
        guard let current = flow, current.id == id else { return }
        flow = nil
        modal = nil
        current.complete(files)
    }

    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        finishDocumentPicker(controller, selected: urls)
    }

    func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        finishDocumentPicker(controller, selected: nil)
    }

    private func finishDocumentPicker(_ picker: UIDocumentPickerViewController, selected: [URL]?) {
        guard modal === picker, let current = flow, !current.finishingFilePicker else { return }
        flow?.finishingFilePicker = true
        // Copy while the provider URLs are usable, then wait for UIKit to remove the sheet.
        // WebKit can ask for another modal immediately from the input's change/cancel handler.
        let files = selected.flatMap { current.multiple || $0.count == 1 ? storage.copyFiles($0) : nil }
        let id = current.id
        let reply: () -> Void = { [weak self] in self?.finish(id, files: files) }
        if picker.isBeingDismissed, let transition = picker.transitionCoordinator,
           transition.animate(alongsideTransition: nil, completion: { [weak self] context in
               let cancelled = context.isCancelled
               Task { @MainActor [weak self] in
                   // Let UIKit clear presentedViewController after the transition callback.
                   guard let self, self.flow?.id == id else { return }
                   if cancelled { self.dismissModal(animated: true, completion: reply) }
                   else { reply() }
               }
           }) { return }
        dismissModal(animated: true, completion: reply)
    }

    func imagePickerController(_ picker: UIImagePickerController,
                               didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
        guard modal === picker, let id = flow?.id else { return }
        let file = (info[.originalImage] as? UIImage).flatMap { storage.writePhoto($0) }
        dismissModal(animated: true) { [weak self] in self?.finish(id, files: file.map { [$0] }) }
    }

    func imagePickerControllerDidCancel(_ picker: UIImagePickerController) {
        guard modal === picker, let id = flow?.id else { return }
        dismissModal(animated: true) { [weak self] in self?.finish(id, files: nil) }
    }

    func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
        guard modal === presentationController.presentedViewController, let flow else { return }
        if flow.finishingFilePicker { return }
        finish(flow.id, files: nil)
    }
}

@MainActor
final class GatewayConfirmationPresenter: GatewayConfirmationPresenting {
    private weak var owner: UIViewController?
    private weak var alert: UIAlertController?
    private var completion: ((Bool) -> Void)?

    init(owner: UIViewController) { self.owner = owner }

    func present(origin: GatewayOrigin, message: String, completion: @escaping (Bool) -> Void) {
        guard self.completion == nil, let owner, owner.viewIfLoaded?.window != nil,
              owner.presentedViewController == nil else { completion(false); return }
        // UIKit shows the independently derived origin as the title; the page controls only the message.
        let alert = UIAlertController(title: origin.rootURL.absoluteString, message: message, preferredStyle: .alert)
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
        alert?.dismiss(animated: false)
        finish(false)
    }

    private func finish(_ answer: Bool) {
        let handler = completion
        completion = nil
        alert = nil
        handler?(answer)
    }
}
