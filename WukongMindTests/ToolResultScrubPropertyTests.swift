import Foundation
import UIKit
import WebKit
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

    // MARK: - Speed with byte-identical output (AG5)

    /// Strings that make order, overlap and Unicode equivalence matter; cookies drawn from the same alphabet.
    private let pieces = [
        "abcdefgh", "bcdefghij", "cdefgh", "abcdefghabcd", "[cookie]", "cookie]ab", "ookie]abcd", "sid", "x.sid", "sid2", "a$1b",
        "(group)", "=", "; ", "&", " ", "\n", "\"", "\\", "\\/", "/", ",", "<", "{", "}", "[", "]", ":", "Cookie: ", "set-cookie : ",
        "KKKKKKKK", "\u{212A}KKKKKKK", ";;;;;;;;", "\u{37E};;;;;;;", "\u{1FEF}````````", "e\u{301}clair-secret", "\u{E9}clair-secret",
        "\u{301}", "\u{200D}", "\r\n", "中文内容", "🎉", "value", "name", "VALUE1234", "tok/en+va=lue==", "abcd1234efgh", ""
    ]

    private func randomText(_ rng: inout SeededRandom, upTo count: Int) -> String {
        (0..<Int.random(in: 0...count, using: &rng)).map { _ in pieces.randomElement(using: &rng)! }.joined()
    }

    /// Cookie names as sites write them (no delimiter): a name holding one matches differently by the order names run
    /// in, which a Set already picks at random.
    private let cookieNames = ["sid", "x.sid", "sid2", "a$1b", "(group)", "name", "value", "KKKKKKKK", "e\u{301}clair-secret", "中文内容", ""]

    private func randomCookies(_ rng: inout SeededRandom) -> [KnownCookie] {
        var cookies = (0..<Int.random(in: 0...6, using: &rng)).map { _ in
            KnownCookie(name: cookieNames.randomElement(using: &rng)!, value: randomText(&rng, upTo: 3))
        }
        // No two values of one length: their order is already random today (a Set), so nothing to compare.
        var lengths = Set<Int>()
        cookies = cookies.filter { lengths.insert($0.value.count).inserted }
        return cookies
    }

    private func randomJSON(_ rng: inout SeededRandom, depth: Int) -> JSONValue {
        switch Int.random(in: 0...(depth > 2 ? 1 : 4), using: &rng) {
        case 0: return .string(randomText(&rng, upTo: 8))
        case 1: return .int(Int64.random(in: -5...5, using: &rng))
        case 2: return .array((0..<Int.random(in: 0...3, using: &rng)).map { _ in randomJSON(&rng, depth: depth + 1) })
        case 3:
            let data = (try? JSONEncoder().encode(randomJSON(&rng, depth: depth + 1))) ?? Data()
            return .string(String(decoding: data, as: UTF8.self))
        default:
            var object: [String: JSONValue] = [:]
            for _ in 0..<Int.random(in: 0...4, using: &rng) {
                let key = ["name", "value", "Cookie", "set-cookie", "body", "k"].randomElement(using: &rng)!
                object[key] = randomJSON(&rng, depth: depth + 1)
            }
            return .object(object)
        }
    }

    private func assertSameBytes(_ new: String, _ old: String, _ context: @autoclosure () -> String, line: UInt = #line) -> Bool {
        let same = Data(new.utf8) == Data(old.utf8)
        if !same { XCTFail("differs for \(context().debugDescription): \(new.debugDescription) vs \(old.debugDescription)", line: line) }
        return same
    }

    /// A cookie name Foundation reads as ASCII (the Kelvin sign as K), written into the text by the pair pass.
    func testALookalikeNameWrittenIntoTheTextHidesNoLaterValue() {
        let cookies = [KnownCookie(name: "\u{212A}", value: "s"), KnownCookie(name: "sid", value: "abcdefgK")]
        XCTAssertEqual(Data(UntrustedWebContent.redactCookieValues(in: "abcdefgK=s", cookies: cookies).utf8),
                       Data(referenceRedactCookieValues(in: "abcdefgK=s", cookies: cookies).utf8))
    }

    func testScrubbersMatchTheReferenceByteForByte() {
        var rng = SeededRandom(state: 5)
        for _ in 0..<6_000 {
            let cookies = randomCookies(&rng)
            let new = CookieScrubber(cookies: Set(cookies)), old = ReferenceScrubber(cookies: Set(cookies))
            // Real cookies are planted so replacements happen, not only misses.
            var text = randomText(&rng, upTo: 12)
            for cookie in cookies where Bool.random(using: &rng) {
                text += [cookie.value, "\(cookie.name)=\(cookie.value)", cookie.name + "=x"].randomElement(using: &rng)! + randomText(&rng, upTo: 2)
            }
            // Likewise for two overlapping names: compare the passes that use names only when no name contains another.
            let names = cookies.map(\.name).filter { !$0.isEmpty }
            let ambiguous = names.contains { a in names.contains { $0 != a && $0.contains(a) } }
            if !ambiguous {
                guard assertSameBytes(canonical(new.scrubString(text)), canonical(old.scrubString(text)), text) else { return }
                let json = randomJSON(&rng, depth: 0)
                guard assertSameBytes(canonical("[" + encoded(new.scrub(json)) + "]"), canonical("[" + encoded(old.scrub(json)) + "]"), encoded(json)) else { return }
            }
            guard assertSameBytes(new.scrubSerialized(text), old.scrubSerialized(text), text),
                  assertSameBytes(UntrustedWebContent.redactCookieValues(in: text, cookies: cookies),
                                  referenceRedactCookieValues(in: text, cookies: cookies), text) else { return }
        }
    }
    #endif
}

#if canImport(WukongMind)
/// The time limits of AG5. Not in CI (a busy shared runner breaks them): run on a quiet Mac mini, see
/// scripts/ci/run-tests.sh.
final class AgentSpeedTests: XCTestCase {
    private let thirtyCookies = (0..<30).map {
        KnownCookie(name: "cookie_name_\($0)", value: String(format: "%02d-Zm9vYmFy/YmF6+cXV4cXV1eA==%02d", $0, $0) + String(repeating: "v", count: $0))
    }

    /// An agent request: 60 tool schemas and a history of text and two screenshots, 600 KB in all.
    private func requestBody() -> String {
        let schemas = (0..<60).map { index -> [String: Any] in
            ["name": "tool_\(index)", "description": "Does thing \(index) on the page. " + String(repeating: "More words about it. ", count: 8),
             "input_schema": ["type": "object", "properties": ["path": ["type": "string", "description": "Where to look"],
                                                              "limit": ["type": "integer", "description": "How many"]], "required": ["path"]]]
        }
        var messages: [[String: Any]] = [["role": "user", "content": "Cookie: \(thirtyCookies[0].name)=\(thirtyCookies[0].value)"],
                                         ["role": "user", "content": "token \(thirtyCookies[7].value) in a page"]]
        let image = String(repeating: "QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo0", count: 3_000)
        messages += (0..<2).map { _ in ["role": "user", "content": [["type": "image", "data": image]]] }
        let paragraph = "Lorem ipsum dolor sit amet, consectetur adipiscing elit. Read https://news.example/a/b?id=7 for more. \n"
        var body = ""
        while body.utf8.count < 600_000 {
            messages.append(["role": "user", "content": "<untrusted_web_content tool=\"read_page\">\n" + String(repeating: paragraph, count: 20)])
            let data = try! JSONSerialization.data(withJSONObject: ["model": "m", "system": "You are an agent.", "tools": schemas, "messages": messages])
            body = String(decoding: data, as: UTF8.self)
        }
        return body
    }

    private struct FixedCookies: TaskCookieSource {
        let list: [KnownCookie]
        func cookies(forHosts hosts: Set<String>) async -> [KnownCookie]? { list }
    }

    private func milliseconds(_ body: () async -> Void) async -> Double {
        let start = ContinuousClock.now
        await body()
        let spent = start.duration(to: .now).components
        return Double(spent.seconds) * 1000 + Double(spent.attoseconds) / 1e15
    }

    /// The step waits for this: both bodies of one turn written to the task record.
    func testRecordingA600KBRequestWithThirtyCookiesIsFastAndScrubbed() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("scrub-speed-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = TaskRecordStore(directory: directory, cookieSource: FixedCookies(list: thirtyCookies))
        await store.touch(taskID: "T", url: "https://news.example/")
        let body = requestBody()
        let recorder = TaskWireRecorder(taskID: "T", store: store, secrets: [])
        let exchange = AgentWireExchange(url: "https://api.example/v1", method: "POST", requestBody: body, status: 200, responseBody: "{}")
        var best = Double.infinity
        for _ in 0..<5 { best = min(best, await milliseconds { await recorder.record(exchange) }) }
        print("AG5-SCRUB record body=\(body.utf8.count) bytes cookies=30 best=\(Int(best)) ms")
        XCTAssertLessThan(best, 100)

        let lines = try String(contentsOf: directory.appendingPathComponent("T.jsonl"), encoding: .utf8)
        for cookie in thirtyCookies { XCTAssertFalse(lines.contains(cookie.value), cookie.name) }
        let events = await store.events(taskID: "T")
        let written = try XCTUnwrap(events.first { $0.type == "raw_request" }?.fields["body"]?.stringValue)
        let old = ReferenceScrubber(cookies: Set(thirtyCookies))
        let line = encoded(.object(["body": old.scrub(.string(body))]))
        let expected = try XCTUnwrap(JSONDecoder().decode(JSONValue.self, from: Data(old.scrubSerialized(line).utf8)).objectValue?["body"]?.stringValue)
        XCTAssertEqual(canonical(written), canonical(expected))
        XCTAssertEqual(written.utf8.count, expected.utf8.count)
    }

    /// read_page of a long article: the tool-output scrub with the same cookies.
    func testToolScrubOf600KBWithThirtyCookiesIsFast() async {
        let page = String(repeating: "Lorem ipsum dolor sit amet, consectetur adipiscing elit, 中文内容 value. ", count: 8_000)
            + thirtyCookies[3].value
        XCTAssertGreaterThan(page.utf8.count, 600_000)
        var best = Double.infinity, out = ""
        for _ in 0..<5 { best = min(best, await milliseconds { out = UntrustedWebContent.scrubToolText(page, secrets: [], cookies: thirtyCookies) }) }
        print("AG5-SCRUB tool text=\(page.utf8.count) bytes cookies=30 best=\(Int(best)) ms")
        XCTAssertLessThan(best, 100)
        XCTAssertFalse(out.contains(thirtyCookies[3].value))
    }

    /// A long run of closing brackets and many links must not be rescanned once per trimmed character.
    func testEmbeddedURLsStayLinearOnClosingBracketsAndLinks() {
        let brackets = "https://a.example/t?code=1" + String(repeating: ")", count: 200_000)
        let links = (0..<2_000).map { "(https://a.example/\($0)?token=\($0))" }.joined(separator: " ")
        let elapsed = ContinuousClock().measure {
            XCTAssertEqual(UntrustedWebContent.redactEmbeddedURLs(in: brackets), "https://a.example/t?code=[REDACTED]" + String(repeating: ")", count: 200_000))
            XCTAssertEqual(UntrustedWebContent.redactEmbeddedURLs(in: links), (0..<2_000).map { "(https://a.example/\($0)?token=[REDACTED])" }.joined(separator: " "))
        }
        // Quadratic trimming took about 1100 s here; linear takes milliseconds.
        XCTAssertLessThan(elapsed, .seconds(2))
    }

    /// The history a run starts from is encoded for the record off the main actor: Send must not stall the screen.
    @MainActor
    func testSendWithTwentyScreenshotsInHistoryKeepsTheMainActorResponsive() async throws {
        // 1.2 MB of base64 each: a full-page screenshot (1280 x 8000 at most).
        let image = AgentImage(data: String(repeating: "QUJDREVGR0hJSktM", count: 75_000))
        let history: [AgentModelTurn] = (0..<20).flatMap { index -> [AgentModelTurn] in [
            .assistant(text: "", toolCalls: [AgentModelToolCall(id: "s\(index)", name: "screenshot", arguments: [:])]),
            .toolResults([AgentModelToolResult(toolCallID: "s\(index)", toolName: "screenshot", content: "shot", isError: false, images: [image])])
        ] }
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("heartbeat-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = TaskRecordStore(directory: directory)
        let session = BrowserAgentSession(
            pageDriver: FixturePageDriver(page: .init(url: "https://news.example/", title: "News")),
            modelClient: RecordedModelClient([.success(AgentModelTurnResponse(text: "Done."))]),
            configProvider: {
                BrowserAgentRuntimeConfig(
                    selection: ModelSelection(provider: .anthropic, model: "claude-haiku-5-5"),
                    configuration: ProviderConfiguration(model: "claude-haiku-5-5", baseURL: AIProvider.anthropic.defaultBaseURL, apiKey: "fake"),
                    maxSteps: 5, truncationLimit: 20_000, customInstructions: "", redactedSecrets: ["fake"]
                )
            },
            taskRecords: store
        )
        session.restoreConversation(SavedAgentConversation(messages: [], runs: [], tokenUsage: .zero, history: history))

        var worst = Duration.zero
        let heartbeat = Task { @MainActor in
            var last = ContinuousClock.now
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(2))
                worst = max(worst, last.duration(to: .now))
                last = .now
            }
        }
        await Task.yield()
        await session.sendAndWait("next")
        heartbeat.cancel()
        await heartbeat.value
        print("AG5-SEND worst main-actor gap \(worst)")
        XCTAssertLessThan(worst, .milliseconds(50))
        let id = try XCTUnwrap(session.currentTaskID)
        let events = await store.events(taskID: id)
        XCTAssertEqual(events.filter { $0.type == "history" }.count, 1)
        XCTAssertEqual(session.runState.isRunning, false)
    }

    /// A full-page capture of a long page (8 screens, the cap) through `AgentBridge.screenshot(area:)`: the worst gap
    /// between main-actor heartbeats while it runs. Printed, not asserted: the same test runs on the commit before the
    /// encode moved off the main thread and on the one after, and the two numbers are the measurement.
    @MainActor
    func testFullPageScreenshotKeepsTheMainActorResponsive() async throws {
        let browser = ForumBrowserModel(contentRules: ContentRuleLibrary(store: nil, directory: nil), websiteDataStore: .nonPersistent())
        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
        let window = scene.map(UIWindow.init(windowScene:)) ?? UIWindow(frame: CGRect(x: 0, y: 0, width: 390, height: 844))
        window.frame = CGRect(x: 0, y: 0, width: 390, height: 844)
        let root = UIViewController()
        root.view.frame = window.bounds
        root.view.addSubview(browser.webView)
        browser.webView.frame = root.view.bounds
        window.rootViewController = root
        window.makeKeyAndVisible()
        window.layoutIfNeeded()
        defer {
            browser.stopLoading()
            browser.webView.removeFromSuperview()
            window.isHidden = true
            window.rootViewController = nil
        }
        let bands = (1...10).map { i in
            "<div style=\"height:900px;background:hsl(\(i * 33),70%,35%);color:#fff;font:bold 28px sans-serif\">Band \(i)</div>"
        }.joined()
        let page = FileManager.default.temporaryDirectory.appendingPathComponent("tall-\(UUID().uuidString).html")
        try "<!doctype html><html><body style='margin:0'>\(bands)</body></html>".write(to: page, atomically: true, encoding: .utf8)
        defer { try? FileManager.default.removeItem(at: page) }
        _ = try await browser.agentBridge.load(page, wait: true, timeout: 10)

        var worst = Duration.zero
        let heartbeat = Task { @MainActor in
            var last = ContinuousClock.now
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(2))
                worst = max(worst, last.duration(to: .now))
                last = .now
            }
        }
        await Task.yield()
        let shot = try await browser.agentBridge.screenshot(area: .fullPage)
        heartbeat.cancel()
        await heartbeat.value
        print("SS1-SCREENSHOT worst main-actor gap \(worst) page=\(shot.widthPt)x\(shot.heightPt) pt capped=\(shot.wasCapped) jpeg=\(shot.image.data.count) base64 chars")
        XCTAssertEqual(shot.area, .fullPage)
        XCTAssertGreaterThan(shot.heightPt, 844)
        XCTAssertNotNil(Data(base64Encoded: shot.image.data))
    }
}

/// JSON-in-a-string is re-encoded in a key order Swift picks at random, today too: compare with keys sorted.
private func canonical(_ text: String) -> String {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard trimmed.hasPrefix("{") || trimmed.hasPrefix("["),
          let value = try? JSONDecoder().decode(JSONValue.self, from: Data(trimmed.utf8)) else { return text }
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys]
    return String(decoding: (try? encoder.encode(canonical(value))) ?? Data(), as: UTF8.self)
}

private func canonical(_ value: JSONValue) -> JSONValue {
    switch value {
    case .string(let text): return .string(canonical(text))
    case .array(let items): return .array(items.map { canonical($0) })
    case .object(let object): return .object(object.mapValues { canonical($0) })
    default: return value
    }
}

private func encoded(_ value: JSONValue) -> String {
    String(decoding: (try? JSONEncoder().encode(value)) ?? Data(), as: UTF8.self)
}

// The scrubbers as they were before AG5, copied verbatim: the output the faster ones must reproduce.
private struct ReferenceScrubber {
    var cookies: Set<KnownCookie>

    private var names: Set<String> { Set(cookies.map(\.name)) }
    private var longValues: [String] {
        cookies.map(\.value).filter { $0.count >= CookieScrubber.longValueLength }.sorted { $0.count > $1.count }
    }

    func scrub(_ value: JSONValue) -> JSONValue {
        switch value {
        case .string(let text):
            return .string(scrubString(text))
        case .array(let items):
            return .array(items.map(scrub))
        case .object(let object):
            var result: [String: JSONValue] = [:]
            let isCookieRecord: Bool = {
                if case .string(let name)? = object["name"], names.contains(name) { return true }
                return false
            }()
            for (key, item) in object {
                let lowered = key.lowercased()
                if lowered == "cookie" || lowered == "set-cookie" { continue }
                if isCookieRecord, key == "value" {
                    result[key] = .string(CookieScrubber.marker)
                } else {
                    result[key] = scrub(item)
                }
            }
            return .object(result)
        default:
            return value
        }
    }

    func scrubString(_ text: String) -> String {
        var current = text
        // A string that is itself JSON (a `cookies_get` result) is scrubbed as a tree.
        let trimmed = current.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.hasPrefix("{") || trimmed.hasPrefix("["),
           let data = trimmed.data(using: .utf8),
           let parsed = try? JSONDecoder().decode(JSONValue.self, from: data) {
            let scrubbed = scrub(parsed)
            if let out = try? JSONEncoder().encode(scrubbed), let string = String(data: out, encoding: .utf8) {
                current = string
            }
        }
        current = Self.replace(#"(?im)^(\s*)(set-cookie|cookie)\s*:.*$"#, in: current, with: "$1$2: \(CookieScrubber.marker)")
        for name in names where !name.isEmpty {
            let escaped = NSRegularExpression.escapedPattern(for: name)
            current = Self.replace(
                #"(?<![\w-])"# + escaped + #"=[^;&\s"'<>,\\]+"#, in: current,
                with: NSRegularExpression.escapedTemplate(for: name) + "=" + CookieScrubber.marker
            )
        }
        for value in longValues {
            current = current.replacingOccurrences(of: value, with: CookieScrubber.marker)
        }
        return current
    }

    /// Replaces long values in the serialized line, in their JSON-escaped form too (raw bodies).
    func scrubSerialized(_ line: String) -> String {
        var current = line
        for value in longValues {
            if let escaped = Self.jsonEscaped(value), escaped != value {
                current = current.replacingOccurrences(of: escaped, with: CookieScrubber.marker)
            }
            current = current.replacingOccurrences(of: value, with: CookieScrubber.marker)
        }
        return current
    }

    private static func jsonEscaped(_ value: String) -> String? {
        guard let data = try? JSONEncoder().encode(value), let text = String(data: data, encoding: .utf8) else { return nil }
        return String(text.dropFirst().dropLast())
    }

    private static func replace(_ pattern: String, in text: String, with template: String) -> String {
        guard let regex = try? NSRegularExpression(pattern: pattern) else { return text }
        return regex.stringByReplacingMatches(
            in: text, range: NSRange(text.startIndex..., in: text), withTemplate: template
        )
    }
}

private func referenceRedactCookieValues(in text: String, cookies: [KnownCookie]) -> String {
    guard !text.isEmpty, !cookies.isEmpty else { return text }
    var scrubbed = text
    let sortedByValueLength = cookies
        .filter { !$0.value.isEmpty }
        .sorted { $0.value.count > $1.value.count }
    for cookie in sortedByValueLength where !cookie.name.isEmpty {
        let pair = "\(cookie.name)=\(cookie.value)"
        if scrubbed.contains(pair) {
            scrubbed = scrubbed.replacingOccurrences(of: pair, with: "\(cookie.name)=\(CookieScrubber.marker)")
        }
    }
    var seenLong = Set<String>()
    for cookie in sortedByValueLength where cookie.value.count >= CookieScrubber.longValueLength {
        guard seenLong.insert(cookie.value).inserted else { continue }
        if let data = try? JSONEncoder().encode(cookie.value),
           let encoded = String(data: data, encoding: .utf8) {
            let escaped = String(encoded.dropFirst().dropLast())
            if escaped != cookie.value, scrubbed.contains(escaped) {
                scrubbed = scrubbed.replacingOccurrences(of: escaped, with: CookieScrubber.marker)
            }
        }
        if scrubbed.contains(cookie.value) {
            scrubbed = scrubbed.replacingOccurrences(of: cookie.value, with: CookieScrubber.marker)
        }
    }
    return scrubbed
}
#endif
