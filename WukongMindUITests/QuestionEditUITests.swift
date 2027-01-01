import XCTest

/// Long press on a sent question, Edit, and the send that replaces it. What the model gets: `QuestionEditTests`.
final class QuestionEditUITests: DCUITestCase {
    private var server: FixtureWordPressServer!

    override func setUpWithError() throws {
        try super.setUpWithError()
        server = FixtureWordPressServer()
        try server.start()
        server.toolChatHandler = { messages in
            let last = messages.last { ($0["role"] as? String) == "user" }?["content"] as? String ?? ""
            let answer = last.hasSuffix("high tide") ? "Low water is at six." : "The next ferry leaves at nine."
            return ["message": ["role": "assistant", "content": answer], "done": true, "done_reason": "stop"]
        }
    }

    override func tearDown() {
        server?.stop()
        super.tearDown()
    }

    func testAnEditedQuestionTakesThePlaceOfTheOldOne() throws {
        let app = launch(["-dc-open", server.postURL, "-dc-fixture-model", server.baseURL, "-dc-drawer-detent", "large"])
        showAssistant(in: app)
        let input = app.textViews["agentPromptInput"]
        XCTAssertTrue(waitOrDump(input, timeout: 30, in: app))
        type("When is high tide", into: input)
        app.buttons["agentSendButton"].tap()
        XCTAssertTrue(waitOrDump(app.staticTexts["Low water is at six."].firstMatch, timeout: 40, in: app), "No answer.")

        let question = app.staticTexts.matching(identifier: "agentUserMessage").firstMatch
        XCTAssertTrue(waitForHittable(question))
        type("Something else", into: input)
        question.press(forDuration: 1)
        let edit = app.buttons["editQuestion"]
        XCTAssertTrue(waitOrDump(edit, timeout: 10, in: app), "No Edit in the menu.")
        XCTAssertTrue(app.buttons["Select Text"].exists, "The text of the question cannot be selected any more.")
        capture("edit-menu")
        edit.tap()
        XCTAssertTrue(waitOrDump(any(app, "questionEditNote"), timeout: 10, in: app), "The box does not say what an edit does.")
        XCTAssertEqual(input.value as? String, "When is high tide")
        XCTAssertFalse(any(app, "composerAdd").exists, "The question keeps its own tabs.")
        capture("edit-box")
        type(" and the ferry", into: input)
        app.buttons["agentSendButton"].tap()

        XCTAssertTrue(waitOrDump(app.staticTexts["The next ferry leaves at nine."].firstMatch, timeout: 40, in: app), "No new answer.")
        XCTAssertEqual(app.staticTexts.matching(identifier: "agentUserMessage").count, 1)
        XCTAssertEqual(question.label, "When is high tide and the ferry")
        XCTAssertFalse(app.staticTexts["Low water is at six."].exists, "The old answer stayed.")
        XCTAssertFalse(any(app, "questionEditNote").exists)
        XCTAssertEqual(input.value as? String, "Something else", "What was in the box before did not come back.")
        XCTAssertFalse(try XCTUnwrap(server.modelRequests.last).contains("Low water"), "The model still reads the old answer.")
        capture("edit-answer")
    }
}
