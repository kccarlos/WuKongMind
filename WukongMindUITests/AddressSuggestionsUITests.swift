import XCTest

/// The two address-bar journeys into the Agent (docs/wukongmind/design-motion.md §3 and §4): a typed question
/// starts a run, and with AI consent undecided the consent page comes first. Which rows show and what Return runs
/// are AddressInputTests and BookmarkSuggestionTests.
final class AddressSuggestionsUITests: DCUITestCase {
    private var server: FixtureWordPressServer!

    override func setUpWithError() throws {
        try super.setUpWithError()
        server = FixtureWordPressServer()
        try server.start()
    }

    override func tearDown() {
        server?.stop()
        super.tearDown()
    }

    private func openAddressField(in app: XCUIApplication) -> XCUIElement {
        let title = app.buttons["browserTitle"]
        XCTAssertTrue(waitForBarItem(title, timeout: 15), "browserTitle did not appear")
        XCTAssertTrue(waitForHittable(title, timeout: 5), "browserTitle not hittable")
        tapBarItem(title)
        let field = app.textFields["addressField"]
        XCTAssertTrue(waitOrDump(field, timeout: 5, in: app), "addressField did not appear")
        return field
    }

    /// Typing a question on a page shows "Ask the Agent" without sending any
    /// request while typing; pressing Return opens the panel and starts the run
    /// (`aiButton` reads "Working").
    func testQuestionTypingSendsNoRequestAndReturnStartsAgent() throws {
        try skipUnlessPhone("Motion task 5 iPhone address suggestions")
        var chatRequests = 0
        server.toolChatHandler = { messages in
            chatRequests += 1
            let toolResults = messages.filter { ($0["role"] as? String) == "tool" }.count
            if toolResults == 0 {
                let call: [String: Any] = [
                    "id": "call_wait_m5",
                    "function": ["name": "wait_for", "arguments": ["ms": 8_000]]
                ]
                return ["message": ["role": "assistant", "content": "", "tool_calls": [call]], "done": true, "done_reason": "stop"]
            }
            return ["message": ["role": "assistant", "content": "Done checking."], "done": true, "done_reason": "stop"]
        }

        let app = launch(["-dc-open", server.postURL, "-dc-fixture-model", server.baseURL, "-dc-seed-forums"])
        let field = openAddressField(in: app)

        // Home shows while the page URL is unchanged.
        XCTAssertTrue(any(app, "home").waitForExistence(timeout: 5), "Home must show before typing")

        // Type a question WITHOUT pressing Return: suggestions replace Home and zero model requests fire.
        field.typeText("what is this page about?")
        let askRow = app.buttons["addressSuggestion-askAgent"]
        let webRow = app.buttons["addressSuggestion-webSearch"]
        XCTAssertTrue(waitOrDump(askRow, timeout: 5, in: app), "Ask the Agent suggestion row did not appear")
        XCTAssertTrue(webRow.exists, "Search the web row should follow Ask the Agent")
        XCTAssertFalse(any(app, "home").exists, "Suggestions must replace Home while typing")
        capture("address-suggestions-ask-agent")

        XCTAssertEqual(chatRequests, 0, "No AI request may leave the device while typing")

        // Press Return: closes overlay, opens panel, starts the run.
        field.typeText("\n")
        XCTAssertTrue(waitOrDump(any(app, "drawerHeader"), timeout: 10, in: app), "AI drawer did not open on Return")

        // Dismiss the drawer while wait_for is running: aiButton reads "Working".
        closeDrawer(in: app)
        let aiButton = app.buttons["aiButton"]
        XCTAssertTrue(waitOrDump(aiButton, timeout: 5, in: app), "aiButton missing")
        XCTAssertTrue(
            wait(timeout: 5) { (aiButton.value as? String)?.contains("Working") == true },
            "Expected aiButton value 'Working' while running, got: \(aiButton.value ?? "")"
        )
        XCTAssertGreaterThanOrEqual(chatRequests, 1, "Model request should have started after Return")
    }

    /// With AI consent undecided (App Store task 2), asking the Agent from the
    /// address bar shows the full-screen AI consent page first before running.
    func testAskAgentFromAddressBarShowsConsentPageFirstWhenUndecided() throws {
        try skipUnlessPhone("Motion task 5 iPhone address suggestions + consent order")
        let app = launch(["-dc-sample", "-dc-page-state", "topic", "-dc-drawer-first-run", "-dc-ask-ai-consent", "-dc-drop-first-cover"])

        let field = openAddressField(in: app)
        field.typeText("summarize this topic\n")

        let consentPage = any(app, "aiConsentPage")
        XCTAssertTrue(waitOrDump(consentPage, timeout: 10, in: app), "AI consent page must show first when consent is undecided")
        capture("address-ask-agent-consent")

        app.buttons["aiConsentAllow"].tap()
        XCTAssertTrue(waitForGone(consentPage, timeout: 10), "Allow did not dismiss the consent page")
        XCTAssertTrue(any(app, "drawerHeader").waitForExistence(timeout: 10), "AI drawer should remain open after Allow")
    }
}
