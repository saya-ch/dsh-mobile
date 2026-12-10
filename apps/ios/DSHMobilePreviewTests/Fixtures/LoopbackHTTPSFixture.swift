import Foundation
import XCTest

struct LoopbackHTTPSFixture {
    enum Server: String, CaseIterable {
        case enrolled, foreign, untrusted, mismatch, expired, cleartext
    }

    struct Request: Decodable, Equatable {
        let role: String
        let path: String
        let method: String
        let destination: String?
    }

    private let endpoints: [Server: URL]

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
        var endpoints: [Server: URL] = [:]
        for server in Server.allCases {
            let url = try XCTUnwrap(decoded[server.rawValue], "Missing fixture role \(server.rawValue)")
            XCTAssertEqual(url.host(), "127.0.0.1")
            XCTAssertEqual(url.scheme, server == .cleartext ? "http" : "https")
            XCTAssertNotNil(url.port)
            XCTAssertTrue(url.path().isEmpty)
            XCTAssertNil(url.user())
            XCTAssertNil(url.query())
            XCTAssertNil(url.fragment())
            endpoints[server] = url
        }
        XCTAssertEqual(Set(endpoints.values.compactMap(\.port)).count, Server.allCases.count)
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

    func setPairingOpen(_ open: Bool) async throws {
        _ = try await control("/__preview/control/pairing/\(open ? 200 : 404)", method: "POST", status: 204)
    }

    private func control(_ path: String, method: String, status: Int) async throws -> Data {
        var request = URLRequest(url: url(.enrolled, path), timeoutInterval: 5)
        request.httpMethod = method
        let (data, response) = try await URLSession.shared.data(for: request)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, status)
        return data
    }
}
