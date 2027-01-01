import XCTest

/// Continue on a saved answer: its question and answer are the chat of a new tab, ready for the next question.
final class ContinueAnswerUITests: DCUITestCase {
    func testContinuePutsTheSavedAnswerIntoTheChat() throws {
        let app = launch(["-dc-sample", "-dc-open-saved-answer"])
        XCTAssertTrue(waitOrDump(any(app, "savedAnswerView"), timeout: 20, in: app), "The saved answer did not open.")
        let button = app.buttons["savedAnswerContinue"]
        XCTAssertTrue(waitForHittable(button), "No Continue button.")
        button.tap()
        XCTAssertTrue(waitForGone(any(app, "savedAnswerView"), timeout: 10), "History stayed open.")
        XCTAssertTrue(waitOrDump(any(app, "agentAssistantReply"), timeout: 20, in: app), "The answer is not in the chat.")
        let answer = app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'soldered eMMC storage'")).firstMatch
        XCTAssertTrue(answer.exists, "Another answer is in the chat.")
        XCTAssertTrue(waitForHittable(any(app, "agentPromptInput")), "There is nowhere to ask on.")
    }
}
