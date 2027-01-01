import XCTest

/// What a widget or a control opens, from a cold launch (`-dc-entry`: runs that widget's intent). The rules: `SystemEntryTests`.
final class EntryPointsUITests: DCUITestCase {
    private let home = ["-dc-forums-home", "-dc-no-forums"]

    private func waitForKeyboard(in field: XCUIElement, _ app: XCUIApplication) {
        XCTAssertTrue(waitOrDump(field, timeout: 30, in: app))
        let focused = expectation(for: NSPredicate(format: "hasKeyboardFocus == 1"), evaluatedWith: field)
        XCTAssertEqual(XCTWaiter().wait(for: [focused], timeout: 30), .completed, "The field has no keyboard.")
    }

    func testSearchIsReadyToType() {
        let app = launch(home + ["-dc-entry", "search"])
        waitForKeyboard(in: app.textFields["addressField"], app)
        capture("entry-search")
    }

    /// With the app lock on: nothing behind the cover, and after the unlock the Agent's box has the keyboard.
    func testAskWaitsForTheUnlockAndIsReadyToType() throws {
        let server = FixtureWordPressServer()
        try server.start()
        defer { server.stop() }
        var requests = 0
        server.toolChatHandler = { _ in requests += 1; return [:] }
        let app = launch(home + ["-dc-fixture-model", server.baseURL, "-dc-entry", "ask",
                                 "-dc-app-lock", "on", "-dc-app-lock-auth", "cancel,pass"])
        let unlock = app.buttons["appLockUnlock"]
        XCTAssertTrue(waitOrDump(unlock, timeout: 30, in: app), "No cover.")
        XCTAssertTrue(waitForHittable(unlock))
        let box = app.textViews["agentPromptInput"].firstMatch
        XCTAssertFalse(box.exists, "The chat opened behind the cover.")
        unlock.tap()
        waitForKeyboard(in: box, app)
        XCTAssertEqual(requests, 0, "Something was sent.")
        capture("entry-ask")
    }
}
