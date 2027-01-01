import XCTest

/// Listen, Copy and Share on Agent answers, with the silent speech engine (`-dc-podcast-fake`).
final class AnswerActionsUITests: DCUITestCase {
    private func listenButton(in app: XCUIApplication) -> XCUIElement {
        app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'readAloud-answer-'")).firstMatch
    }

    func testAnAnswerInTheChatIsReadAloud() throws {
        let app = launch([
            "-dc-sample", "-dc-podcast-fake", "-dc-browser-agent-fixture-page", "-dc-browser-agent-demo", "next-steps",
            "-dc-drawer-detent", "large"
        ])
        showAssistant(in: app)
        XCTAssertTrue(waitOrDump(any(app, "agentAssistantReply"), timeout: 30, in: app), "No answer.")
        let listen = listenButton(in: app)
        XCTAssertTrue(reveal(listen, in: app), "The answer has no Listen button.")
        XCTAssertEqual(listen.label, "Read aloud")
        listen.tap()
        XCTAssertTrue(wait(timeout: 20) { listen.label == "Pause" }, "Listen did not start: \(listen.label).")
        XCTAssertTrue(app.buttons["agentAnswerMenu"].firstMatch.isHittable)
        XCTAssertTrue(waitOrDump(app.buttons["readAloudForward"], timeout: 20, in: app), "No controls under the answer.")
    }

    /// Messages stalls on a long text, so a long answer leaves the chat as a file too.
    func testALongAnswerInTheChatIsSharedAsAFile() throws {
        let app = launch([
            "-dc-sample", "-dc-browser-agent-fixture-page", "-dc-browser-agent-demo", "long-answer",
            "-dc-drawer-detent", "large"
        ])
        showAssistant(in: app)
        let menu = app.buttons["agentAnswerMenu"].firstMatch
        XCTAssertTrue(waitOrDump(menu, timeout: 30, in: app) && reveal(menu, in: app), "No answer menu.")
        menu.tap()
        XCTAssertTrue(waitForHittable(app.buttons["Share"]), "No Share.")
        app.buttons["Share"].tap()
        let sheet = app.otherElements["ActivityListView"]
        XCTAssertTrue(waitOrDump(sheet, timeout: 20, in: app), "No share sheet.")
        let file = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'wukongmind-answer'")).firstMatch
        XCTAssertTrue(waitOrDump(file, timeout: 10, in: app), "The text itself is shared, not a file.")
    }

    func testASavedAnswerIsReadAloudCopiedAndShared() throws {
        let app = launch(["-dc-sample", "-dc-podcast-fake", "-dc-open-saved-answer"])
        XCTAssertTrue(waitOrDump(any(app, "savedAnswerView"), timeout: 20, in: app), "The saved answer did not open.")
        let listen = listenButton(in: app)
        XCTAssertTrue(waitForHittable(listen), "The saved answer has no Listen button.")
        listen.tap()
        XCTAssertTrue(wait(timeout: 20) { listen.label == "Pause" }, "Listen did not start: \(listen.label).")
        XCTAssertTrue(waitOrDump(app.buttons["readAloudForward"], timeout: 20, in: app), "No controls for the reading.")

        app.buttons["savedAnswerMenu"].tap()
        XCTAssertTrue(waitOrDump(app.buttons["Copy"], timeout: 5, in: app), "No Copy.")
        XCTAssertTrue(app.buttons["Share"].exists, "No Share.")
        app.buttons["Copy"].tap()
        XCTAssertTrue(waitForGone(app.buttons["Copy"], timeout: 5))

        XCTAssertTrue(waitForHittable(app.buttons["savedAnswerMenu"]))
        app.buttons["savedAnswerMenu"].tap()
        XCTAssertTrue(waitForHittable(app.buttons["Share"]), "No Share.")
        app.buttons["Share"].tap()
        XCTAssertTrue(waitOrDump(app.otherElements["ActivityListView"], timeout: 20, in: app), "No share sheet.")
    }

    func testAnOrdinaryPagesAnswerListsItsSourcesAndOpensOne() throws {
        let app = launch(["-dc-sample", "-dc-open-saved-answer", "page"])
        XCTAssertTrue(waitOrDump(any(app, "savedAnswerView"), timeout: 20, in: app), "The saved answer did not open.")
        let second = app.buttons["Source 2: City budget 2027"]
        XCTAssertTrue(reveal(second, in: app), "The cited page is not listed.")
        XCTAssertTrue(app.buttons["Source 1: Harbour timetable"].exists)
        second.tap()
        XCTAssertTrue(waitForGone(any(app, "savedAnswerView"), timeout: 10), "History stayed open.")
    }
}
