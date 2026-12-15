import AVFoundation
import CoreImage
import Darwin
import ImageIO
import os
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

nonisolated struct SecurityScopeAccess: Sendable {
    let start: @Sendable (URL) -> Bool
    let stop: @Sendable (URL) -> Void

    static let system = Self(
        start: { $0.startAccessingSecurityScopedResource() },
        stop: { $0.stopAccessingSecurityScopedResource() }
    )
}

nonisolated final class SecurityScopeLease: Sendable {
    private let url: URL
    private let stop: @Sendable (URL) -> Void
    private let active: OSAllocatedUnfairLock<Bool>

    init(url: URL, access: SecurityScopeAccess) {
        self.url = url
        self.stop = access.stop
        self.active = OSAllocatedUnfairLock(initialState: access.start(url))
    }

    func release() {
        let shouldStop = active.withLock { state -> Bool in
            guard state else { return false }
            state = false
            return true
        }
        if shouldStop { stop(url) }
    }

    deinit {
        release()
    }
}

/// Serializes all staging writes and cleanup under a shared staging root so concurrent,
/// cancelled-then-restarted, and cross-owner staging operations never coexist on disk
/// or overrun byte/file budgets before cleanup completes.
nonisolated private final class StagingGate: Sendable {
    private struct State {
        var held = false
        var waiters: [(id: UUID, continuation: CheckedContinuation<Bool, Never>)] = []
    }

    private let state = OSAllocatedUnfairLock(initialState: State())

    func tryAcquireSync() -> Bool {
        state.withLock { current in
            guard !current.held else { return false }
            current.held = true
            return true
        }
    }

    func acquireAsync(isCancelled: @escaping @Sendable () -> Bool) async -> Bool {
        if isCancelled() || Task.isCancelled { return false }
        let waiterID = UUID()
        return await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                enum Decision { case acquired, cancelled, queued }
                let decision: Decision = state.withLock { current in
                    if isCancelled() || Task.isCancelled { return .cancelled }
                    if !current.held && current.waiters.isEmpty {
                        current.held = true
                        return .acquired
                    }
                    current.waiters.append((waiterID, continuation))
                    return .queued
                }
                switch decision {
                case .acquired: continuation.resume(returning: true)
                case .cancelled: continuation.resume(returning: false)
                case .queued: break
                }
            }
        } onCancel: {
            let cancelled: CheckedContinuation<Bool, Never>? = state.withLock { current in
                guard let index = current.waiters.firstIndex(where: { $0.id == waiterID }) else { return nil }
                return current.waiters.remove(at: index).continuation
            }
            cancelled?.resume(returning: false)
        }
    }

    func release() {
        let next: CheckedContinuation<Bool, Never>? = state.withLock { current in
            if !current.waiters.isEmpty {
                // Keep `held == true` across direct handoff so no third caller can barge in.
                return current.waiters.removeFirst().continuation
            }
            current.held = false
            return nil
        }
        next?.resume(returning: true)
    }
}

nonisolated private final class GateRegistry: Sendable {
    private struct WeakGate {
        weak var value: StagingGate?
    }

    private let entries = OSAllocatedUnfairLock(initialState: [String: WeakGate]())

    /// Canonicalizes a root URL consistently before and after `mkdir`, regardless of trailing slashes
    /// or symlinked ancestors (e.g. `/var` -> `/private/var`).
    private static func canonicalKey(for root: URL) -> String {
        var current = root.standardizedFileURL
        var missingComponents: [String] = []
        while true {
            var probePath = current.path(percentEncoded: false)
            while probePath.count > 1 && probePath.hasSuffix("/") { probePath.removeLast() }
            if FileManager.default.fileExists(atPath: probePath) || probePath == "/" {
                break
            }
            let component = current.lastPathComponent
            let parent = current.deletingLastPathComponent()
            if parent.path(percentEncoded: false) == current.path(percentEncoded: false) {
                break
            }
            missingComponents.append(component)
            current = parent
        }
        var resolved = current.resolvingSymlinksInPath().standardizedFileURL
        for component in missingComponents.reversed() {
            resolved = resolved.appending(path: component)
        }
        var key = resolved.path(percentEncoded: false)
        while key.count > 1 && key.hasSuffix("/") { key.removeLast() }
        return key
    }

    func gate(for root: URL) -> (gate: StagingGate, created: Bool) {
        let key = Self.canonicalKey(for: root)
        return entries.withLock { map in
            map = map.filter { $0.value.value != nil }
            if let existing = map[key]?.value { return (existing, false) }
            let created = StagingGate()
            map[key] = WeakGate(value: created)
            return (created, true)
        }
    }
}

/// Copies survive document changes while their owning view lives: WebKit reads upload URLs asynchronously.
@MainActor
final class FilePanelStorage {
    nonisolated struct Limits: Sendable, Equatable {
        /// Matches DSH Mobile Gateway's default `maxBodyBytes` (160 MiB) per uploaded file.
        /// Intentionally stricter than the gateway's max configurable 256 MiB server ceiling
        /// to bound on-device temp staging storage on iPhone.
        let maxFileBytes: Int64
        /// Matches Android's `ViewerShareStore.MAX_ENTRIES` (32) and exceeds DSH's 20-image prompt default.
        let maxBatchFiles: Int
        /// Matches DSH's `DEFAULT_MAX_MESSAGE_IMAGE_BYTES` (200 MiB) per multi-file selection.
        let maxBatchBytes: Int64
        /// Bounds retained staged files across one `WKWebView` lifetime.
        let maxTotalFiles: Int
        /// Matches DSH Mobile Gateway's max `maxBodyBytes` ceiling and Android `MAX_DOWNLOAD_BYTES` (256 MiB).
        let maxTotalBytes: Int64
        /// Bounds either pixel side of a still camera image well above 48 MP captures (8064x6048).
        let maxPhotoDimension: Int
        /// Matches DSH's `DEFAULT_MAX_IMAGE_PIXELS` (64,000,000) to preserve 12–48 MP iPhone captures.
        let maxPhotoPixels: Int64
        /// Matches DSH's `DEFAULT_MAX_IMAGE_BYTES` (50 MiB) for encoded still-photo JPEG output.
        let maxPhotoBytes: Int64

        static let `default` = Self(
            maxFileBytes: 160 * 1024 * 1024,
            maxBatchFiles: 32,
            maxBatchBytes: 200 * 1024 * 1024,
            maxTotalFiles: 128,
            maxTotalBytes: 256 * 1024 * 1024,
            maxPhotoDimension: 16_384,
            maxPhotoPixels: 64_000_000,
            maxPhotoBytes: 50 * 1024 * 1024
        )
    }

    nonisolated struct StagedResult: Sendable {
        let urls: [URL]
        fileprivate let id: UUID
        fileprivate let generation: UInt64
    }

    nonisolated fileprivate enum PhotoSource: Sendable {
        case cgImage(CGImage)
        case ciImage(CIImage)
    }

    nonisolated struct PreparedPhoto: Sendable {
        fileprivate let source: PhotoSource
        fileprivate let orientation: PhotoOrientation
        fileprivate let displayedWidth: CGFloat
        fileprivate let displayedHeight: CGFloat
    }

    nonisolated fileprivate enum PhotoOrientation: Sendable {
        case up, down, left, right, upMirrored, downMirrored, leftMirrored, rightMirrored

        init(_ orientation: UIImage.Orientation) {
            switch orientation {
            case .up: self = .up
            case .down: self = .down
            case .left: self = .left
            case .right: self = .right
            case .upMirrored: self = .upMirrored
            case .downMirrored: self = .downMirrored
            case .leftMirrored: self = .leftMirrored
            case .rightMirrored: self = .rightMirrored
            @unknown default: self = .up
            }
        }

        var swapsAxes: Bool {
            switch self {
            case .left, .right, .leftMirrored, .rightMirrored: return true
            case .up, .down, .upMirrored, .downMirrored: return false
            }
        }

        func cgTransform(rawWidth: CGFloat, rawHeight: CGFloat) -> CGAffineTransform {
            switch self {
            case .up:
                return .identity
            case .upMirrored:
                return CGAffineTransform(a: -1, b: 0, c: 0, d: 1, tx: rawWidth, ty: 0)
            case .down:
                return CGAffineTransform(a: -1, b: 0, c: 0, d: -1, tx: rawWidth, ty: rawHeight)
            case .downMirrored:
                return CGAffineTransform(a: 1, b: 0, c: 0, d: -1, tx: 0, ty: rawHeight)
            case .right:
                return CGAffineTransform(a: 0, b: -1, c: 1, d: 0, tx: 0, ty: rawWidth)
            case .left:
                return CGAffineTransform(a: 0, b: 1, c: -1, d: 0, tx: rawHeight, ty: 0)
            case .leftMirrored:
                return CGAffineTransform(a: 0, b: -1, c: -1, d: 0, tx: rawHeight, ty: rawWidth)
            case .rightMirrored:
                return CGAffineTransform(a: 0, b: 1, c: 1, d: 0, tx: 0, ty: 0)
            }
        }
    }

    // A batch coordinates sequentially on its copying thread. Only cancel() can
    // cross threads; neither cancellation path releases scopes or the staging gate.
    nonisolated private final class BatchReader: @unchecked Sendable {
        let coordinator = NSFileCoordinator(filePresenter: nil)
        func cancel() { coordinator.cancel() }
    }

    nonisolated private final class CancelFlag: Sendable {
        private let state = OSAllocatedUnfairLock(initialState: (cancelled: false, reader: Optional<BatchReader>.none))
        var isCancelled: Bool { state.withLock { $0.cancelled } }

        // Only the gate holder may register a reader. A queued task's cancellation
        // must never interrupt the holder's request or poison the next batch.
        func setReader(_ reader: BatchReader?) { state.withLock { $0.reader = reader } }

        func cancel() {
            let reader = state.withLock {
                $0.cancelled = true
                return $0.reader
            }
            reader?.cancel()
        }
    }

    nonisolated private enum StagingError: Error {
        case invalidFile
        case budgetExceeded
        case cancelled
        case ioFailed
        case cleanupFailed(StagingBatch)
    }

    nonisolated private struct StagingOutput: Sendable {
        let url: URL
        let bytes: Int64
    }

    nonisolated private struct StagingBatch: Sendable {
        let root: URL
        let outputs: [StagingOutput]
        var byteCount: Int64 { outputs.reduce(0) { $0 + $1.bytes } }

        func remainingAfterCleanup() -> Self? {
            guard !FilePanelStorage.pathIsAbsent(root) else { return nil }
            // Keep retrying a leftover root even when none of its outputs are charged.
            return Self(root: root, outputs: outputs.filter { !FilePanelStorage.pathIsAbsent($0.url) })
        }
    }

    private static let logger = Logger(subsystem: Bundle.main.bundleIdentifier ?? "DSHMobilePreview", category: "FilePanelStorage")
    private static let launch = LaunchRoot(in: .temporaryDirectory)
    private static let gates = GateRegistry()
    // Keep the canonical gate alive, not the view or storage. A failed launch
    // sweep blocks the whole root until it is gone; later retirements target
    // only the owner's never-reused UUID directory.
    private static var failedRetirements: [URL: StagingGate] = [:]

    private var directory: URL
    private let gate: StagingGate
    let limits: Limits
    private let securityScope: SecurityScopeAccess
    private let chunkSize: Int
    private let onStreamChunk: (@Sendable (URL, Int64) -> Void)?
    private let onBeforeCIRender: (@Sendable () -> Void)?
    private let onBeforePhotoEncode: (@Sendable () -> Void)?
    private let onBeforeOffMainReturn: (@Sendable () async -> Void)?
    private let onPhotoWritten: (@Sendable (URL) throws -> Void)?
    private let onStagingComplete: (@MainActor () -> Void)?

    private var generation: UInt64 = 0
    private var generationCancel = CancelFlag()
    private var stagedFiles: Int = 0
    private var stagedBytes: Int64 = 0
    // Each charged batch lives in exactly one of these dictionaries.
    private var activeBatches: [UUID: StagingBatch] = [:]
    private var pendingFailedRemovals: [UUID: StagingBatch] = [:]

    var currentStagedFiles: Int { stagedFiles }
    var currentStagedBytes: Int64 { stagedBytes }

    static func sweepOrphansOnLaunch() { _ = launch }

    @MainActor struct LaunchRoot {
        let url: URL
        fileprivate let gate: StagingGate

        init(in temporaryDirectory: URL) {
            url = temporaryDirectory.appending(path: "DSHPreviewUploads", directoryHint: .isDirectory)
            let entry = FilePanelStorage.gates.gate(for: url)
            gate = entry.gate
            // An existing gate may already own live uploads. Never retire their root.
            if entry.created { FilePanelStorage.removeRetiredDirectory(url, gate: gate) }
        }
    }

    init(
        root: URL? = nil,
        limits: Limits = .default,
        securityScope: SecurityScopeAccess = .system,
        chunkSize: Int = 64 * 1024,
        onStreamChunk: (@Sendable (URL, Int64) -> Void)? = nil,
        onBeforeCIRender: (@Sendable () -> Void)? = nil,
        onBeforePhotoEncode: (@Sendable () -> Void)? = nil,
        onBeforeOffMainReturn: (@Sendable () async -> Void)? = nil,
        onPhotoWritten: (@Sendable (URL) throws -> Void)? = nil,
        onStagingComplete: (@MainActor () -> Void)? = nil
    ) {
        Self.sweepOrphansOnLaunch()
        let effectiveRoot = root ?? Self.launch.url
        self.directory = effectiveRoot.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        self.gate = root.map { Self.gates.gate(for: $0).gate } ?? Self.launch.gate
        self.limits = limits
        self.securityScope = securityScope
        self.chunkSize = max(1, chunkSize)
        self.onStreamChunk = onStreamChunk
        self.onBeforeCIRender = onBeforeCIRender
        self.onBeforePhotoEncode = onBeforePhotoEncode
        self.onBeforeOffMainReturn = onBeforeOffMainReturn
        self.onPhotoWritten = onPhotoWritten
        self.onStagingComplete = onStagingComplete
        if gate.tryAcquireSync() {
            _ = retryFailedRetirements()
            gate.release()
        }
    }

    func acquireSecurityScopesIfEligible(_ sources: [URL]) -> [SecurityScopeLease]? {
        retryPendingFailedRemovals()
        guard !sources.isEmpty,
              limits.maxBatchFiles > 0, limits.maxTotalFiles > 0,
              limits.maxFileBytes >= 0, limits.maxBatchBytes >= 0, limits.maxTotalBytes >= 0,
              sources.count <= limits.maxBatchFiles,
              stagedFiles + sources.count <= limits.maxTotalFiles,
              stagedBytes <= limits.maxTotalBytes else {
            return nil
        }
        for source in sources {
            guard source.isFileURL, (try? Self.sanitizeLeafName(source)) != nil else { return nil }
        }
        return sources.map { SecurityScopeLease(url: $0, access: securityScope) }
    }

    func copyFiles(_ sources: [URL]) -> [URL]? {
        retryPendingFailedRemovals()
        guard let leases = acquireSecurityScopesIfEligible(sources) else { return nil }
        defer { leases.forEach { $0.release() } }
        guard gate.tryAcquireSync() else { return nil }
        defer { gate.release() }
        guard retryFailedRetirements() else { return nil }

        guard sources.count <= limits.maxBatchFiles,
              stagedFiles + sources.count <= limits.maxTotalFiles,
              stagedBytes <= limits.maxTotalBytes else {
            return nil
        }
        let remainingTotal = limits.maxTotalBytes - stagedBytes
        let copied: StagingBatch
        do {
            copied = try Self.copyBatchSync(
                sources: sources,
                leases: leases,
                in: directory,
                limits: limits,
                maxTotalRemaining: remainingTotal,
                chunkSize: chunkSize,
                isCancelled: { false },
                onChunk: onStreamChunk
            )
        } catch {
            recordStagingFailure(error)
            return nil
        }
        guard let committed = commitStaged(
            copied,
            startGeneration: generation,
            shouldCommit: nil
        ) else {
            return nil
        }
        return committed.urls
    }

    func stageFiles(_ sources: [URL], shouldCommit: (@MainActor () -> Bool)? = nil) async -> StagedResult? {
        retryPendingFailedRemovals()
        guard let leases = acquireSecurityScopesIfEligible(sources) else { return nil }
        return await stageFiles(sources, leases: leases, shouldCommit: shouldCommit)
    }

    func stageFiles(
        _ sources: [URL],
        leases: [SecurityScopeLease],
        shouldCommit: (@MainActor () -> Bool)? = nil
    ) async -> StagedResult? {
        retryPendingFailedRemovals()
        let startGeneration = generation
        let cancelFlag = generationCancel
        defer {
            leases.forEach { $0.release() }
            onStagingComplete?()
        }

        let acquired = await gate.acquireAsync(isCancelled: { cancelFlag.isCancelled })
        guard acquired else { return nil }
        defer { gate.release() }

        guard !Task.isCancelled,
              !cancelFlag.isCancelled,
              generation == startGeneration,
              (shouldCommit?() ?? true) else { return nil }

        // Pending cleanup may have become possible while waiting for the gate.
        guard retryFailedRetirements() else { return nil }
        retryPendingFailedRemovals()
        guard sources.count <= limits.maxBatchFiles,
              stagedFiles + sources.count <= limits.maxTotalFiles,
              stagedBytes <= limits.maxTotalBytes else {
            return nil
        }
        let remainingTotal = limits.maxTotalBytes - stagedBytes

        let stagingDirectory = directory
        defer { if generation != startGeneration { Self.removeRetiredDirectory(stagingDirectory, gate: gate) } }
        let copied: (batch: StagingBatch, cancelled: Bool)
        do {
            copied = try await Self.copyBatchOffMain(
                sources: sources,
                leases: leases,
                in: stagingDirectory,
                limits: limits,
                maxTotalRemaining: remainingTotal,
                chunkSize: chunkSize,
                cancelFlag: cancelFlag,
                onChunk: onStreamChunk,
                onBeforeReturn: onBeforeOffMainReturn
            )
        } catch {
            if generation == startGeneration { recordStagingFailure(error) }
            return nil
        }
        guard generation == startGeneration else { return nil }
        if copied.cancelled {
            rollback(copied.batch)
            return nil
        }
        return commitStaged(
            copied.batch,
            startGeneration: startGeneration,
            shouldCommit: shouldCommit
        )
    }

    /// Extracts strictly `Sendable` photo inputs on `@MainActor` without performing any
    /// CoreImage extent/geometry evaluation or GPU/CPU rasterization on the UI thread.
    func preparePhoto(_ image: UIImage) -> PreparedPhoto? {
        let source: PhotoSource
        if let backing = image.cgImage {
            source = .cgImage(backing)
        } else if let ci = image.ciImage {
            source = .ciImage(ci)
        } else {
            return nil
        }
        let displayedWidth = image.size.width * image.scale
        let displayedHeight = image.size.height * image.scale
        return PreparedPhoto(
            source: source,
            orientation: PhotoOrientation(image.imageOrientation),
            displayedWidth: displayedWidth,
            displayedHeight: displayedHeight
        )
    }

    func writePhoto(_ image: UIImage) -> URL? {
        retryPendingFailedRemovals()
        guard let prepared = preparePhoto(image) else { return nil }
        guard gate.tryAcquireSync() else { return nil }
        defer { gate.release() }
        guard retryFailedRetirements() else { return nil }

        guard limits.maxPhotoDimension > 0, limits.maxPhotoPixels > 0, limits.maxPhotoBytes > 0,
              limits.maxTotalFiles > 0, limits.maxTotalBytes > 0,
              stagedFiles + 1 <= limits.maxTotalFiles,
              stagedBytes < limits.maxTotalBytes else {
            return nil
        }
        let maxBytes = min(limits.maxPhotoBytes, limits.maxTotalBytes - stagedBytes)
        let written: StagingBatch
        do {
            written = try Self.encodeAndWritePhotoSync(
                prepared,
                in: directory,
                limits: limits,
                maxBytes: maxBytes,
                isCancelled: { false },
                onBeforeCIRender: onBeforeCIRender,
                onBeforeEncode: onBeforePhotoEncode,
                onPhotoWritten: onPhotoWritten
            )
        } catch {
            recordStagingFailure(error)
            return nil
        }
        guard let committed = commitStaged(
            written,
            startGeneration: generation,
            shouldCommit: nil
        ) else {
            return nil
        }
        return committed.urls.first
    }

    func stagePhoto(_ image: UIImage, shouldCommit: (@MainActor () -> Bool)? = nil) async -> StagedResult? {
        retryPendingFailedRemovals()
        guard let prepared = preparePhoto(image) else { return nil }
        return await stagePreparedPhoto(prepared, shouldCommit: shouldCommit)
    }

    func stagePreparedPhoto(_ prepared: PreparedPhoto, shouldCommit: (@MainActor () -> Bool)? = nil) async -> StagedResult? {
        retryPendingFailedRemovals()
        let startGeneration = generation
        let cancelFlag = generationCancel
        defer { onStagingComplete?() }

        let acquired = await gate.acquireAsync(isCancelled: { cancelFlag.isCancelled })
        guard acquired else { return nil }
        defer { gate.release() }

        guard !Task.isCancelled,
              !cancelFlag.isCancelled,
              generation == startGeneration,
              (shouldCommit?() ?? true) else { return nil }

        guard retryFailedRetirements() else { return nil }
        retryPendingFailedRemovals()
        guard limits.maxPhotoDimension > 0, limits.maxPhotoPixels > 0, limits.maxPhotoBytes > 0,
              limits.maxTotalFiles > 0, limits.maxTotalBytes > 0,
              stagedFiles + 1 <= limits.maxTotalFiles,
              stagedBytes < limits.maxTotalBytes else {
            return nil
        }
        let maxBytes = min(limits.maxPhotoBytes, limits.maxTotalBytes - stagedBytes)
        guard maxBytes > 0 else { return nil }

        let stagingDirectory = directory
        defer { if generation != startGeneration { Self.removeRetiredDirectory(stagingDirectory, gate: gate) } }
        let written: (batch: StagingBatch, cancelled: Bool)
        do {
            written = try await Self.encodeAndWritePhotoOffMain(
                prepared,
                in: stagingDirectory,
                limits: limits,
                maxBytes: maxBytes,
                cancelFlag: cancelFlag,
                onBeforeCIRender: onBeforeCIRender,
                onBeforeEncode: onBeforePhotoEncode,
                onPhotoWritten: onPhotoWritten,
                onBeforeReturn: onBeforeOffMainReturn
            )
        } catch {
            if generation == startGeneration { recordStagingFailure(error) }
            return nil
        }
        guard generation == startGeneration else { return nil }
        if written.cancelled {
            rollback(written.batch)
            return nil
        }
        return commitStaged(
            written.batch,
            startGeneration: startGeneration,
            shouldCommit: shouldCommit
        )
    }

    /// Once-only discard for an undelivered staged result. Budget debit is refunded only after
    /// removal on disk is confirmed so failed deletions cannot undercount live disk usage.
    func discard(_ staged: StagedResult) {
        guard staged.generation == generation,
              let batch = activeBatches.removeValue(forKey: staged.id) ?? pendingFailedRemovals[staged.id] else { return }
        retryRemoval(batch, id: staged.id)
        removeDirectoryIfEmpty()
    }

    func removeOwnedFiles() {
        // Invalidate pending work before deleting only this owner's directory. A draining
        // worker still attempts its own batch cleanup before releasing the shared staging gate.
        generationCancel.cancel()
        generation &+= 1
        generationCancel = CancelFlag()
        activeBatches.removeAll()
        pendingFailedRemovals.removeAll()
        stagedFiles = 0
        stagedBytes = 0
        let retired = directory
        directory = retired.deletingLastPathComponent().appending(path: UUID().uuidString, directoryHint: .isDirectory)
        Self.removeRetiredDirectory(retired, gate: gate)
    }

    private static func removeRetiredDirectory(_ retired: URL, gate: StagingGate) {
        try? FileManager.default.removeItem(at: retired)
        if Self.pathIsAbsent(retired) {
            Self.failedRetirements[retired] = nil
        } else {
            Self.failedRetirements[retired] = gate
            Self.logger.error("Could not remove owned upload staging files.")
        }
    }

    // Retired files no longer appear in the current generation's counters. Only
    // admit new writes once every retired directory under this gate is gone.
    private func retryFailedRetirements() -> Bool {
        for (retired, ownerGate) in Self.failedRetirements where ownerGate === gate {
            Self.removeRetiredDirectory(retired, gate: gate)
        }
        return !Self.failedRetirements.values.contains { $0 === gate }
    }

    private func commitStaged(
        _ batch: StagingBatch,
        startGeneration: UInt64,
        shouldCommit: (@MainActor () -> Bool)?
    ) -> StagedResult? {
        let bytes = batch.byteCount
        guard !Task.isCancelled,
              generation == startGeneration,
              (shouldCommit?() ?? true),
              stagedFiles + batch.outputs.count <= limits.maxTotalFiles,
              bytes >= 0, bytes <= limits.maxTotalBytes - stagedBytes,
              batch.outputs.allSatisfy({ !Self.pathIsAbsent($0.url) }) else {
            rollback(batch)
            return nil
        }
        let id = UUID()
        activeBatches[id] = batch
        stagedFiles += batch.outputs.count
        stagedBytes += bytes
        return StagedResult(
            urls: batch.outputs.map(\.url),
            id: id,
            generation: startGeneration
        )
    }

    private func rollback(_ batch: StagingBatch) {
        if !Self.pathIsAbsent(batch.root) { try? FileManager.default.removeItem(at: batch.root) }
        recordRetainedStaging(batch)
    }

    private func recordStagingFailure(_ error: any Error) {
        guard let error = error as? StagingError, case let .cleanupFailed(batch) = error else {
            removeDirectoryIfEmpty()
            return
        }
        recordRetainedStaging(batch)
    }

    private func recordRetainedStaging(_ batch: StagingBatch) {
        // Outputs may have disappeared after worker cleanup or during a partial rollback.
        if let remaining = batch.remainingAfterCleanup() {
            pendingFailedRemovals[UUID()] = remaining
            stagedFiles += remaining.outputs.count
            stagedBytes += remaining.byteCount
        }
        removeDirectoryIfEmpty()
    }

    private func retryRemoval(_ batch: StagingBatch, id: UUID) {
        if !Self.pathIsAbsent(batch.root) { try? FileManager.default.removeItem(at: batch.root) }
        let remaining = batch.remainingAfterCleanup()
        pendingFailedRemovals[id] = remaining
        stagedFiles -= batch.outputs.count - (remaining?.outputs.count ?? 0)
        stagedBytes -= batch.byteCount - (remaining?.byteCount ?? 0)
    }

    private func retryPendingFailedRemovals() {
        guard !pendingFailedRemovals.isEmpty else { return }
        for (id, batch) in pendingFailedRemovals {
            retryRemoval(batch, id: id)
        }
        removeDirectoryIfEmpty()
    }

    private func removeDirectoryIfEmpty() {
        guard stagedFiles == 0 else { return }
        directory.withUnsafeFileSystemRepresentation { path in
            guard let path else { return }
            _ = Darwin.rmdir(path)
        }
    }

    nonisolated private static func pathIsAbsent(_ url: URL) -> Bool {
        url.withUnsafeFileSystemRepresentation { path -> Bool in
            guard let path else { return false }
            var st = stat()
            return Darwin.lstat(path, &st) != 0 && errno == ENOENT
        }
    }

    nonisolated private static func cleanupStagingFailure(
        at root: URL,
        outputs: [StagingOutput]
    ) -> StagingError? {
        try? FileManager.default.removeItem(at: root)
        guard !pathIsAbsent(root) else { return nil }

        // Probe only files this attempt created. If their size is inaccessible, use the
        // bounded write count (including short writes), not a scan or the source's size.
        let retained = outputs.compactMap { output -> StagingOutput? in
            let retainedBytes = output.url.withUnsafeFileSystemRepresentation { path -> Int64? in
                guard let path else { return output.bytes }
                var st = stat()
                if Darwin.lstat(path, &st) == 0 {
                    return min(output.bytes, max(0, Int64(st.st_size)))
                }
                return errno == ENOENT ? nil : output.bytes
            }
            return retainedBytes.map { StagingOutput(url: output.url, bytes: $0) }
        }
        return .cleanupFailed(StagingBatch(root: root, outputs: retained))
    }

    @concurrent
    nonisolated private static func copyBatchOffMain(
        sources: [URL],
        leases: [SecurityScopeLease],
        in directory: URL,
        limits: Limits,
        maxTotalRemaining: Int64,
        chunkSize: Int,
        cancelFlag: CancelFlag,
        onChunk: (@Sendable (URL, Int64) -> Void)?,
        onBeforeReturn: (@Sendable () async -> Void)?
    ) async throws -> (batch: StagingBatch, cancelled: Bool) {
        let reader = BatchReader()
        let attempt = await withTaskCancellationHandler {
            cancelFlag.setReader(reader)
            defer { cancelFlag.setReader(nil) }
            return Result {
                try copyBatchSync(
                    sources: sources,
                    leases: leases,
                    in: directory,
                    limits: limits,
                    maxTotalRemaining: maxTotalRemaining,
                    chunkSize: chunkSize,
                    coordinator: reader.coordinator,
                    isCancelled: { Task.isCancelled || cancelFlag.isCancelled },
                    onChunk: onChunk
                )
            }
        } onCancel: {
            reader.cancel()
        }
        if let onBeforeReturn { await onBeforeReturn() }
        let result = try attempt.get()
        let cancelled = Task.isCancelled || cancelFlag.isCancelled
        if cancelled { try? FileManager.default.removeItem(at: result.root) }
        return (result, cancelled)
    }

    @concurrent
    nonisolated private static func encodeAndWritePhotoOffMain(
        _ prepared: PreparedPhoto,
        in directory: URL,
        limits: Limits,
        maxBytes: Int64,
        cancelFlag: CancelFlag,
        onBeforeCIRender: (@Sendable () -> Void)?,
        onBeforeEncode: (@Sendable () -> Void)?,
        onPhotoWritten: (@Sendable (URL) throws -> Void)?,
        onBeforeReturn: (@Sendable () async -> Void)?
    ) async throws -> (batch: StagingBatch, cancelled: Bool) {
        let attempt = Result {
            try encodeAndWritePhotoSync(
                prepared,
                in: directory,
                limits: limits,
                maxBytes: maxBytes,
                isCancelled: { Task.isCancelled || cancelFlag.isCancelled },
                onBeforeCIRender: onBeforeCIRender,
                onBeforeEncode: onBeforeEncode,
                onPhotoWritten: onPhotoWritten
            )
        }
        if let onBeforeReturn { await onBeforeReturn() }
        let result = try attempt.get()
        let cancelled = Task.isCancelled || cancelFlag.isCancelled
        if cancelled { try? FileManager.default.removeItem(at: result.root) }
        return (result, cancelled)
    }

    nonisolated private static func sanitizeLeafName(_ source: URL) throws -> String {
        let name = source.lastPathComponent
        guard !name.isEmpty, name != ".", name != "..", !name.contains("/"), !name.contains("\0") else {
            throw StagingError.invalidFile
        }
        return name
    }

    nonisolated private static func withCoordinatedRegularFile<Value>(
        at source: URL,
        coordinator: NSFileCoordinator,
        isCancelled: () -> Bool,
        _ read: (Int32, stat) throws -> Value
    ) throws -> Value {
        if isCancelled() { throw StagingError.cancelled }
        // Foundation can open the URL before invoking the accessor, so reject known
        // special files and symlinks without opening or following them. A missing item
        // may still be supplied by the provider. This check cannot prevent an
        // uncoordinated replacement before Foundation's open.
        let mayBeRegularFile = source.withUnsafeFileSystemRepresentation { path -> Bool in
            guard let path else { return false }
            var st = stat()
            if Darwin.lstat(path, &st) != 0 { return errno == ENOENT }
            return (st.st_mode & S_IFMT) == S_IFREG
        }
        guard mayBeRegularFile else { throw StagingError.invalidFile }
        if isCancelled() { throw StagingError.cancelled }

        var coordinationError: NSError?
        var accessResult: Result<Value, any Error>?
        // Request an in-place read, not an upload snapshot or symlink resolution.
        coordinator.coordinate(readingItemAt: source, options: [], error: &coordinationError) { coordinatedURL in
            accessResult = Result {
                // The task may have been cancelled while Foundation was waiting for the provider.
                if isCancelled() { throw StagingError.cancelled }
                guard coordinatedURL.isFileURL else { throw StagingError.invalidFile }
                let fd = coordinatedURL.withUnsafeFileSystemRepresentation { path -> Int32 in
                    guard let path else { return -1 }
                    // Do not follow symlinks or block on a FIFO before fstat verifies the type.
                    return Darwin.open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
                }
                guard fd >= 0 else { throw StagingError.invalidFile }
                defer { _ = Darwin.close(fd) }
                var st = stat()
                guard Darwin.fstat(fd, &st) == 0, (st.st_mode & S_IFMT) == S_IFREG else {
                    throw StagingError.invalidFile
                }
                return try read(fd, st)
            }
        }
        if isCancelled() { throw StagingError.cancelled }
        guard coordinationError == nil, let accessResult else { throw StagingError.ioFailed }
        return try accessResult.get()
    }

    nonisolated private static func copyBatchSync(
        sources: [URL],
        leases: [SecurityScopeLease],
        in directory: URL,
        limits: Limits,
        maxTotalRemaining: Int64,
        chunkSize: Int,
        coordinator: NSFileCoordinator = NSFileCoordinator(filePresenter: nil),
        isCancelled: () -> Bool,
        onChunk: (@Sendable (URL, Int64) -> Void)?
    ) throws -> StagingBatch {
        defer { leases.forEach { $0.release() } }
        guard !sources.isEmpty, sources.count == leases.count else { throw StagingError.invalidFile }
        guard sources.count <= limits.maxBatchFiles,
              limits.maxFileBytes >= 0, limits.maxBatchBytes >= 0, maxTotalRemaining >= 0 else {
            throw StagingError.budgetExceeded
        }

        let batch = directory.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        var outputs: [StagingOutput] = []
        outputs.reserveCapacity(sources.count)

        // Probe every source under coordination before creating any staging directory
        // or copying bytes, so incomplete/oversized batches perform zero temp writes.
        var declaredBatchBytes: Int64 = 0
        for source in sources {
            if isCancelled() { throw StagingError.cancelled }
            guard source.isFileURL else { throw StagingError.invalidFile }
            _ = try sanitizeLeafName(source)
            let fileSize = try withCoordinatedRegularFile(at: source, coordinator: coordinator, isCancelled: isCancelled) { _, st in
                guard st.st_size >= 0 else { throw StagingError.invalidFile }
                return Int64(st.st_size)
            }
            guard fileSize <= limits.maxFileBytes,
                  fileSize <= limits.maxBatchBytes - declaredBatchBytes,
                  fileSize <= maxTotalRemaining - declaredBatchBytes else { throw StagingError.budgetExceeded }
            declaredBatchBytes += fileSize
        }

        var batchBytes: Int64 = 0

        do {
            for (index, source) in sources.enumerated() {
                defer { leases[index].release() }
                if isCancelled() { throw StagingError.cancelled }
                guard source.isFileURL else { throw StagingError.invalidFile }
                let leafName = try sanitizeLeafName(source)

                let remainingBatch = limits.maxBatchBytes - batchBytes
                let remainingTotal = maxTotalRemaining - batchBytes
                let allowedBytes = min(limits.maxFileBytes, min(remainingBatch, remainingTotal))
                guard allowedBytes >= 0 else { throw StagingError.budgetExceeded }

                let leaf = batch.appending(path: UUID().uuidString, directoryHint: .isDirectory)
                let target = leaf.appending(path: leafName, directoryHint: .notDirectory)
                var createdBytes: Int64?
                defer {
                    if let createdBytes { outputs.append(StagingOutput(url: target, bytes: createdBytes)) }
                }

                let written = try withCoordinatedRegularFile(at: source, coordinator: coordinator, isCancelled: isCancelled) { srcFD, st in
                    // The provider may have changed the source since the coordinated probe.
                    let expectedSize = Int64(st.st_size)
                    guard expectedSize >= 0, expectedSize <= allowedBytes else {
                        throw StagingError.budgetExceeded
                    }
                    let flags = Darwin.fcntl(srcFD, F_GETFL)
                    if flags >= 0 { _ = Darwin.fcntl(srcFD, F_SETFL, flags & ~O_NONBLOCK) }
                    if isCancelled() { throw StagingError.cancelled }

                    try FileManager.default.createDirectory(at: leaf, withIntermediateDirectories: true)
                    return try streamOpenRegularFile(
                        fromFD: srcFD,
                        sourceURL: source,
                        expectedSize: expectedSize,
                        expectedDev: st.st_dev,
                        expectedIno: st.st_ino,
                        to: target,
                        maxBytes: allowedBytes,
                        chunkSize: chunkSize,
                        createdBytes: &createdBytes,
                        isCancelled: isCancelled,
                        onChunk: onChunk
                    )
                }
                batchBytes += written
            }
            if isCancelled() { throw StagingError.cancelled }
            return StagingBatch(root: batch, outputs: outputs)
        } catch {
            // Always clean up this call's unique batch path even if intermediate mkdir failed partway.
            if let failure = cleanupStagingFailure(at: batch, outputs: outputs) { throw failure }
            throw error
        }
    }

    nonisolated private static func streamOpenRegularFile(
        fromFD srcFD: Int32,
        sourceURL: URL,
        expectedSize: Int64,
        expectedDev: dev_t,
        expectedIno: ino_t,
        to destination: URL,
        maxBytes: Int64,
        chunkSize: Int,
        createdBytes: inout Int64?,
        isCancelled: () -> Bool,
        onChunk: (@Sendable (URL, Int64) -> Void)?
    ) throws -> Int64 {
        if isCancelled() { throw StagingError.cancelled }
        let dstFD = destination.withUnsafeFileSystemRepresentation { path -> Int32 in
            guard let path else { return -1 }
            return Darwin.open(path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, S_IRUSR | S_IWUSR)
        }
        guard dstFD >= 0 else { throw StagingError.ioFailed }
        defer { _ = Darwin.close(dstFD) }

        var buffer = [UInt8](repeating: 0, count: max(1, chunkSize))
        var totalWritten: Int64 = 0
        defer { createdBytes = totalWritten }

        while true {
            if isCancelled() { throw StagingError.cancelled }
            let bytesRead: Int = buffer.withUnsafeMutableBytes { raw in
                guard let base = raw.baseAddress else { return -1 }
                while true {
                    let n = Darwin.read(srcFD, base, raw.count)
                    if n < 0 && errno == EINTR { continue }
                    return n
                }
            }
            if bytesRead < 0 { throw StagingError.ioFailed }
            if bytesRead == 0 { break }

            let chunkCount = Int64(bytesRead)
            if chunkCount > maxBytes - totalWritten { throw StagingError.budgetExceeded }

            var offset = 0
            while offset < bytesRead {
                if isCancelled() { throw StagingError.cancelled }
                let written: Int = buffer.withUnsafeBytes { raw in
                    guard let base = raw.baseAddress else { return -1 }
                    while true {
                        let n = Darwin.write(dstFD, base.advanced(by: offset), bytesRead - offset)
                        if n < 0 && errno == EINTR { continue }
                        return n
                    }
                }
                if written <= 0 { throw StagingError.ioFailed }
                offset += written
                totalWritten += Int64(written)
            }
            onChunk?(sourceURL, totalWritten)
        }

        // Coordination excludes cooperating writers; reject size changes and early EOF even if a writer bypasses it.
        var stAfter = stat()
        guard Darwin.fstat(srcFD, &stAfter) == 0,
              (stAfter.st_mode & S_IFMT) == S_IFREG,
              stAfter.st_dev == expectedDev,
              stAfter.st_ino == expectedIno,
              Int64(stAfter.st_size) == expectedSize,
              totalWritten == expectedSize else {
            throw StagingError.ioFailed
        }

        return totalWritten
    }

    nonisolated private static func dimensionsWithinBudget(width: CGFloat, height: CGFloat, limits: Limits) -> Bool {
        guard width.isFinite, height.isFinite, width > 0, height > 0 else { return false }
        let maxSide = CGFloat(limits.maxPhotoDimension)
        guard width <= maxSide, height <= maxSide else { return false }
        let pixelWidth = Int64(ceil(width))
        let pixelHeight = Int64(ceil(height))
        guard pixelWidth > 0, pixelHeight > 0 else { return false }
        let (pixels, overflow) = pixelWidth.multipliedReportingOverflow(by: pixelHeight)
        return !overflow && pixels <= limits.maxPhotoPixels
    }

    nonisolated private static func integerDimensionsWithinBudget(width: Int, height: Int, limits: Limits) -> Bool {
        guard width > 0, height > 0,
              width <= limits.maxPhotoDimension, height <= limits.maxPhotoDimension else {
            return false
        }
        let (pixels, overflow) = Int64(width).multipliedReportingOverflow(by: Int64(height))
        return !overflow && pixels <= limits.maxPhotoPixels
    }

    nonisolated private static func resolvePhotoCGImage(
        _ prepared: PreparedPhoto,
        limits: Limits,
        isCancelled: () -> Bool,
        onBeforeCIRender: (@Sendable () -> Void)?
    ) throws -> (cgImage: CGImage, outputWidth: Int, outputHeight: Int) {
        guard limits.maxPhotoDimension > 0, limits.maxPhotoPixels > 0,
              dimensionsWithinBudget(width: prepared.displayedWidth, height: prepared.displayedHeight, limits: limits) else {
            throw StagingError.budgetExceeded
        }
        if isCancelled() { throw StagingError.cancelled }

        let cgImage: CGImage
        switch prepared.source {
        case let .cgImage(backing):
            guard integerDimensionsWithinBudget(width: backing.width, height: backing.height, limits: limits) else {
                throw StagingError.budgetExceeded
            }
            cgImage = backing
        case let .ciImage(ci):
            let rawExtent = ci.extent
            guard !rawExtent.isNull, !rawExtent.isInfinite, !rawExtent.isEmpty,
                  rawExtent.origin.x.isFinite, rawExtent.origin.y.isFinite,
                  rawExtent.width.isFinite, rawExtent.height.isFinite else {
                throw StagingError.invalidFile
            }
            let integralExtent = rawExtent.integral
            guard !integralExtent.isNull, !integralExtent.isInfinite, !integralExtent.isEmpty,
                  dimensionsWithinBudget(width: integralExtent.width, height: integralExtent.height, limits: limits) else {
                throw StagingError.budgetExceeded
            }
            if isCancelled() { throw StagingError.cancelled }
            onBeforeCIRender?()
            if isCancelled() { throw StagingError.cancelled }
            let ciContext = CIContext(options: [.cacheIntermediates: false])
            guard let rendered = ciContext.createCGImage(ci, from: integralExtent) else {
                throw StagingError.ioFailed
            }
            guard integerDimensionsWithinBudget(width: rendered.width, height: rendered.height, limits: limits) else {
                throw StagingError.budgetExceeded
            }
            cgImage = rendered
        }

        let outWidth = prepared.orientation.swapsAxes ? cgImage.height : cgImage.width
        let outHeight = prepared.orientation.swapsAxes ? cgImage.width : cgImage.height
        guard integerDimensionsWithinBudget(width: outWidth, height: outHeight, limits: limits) else {
            throw StagingError.budgetExceeded
        }
        return (cgImage, outWidth, outHeight)
    }

    nonisolated private static func encodeAndWritePhotoSync(
        _ prepared: PreparedPhoto,
        in directory: URL,
        limits: Limits,
        maxBytes: Int64,
        isCancelled: () -> Bool,
        onBeforeCIRender: (@Sendable () -> Void)?,
        onBeforeEncode: (@Sendable () -> Void)?,
        onPhotoWritten: (@Sendable (URL) throws -> Void)?
    ) throws -> StagingBatch {
        guard maxBytes > 0 else { throw StagingError.budgetExceeded }
        if isCancelled() { throw StagingError.cancelled }

        let resolved = try resolvePhotoCGImage(
            prepared,
            limits: limits,
            isCancelled: isCancelled,
            onBeforeCIRender: onBeforeCIRender
        )
        if isCancelled() { throw StagingError.cancelled }

        let colorSpace = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
        let bitmapInfo = CGBitmapInfo.byteOrder32Big.rawValue | CGImageAlphaInfo.noneSkipLast.rawValue
        guard let context = CGContext(
            data: nil,
            width: resolved.outputWidth,
            height: resolved.outputHeight,
            bitsPerComponent: 8,
            bytesPerRow: 0,
            space: colorSpace,
            bitmapInfo: bitmapInfo
        ) else {
            throw StagingError.ioFailed
        }

        if isCancelled() { throw StagingError.cancelled }
        let rawWidth = CGFloat(resolved.cgImage.width)
        let rawHeight = CGFloat(resolved.cgImage.height)
        context.concatenate(prepared.orientation.cgTransform(rawWidth: rawWidth, rawHeight: rawHeight))
        context.draw(resolved.cgImage, in: CGRect(x: 0, y: 0, width: rawWidth, height: rawHeight))
        guard let normalized = context.makeImage() else { throw StagingError.ioFailed }

        if isCancelled() { throw StagingError.cancelled }
        onBeforeEncode?()
        if isCancelled() { throw StagingError.cancelled }

        let encoded = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(
            encoded,
            UTType.jpeg.identifier as CFString,
            1,
            nil
        ) else {
            throw StagingError.ioFailed
        }
        // Render displayed pixels into a new bitmap: bake in orientation and copy no camera metadata.
        let options: [CFString: Any] = [
            kCGImageDestinationLossyCompressionQuality: 0.9,
        ]
        CGImageDestinationAddImage(destination, normalized, options as CFDictionary)
        guard CGImageDestinationFinalize(destination) else { throw StagingError.ioFailed }

        let byteCount = Int64(encoded.length)
        guard byteCount > 0, byteCount <= maxBytes else { throw StagingError.budgetExceeded }
        if isCancelled() { throw StagingError.cancelled }

        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let target = directory.appending(path: "photo-\(UUID().uuidString).jpg", directoryHint: .notDirectory)
        let dstFD = target.withUnsafeFileSystemRepresentation { path -> Int32 in
            guard let path else { return -1 }
            return Darwin.open(path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, S_IRUSR | S_IWUSR)
        }
        guard dstFD >= 0 else { throw StagingError.ioFailed }

        let data = encoded as Data
        var offset = 0
        do {
            defer { _ = Darwin.close(dstFD) }
            try data.withUnsafeBytes { raw in
                guard let base = raw.baseAddress else { throw StagingError.ioFailed }
                while offset < raw.count {
                    if isCancelled() { throw StagingError.cancelled }
                    let n = Darwin.write(dstFD, base.advanced(by: offset), raw.count - offset)
                    if n < 0 && errno == EINTR { continue }
                    if n <= 0 { throw StagingError.ioFailed }
                    offset += n
                }
            }
            try onPhotoWritten?(target)
            if isCancelled() { throw StagingError.cancelled }
        } catch {
            let output = StagingOutput(url: target, bytes: Int64(offset))
            if let failure = cleanupStagingFailure(at: target, outputs: [output]) { throw failure }
            throw error
        }
        return StagingBatch(root: target, outputs: [StagingOutput(url: target, bytes: byteCount)])
    }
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
        var finishingPicker = false
        var pickerDismissed = false
        var stagingFinished = false
        var staged: FilePanelStorage.StagedResult?
        var stagingTask: Task<Void, Never>?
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
        flow?.stagingTask?.cancel()
        if modal?.isBeingDismissed != true { dismissModal(animated: false) }
        finish(id, files: nil)
    }

    /// Internal entry point for hosted unit tests to exercise picker delegate staging and
    /// cancellation directly without depending on UIAlertController assistive activation.
    func presentPickerDirectly(
        _ picker: UIViewController,
        allowsMultipleSelection: Bool,
        completion: @escaping ([URL]?) -> Void
    ) {
        guard flow == nil, let owner = availableOwner else { completion(nil); return }
        flow = Flow(multiple: allowsMultipleSelection, complete: completion)
        present(picker, from: owner)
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
        present(makeDocumentPicker(allowsMultipleSelection: flow.multiple), from: owner)
    }

    func makeDocumentPicker(
        allowsMultipleSelection: Bool,
        build: @MainActor ([UTType], Bool) -> UIDocumentPickerViewController = UIDocumentPickerViewController.init(forOpeningContentTypes:asCopy:)
    ) -> UIDocumentPickerViewController {
        // Open in place so UIKit does not copy selections into the app before storage enforces its quotas.
        let picker = build([.data], false)
        picker.allowsMultipleSelection = allowsMultipleSelection
        picker.delegate = self
        return picker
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
        current.stagingTask?.cancel()
        if files == nil, let unused = current.staged {
            storage.discard(unused)
        }
        current.complete(files)
    }

    private func completeStaging(_ id: UUID, staged: FilePanelStorage.StagedResult?) {
        guard flow?.id == id else {
            if let staged { storage.discard(staged) }
            return
        }
        flow?.staged = staged
        flow?.stagingFinished = true
        flow?.stagingTask = nil
        if flow?.pickerDismissed == true {
            finish(id, files: staged?.urls)
        }
    }

    private func completePickerDismissal(_ id: UUID) {
        guard let current = flow, current.id == id else { return }
        flow?.pickerDismissed = true
        modal = nil
        if current.stagingFinished {
            finish(id, files: current.staged?.urls)
        }
    }

    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        finishDocumentPicker(controller, selected: urls)
    }

    func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        finishDocumentPicker(controller, selected: nil)
    }

    private func finishDocumentPicker(_ picker: UIDocumentPickerViewController, selected: [URL]?) {
        guard modal === picker, let current = flow, !current.finishingPicker else { return }
        flow?.finishingPicker = true
        let id = current.id
        // Acquire security-scoped access while the delegate callback is live, copy off the UI
        // actor with hard bounds, and wait for UIKit to remove the sheet before replying to WebKit.
        let eligible = selected.flatMap { !$0.isEmpty && (current.multiple || $0.count == 1) ? $0 : nil }
        if let urls = eligible, let leases = storage.acquireSecurityScopesIfEligible(urls) {
            flow?.stagingTask = Task { @MainActor [weak self] in
                guard let self else {
                    leases.forEach { $0.release() }
                    return
                }
                let staged = await self.storage.stageFiles(
                    urls,
                    leases: leases,
                    shouldCommit: { [weak self] in self?.flow?.id == id }
                )
                self.completeStaging(id, staged: staged)
            }
        } else {
            flow?.stagingFinished = true
        }

        let onDismissed: () -> Void = { [weak self] in self?.completePickerDismissal(id) }
        if picker.isBeingDismissed, let transition = picker.transitionCoordinator,
           transition.animate(alongsideTransition: nil, completion: { [weak self] context in
               let cancelled = context.isCancelled
               Task { @MainActor [weak self] in
                   // Let UIKit clear presentedViewController after the transition callback.
                   guard let self, self.flow?.id == id else { return }
                   if cancelled { self.dismissModal(animated: true, completion: onDismissed) }
                   else { onDismissed() }
               }
           }) { return }
        dismissModal(animated: true, completion: onDismissed)
    }

    func imagePickerController(_ picker: UIImagePickerController,
                               didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
        guard modal === picker, let current = flow, !current.finishingPicker else { return }
        flow?.finishingPicker = true
        let id = current.id
        // Keep UIImage on @MainActor; only checked Sendable CGImage/CIImage + orientation cross off-main.
        if let image = info[.originalImage] as? UIImage,
           let prepared = storage.preparePhoto(image) {
            flow?.stagingTask = Task { @MainActor [weak self] in
                guard let self else { return }
                let staged = await self.storage.stagePreparedPhoto(
                    prepared,
                    shouldCommit: { [weak self] in self?.flow?.id == id }
                )
                self.completeStaging(id, staged: staged)
            }
        } else {
            flow?.stagingFinished = true
        }
        dismissModal(animated: true) { [weak self] in self?.completePickerDismissal(id) }
    }

    func imagePickerControllerDidCancel(_ picker: UIImagePickerController) {
        guard modal === picker, let current = flow, !current.finishingPicker else { return }
        flow?.finishingPicker = true
        let id = current.id
        flow?.stagingFinished = true
        dismissModal(animated: true) { [weak self] in self?.completePickerDismissal(id) }
    }

    func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
        guard modal === presentationController.presentedViewController, let flow else { return }
        if flow.finishingPicker { return }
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
