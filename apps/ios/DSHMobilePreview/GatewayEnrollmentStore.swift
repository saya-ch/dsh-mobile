import Foundation
import WebKit

struct GatewayEnrollment: Equatable {
    let origin: GatewayOrigin
    let storeID: UUID
}

@MainActor
final class GatewayEnrollmentStore {
    enum State: Equatable {
        case setup
        case enrolled(GatewayEnrollment)
        case retiring(UUID)
    }

    private enum StateError: Error { case invalidState, invalidTransition }

    private struct Record: Codable {
        enum Phase: String, Codable { case setup, enrolled, retiring }
        let phase: Phase
        var storeID: UUID? = nil
        var origin: String? = nil
    }

    private static let zero = UUID(uuid: (0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0))
    private let fileURL: URL
    private let writeState: @MainActor (Data, URL) throws -> Void
    private let removeStore: @MainActor (UUID) async throws -> Void
    private var removing = false

    init(fileURL: URL = URL.applicationSupportDirectory.appending(path: "GatewayPreview/enrollment.json"),
         writeState: @escaping @MainActor (Data, URL) throws -> Void = GatewayEnrollmentStore.atomicWrite,
         removeStore: @escaping @MainActor (UUID) async throws -> Void = GatewayEnrollmentStore.removeWebsiteDataStore) {
        self.fileURL = fileURL
        self.writeState = writeState
        self.removeStore = removeStore
    }

    func state() throws -> State {
        let bytes: Data
        do {
            bytes = try Data(contentsOf: fileURL)
        } catch let error as NSError where error.domain == NSCocoaErrorDomain && error.code == NSFileReadNoSuchFileError {
            return .setup
        }
        let record = try JSONDecoder().decode(Record.self, from: bytes)
        switch record.phase {
        case .setup:
            guard record.storeID == nil, record.origin == nil else { throw StateError.invalidState }
            return .setup
        case .enrolled:
            guard let id = record.storeID, id != Self.zero, let address = record.origin,
                  let origin = GatewayOrigin(rootInput: address) else { throw StateError.invalidState }
            return .enrolled(GatewayEnrollment(origin: origin, storeID: id))
        case .retiring:
            guard let id = record.storeID, id != Self.zero, record.origin == nil else { throw StateError.invalidState }
            return .retiring(id)
        }
    }

    @discardableResult
    func enroll(_ origin: GatewayOrigin) throws -> GatewayEnrollment {
        guard try state() == .setup else { throw StateError.invalidTransition }
        let enrollment = GatewayEnrollment(origin: origin, storeID: UUID())
        try save(Record(phase: .enrolled, storeID: enrollment.storeID, origin: origin.rootURL.absoluteString))
        return enrollment
    }

    func beginForget() throws {
        guard case let .enrolled(enrollment) = try state() else { throw StateError.invalidTransition }
        // The tombstone is authoritative before any view teardown or asynchronous removal starts.
        try save(Record(phase: .retiring, storeID: enrollment.storeID))
    }

    func finishForget() async throws {
        guard !removing, case let .retiring(id) = try state() else { throw StateError.invalidTransition }
        removing = true
        defer { removing = false }
        try await removeStore(id)
        // A reconnect can resume this tombstone while cleanup is suspended. Never overwrite
        // a different enrollment, or a later Forget, with this operation's result.
        guard try state() == .retiring(id) else { return }
        try save(Record(phase: .setup))
    }

    func makeWebView() throws -> WKWebView {
        guard case let .enrolled(enrollment) = try state() else { throw StateError.invalidTransition }
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = WKWebsiteDataStore(forIdentifier: enrollment.storeID)
        return WKWebView(frame: .zero, configuration: configuration)
    }

    private func save(_ record: Record) throws {
        try writeState(JSONEncoder().encode(record), fileURL)
    }

    private static func atomicWrite(_ data: Data, to file: URL) throws {
        try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        try data.write(to: file, options: .atomic)
    }

    private static func removeWebsiteDataStore(_ id: UUID) async throws {
        guard id != zero else { throw StateError.invalidState }
        _ = initializeWebKitForColdRemoval
        try await removeRegisteredStore(id, identifiers: { await WKWebsiteDataStore.allDataStoreIdentifiers },
                                        remove: { try await WKWebsiteDataStore.remove(forIdentifier: $0) },
                                        waitForRelease: { try await Task.sleep(for: .milliseconds(250)) })
    }

    // iOS 27.2's asynchronous named-store APIs can fail on first use, before a view
    // has initialized WebKit. Bootstrap with an unrelated in-memory store; never
    // open the default store, an absent retired ID, or a view just to clean up.
    private static let initializeWebKitForColdRemoval: Void = {
        _ = WKWebsiteDataStore.nonPersistent()
    }()

    static func removeRegisteredStore(_ id: UUID, identifiers: () async -> [UUID],
                                      remove: (UUID) async throws -> Void,
                                      waitForRelease: () async throws -> Void) async throws {
        guard id != zero else { throw StateError.invalidState }
        // Looking up a store by identifier would create it if already absent. Enumerate instead.
        guard await identifiers().contains(id) else { return }
        for isRetry in [false, true] {
            do {
                try await remove(id)
                return
            } catch {
                guard await identifiers().contains(id) else { return }
                if isRetry { throw error }
                // The network process can still be releasing the session after the view
                // has been destroyed. Allow one bounded second attempt at the same ID.
                try await waitForRelease()
                guard await identifiers().contains(id) else { return }
            }
        }
    }
}
