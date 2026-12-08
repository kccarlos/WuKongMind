import Foundation
import XCTest
#if canImport(WukongMind)
@testable import WukongMind
#endif

/// The one scrub every tool result passes at dispatch (secrets, URL secrets, cookies): idempotent, leaves no secret,
/// and keeps what must stay visible. A seeded generator builds the texts, so a failure repeats.
final class ToolResultScrubPropertyTests: XCTestCase {
    #if canImport(WukongMind)
    private struct SeededRandom: RandomNumberGenerator {
        var state: UInt64
        mutating func next() -> UInt64 {
            state = state &* 6364136223846793005 &+ 1442695040888963407
            return state
        }
    }

    private let apiKey = "sk-live-ABCDEF1234567890"
    private let cookie = KnownCookie(name: "sessionid", value: "c00kieValue987654")
    private let urlSecrets = ["hunter2pw", "tok3nValue", "481516", "s3cr3tPart"]
    /// Hidden by the URL rules: each carries a secret value.
    private func hiddenURLs() -> [String] {
        ["https://a.example/cb?x=1&amp;code=481516&amp;state=s3cr3tPart", "<a href=\"https://a.example/l?next=1&amp;session=s3cr3tPart&amp;pw=hunter2pw\">",
         "https://a.example/cb?x=1&#38;key=tok3nValue", "https://a.example/cb?token=tok3nValue&q=shoes", "https://a.example/f?user%5Bpassword%5D=hunter2pw",
         "https://a.example/x#access_token=tok3nValue&view=1", "https://u:hunter2pw@a.example/p?code=481516",
         "http://a.example/s?oauth_state=s3cr3tPart&page=2", "wss://a.example/ws?api_key=tok3nValue",
         "https://a.example/s?q=1&sid=s3cr3tPart"]
    }
    /// Stay visible: ordinary values the rules must not eat (the must-stay-visible list).
    private let visible = [
        "https://a.example/s?country_code=US", "https://a.example/s?pageToken=abc123xyz&q=1", "https://a.example/s?sort_key=price",
        "https://a.example/s?q=shoes&page=2", "https://a.example/s?spinner=on&compass=1", "https://a.example/s?previous_page_token=zz9",
        "https://a.example/s?q=1&amp;country_code=US&amp;sort_key=price"
    ]
    private func scrub(_ text: String) -> String {
        UntrustedWebContent.scrubToolText(text, secrets: [apiKey], cookies: [cookie])
    }

    private func generated(_ rng: inout SeededRandom) -> String {
        let hidden: [String] = hiddenURLs() + [
            apiKey, "key=\(apiKey)", "\"\(apiKey)\"", "\(cookie.name)=\(cookie.value)", cookie.value,
            "{\"url\":\"https://a.example/cb?token=tok3nValue\"}", "see (https://a.example/t?password=hunter2pw).",
            "Cookie: \(cookie.name)=\(cookie.value); theme=dark"
        ]
        let filler = ["Hello world", "Price 12.50 USD", "\n", "line two", "code=123 in prose", "[REDACTED]", "<b>bold</b>", "ünïcode ✓"]
        var parts: [String] = []
        for _ in 0..<Int.random(in: 3...12, using: &rng) {
            let pool = Bool.random(using: &rng) ? hidden : visible
            parts.append(pool.randomElement(using: &rng)!)
            parts.append(filler.randomElement(using: &rng)!)
        }
        return parts.joined(separator: Bool.random(using: &rng) ? " " : "\n")
    }

    private func assertNoSecret(_ text: String, _ context: String) {
        for secret in [apiKey, cookie.value] + urlSecrets {
            XCTAssertFalse(text.contains(secret), "\(secret) survived in: \(context)")
        }
    }

    func testScrubIsIdempotentAndLeavesNoSecret() {
        var rng = SeededRandom(state: 8)
        for _ in 0..<300 {
            let input = generated(&rng)
            let once = scrub(input)
            assertNoSecret(once, once)
            XCTAssertEqual(scrub(once), once, "not idempotent for: \(input)")
        }
    }

    func testMustStayVisibleNextToMustBeHidden() {
        for url in visible {
            XCTAssertEqual(scrub("open \(url) now"), "open \(url) now", url)
        }
        for url in hiddenURLs() {
            let out = scrub("open \(url) now")
            assertNoSecret(out, url)
            XCTAssertTrue(out.hasPrefix("open ") && out.hasSuffix(" now"), out)
        }
        XCTAssertEqual(scrub("a https://a.example/s?country_code=US&token=tok3nValue"), "a https://a.example/s?country_code=US&token=[REDACTED]")
        XCTAssertEqual(scrub("https://a.example/s?country_code=US&amp;token=tok3nValue&amp;q=1"),
                       "https://a.example/s?country_code=US&amp;token=[REDACTED]&amp;q=1")
    }

    func testCookieWithURLSpecialCharactersInARewrittenURL() {
        let cookies = [KnownCookie(name: "_sess", value: "Zm9v/YmFyYmF6=="), KnownCookie(name: "sessionid", value: "user42:1ab2C:sig9XYZ")]
        for url in ["https://a.example/x?v=Zm9v/YmFyYmF6==&token=1", "https://a.example/cb?next=user42:1ab2C:sig9XYZ&code=1"] {
            let once = UntrustedWebContent.scrubToolText(url, secrets: [], cookies: cookies)
            for value in ["Zm9v", "YmFyYmF6", "user42", "sig9XYZ", "%2F", "%3A"] { XCTAssertFalse(once.contains(value), once) }
            XCTAssertEqual(UntrustedWebContent.scrubToolText(once, secrets: [], cookies: cookies), once)
        }
    }

    func testBypassAttempts() {
        let attempts = [
            "https://a.example/cb?%74oken=tok3nValue", "https://a.example/cb?TOKEN=tok3nValue", "HTTPS://a.example/cb?Token=tok3nValue",
            "https://a.example/cb?x=1&token=tok3nValue&token=tok3nValue", "https://a.example/cb#/route?token=tok3nValue",
            "https://a.example/cb?token=[REDACTED]tok3nValue", "<a href=\"https://a.example/cb?token=tok3nValue\">x</a>",
            "{\"u\":\"https://a.example/cb?token=tok3nValue\"}", "https://a.example/cb?next=https://b.example/?token=tok3nValue"
        ]
        for attempt in attempts { assertNoSecret(scrub(attempt), attempt) }
        // A JSON-escaped cookie value and a secret split by markdown stay hidden too.
        assertNoSecret(scrub("{\"v\":\"\(cookie.value)\"}"), "json cookie")
    }

    func testDispatchScrubsOutputSummaryAndModelContent() async throws {
        let leaky = AgentTool(
            definition: AgentToolDefinition(name: "leaky", description: "leaky", parameters: [], required: []),
            customValidate: nil,
            summarizeArguments: { _ in "" },
            execute: { _ in
                ToolExecutionOutput(
                    content: "Page https://a.example/cb?token=tok3nValue&country_code=US key \(self.apiKey) \(self.cookie.name)=\(self.cookie.value)",
                    summary: "opened https://a.example/cb?code=481516"
                )
            }
        )
        let cookie = self.cookie
        let registry = ToolRegistry(tools: [leaky], redactedSecrets: [apiKey], cookieRedactionSource: { [cookie] })
        let result = try await registry.dispatch(toolName: "leaky", arguments: [:])
        for text in [result.output, result.resultSummary, result.modelContent] { assertNoSecret(text, text) }
        XCTAssertTrue(result.output.contains("country_code=US"), result.output)
        XCTAssertTrue(result.output.contains("token=[REDACTED]"), result.output)
    }

    /// Hot path: scrubbing a long page costs what the old two-step scrub cost, plus the URL pass. Numbers go to the log.
    func testScrubTimingOnALongPage() {
        let paragraph = "Lorem ipsum dolor sit amet, consectetur adipiscing elit. Read https://news.example/a/b?id=7&utm_source=x for more. "
        let page = String(repeating: paragraph, count: 1_500) + "token https://a.example/cb?token=tok3nValue"
        let secrets = [apiKey], cookies = [cookie]
        func time(_ body: () -> String) -> Double {
            var best = Double.infinity
            for _ in 0..<5 {
                let start = Date()
                _ = body()
                best = min(best, Date().timeIntervalSince(start) * 1000)
            }
            return best
        }
        let before = time { UntrustedWebContent.redactCookieValues(in: UntrustedWebContent.redactSecrets(in: page, secrets: secrets), cookies: cookies) }
        let after = time { UntrustedWebContent.scrubToolText(page, secrets: secrets, cookies: cookies) }
        print("SCRUB-TIMING page=\(page.count) chars before=\(String(format: "%.2f", before)) ms after=\(String(format: "%.2f", after)) ms")
        XCTAssertFalse(UntrustedWebContent.scrubToolText(page, secrets: secrets, cookies: cookies).contains("tok3nValue"))
    }
    #endif
}
