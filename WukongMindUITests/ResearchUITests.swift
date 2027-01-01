import XCTest

/// A research on the screen, with its real tab: plan card, a yes for each search, the row with its pages, Stop, Continue
/// and the report. The search engine, the pages and the model are servers on this device. What asks, the limits and the
/// notes: `ResearchPlanTests`, `ResearchContinueTests`, `ResearchReaderTests`.
final class ResearchUITests: DCUITestCase {
    /// The person's page, the model and the search engine (under another name, so another site).
    private var home: FixtureWordPressServer!
    private var sites: FixtureWordPressServer!

    private static let text = String(repeating: "The Note Air 4 shows a whole page of a PDF without zooming. ", count: 8)

    override func setUpWithError() throws {
        try super.setUpWithError()
        home = FixtureWordPressServer()
        sites = FixtureWordPressServer()
        try home.start()
        try sites.start()
        let base = sites.baseURL
        sites.pages = ["/review": "Note Air 4 review", "/compare": "Six tablets for PDFs", "/forum": "Which one do you use?"].mapValues { "<title>\($0)</title><article><h1>\($0)</h1><p>\(Self.text)</p></article>" }
        sites.silentPaths = ["/forum"]
        home.pages = ["/search": ["/review", "/compare", "/forum"].map { "<p><a href='\(base)\($0)'>Result \($0)</a></p>" }.joined()]
        home.summaryReply = "- It shows a whole page of a PDF.\n"
        home.toolChatHandler = { [lock = NSLock(), calls = Counter()] messages in
            let step = lock.withLock { calls.next() }
            func call(_ name: String, _ arguments: [String: Any]) -> [String: Any] {
                ["message": ["role": "assistant", "content": "", "tool_calls": [["id": "call_\(step)", "function": ["name": name, "arguments": arguments]]]], "done": true, "done_reason": "stop"]
            }
            switch step {
            case 1: return call("research_plan", ["question": "Which e-ink tablet is best for PDFs?", "searches": ["e-ink tablet PDF test", "e-ink tablet 13 inch review", "Note Air 4 problems"]])
            case 2: return call("research_read", ["searches": ["e-ink tablet PDF test"]])
            case 3, 4: return call("research_read", ["urls": ["/review", "/compare", "/forum"].map { base + $0 }])
            default: return ["message": ["role": "assistant", "content": "**The Note Air 4** is the best choice: it shows a whole page ([review](\(base)/review)). A shop sells it from 400 euros ([shop](https://shop.example/note-air))."], "done": true, "done_reason": "stop"]
            }
        }
    }

    private final class Counter: @unchecked Sendable {
        private var value = 0
        func next() -> Int { value += 1; return value }
    }

    override func tearDown() {
        home?.stop()
        sites?.stop()
        super.tearDown()
    }

    func testAPlanACardForTheSearchStopContinueAndAReport() throws {
        let app = launch([
            "-dc-open", home.postURL, "-dc-fixture-model", home.baseURL, "-dc-drawer-detent", "large", "-dc-deep-research",
            "-dc-research-search", "http://localhost:\(home.port)/search"
        ])
        showAssistant(in: app)
        let input = app.textViews["agentPromptInput"]
        XCTAssertTrue(waitOrDump(input, timeout: 30, in: app))
        type("Research the best e-ink tablet for PDFs", into: input)
        app.buttons["agentSendButton"].tap()

        let start = app.buttons["researchStart"]
        XCTAssertTrue(waitOrDump(start, timeout: 40, in: app), "No plan card.")
        XCTAssertEqual(app.buttons.matching(identifier: "researchRemoveSearch").count, 3)
        capture("research-plan")
        app.buttons.matching(identifier: "researchRemoveSearch").element(boundBy: 2).tap()
        XCTAssertTrue(wait(timeout: 5) { app.buttons.matching(identifier: "researchRemoveSearch").count == 2 })
        XCTAssertTrue(home.requests.allSatisfy { $0.path != "/search" })
        XCTAssertTrue(wait(timeout: 5) { start.isEnabled })
        start.tap()

        let once = app.buttons["agentCrossSiteOnce"]
        XCTAssertTrue(waitOrDump(once, timeout: 20, in: app), "The search went out without a card.")
        XCTAssertTrue(home.requests.allSatisfy { $0.path != "/search" })
        XCTAssertTrue(wait(timeout: 5) { once.isEnabled })
        once.tap()

        // The third page never loads: two are read.
        let row = any(app, "researchProgress")
        XCTAssertTrue(wait(timeout: 60) { row.exists && row.label.hasPrefix("Read 2 of 20") && self.sites.requests.contains { $0.path == "/forum" } }, row.exists ? row.label : "no row")
        row.tap()
        XCTAssertTrue(waitOrDump(any(app, "researchPage"), timeout: 5, in: app))
        XCTAssertTrue(app.buttons["researchWriteNow"].exists)
        capture("research-reading")

        app.buttons["agentStopButton"].tap()
        let goOn = app.buttons["researchContinue"]
        XCTAssertTrue(waitOrDump(goOn, timeout: 10, in: app), "A stopped research cannot be continued.")
        capture("research-stopped")
        let before = sites.requests.count
        goOn.tap()
        let writeNow = app.buttons["researchWriteNow"]
        XCTAssertTrue(wait(timeout: 30) { writeNow.exists && self.sites.requests.count > before })
        writeNow.tap()
        XCTAssertTrue(waitOrDump(any(app, "agentAssistantReply"), timeout: 30, in: app), "No report after Write now.")
        XCTAssertTrue(app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "(not read)")).firstMatch.exists, "A cited page that was never read has to say so.")
        XCTAssertEqual(sites.requests.filter { $0.path == "/review" }.count, 1, "A page was read twice.")
        XCTAssertFalse(app.buttons["researchContinue"].exists)
        capture("research-report")
    }
}
