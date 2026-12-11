import Foundation
import XCTest
#if canImport(WukongMind)
@testable import WukongMind
#endif

/// The query-key, URL-redaction and code-box sections of the shared safety table (docs/wukongmind/safety-fixtures.json),
/// the file the extension's vitest reads too. The cross-site section runs in a later task.
final class SafetyFixtureTableTests: XCTestCase {
    #if canImport(WukongMind)
    private struct KeyRow: Decodable {
        let input: String
        let hidden: Bool
    }

    private struct URLRow: Decodable {
        let input: String
        let expected: String
    }

    private struct CodeBoxRow: Decodable {
        let name: String
        let html: String
        let hidden: [Int]
    }

    private struct Table: Decodable {
        let sensitiveQueryKeys: [KeyRow]
        let redactUrl: [URLRow]
        let codeBoxes: [CodeBoxRow]
    }

    private func loadTable() throws -> Table {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
        let data = try Data(contentsOf: root.appendingPathComponent("docs/wukongmind/safety-fixtures.json"))
        return try JSONDecoder().decode(Table.self, from: data)
    }

    func testSensitiveQueryKeyRows() throws {
        let rows = try loadTable().sensitiveQueryKeys
        XCTAssertGreaterThan(rows.count, 40)
        XCTAssertTrue(rows.contains { $0.hidden } && rows.contains { !$0.hidden })
        for row in rows {
            XCTAssertEqual(UntrustedWebContent.isSensitiveQueryKey(row.input), row.hidden, "isSensitiveQueryKey(\(row.input))")
        }
    }

    func testRedactURLRows() throws {
        let rows = try loadTable().redactUrl
        XCTAssertGreaterThan(rows.count, 10)
        for row in rows {
            XCTAssertEqual(UntrustedWebContent.redactURLQuerySecrets(row.input), row.expected, "redactURLQuerySecrets(\(row.input))")
        }
    }

    /// Every input of a row gets a marker value; read_page must show the marker of exactly the inputs not listed in hidden.
    @MainActor
    func testCodeBoxRows() async throws {
        let rows = try loadTable().codeBoxes
        XCTAssertGreaterThan(rows.count, 10)
        XCTAssertTrue(rows.contains { !$0.hidden.isEmpty } && rows.contains { $0.hidden.isEmpty })
        for row in rows {
            let parts = row.html.components(separatedBy: "<input")
            let html = parts.enumerated().map { $0.offset == 0 ? $0.element : "<input value=\"ZQ\($0.offset - 1)Z\"" + $0.element }.joined()
            let out = try await ReadPageHarness.structure(of: html)
            for index in 0..<(parts.count - 1) {
                XCTAssertEqual(!out.contains("ZQ\(index)Z"), row.hidden.contains(index), "\(row.name): input \(index)")
            }
        }
    }

    private func redact(_ text: String) -> String { UntrustedWebContent.redactURLQuerySecrets(text) }
    private func embedded(_ text: String) -> String { UntrustedWebContent.redactEmbeddedURLs(in: text) }

    // MARK: Beyond the table (cases from the extension's safety tests)

    func testSecretsHiddenAndOrdinaryValuesKept() {
        XCTAssertEqual(redact("https://a.example/s?q=shoes&page=2&sort=price"), "https://a.example/s?q=shoes&page=2&sort=price")
        XCTAssertEqual(redact("https://a.example/s?spinner=on&compass=1"), "https://a.example/s?spinner=on&compass=1")
        XCTAssertEqual(redact("https://a.example/s?q=a+b&sid=9"), "https://a.example/s?q=a%20b&sid=[REDACTED]")
        XCTAssertEqual(redact("https://a.example/cb#access_token=t1&id_token=i2&key=k3&state=ok"),
                       "https://a.example/cb#access_token=[REDACTED]&id_token=[REDACTED]&key=[REDACTED]&state=[REDACTED]")
        XCTAssertEqual(redact("wss://u:p@example.com/ws?api_key=k9#token=t8"), "wss://u:[REDACTED]@example.com/ws?api_key=[REDACTED]#token=[REDACTED]")
        XCTAssertFalse(redact("https://a.example/cb#%63ode=481516&view=1").contains("481516"))
        XCTAssertTrue(redact("https://a.example/cb#%63ode=481516&view=1").contains("view=1"))
        XCTAssertFalse(redact("https://a.example/f?user%5Bpassword%5D=hunter2").contains("hunter2"))
        XCTAssertFalse(redact("HTTPS://a.example/f?Password=hunter2").contains("hunter2"))
        XCTAssertFalse(redact("https://a.example/f?token=1&token=hunter2").contains("hunter2"))
    }

    func testPartialMarkerDoesNotHideASecret() {
        XCTAssertEqual(redact("https://bad host/x?token=[REDACTED]abc123"), "https://bad host/x?token=[REDACTED]")
        XCTAssertEqual(redact("https://a.example/cb#access_token=[REDACTED]abc123"), "https://a.example/cb#access_token=[REDACTED]")
        XCTAssertFalse(redact("https://u:[REDACTED]pw@bad host/").contains("pw@"))
        let done = "https://u:[REDACTED]@a.example/x#secret=[REDACTED]"
        XCTAssertEqual(redact(done), done)
    }

    func testKeyEdgeCases() {
        for key in ["PASSWORD", "x-session-id", "myToken", "user[email]", " token ", "api_key_2"] {
            XCTAssertTrue(UntrustedWebContent.isSensitiveQueryKey(key), key)
        }
        for key in ["", "spinner", "compass", "keyword", "monkey", "pageToken\n", "state_code_filter", "previous_page_token"] {
            XCTAssertFalse(UntrustedWebContent.isSensitiveQueryKey(key), key)
        }
    }

    func testEmbeddedURLs() {
        XCTAssertEqual(embedded("See (https://a.example/t?code=1)."), "See (https://a.example/t?code=[REDACTED]).")
        XCTAssertEqual(embedded("Go to https://a.example/t?code=1, then [https://a.example/u?token=2]!"),
                       "Go to https://a.example/t?code=[REDACTED], then [https://a.example/u?token=[REDACTED]]!")
        let done = "{\"url\":\"https://a.example/x?refresh_token=[REDACTED]\",\"n\":1} https://a.example/y#access_token=[REDACTED]"
        XCTAssertEqual(embedded(done), done)
        XCTAssertEqual(embedded("[https://a.example/u?password=[REDACTED]]"), "[https://a.example/u?password=[REDACTED]]")
        XCTAssertEqual(embedded("(https://a.example/u?q=[1])"), "(https://a.example/u?q=[1])")
        XCTAssertEqual(embedded("Page text with code=123 and no link"), "Page text with code=123 and no link")
        XCTAssertEqual(embedded("a https://x.example/?pin=1 b https://y.example/?otp=2"),
                       "a https://x.example/?pin=[REDACTED] b https://y.example/?otp=[REDACTED]")
    }

    /// A long run of closing brackets and many links must not be rescanned once per trimmed character.
    func testEmbeddedURLsStayLinearOnClosingBracketsAndLinks() {
        let brackets = "https://a.example/t?code=1" + String(repeating: ")", count: 200_000)
        let links = (0..<2_000).map { "(https://a.example/\($0)?token=\($0))" }.joined(separator: " ")
        let elapsed = ContinuousClock().measure {
            XCTAssertEqual(embedded(brackets), "https://a.example/t?code=[REDACTED]" + String(repeating: ")", count: 200_000))
            XCTAssertEqual(embedded(links), (0..<2_000).map { "(https://a.example/\($0)?token=[REDACTED])" }.joined(separator: " "))
        }
        // Quadratic trimming took tens of seconds here; linear takes milliseconds.
        XCTAssertLessThan(elapsed, .seconds(2))
    }

    func testKnownSecretsAndCookiesStillScrubbed() {
        let out = UntrustedWebContent.redactURLQuerySecrets(
            "https://a.example/p/SECRETVALUE99?q=1", secrets: ["SECRETVALUE99"], cookies: [KnownCookie(name: "sid", value: "cookie-value-1")])
        XCTAssertEqual(out, "https://a.example/p/[REDACTED_API_KEY]?q=1")
    }
    #endif
}
