import XCTest

/// A run ends while the person is in another tab: the row above the bar leads to its chat. Its states: `OtherTabRowTests`.
final class OtherTabRowUITests: DCUITestCase {
    func testTheRowOfARunInAnotherTabOpensItsChat() throws {
        let server = FixtureWordPressServer()
        try server.start()
        defer { server.stop() }
        // The model answers only when the person is in the other tab.
        let answerNow = DispatchSemaphore(value: 0)
        defer { answerNow.signal() }
        server.toolChatHandler = { _ in
            _ = answerNow.wait(timeout: .now() + 120)
            return ["message": ["role": "assistant", "content": "The post is about cards."], "done": true, "done_reason": "stop"]
        }

        let app = launch(["-dc-open", server.postURL, "-dc-fixture-model", server.baseURL])
        showAssistant(in: app)
        let input = app.textViews["agentPromptInput"]
        XCTAssertTrue(waitOrDump(input, timeout: 10, in: app), "Composer input did not appear")
        type("What is this about", into: input)
        app.buttons["agentSendButton"].tap()
        XCTAssertTrue(app.buttons["agentStopButton"].waitForExistence(timeout: 10), "The run did not start.")
        closeDrawer(in: app)

        openNewTab(in: app)
        let row = app.buttons["dockOtherTab"]
        XCTAssertFalse(row.exists, "The run goes on: nothing to tell.")

        answerNow.signal()
        XCTAssertTrue(waitOrDump(row, timeout: 30, in: app), "No row about the run in the other tab.")
        XCTAssertTrue(row.label.contains("Answer ready"), row.label)
        captureIfRequested("other-tab-row")
        row.tap()
        XCTAssertTrue(any(app, "agentAssistantReply").waitForExistence(timeout: 15), "The tap did not open the chat.")
        XCTAssertTrue(waitForGone(row, timeout: 10))
    }

    /// Asked on Home: the tab has no site, and its chat opens over Home again.
    func testTheRowOfARunInAnEmptyTabOpensItsChatOverHome() throws {
        let server = FixtureWordPressServer()
        try server.start()
        defer { server.stop() }
        let answerNow = DispatchSemaphore(value: 0)
        defer { answerNow.signal() }
        server.toolChatHandler = { _ in
            _ = answerNow.wait(timeout: .now() + 120)
            return ["message": ["role": "assistant", "content": "The shop by the station."], "done": true, "done_reason": "stop"]
        }

        let app = launch(["-dc-forums-home", "-dc-no-forums", "-dc-fixture-model", server.baseURL])
        let title = app.buttons["browserTitle"]
        XCTAssertTrue(any(app, "home").waitForExistence(timeout: 15) && waitForBarItem(title, timeout: 15))
        tapBarItem(title)
        let field = app.textFields["addressField"]
        XCTAssertTrue(waitOrDump(field, timeout: 5, in: app))
        field.typeText("best ramen in kyoto")
        let ask = app.buttons["addressSuggestion-askAgent"]
        XCTAssertTrue(waitOrDump(ask, timeout: 5, in: app), "No Ask row on Home")
        ask.tap()
        XCTAssertTrue(app.buttons["agentStopButton"].waitForExistence(timeout: 10), "The run did not start.")
        if usesDrawerLayout(app) { closeDrawer(in: app) }

        openNewTab(in: app)
        answerNow.signal()
        let row = app.buttons["dockOtherTab"]
        XCTAssertTrue(waitOrDump(row, timeout: 30, in: app), "No row about the run in the other tab.")
        XCTAssertTrue(row.label.contains("Another tab"), row.label)
        captureIfRequested("other-tab-empty")
        row.tap()
        XCTAssertTrue(any(app, "agentAssistantReply").waitForExistence(timeout: 15), "The tap did not open the chat.")
        XCTAssertTrue(any(app, "home").exists, "Home went away.")
    }

    private func openNewTab(in app: XCUIApplication) {
        let tabs = app.buttons["browserTabsButton"].firstMatch
        XCTAssertTrue(waitForBarItem(tabs, timeout: 10))
        tapBarItem(tabs)
        let newTab = app.buttons["tabOverviewNewTab"]
        XCTAssertTrue(waitOrDump(newTab, timeout: 10, in: app), "No tab overview.")
        newTab.tap()
        XCTAssertTrue(waitForGone(newTab, timeout: 10))
    }
}
