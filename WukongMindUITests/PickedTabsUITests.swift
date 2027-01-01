import XCTest

/// Open tabs in one question: the "+" in the box, the list, the chips and the send. What is sent: `PickedTabsTests`.
final class PickedTabsUITests: DCUITestCase {
    private var server: FixtureWordPressServer!

    override func setUpWithError() throws {
        try super.setUpWithError()
        server = FixtureWordPressServer()
        try server.start()
        // Reads the tab it was told about, then answers.
        server.toolChatHandler = { messages in
            let asked = messages.compactMap { $0["content"] as? String }.joined()
            guard !messages.contains(where: { ($0["role"] as? String) == "tool" }),
                  let id = asked.range(of: #"(?<=\n)t\d+(?=: Trip notes)"#, options: .regularExpression) else {
                return ["message": ["role": "assistant", "content": "Both are about a trip."], "done": true, "done_reason": "stop"]
            }
            let call: [String: Any] = ["id": "call_1", "function": ["name": "tabs", "arguments": ["action": "read", "tab_id": String(asked[id])]]]
            return ["message": ["role": "assistant", "content": "", "tool_calls": [call]], "done": true, "done_reason": "stop"]
        }
    }

    override func tearDown() {
        server?.stop()
        super.tearDown()
    }

    private func open(_ extra: [String] = []) -> XCUIApplication {
        let app = launch([
            "-dc-open", server.postURL, "-dc-open-also", server.baseURL + "/approval/", "-dc-open-also", server.baseURL + "/checkout/",
            "-dc-fixture-model", server.baseURL
        ] + extra)
        showAssistant(in: app)
        XCTAssertTrue(waitOrDump(any(app, "composerAdd"), timeout: 30, in: app), "No + in the box.")
        return app
    }

    private func row(_ title: String, in app: XCUIApplication) -> XCUIElement {
        app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'tabPicker-' AND label CONTAINS %@", title)).firstMatch
    }

    private func chip(_ title: String, in app: XCUIApplication) -> XCUIElement {
        app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'pickedTab-' AND label CONTAINS %@", title)).firstMatch
    }

    func testPickedTabsGoWithTheQuestionAndAreReadAfterIt() throws {
        let app = open()
        any(app, "composerAdd").tap()
        XCTAssertTrue(waitOrDump(row("Trip notes", in: app), timeout: 20, in: app), "The other tab is not in the list.")
        XCTAssertTrue(any(app, "tabPickerCurrent").exists, "The tab in front is not shown as part of the question.")
        row("Trip notes", in: app).tap()
        XCTAssertTrue(wait(timeout: 5) { row("Trip notes", in: app).isSelected }, "The tap did not tick the tab.")
        let other = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'tabPicker-t' AND NOT label CONTAINS 'Trip notes'")).firstMatch
        XCTAssertTrue(other.exists)
        other.tap()
        capture("tabs-list")
        app.buttons["tabPickerDone"].firstMatch.tap()

        let chips = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'pickedTab-'"))
        XCTAssertTrue(waitOrDump(chip("Trip notes", in: app), timeout: 10, in: app), "No chip over the box.")
        XCTAssertEqual(chips.count, 2)
        capture("tabs-chips")
        chips.matching(NSPredicate(format: "NOT label CONTAINS 'Trip notes'")).firstMatch.tap()
        XCTAssertTrue(wait(timeout: 5) { chips.count == 1 }, "A tap did not take the tab out.")
        XCTAssertEqual(server.modelRequests, [], "Nothing goes out before the person sends.")

        type("Compare these", into: app.textViews["agentPromptInput"])
        app.buttons["agentSendButton"].tap()
        XCTAssertTrue(waitOrDump(app.staticTexts["Both are about a trip."].firstMatch, timeout: 40, in: app), "No answer.")
        XCTAssertFalse(any(app, "pickedTabs").exists, "The chips stayed after the send.")
        XCTAssertTrue(any(app, "agentUserTabs").exists, "The question does not show its tabs.")
        capture("tabs-answer")
        let requests = server.modelRequests
        XCTAssertFalse(try XCTUnwrap(requests.first).contains("walk to the harbour"), "Page text went out with the question.")
        XCTAssertTrue(try XCTUnwrap(requests.last).contains("walk to the harbour"), "The picked tab was not read.")
    }

    func testAnAtSignOpensTheListAndGoesWithThePick() throws {
        let app = open()
        let input = app.textViews["agentPromptInput"]
        type("Compare with @", into: input)
        XCTAssertTrue(waitOrDump(row("Trip notes", in: app), timeout: 20, in: app), "@ did not open the list.")
        row("Trip notes", in: app).tap()
        app.buttons["tabPickerDone"].firstMatch.tap()
        XCTAssertTrue(waitOrDump(chip("Trip notes", in: app), timeout: 10, in: app), "No chip over the box.")
        XCTAssertEqual((input.value as? String)?.trimmingCharacters(in: .whitespaces), "Compare with")
        capture("tabs-at-sign")
    }
}
