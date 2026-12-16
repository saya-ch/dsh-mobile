import Foundation
import XCTest

struct LoopbackHTTPSFixture {
    enum Server: String, CaseIterable {
        /// `unavailable`: the enrolled documents, behind a reverse proxy that answers its root with 503.
        case enrolled, foreign, untrusted, mismatch, expired, cleartext, unavailable
    }

    struct Request: Decodable, Equatable {
        let role: String
        let path: String
        let method: String
        let destination: String?
    }

    private let endpoints: [Server: URL]

    /// B8: pure throwing validator. A misconfigured non-loopback map must be
    /// rejected here, before anything is returned or any I/O is attempted.
    /// Rejects non-loopback host, wrong scheme, missing role, duplicate port.
    static func validateFixtureMap(_ raw: [String: URL]) throws {
        let expected: [Server: String] = [
            .enrolled: "https", .foreign: "https", .untrusted: "https",
            .mismatch: "https", .expired: "https", .cleartext: "http", .unavailable: "https",
        ]
        var seenPorts: Set<Int> = []
        for server in Server.allCases {
            guard let url = raw[server.rawValue] else { throw FixtureMapError.missingRole(server.rawValue) }
            guard url.host() == "127.0.0.1" else { throw FixtureMapError.nonLoopbackHost(url.host() ?? "") }
            guard url.scheme == expected[server] else { throw FixtureMapError.wrongScheme(url.scheme ?? "") }
            guard let port = url.port else { throw FixtureMapError.missingPort }
            if !seenPorts.insert(port).inserted { throw FixtureMapError.duplicatePort(port) }
            guard url.path().isEmpty, url.user() == nil, url.query() == nil, url.fragment() == nil else {
                throw FixtureMapError.invalidEndpoint
            }
        }
    }

    enum FixtureMapError: Error, Equatable {
        case missingRole(String), nonLoopbackHost(String), wrongScheme(String), missingPort, duplicatePort(Int), invalidEndpoint
    }

    static func load() throws -> Self {
        let environment = ProcessInfo.processInfo.environment
        let required = environment["DSH_PREVIEW_TRUST_REQUIRED"]
        let map = environment["DSH_PREVIEW_FIXTURE_MAP"]
        if required == nil && map == nil {
            throw XCTSkip("Use the owned Simulator trust runner to provision this fixture")
        }
        XCTAssertEqual(required, "1", "Use the required-lane test target environment")
        let data = Data(try XCTUnwrap(map, "Missing required loopback HTTPS fixture map").utf8)
        let decoded = try JSONDecoder().decode([String: URL].self, from: data)
        try validateFixtureMap(decoded)
        var endpoints: [Server: URL] = [:]
        for server in Server.allCases { endpoints[server] = decoded[server.rawValue] }
        return Self(endpoints: endpoints)
    }

    func url(_ server: Server = .enrolled, _ path: String = "/") -> URL {
        // The map was validated at load; fixture paths are literals supplied by tests.
        URL(string: path, relativeTo: endpoints[server]!)!.absoluteURL
    }

    func requests(_ server: Server, _ path: String) async throws -> [Request] {
        let data = try await control("/__preview/control/counts", method: "GET", status: 200)
        return try JSONDecoder().decode([Request].self, from: data)
            .filter { $0.role == server.rawValue && $0.path == path }
    }

    struct RequestDeadlineExceeded: Error {}

    func requests(_ server: Server, _ path: String, deadline: ContinuousClock.Instant) async throws -> [Request] {
        // A URLRequest's timeout applies to the transfer, not the polling deadline. Cancel the
        // in-flight URLSession read when the caller's remaining wall-clock budget runs out.
        try await withThrowingTaskGroup(of: [Request].self) { group in
            group.addTask {
                guard ContinuousClock.now < deadline else { throw RequestDeadlineExceeded() }
                return try await requests(server, path)
            }
            group.addTask {
                try await Task.sleep(until: deadline, tolerance: .zero, clock: .continuous)
                throw RequestDeadlineExceeded()
            }
            defer { group.cancelAll() }
            guard let result = try await group.next() else { throw RequestDeadlineExceeded() }
            return result
        }
    }

    func setPairingOpen(_ open: Bool) async throws {
        _ = try await control("/__preview/control/pairing/\(open ? 200 : 404)", method: "POST", status: 204)
    }

    /// What the `unavailable` role's root answers: 503 (its default, which every test restores),
    /// 200, or 401 with an HTTP Basic challenge.
    func setRootStatus(_ status: Int) async throws {
        _ = try await control("/__preview/control/root/\(status)", method: "POST", status: 204, on: .unavailable)
    }

    private static let controlRequestTimeoutSeconds: TimeInterval =
        ProcessInfo.processInfo.environment["DSH_PREVIEW_HOSTED_CI"] == "1" ? 30 : 5

    struct UnexpectedControlStatus: Error, CustomStringConvertible {
        let expected: Int
        let actual: Int?

        var description: String {
            "Expected fixture HTTP \(expected), got \(actual.map(String.init) ?? "non-HTTP response")"
        }
    }

    private func control(_ path: String, method: String, status: Int, on server: Server = .enrolled) async throws -> Data {
        var request = URLRequest(url: url(server, path), timeoutInterval: Self.controlRequestTimeoutSeconds)
        request.httpMethod = method
        let (data, response) = try await URLSession.shared.data(for: request)
        let actual = (response as? HTTPURLResponse)?.statusCode
        guard actual == status else { throw UnexpectedControlStatus(expected: status, actual: actual) }
        return data
    }
}
