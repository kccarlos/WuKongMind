import XCTest

/// Asking the Agent from an empty tab, on iPhone and iPad: the question typed in the address bar, the answer, the page a
/// source opens in the same tab, and the way back to the chat. Rows and states are HomeChatTests.
final class HomeChatUITests: DCUITestCase {
    private var server: FixtureWordPressServer!
    private let question = "best ramen in kyoto"

    override func setUpWithError() throws {
        try super.setUpWithError()
        server = FixtureWordPressServer()
        try server.start()
    }

    override func tearDown() {
        server?.stop()
        super.tearDown()
    }

    private func answer(_ text: String) -> [String: Any] {
        ["message": ["role": "assistant", "content": text], "done": true, "done_reason": "stop"]
    }

    private func call(_ name: String, _ arguments: [String: Any], id: String) -> [String: Any] {
        let call: [String: Any] = ["id": id, "function": ["name": name, "arguments": arguments]]
        return ["message": ["role": "assistant", "content": "", "tool_calls": [call]], "done": true, "done_reason": "stop"]
    }

    /// Types on Home and returns the "Ask the Agent" row.
    private func typeOnHome(_ text: String, in app: XCUIApplication) -> XCUIElement {
        let title = app.buttons["browserTitle"]
        XCTAssertTrue(any(app, "home").waitForExistence(timeout: 15) && waitForBarItem(title, timeout: 15))
        tapBarItem(title)
        let field = app.textFields["addressField"]
        XCTAssertTrue(waitOrDump(field, timeout: 5, in: app))
        field.typeText(text)
        let row = app.buttons["addressSuggestion-askAgent"]
        XCTAssertTrue(waitOrDump(row, timeout: 5, in: app), "No Ask row on Home")
        return row
    }

    /// A link in the iPhone drawer's text has no size in the accessibility tree, on a page too: tap where its line begins.
    private func tapLink(_ link: XCUIElement, in app: XCUIApplication) {
        guard link.frame.isEmpty else { return link.tap() }
        app.coordinate(withNormalizedOffset: .zero)
            .withOffset(CGVector(dx: link.frame.minX + 30, dy: link.frame.minY + 10)).tap()
    }

    /// Typing sends nothing; the row asks; the answer stands over Home; the chat opens again from the bar; its source
    /// opens in the same tab and the chat is still there.
    func testAskFromAnEmptyTabAnswersAndItsSourceOpensInTheSameTab() throws {
        var requests = 0
        let reply = answer("The shop by the station.\n\n[Zoom page](\(server.baseURL)/zoom)")
        server.toolChatHandler = { _ in requests += 1; return reply }
        // On iPad side by side with the panel, where the other tests have the drawer.
        let app = launch(["-dc-forums-home", "-dc-no-forums", "-dc-fixture-model", server.baseURL],
                         orientation: isPhone ? .portrait : .landscapeLeft)
        let row = typeOnHome(question, in: app)
        XCTAssertLessThan(app.buttons["addressSuggestion-webSearch"].frame.minY, row.frame.minY, "Return still searches")
        XCTAssertEqual(requests, 0, "Nothing leaves the device while typing")
        capture("home-ask-row")
        row.tap()

        let source = app.links["Zoom page"].firstMatch
        XCTAssertTrue(waitOrDump(source, timeout: 30, in: app), "No answer")
        capture("home-answer")

        if usesDrawerLayout(app) {
            closeDrawer(in: app)
            XCTAssertTrue(any(app, "home").exists)
            capture("home-with-chat")
            showAssistant(in: app)
        } else {
            app.buttons["aiPanelToggle"].tap()
            XCTAssertTrue(waitForGone(source, timeout: 10))
            XCTAssertTrue(any(app, "home").exists)
            capture("home-with-chat")
            app.buttons["aiPanelToggle"].tap()
        }
        XCTAssertTrue(waitOrDump(source, timeout: 10, in: app), "The chat did not open again")
        tapLink(source, in: app)
        XCTAssertTrue(app.webViews.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'width='")).firstMatch
            .waitForExistence(timeout: Self.webKitLimit), "The source did not open")
        XCTAssertFalse(any(app, "home").exists, "It opened in this tab")
        showAssistant(in: app)
        XCTAssertTrue(waitOrDump(source, timeout: 10, in: app), "The chat left with Home")
    }

    /// Without a page a page tool says so; the page the Agent opens lands in the empty tab and can be read.
    func testTheAgentOpensAPageInTheEmptyTab() throws {
        var results: [String] = []
        let post = server.postURL
        server.toolChatHandler = { [self] messages in
            results = messages.filter { $0["role"] as? String == "tool" }.map { $0["content"] as? String ?? "" }
            switch results.count {
            case 0: return call("read_page", [:], id: "a")
            case 1: return call("navigate", ["url": post], id: "b")
            case 2: return call("read_page", [:], id: "c")
            default: return answer("Read it.")
            }
        }
        let app = launch(["-dc-forums-home", "-dc-no-forums", "-dc-fixture-model", server.baseURL])
        typeOnHome("read \(post) for me", in: app).tap()
        XCTAssertTrue(wait(timeout: Self.webKitLimit) { results.count == 3 }, "\(results)")
        XCTAssertTrue(app.staticTexts["Read it."].firstMatch.waitForExistence(timeout: 20))
        XCTAssertTrue(results[0].contains("No page is open in this tab"), results[0])
        XCTAssertFalse(results[2].contains("No page is open in this tab"), results[2])
        XCTAssertFalse(any(app, "home").exists, "The page is in this tab")
    }

    /// With no model the row leads to the same setup card as on a page.
    func testWithNoModelTheRowLeadsToTheSetup() throws {
        let app = launch(["-dc-forums-home", "-dc-no-forums", "-dc-no-provider"])
        typeOnHome(question, in: app).tap()
        XCTAssertTrue(waitOrDump(any(app, "providerSetupCard"), timeout: 15, in: app))
        capture("home-setup")
    }
}
