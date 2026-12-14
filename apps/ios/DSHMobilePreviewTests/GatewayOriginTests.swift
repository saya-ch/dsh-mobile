import Foundation
import XCTest
@testable import DSHMobilePreview

final class GatewayOriginTests: XCTestCase {
    func testHTTPSAndEffectivePort() throws {
        let origin = try XCTUnwrap(GatewayOrigin(rootInput: "HTTPS://EXAMPLE.COM:00443"))
        XCTAssertEqual(origin.rootURL.absoluteString, "https://example.com/")
        for input in ["https://EXAMPLE.com", "https://example.com:443/mobile-access/pair?fixture=1#fragment"] {
            XCTAssertTrue(origin.admits(try XCTUnwrap(URL(string: input))), input)
        }
        for input in ["https://example.com:8443/", "http://example.com:443/", "https://example.com./", "https://example.com@elsewhere.test/",
                      "https://user@example.com/", "https://%65xample.com/", "https://example.com:/", "https://elsewhere.test/"] {
            XCTAssertFalse(origin.admits(try XCTUnwrap(URL(string: input))), input)
        }
        let nonDefault = try XCTUnwrap(GatewayOrigin(rootInput: "https://example.com:08443/"))
        XCTAssertEqual(nonDefault.rootURL.absoluteString, "https://example.com:8443/")
        XCTAssertFalse(nonDefault.admits(origin.rootURL))
        XCTAssertTrue(nonDefault.admits(try XCTUnwrap(URL(string: "https://example.com:8443/path"))))

        let ip6 = try XCTUnwrap(GatewayOrigin(rootInput: "HTTPS://[0:0:0:0:0:0:0:1]:00443"))
        XCTAssertEqual(ip6.rootURL.absoluteString, "https://[::1]/")
        XCTAssertTrue(ip6.admits(try XCTUnwrap(URL(string: "https://[::1]:443/path"))))
        XCTAssertFalse(ip6.admits(try XCTUnwrap(URL(string: "https://[::1]:8443/path"))))
        XCTAssertFalse(ip6.admits(try XCTUnwrap(URL(string: "https://[::2]/"))))
        XCTAssertEqual(GatewayOrigin(rootInput: "https://[2001:0DB8:0::0001]:08443/")?.rootURL.absoluteString,
                       "https://[2001:db8::1]:8443/")

        for input in [
            "", "example.com", "http://example.com/", "https://", "https:///", "https://:443/", "https://example.com:/",
            "https://example.com:+443", "https://example.com:0", "https://example.com:65536", "https://example.com:wrong",
            "https://example.com:9999999999999999999999", "https://user:pass@example.com/", "https://@example.com/",
            "https://example.com/path", "https://example.com/?", "https://example.com/#", "https://example.com/?x=1",
            "https://example.com/#x", "https://example.com/%2f", "https://example.com/.", "https://exam ple.com/",
            "https://example.com\\@other.test/", "https://%65xample.com/", "https://exam..ple.com/", "https://example.com./",
            "https://exa_mple.com/", "https://-example.com/", "https://[::illegal]/", "https://[fe80::1%25en0]/",
            "https://127.1/", "https://2130706433/", "https://0177.0.0.1/", "https://0x7f000001/",
            "https://bücher.example/", "https://xn--abc.example/",
        ] {
            XCTAssertNil(GatewayOrigin(rootInput: input), input)
        }
        XCTAssertEqual(GatewayOrigin(rootInput: "https://XN--BCHER-KVA.example/")?.rootURL.absoluteString,
                       "https://xn--bcher-kva.example/")
    }

    func testPairingRetryRequiresExactGETAndNeutralHTTPStatus() throws {
        let policy = GatewayNavigationPolicy(origin: try XCTUnwrap(GatewayOrigin(rootInput: "https://example.com")))
        // Every main-frame HTTP failure offers one fixed root GET, which cannot replay a POST.
        // Only the pairing page's plain 404 offers that page instead.
        for (path, method, status, retry) in [
            ("/mobile-access/pair", "GET", 404, GatewayRetry.pairingPage),
            ("/mobile-access/pair?", "GET", 404, GatewayRetry.root),
            ("/mobile-access/pair?fixture=1", "GET", 404, GatewayRetry.root),
            ("/%6dobile-access/pair", "GET", 404, GatewayRetry.root),
            ("/mobile-access/pair", "POST", 404, GatewayRetry.root),
            ("/mobile-access/pair", nil, 404, GatewayRetry.root),
            ("/mobile-access/pair", "GET", 401, GatewayRetry.root),
            ("/", "GET", 403, GatewayRetry.root),
            ("/elsewhere", "GET", 404, GatewayRetry.root),
            ("/", "GET", 503, GatewayRetry.root),
        ] as [(String, String?, Int, GatewayRetry?)] {
            let url = try XCTUnwrap(URL(string: "https://example.com" + path))
            let response = try XCTUnwrap(HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: nil))
            XCTAssertEqual(policy.response(response, canShowMIMEType: true, requestMethod: method),
                           .failure(.http(status: status), retry: retry), "\(path) \(status)")
        }
        let foreign = try XCTUnwrap(URL(string: "https://example.com:8443/mobile-access/pair"))
        let response = try XCTUnwrap(HTTPURLResponse(url: foreign, statusCode: 404, httpVersion: nil, headerFields: nil))
        XCTAssertEqual(policy.response(response, canShowMIMEType: true, requestMethod: "GET"), .failure(.refused(.outsideOrigin), retry: nil))

        // HTTP error status takes precedence over Content-Disposition: attachment so a reverse proxy
        // error still offers safe retry, while 2xx attachment responses continue to refuse as downloads.
        let attachmentHeaders = ["Content-Disposition": "attachment; filename=\"report.bin\""]
        let errorAttachment = try XCTUnwrap(HTTPURLResponse(
            url: try XCTUnwrap(URL(string: "https://example.com/")),
            statusCode: 503, httpVersion: nil, headerFields: attachmentHeaders
        ))
        XCTAssertEqual(policy.response(errorAttachment, canShowMIMEType: true, requestMethod: "GET"),
                       .failure(.http(status: 503), retry: .root))
        XCTAssertEqual(policy.response(errorAttachment, canShowMIMEType: false, requestMethod: "POST"),
                       .failure(.http(status: 503), retry: .root))
        let pair404Attachment = try XCTUnwrap(HTTPURLResponse(
            url: try XCTUnwrap(URL(string: "https://example.com/mobile-access/pair")),
            statusCode: 404, httpVersion: nil, headerFields: attachmentHeaders
        ))
        XCTAssertEqual(policy.response(pair404Attachment, canShowMIMEType: true, requestMethod: "GET"),
                       .failure(.http(status: 404), retry: .pairingPage))
        let okAttachment = try XCTUnwrap(HTTPURLResponse(
            url: try XCTUnwrap(URL(string: "https://example.com/download")),
            statusCode: 200, httpVersion: nil, headerFields: attachmentHeaders
        ))
        XCTAssertEqual(policy.response(okAttachment, canShowMIMEType: true, requestMethod: "GET"),
                       .failure(.refused(.download), retry: nil))
    }

    func testRefusesAmbiguityAndResubmissionButPreservesInFrameNavigation() throws {
        let origin = try XCTUnwrap(GatewayOrigin(rootInput: "https://example.com"))
        let policy = GatewayNavigationPolicy(origin: origin)
        XCTAssertEqual(policy.action(url: origin.rootURL, isMainFrame: nil, isFormResubmitted: false, shouldPerformDownload: false), .refuse(.newWindow))
        XCTAssertEqual(policy.action(url: nil, isMainFrame: true, isFormResubmitted: false, shouldPerformDownload: false), .refuse(.ambiguousDestination))
        XCTAssertEqual(policy.action(url: origin.rootURL, isMainFrame: true, isFormResubmitted: true, shouldPerformDownload: false), .refuse(.formResubmission))
        XCTAssertEqual(policy.action(url: origin.rootURL, isMainFrame: true, isFormResubmitted: false, shouldPerformDownload: false), .allow)
        XCTAssertEqual(policy.action(url: origin.rootURL, isMainFrame: true, isFormResubmitted: false, shouldPerformDownload: true), .refuse(.download))
        let foreign = try XCTUnwrap(URL(string: "https://example.com:8443/"))
        XCTAssertEqual(policy.action(url: foreign, isMainFrame: false, isFormResubmitted: false, shouldPerformDownload: false), .allow)
    }

    func testExternalHandoffRefusesURLsWithUserInfo() throws {
        let origin = try XCTUnwrap(GatewayOrigin(rootInput: "https://gateway.example/"))
        let policy = GatewayNavigationPolicy(origin: origin)
        for raw in ["https://user@gateway.example/", "https://gateway.example@other.example/",
                    "https://user:pass@other.example/", "https://@other.example/"] {
            let url = try XCTUnwrap(URL(string: raw))
            XCTAssertEqual(
                policy.action(url: url, isMainFrame: true, isLinkActivated: true,
                              isFormResubmitted: false, shouldPerformDownload: false),
                .refuse(.outsideOrigin), raw
            )
            XCTAssertEqual(
                policy.action(url: url, isMainFrame: nil, allowExternalNewWindow: true,
                              isFormResubmitted: false, shouldPerformDownload: false),
                .refuse(.newWindow), raw
            )
        }
    }

    func testExternalLinkPolicyHandoffAndRefusalBoundaries() throws {
        let origin = try XCTUnwrap(GatewayOrigin(rootInput: "https://example.com"))
        let policy = GatewayNavigationPolicy(origin: origin)
        let externalHTTPS = try XCTUnwrap(URL(string: "https://developer.apple.com/account/resources/authkeys/list"))
        let externalHTTP = try XCTUnwrap(URL(string: "http://example.org/docs"))
        let otherPort = try XCTUnwrap(URL(string: "https://example.com:8443/path"))
        let sameOrigin = try XCTUnwrap(URL(string: "https://example.com/sessions/1"))

        // User-tapped external http/https links from the enrolled main frame hand off in both same-window and target=_blank.
        for url in [externalHTTPS, externalHTTP, otherPort] {
            for isMainFrame: Bool? in [true, nil] {
                XCTAssertEqual(
                    policy.action(url: url, isMainFrame: isMainFrame, isLinkActivated: true, isSourceMainFrame: true,
                                  isFormResubmitted: false, shouldPerformDownload: false),
                    .openExternal(url),
                    "Expected external handoff for \(url) main=\(String(describing: isMainFrame))"
                )
            }
        }

        // Same-origin links stay inside WKWebView (same window) or refuse new windows (target=_blank).
        XCTAssertEqual(
            policy.action(url: sameOrigin, isMainFrame: true, isLinkActivated: true, isSourceMainFrame: true,
                          isFormResubmitted: false, shouldPerformDownload: false),
            .allow
        )
        XCTAssertEqual(
            policy.action(url: sameOrigin, isMainFrame: nil, isLinkActivated: true, isSourceMainFrame: true,
                          isFormResubmitted: false, shouldPerformDownload: false),
            .refuse(.newWindow)
        )

        // External new-window requests (window.open) from the enrolled main frame qualify when
        // allowExternalNewWindow is enabled, while same-window programmatic navigation stays refused.
        for url in [externalHTTPS, externalHTTP, otherPort] {
            XCTAssertEqual(
                policy.action(url: url, isMainFrame: nil, isLinkActivated: false, isSourceMainFrame: true,
                              allowExternalNewWindow: true, isFormResubmitted: false, shouldPerformDownload: false),
                .openExternal(url),
                "Expected external new-window confirmation handoff for \(url)"
            )
        }
        XCTAssertEqual(
            policy.action(url: externalHTTPS, isMainFrame: true, isLinkActivated: false, isSourceMainFrame: true,
                          allowExternalNewWindow: true, isFormResubmitted: false, shouldPerformDownload: false),
            .refuse(.outsideOrigin),
            "allowExternalNewWindow must never permit same-window programmatic navigation"
        )
        XCTAssertEqual(
            policy.action(url: sameOrigin, isMainFrame: nil, isLinkActivated: false, isSourceMainFrame: true,
                          allowExternalNewWindow: true, isFormResubmitted: false, shouldPerformDownload: false),
            .refuse(.newWindow),
            "Same-origin window.open stays refused"
        )
        XCTAssertEqual(
            policy.action(url: externalHTTPS, isMainFrame: nil, isLinkActivated: false, isSourceMainFrame: false,
                          allowExternalNewWindow: true, isFormResubmitted: false, shouldPerformDownload: false),
            .refuse(.newWindow),
            "Subframe window.open stays refused"
        )
        XCTAssertEqual(
            policy.action(url: externalHTTPS, isMainFrame: nil, isLinkActivated: false, isSourceMainFrame: true,
                          allowExternalNewWindow: true, isFormResubmitted: true, shouldPerformDownload: false),
            .refuse(.newWindow)
        )
        XCTAssertEqual(
            policy.action(url: externalHTTPS, isMainFrame: nil, isLinkActivated: false, isSourceMainFrame: true,
                          allowExternalNewWindow: true, isFormResubmitted: false, shouldPerformDownload: true),
            .refuse(.newWindow)
        )

        // Without allowExternalNewWindow, programmatic foreign navigations and new windows stay refused.
        XCTAssertEqual(
            policy.action(url: externalHTTPS, isMainFrame: true, isLinkActivated: false, isSourceMainFrame: true,
                          isFormResubmitted: false, shouldPerformDownload: false),
            .refuse(.outsideOrigin)
        )
        XCTAssertEqual(
            policy.action(url: externalHTTPS, isMainFrame: nil, isLinkActivated: false, isSourceMainFrame: true,
                          isFormResubmitted: false, shouldPerformDownload: false),
            .refuse(.newWindow)
        )

        // Subframe-initiated link activations targeting top or a new window stay refused; in-frame stays allowed.
        XCTAssertEqual(
            policy.action(url: externalHTTPS, isMainFrame: true, isLinkActivated: true, isSourceMainFrame: false,
                          isFormResubmitted: false, shouldPerformDownload: false),
            .refuse(.outsideOrigin)
        )
        XCTAssertEqual(
            policy.action(url: externalHTTPS, isMainFrame: nil, isLinkActivated: true, isSourceMainFrame: false,
                          isFormResubmitted: false, shouldPerformDownload: false),
            .refuse(.newWindow)
        )
        XCTAssertEqual(
            policy.action(url: externalHTTPS, isMainFrame: false, isLinkActivated: true, isSourceMainFrame: false,
                          isFormResubmitted: false, shouldPerformDownload: false),
            .allow
        )

        // Download-flagged external links refuse rather than opening externally.
        XCTAssertEqual(
            policy.action(url: externalHTTPS, isMainFrame: true, isLinkActivated: true, isSourceMainFrame: true,
                          isFormResubmitted: false, shouldPerformDownload: true),
            .refuse(.outsideOrigin)
        )
        XCTAssertEqual(
            policy.action(url: externalHTTPS, isMainFrame: nil, isLinkActivated: true, isSourceMainFrame: true,
                          isFormResubmitted: false, shouldPerformDownload: true),
            .refuse(.newWindow)
        )

        // Non-http(s) schemes and empty/missing hosts always refuse without external handoff.
        for raw in [
            "mailto:user@example.com", "tel:+15551234", "file:///etc/hosts", "javascript:alert(1)",
            "dsh-custom:/open", "blob:https://example.com/1", "data:text/html,hi", "about:blank",
            "https:///no-host", "http:///", "https://%20/", "https://",
        ] {
            let url = try XCTUnwrap(URL(string: raw), raw)
            XCTAssertEqual(
                policy.action(url: url, isMainFrame: true, isLinkActivated: true, isSourceMainFrame: true,
                              isFormResubmitted: false, shouldPerformDownload: false),
                .refuse(.outsideOrigin),
                "Expected same-window refusal for \(raw)"
            )
            XCTAssertEqual(
                policy.action(url: url, isMainFrame: nil, isLinkActivated: true, isSourceMainFrame: true,
                              isFormResubmitted: false, shouldPerformDownload: false),
                .refuse(.newWindow),
                "Expected new-window refusal for \(raw)"
            )
            XCTAssertEqual(
                policy.action(url: url, isMainFrame: nil, isLinkActivated: false, isSourceMainFrame: true,
                              allowExternalNewWindow: true, isFormResubmitted: false, shouldPerformDownload: false),
                .refuse(.newWindow),
                "Expected external new-window refusal for \(raw)"
            )
        }

        // Relative URLs with a baseURL are never treated as external handoffs.
        let relative = try XCTUnwrap(URL(string: "/path", relativeTo: origin.rootURL))
        XCTAssertEqual(
            policy.action(url: relative, isMainFrame: true, isLinkActivated: true, isSourceMainFrame: true,
                          isFormResubmitted: false, shouldPerformDownload: false),
            .refuse(.outsideOrigin)
        )

        // Security-origin tuple matching (WebKit reports default HTTPS port as 0 and IPv6 without brackets).
        XCTAssertTrue(origin.admits(scheme: "https", host: "EXAMPLE.COM", port: 0))
        XCTAssertTrue(origin.admits(scheme: "https", host: "example.com", port: 443))
        XCTAssertFalse(origin.admits(scheme: "http", host: "example.com", port: 443))
        XCTAssertFalse(origin.admits(scheme: "https", host: "example.com", port: 8443))
        XCTAssertFalse(origin.admits(scheme: "https", host: "", port: 443))
        XCTAssertFalse(origin.admits(scheme: "https", host: "example.com/injected", port: 443))
        let ipv6 = try XCTUnwrap(GatewayOrigin(rootInput: "https://[::1]:8443/"))
        XCTAssertTrue(ipv6.admits(scheme: "https", host: "::1", port: 8443))
        XCTAssertFalse(ipv6.admits(scheme: "https", host: "::1", port: 0))
    }
}
