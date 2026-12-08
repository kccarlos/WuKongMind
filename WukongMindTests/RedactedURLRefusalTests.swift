import XCTest
@testable import WukongMind

/// `navigate` and `http_request` refuse a URL the model echoed back from a scrubbed tool result
/// (the marker matches Extension/src/shared/safety/redaction-marker.ts).
@MainActor
final class RedactedURLRefusalTests: XCTestCase {
    private struct NoPageDriver: AgentPageDriving {
        func currentPageMetadata() async -> AgentPageMetadata { .empty }
        func readPage(mode: PageReadMode, selector: String?, maxLength: Int?) async throws -> String { "" }
        func runJS(code: String, environment: AgentExecutionEnvironment, timeout: TimeInterval) async throws -> JSExecutionResult {
            JSExecutionResult(valueJSON: nil, consoleOutput: [], error: nil)
        }
        func injectCSS(css: String, id: String?) async throws -> CSSInjectionResult {
            CSSInjectionResult(sheetID: id ?? "s", appliedRootCount: 1)
        }
        func waitFor(selector: String?, milliseconds: Int?) async throws -> WaitForResult {
            WaitForResult(mode: .delay, matched: true, elapsedMs: 0, selector: nil)
        }
    }

    /// Must be hidden: every whole marker, anywhere in the URL, plain or percent-encoded.
    private let marked = [
        "https://a.example/cb?token=[REDACTED]",
        "https://a.example/cb?token=[REDACTED_API_KEY]",
        "https://a.example/cb?sid=[REDACTED_COOKIE]",
        "https://a.example/cb?sid=[cookie]",
        "https://a.example/[REDACTED]/x",
        "https://a.example/cb#access_token=[REDACTED]",
        "https://u:[REDACTED]@a.example/",
        "https://[REDACTED]/x",
        "https://a.example/cb?token=%5BREDACTED%5D",
        "https://a.example/cb?token=%5bREDACTED_API_KEY%5d",
        "  https://a.example/cb?token=[REDACTED]  "
    ]
    /// Must stay visible and sendable: ordinary URLs and look-alikes that are not a whole marker.
    private let normal = [
        "https://a.example/s?country_code=US&pageToken=abc&sort_key=name",
        "https://a.example/p?q=redacted",
        "https://a.example/p?q=[REDACTED",
        "https://a.example/p?q=REDACTED]",
        "https://a.example/p?q=[redacted]",
        "https://a.example/p?q=[REDACTED_OTHER]",
        "https://a.example/p?q=%5BREDACTED",
        "http://[2001:db8::1]/x"
    ]

    func testMarkerCheck() {
        for url in marked { XCTAssertTrue(UntrustedWebContent.containsRedactionMarker(url), url) }
        for url in normal { XCTAssertFalse(UntrustedWebContent.containsRedactionMarker(url), url) }
    }

    func testNavigateRefusesMarkedURLsAndAcceptsNormalOnes() throws {
        for url in marked {
            XCTAssertThrowsError(try ToolRegistry.navigableURL(url), url) { error in
                XCTAssertTrue((error as? ToolValidationError)?.message.contains("[REDACTED]") == true, "\(error)")
            }
        }
        for url in normal where url.hasPrefix("http") {
            XCTAssertNoThrow(try ToolRegistry.navigableURL(url), url)
        }
    }

    func testNavigateToolReturnsAnErrorResultForAMarkedURL() async throws {
        let registry = ToolRegistry.m3(context: AgentToolContext(bridge: NoPageDriver(), workspace: nil, scriptStore: ScriptStore(directoryURL: FileManager.default.temporaryDirectory.appendingPathComponent("RedactedURL-\(UUID().uuidString)")), network: nil, confirmations: nil))
        let result = try await registry.dispatch(toolName: "navigate", arguments: ["url": .string("https://a.example/cb?token=[REDACTED]")])
        XCTAssertTrue(result.isError)
        XCTAssertTrue(result.output.contains("[REDACTED]"), result.output)
    }

    func testHTTPRequestRefusesMarkedURLsAndAcceptsNormalOnes() throws {
        for url in marked {
            XCTAssertThrowsError(try ToolRegistry.parseHTTPRequest(["url": .string(url)]), url) { error in
                XCTAssertTrue((error as? AgentHTTPError)?.message.contains("[REDACTED]") == true, "\(error)")
            }
        }
        for url in normal where url.hasPrefix("http") {
            XCTAssertEqual(try ToolRegistry.parseHTTPRequest(["url": .string(url)]).method, "GET", url)
        }
    }
}
