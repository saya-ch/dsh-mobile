import Foundation
import WebKit

struct GatewayEnrollment: Equatable {
    let origin: GatewayOrigin
    let storeID: UUID
    let pushGrantID: UUID?

    init(origin: GatewayOrigin, storeID: UUID, pushGrantID: UUID? = nil) {
        self.origin = origin
        self.storeID = storeID
        self.pushGrantID = pushGrantID
    }

    func matchesIdentity(_ other: GatewayEnrollment) -> Bool {
        origin == other.origin && storeID == other.storeID
    }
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
        var pushGrantID: UUID? = nil
    }

    nonisolated private static let zero = UUID(uuid: (0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0))
    private let fileURL: URL
    private let writeState: @MainActor (Data, URL) throws -> Void
    private let removeStore: @MainActor (UUID) async throws -> Void
    // Separate scenes construct separate stores, but WebKit identifiers are shared.
    // A reconnect must join the whole removal (including the durable state update)
    // rather than interpreting a transiently absent ID as never registered.
    private static var removals: [UUID: Task<Void, Error>] = [:]

    init(fileURL: URL = URL.applicationSupportDirectory.appending(path: "GatewayPreview/enrollment.json"),
         writeState: @escaping @MainActor (Data, URL) throws -> Void = GatewayEnrollmentStore.atomicWrite,
         removeStore: @escaping @MainActor (UUID) async throws -> Void = GatewayEnrollmentStore.removeWebsiteDataStore) {
        self.fileURL = fileURL
        self.writeState = writeState
        self.removeStore = removeStore
        // Apply to existing records too, including grants created before this flag was set.
        if FileManager.default.fileExists(atPath: fileURL.path()) {
            Self.excludeEnrollmentDirectoryFromBackup(fileURL.deletingLastPathComponent())
            Self.excludeFromBackup(fileURL)
        }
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
            guard record.storeID == nil, record.origin == nil, record.pushGrantID == nil else { throw StateError.invalidState }
            return .setup
        case .enrolled:
            guard let id = record.storeID, id != Self.zero, let address = record.origin,
                  let origin = GatewayOrigin(rootInput: address) else { throw StateError.invalidState }
            if let grantID = record.pushGrantID {
                guard Self.isValidPushGrantID(grantID, storeID: id) else { throw StateError.invalidState }
            }
            return .enrolled(GatewayEnrollment(origin: origin, storeID: id, pushGrantID: record.pushGrantID))
        case .retiring:
            guard let id = record.storeID, id != Self.zero, record.origin == nil, record.pushGrantID == nil else { throw StateError.invalidState }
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

    /// Read-only durable lookup for the exact enrollment identity; fails closed on mismatch or store error.
    func hasCurrentEnrollment(_ expected: GatewayEnrollment) -> Bool {
        guard case let .enrolled(current) = try? state() else { return false }
        return current.matchesIdentity(expected)
    }

    func pushGrantID(for expected: GatewayEnrollment) -> UUID? {
        guard case let .enrolled(current) = try? state(), current.matchesIdentity(expected) else { return nil }
        return current.pushGrantID
    }

    /// Persists a fresh per-enrollment random APNs grant ID distinct from the WebKit store ID.
    @discardableResult
    func grantPush(for expected: GatewayEnrollment) throws -> GatewayEnrollment {
        guard case let .enrolled(current) = try state(), current.matchesIdentity(expected) else {
            throw StateError.invalidTransition
        }
        if current.pushGrantID != nil { return current }
        var grantID = UUID()
        while !Self.isValidPushGrantID(grantID, storeID: current.storeID) {
            grantID = UUID()
        }
        try save(Record(phase: .enrolled, storeID: current.storeID,
                        origin: current.origin.rootURL.absoluteString, pushGrantID: grantID))
        return GatewayEnrollment(origin: current.origin, storeID: current.storeID, pushGrantID: grantID)
    }

    nonisolated static func parsePushRecipient(_ value: String) -> UUID? {
        let bytes = Array(value.utf8)
        guard bytes.count == 36 else { return nil }
        for index in 0..<36 {
            let byte = bytes[index]
            if index == 8 || index == 13 || index == 18 || index == 23 {
                guard byte == 45 else { return nil }
            } else {
                let isHex = (48...57).contains(byte) || (65...70).contains(byte) || (97...102).contains(byte)
                guard isHex else { return nil }
            }
        }
        guard let uuid = UUID(uuidString: value), isValidPushUUID(uuid) else { return nil }
        return uuid
    }

    nonisolated static func isValidPushUUID(_ id: UUID) -> Bool {
        guard id != zero else { return false }
        let version = id.uuid.6 >> 4
        let variant = id.uuid.8 & 0xC0
        return (1...8).contains(version) && variant == 0x80
    }

    private static func isValidPushGrantID(_ id: UUID, storeID: UUID) -> Bool {
        id != storeID && isValidPushUUID(id)
    }

    func beginForget() throws {
        guard case let .enrolled(enrollment) = try state() else { throw StateError.invalidTransition }
        // The tombstone is authoritative before any view teardown or asynchronous removal starts.
        try save(Record(phase: .retiring, storeID: enrollment.storeID))
    }

    func finishForget(for id: UUID) async throws {
        // The caller may have waited for this ID's views while another owner finished Forget.
        // Never remove a different, later tombstone on the strength of that wait.
        guard try state() == .retiring(id) else { return }
        if let removing = Self.removals[id] { return try await removing.value }
        let removing = Task { @MainActor in
            defer { Self.removals[id] = nil }
            guard try state() == .retiring(id) else { return }
            try await removeStore(id)
            // Never overwrite a new enrollment or a later Forget after suspension.
            guard try state() == .retiring(id) else { return }
            try save(Record(phase: .setup))
        }
        Self.removals[id] = removing
        try await removing.value
    }

    func makeWebView() throws -> WKWebView {
        guard case let .enrolled(enrollment) = try state() else { throw StateError.invalidTransition }
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = WKWebsiteDataStore(forIdentifier: enrollment.storeID)
        return WKWebView(frame: .zero, configuration: configuration)
    }

    private func save(_ record: Record) throws {
        try writeState(JSONEncoder().encode(record), fileURL)
        // Reapply after each atomic replacement; the metadata belongs to the written file.
        Self.excludeFromBackup(fileURL)
    }

    private static func atomicWrite(_ data: Data, to file: URL) throws {
        let directory = file.deletingLastPathComponent()
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        excludeEnrollmentDirectoryFromBackup(directory)
        try data.write(to: file, options: .atomic)
    }

    private static func excludeEnrollmentDirectoryFromBackup(_ directory: URL) {
        // Never mark a caller-supplied shared parent such as Application Support itself.
        if directory.lastPathComponent == "GatewayPreview" { excludeFromBackup(directory) }
    }

    private static func excludeFromBackup(_ url: URL) {
        var target = url
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? target.setResourceValues(values)
    }

    private static func removeWebsiteDataStore(_ id: UUID) async throws {
        guard id != zero else { throw StateError.invalidState }
        _ = initializeWebKitForColdRemoval
        try await removeRegisteredStore(id, identifiers: { await WKWebsiteDataStore.allDataStoreIdentifiers },
                                        purgeCookies: Self.purgeRegisteredCookies,
                                        remove: { try await WKWebsiteDataStore.remove(forIdentifier: $0) },
                                        waitForRelease: { try await Task.sleep(for: .milliseconds(250)) },
                                        waitForStableAbsence: { try await Task.sleep(for: .milliseconds(250)) })
    }

    private static func purgeRegisteredCookies(_ id: UUID) async {
        guard id != zero else { return }
        // Structural store removal can leave cookies cached in WebKit's network process if the
        // same identifier is reopened. Purge cookies on the already-registered store first; ARC
        // releases the local store handle immediately when this helper returns.
        let store = WKWebsiteDataStore(forIdentifier: id)
        await store.removeData(ofTypes: [WKWebsiteDataTypeCookies], modifiedSince: .distantPast)
    }

    // iOS 27.2's asynchronous named-store APIs can fail on first use, before a view
    // has initialized WebKit. Bootstrap with an unrelated in-memory store; never
    // open the default store, an absent retired ID, or a view just to clean up.
    private static let initializeWebKitForColdRemoval: Void = {
        _ = WKWebsiteDataStore.nonPersistent()
    }()

    static func removeRegisteredStore(_ id: UUID, identifiers: () async -> [UUID],
                                      purgeCookies: (UUID) async throws -> Void = { _ in },
                                      remove: (UUID) async throws -> Void,
                                      waitForRelease: () async throws -> Void,
                                      waitForStableAbsence: () async throws -> Void = {}) async throws {
        guard id != zero else { throw StateError.invalidState }
        // Looking up a store by identifier would create it if already absent. Enumerate instead.
        // An ID that was never registered stays an immediate no-op: no purge, no remove, no wait.
        guard await identifiers().contains(id) else { return }
        // WebKit's network process can recreate a store directory moments after it was deleted.
        // Absence counts only when the identifier is missing both before and after a settling wait.
        func isStablyAbsent() async throws -> Bool {
            guard !(await identifiers().contains(id)) else { return false }
            try await waitForStableAbsence()
            return !(await identifiers().contains(id))
        }
        // Run cookie purge once outside the retry loop so a retry can never reopen a removed ID.
        try await purgeCookies(id)
        if try await isStablyAbsent() { return }
        for isRetry in [false, true] {
            var removalError: (any Error)?
            do {
                try await remove(id)
            } catch {
                removalError = error
            }
            // Verify absence even when remove(id) returns nil error, and require it to survive
            // the settling wait, so finishForget(for:) never clears .retiring(id) while WebKit still
            // lists (or is about to re-list) the retired store.
            if try await isStablyAbsent() { return }
            if isRetry { throw removalError ?? StateError.invalidState }
            // The network process can still be releasing the session after the view
            // has been destroyed. Allow one bounded second attempt at the same ID.
            try await waitForRelease()
            if try await isStablyAbsent() { return }
            // Still listed: run the second (and final) remove(id) without re-purging cookies.
        }
    }
}
