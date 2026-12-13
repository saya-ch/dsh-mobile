import Darwin
import Foundation

nonisolated struct GatewayOrigin: Equatable {
    let rootURL: URL
    private let authority: Authority

    init?(rootInput: String) {
        guard let (authority, suffix) = Self.parse(rootInput), suffix.isEmpty || suffix == "/",
              let root = URL(string: "https://\(authority.serialized)/", encodingInvalidCharacters: false) else { return nil }
        self.authority = authority
        rootURL = root
    }

    func admits(_ url: URL) -> Bool {
        guard url.baseURL == nil, let (candidate, _) = Self.parse(url.absoluteString) else { return false }
        return authority == candidate
    }

    func admits(scheme: String, host: String, port: Int) -> Bool {
        // WebKit can report the default HTTPS port as zero and an IPv6 host without brackets.
        guard scheme.lowercased() == "https", (0...65535).contains(port),
              !host.isEmpty, !host.contains(where: { "/?#@\\".contains($0) }) else { return false }
        let authority = host.contains(":") && !host.hasPrefix("[") ? "[\(host)]" : host
        return GatewayOrigin(rootInput: "https://\(authority):\(port == 0 ? 443 : port)/") == self
    }

    private struct Authority: Equatable {
        let host: String  // IPv6 includes brackets, so it cannot be mistaken for DNS.
        let port: Int

        var serialized: String { port == 443 ? host : "\(host):\(port)" }
    }

    // Read the authority before Foundation can erase an empty port or encode raw host characters.
    private static func parse(_ input: String) -> (Authority, Substring)? {
        guard input.prefix(8).lowercased() == "https://" else { return nil }
        let remainder = input.dropFirst(8)
        let end = remainder.firstIndex { $0 == "/" || $0 == "?" || $0 == "#" } ?? remainder.endIndex
        let rawAuthority = remainder[..<end]
        let rawHost: Substring
        let rawPort: Substring
        let host: String
        if rawAuthority.first == "[" {
            guard let bracket = rawAuthority.firstIndex(of: "]") else { return nil }
            rawHost = rawAuthority[rawAuthority.index(after: rawAuthority.startIndex)..<bracket]
            rawPort = rawAuthority[rawAuthority.index(after: bracket)...]
            guard let ipv6 = canonicalIPv6(String(rawHost)) else { return nil }
            host = "[\(ipv6)]"
        } else {
            let colon = rawAuthority.firstIndex(of: ":") ?? rawAuthority.endIndex
            rawHost = rawAuthority[..<colon]
            rawPort = rawAuthority[colon...]
            guard let dns = canonicalDNSOrIPv4(rawHost) else { return nil }
            host = dns
        }
        var port = 443
        if !rawPort.isEmpty {
            let digits = rawPort.dropFirst()
            guard rawPort.first == ":", !digits.isEmpty, digits.utf8.allSatisfy(isDigit),
                  let value = Int(digits), (1...65535).contains(value) else { return nil }
            port = value
        }
        return (Authority(host: host, port: port), remainder[end...])
    }

    private static func canonicalDNSOrIPv4(_ input: Substring) -> String? {
        guard !input.isEmpty, input.utf8.count <= 253,
              input.utf8.allSatisfy({ isAlphanumeric($0) || $0 == 45 || $0 == 46 }) else { return nil }
        let host = input.lowercased()
        let labels = host.split(separator: ".", omittingEmptySubsequences: false)
        guard let last = labels.last, labels.allSatisfy({ label in
            guard let first = label.utf8.first, let last = label.utf8.last else { return false }
            return label.utf8.count <= 63 && isAlphanumeric(first) && isAlphanumeric(last)
        }) else { return nil }

        // WebKit also recognizes legacy IPv4 spellings (integers, octal, hex and short forms).
        // Only admit dotted decimal four-octet IPs, not Foundation's ambiguous host strings.
        if last.utf8.allSatisfy(isDigit) || (last.hasPrefix("0x") && last.dropFirst(2).utf8.allSatisfy(isHex)) {
            guard labels.count == 4, labels.allSatisfy({
                $0.utf8.allSatisfy(isDigit) && UInt8($0).map { String($0) } == String($0)
            }) else { return nil }
        }
        // Admit valid ASCII A-labels, never apply Unicode or trailing-dot aliases to enrollment.
        if labels.contains(where: { $0.hasPrefix("xn--") }) {
            guard let components = URLComponents(string: "https://\(host)/"), let decoded = components.host,
                  URL(string: "https://\(decoded)/")?.absoluteString == "https://\(host)/" else { return nil }
        }
        return host
    }

    private static func canonicalIPv6(_ input: String) -> String? {
        guard !input.isEmpty, input.utf8.allSatisfy({ isHex($0) || $0 == 58 || $0 == 46 }) else { return nil }
        var address = in6_addr()
        guard inet_pton(AF_INET6, input, &address) == 1 else { return nil }
        var buffer = [CChar](repeating: 0, count: Int(INET6_ADDRSTRLEN))
        guard inet_ntop(AF_INET6, &address, &buffer, socklen_t(buffer.count)) != nil else { return nil }
        return String(decoding: buffer.prefix { $0 != 0 }.map { UInt8(bitPattern: $0) }, as: UTF8.self)
    }

    private static func isDigit(_ byte: UInt8) -> Bool { (48...57).contains(byte) }
    private static func isHex(_ byte: UInt8) -> Bool { isDigit(byte) || (65...70).contains(byte) || (97...102).contains(byte) }
    private static func isAlphanumeric(_ byte: UInt8) -> Bool {
        isDigit(byte) || (65...90).contains(byte) || (97...122).contains(byte)
    }
}
