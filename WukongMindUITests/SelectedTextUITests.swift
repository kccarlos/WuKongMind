import XCTest

/// Ask and Explain in the system's text menu on a web page. What is read and sent: `PageSelectionTests`.
final class SelectedTextUITests: DCUITestCase {
    private func press(_ text: XCUIElement) {
        text.coordinate(withNormalizedOffset: CGVector(dx: 0.4, dy: 0.5)).press(forDuration: 1.2)
    }

    /// After a simulator starts, the system's first text menu does not show, in any web view. So the menu is brought
    /// up here, in a launch of its own on another page and with no result asserted; each test then presses once on a fresh page.
    override func setUpWithError() throws {
        try super.setUpWithError()
        let server = FixtureSpaForumServer()
        try server.start()
        defer { server.stop() }
        let app = launch(["-dc-open", server.plainURL])
        let text = app.webViews.staticTexts["Just a page."].firstMatch
        XCTAssertTrue(waitForHittable(text, timeout: Self.webKitLimit), "The warm-up page did not show.")
        for _ in 0..<3 {
            press(text)
            if app.menuItems["Copy"].firstMatch.waitForExistence(timeout: 10) { break }
        }
        app.terminate()
    }

    /// Selects a word and returns the menu's item, behind the menu's arrow where the bar has no room for it.
    private func menuItem(_ title: String, selecting text: XCUIElement, in app: XCUIApplication) -> XCUIElement {
        XCTAssertTrue(waitForHittable(text, timeout: Self.webKitLimit), "The page has no such text.")
        XCTAssertFalse(app.menuItems["Copy"].firstMatch.exists, "A menu was open before the press.")
        press(text)
        XCTAssertTrue(waitOrDump(app.menuItems["Copy"].firstMatch, timeout: 20, in: app), "The text menu did not open.")
        for system in ["Look Up", "Translate"] {
            XCTAssertTrue(app.menuItems[system].firstMatch.exists, "The system's \(system) is gone.")
        }
        let item = app.descendants(matching: .any).matching(NSPredicate(
            format: "label == %@ AND elementType IN %@", title,
            [XCUIElement.ElementType.menuItem.rawValue, XCUIElement.ElementType.button.rawValue]
        )).firstMatch
        let next = app.buttons["Next Page"].firstMatch
        if !item.exists, next.exists { next.tap() }
        XCTAssertTrue(waitOrDump(item, timeout: 10, in: app), "The text menu has no \(title).")
        capture("select-menu")
        return item
    }

    /// A page with a local model, which answers with words alone.
    private func open(_ server: FixtureWordPressServer) throws -> (XCUIApplication, XCUIElement) {
        server.toolChatHandler = { _ in
            ["message": ["role": "assistant", "content": "It opens the blog."], "done": true, "done_reason": "stop"]
        }
        try server.start()
        let app = launch(["-dc-open", server.postURL, "-dc-fixture-model", server.baseURL])
        return (app, app.webViews.staticTexts[Self.passage].firstMatch)
    }

    private static let passage = "The opening article of the fixture blog. Readers leave comments below."

    private func questions(to server: FixtureWordPressServer) -> [String] {
        server.requests.filter { $0.path == "/api/chat" }.map { String(decoding: $0.body, as: UTF8.self) }
    }

    func testAskShowsTheQuoteWithTheCursorReady() throws {
        let server = FixtureWordPressServer()
        defer { server.stop() }
        let (app, text) = try open(server)
        menuItem("Ask", selecting: text, in: app).tap()

        let quote = any(app, "pageQuote")
        XCTAssertTrue(waitOrDump(quote, timeout: 15, in: app), "The passage is not over the composer.")
        let focused = expectation(for: NSPredicate(format: "hasKeyboardFocus == 1"), evaluatedWith: any(app, "agentPromptInput"))
        XCTAssertEqual(XCTWaiter().wait(for: [focused], timeout: 15), .completed, "The composer has no focus.")
        capture("select-quote")
        any(app, "pageQuoteRemove").tap()
        XCTAssertTrue(waitForGone(quote, timeout: 10), "The quote stayed.")
        XCTAssertEqual(questions(to: server), [], "Nothing goes out before the person sends.")
    }

    func testExplainSendsAtOnce() throws {
        let server = FixtureWordPressServer()
        defer { server.stop() }
        let (app, text) = try open(server)
        menuItem("Explain", selecting: text, in: app).tap()
        XCTAssertTrue(waitOrDump(app.staticTexts["It opens the blog."].firstMatch, timeout: 30, in: app), "No answer.")
        XCTAssertTrue(any(app, "agentUserQuote").exists, "The question does not show its passage.")
        XCTAssertFalse(any(app, "pageQuote").exists, "Nothing waits over the composer.")
        XCTAssertTrue(questions(to: server).contains { $0.contains("Explain this passage.") })
        capture("select-explain")
    }

    /// The Reader's own web view has the same items, and the passage comes from it.
    func testAskInTheReader() throws {
        let server = FixtureWordPressServer()
        defer { server.stop() }
        try server.start()
        let app = launch(["-dc-open", server.storyURL, "-dc-fixture-model", server.baseURL] + ReaderFixture.look)
        openReader(in: app)
        menuItem("Ask", selecting: readerText(ReaderFixture.heading, in: app), in: app).tap()
        let quote = any(app, "pageQuote")
        XCTAssertTrue(waitOrDump(quote, timeout: 15, in: app), "The passage is not over the composer.")
        XCTAssertTrue(any(app, "readerControls").exists, "Asking closed the Reader.")
    }
}
