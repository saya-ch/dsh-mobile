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
    }

    func testRefusesAmbiguityAndResubmissionButPreservesInFrameNavigation() throws {
        let origin = try XCTUnwrap(GatewayOrigin(rootInput: "https://example.com"))
        let policy = GatewayNavigationPolicy(origin: origin)
        XCTAssertEqual(policy.action(url: origin.rootURL, isMainFrame: nil, isFormResubmitted: false, shouldPerformDownload: false), .newWindow)
        XCTAssertEqual(policy.action(url: nil, isMainFrame: true, isFormResubmitted: false, shouldPerformDownload: false), .ambiguousDestination)
        XCTAssertEqual(policy.action(url: origin.rootURL, isMainFrame: true, isFormResubmitted: true, shouldPerformDownload: false), .formResubmission)
        XCTAssertNil(policy.action(url: origin.rootURL, isMainFrame: true, isFormResubmitted: false, shouldPerformDownload: false))
        XCTAssertEqual(policy.action(url: origin.rootURL, isMainFrame: true, isFormResubmitted: false, shouldPerformDownload: true), .download)
        let foreign = try XCTUnwrap(URL(string: "https://example.com:8443/"))
        XCTAssertNil(policy.action(url: foreign, isMainFrame: false, isFormResubmitted: false, shouldPerformDownload: false))
    }
}
