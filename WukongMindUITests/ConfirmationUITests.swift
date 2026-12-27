import XCTest

/// Agreeing to a send and a delete on the page, in the real card (docs/wukongmind/design-spoken-confirmation.md). The rules, the words and the
/// five seconds: `SpokenConfirmationTests` and `ConfirmationDeskTests`.
final class ConfirmationUITests: DCUITestCase {
    private func launchCards(onVoice: Bool = false, _ extra: [String] = []) -> XCUIApplication {
        launch(["-dc-browse-debug", "-dc-bar-morph-fixture", "long", "-dc-bar", "automatic", "-dc-voice-fake",
                "-dc-test-present", onVoice ? "act-cards-on-voice" : "act-cards", "-dc-test-present-after", "1"] + extra)
    }

    private func toast(_ words: String, in app: XCUIApplication) -> XCUIElement { app.staticTexts[words].firstMatch }

    func testAYesCanBeHeldBackAndElseGoesAhead() throws {
        try skipUnlessPhone("The card over the page is an iPhone behavior.")
        let app = launchCards()
        let yes = app.buttons["agentActYes"], back = app.buttons["agentHoldBack"]
        XCTAssertTrue(waitOrDump(yes, timeout: 30, in: app), "The card did not come up.")
        XCTAssertEqual(any(app, "agentActHeading").label, "Send to Trip planning?")
        XCTAssertEqual(any(app, "agentActSite").label, "forum.example.org")
        XCTAssertEqual(any(app, "agentActText").label, "Trip budget: 1,200 EUR.\nWho books the train?")
        XCTAssertTrue(wait(timeout: 5) { yes.isEnabled }, "The buttons never take a tap.")
        captureIfRequested("card")
        yes.tap()
        XCTAssertTrue(back.waitForExistence(timeout: 3), "Nothing can hold it back.")
        XCTAssertFalse(yes.exists)
        captureIfRequested("holding")
        back.tap()
        XCTAssertTrue(toast("Held back. Nothing was done.", in: app).waitForExistence(timeout: 5), "Nobody says that nothing was sent.")
        XCTAssertFalse(toast("Test: went ahead", in: app).exists)

        // The next card, a delete: left alone it goes ahead.
        XCTAssertTrue(wait(timeout: 20) { self.any(app, "agentActHeading").label == "Delete Trip planning?" && yes.isEnabled }, "The next card did not come up.")
        captureIfRequested("delete")
        yes.tap()
        XCTAssertTrue(back.waitForExistence(timeout: 3))
        XCTAssertTrue(toast("Test: went ahead", in: app).waitForExistence(timeout: 20), "The five seconds never end.")
        XCTAssertTrue(waitForGone(back, timeout: 10))
    }

    /// The card is higher than its room: the button that takes the yes back comes up by itself.
    func testHoldingBackIsInSightAtTheLargestText() throws {
        try skipUnlessPhone("The card over the page is an iPhone behavior.")
        let app = launchCards(["-dc-confirmation-hold", "40", "-UIPreferredContentSizeCategoryName", UIContentSizeCategory.accessibilityExtraExtraExtraLarge.rawValue])
        let yes = app.buttons["agentActYes"], back = app.buttons["agentHoldBack"], bottom = app.frame.maxY
        XCTAssertTrue(waitOrDump(yes, timeout: 30, in: app), "The card did not come up.")
        XCTAssertTrue(wait(timeout: 5) { yes.isEnabled })
        for _ in 0..<12 where yes.frame.maxY > bottom - 30 { app.swipeUp(velocity: .slow) }
        yes.tap()
        XCTAssertTrue(back.waitForExistence(timeout: 3))
        XCTAssertTrue(wait(timeout: 3) { back.frame.maxY < bottom }, "Below the edge: \(back.frame)")
        captureIfRequested("holding-largest")
        back.tap()
        XCTAssertTrue(toast("Held back. Nothing was done.", in: app).waitForExistence(timeout: 5))
    }

    /// The card is down again: the slide to the left holds back, and voice goes on.
    func testTheSlideHoldsBackAndVoiceGoesOn() throws {
        try skipUnlessPhone("The iPhone bar.")
        let app = launchCards(onVoice: true, ["-dc-confirmation-hold", "40"])
        let title = app.buttons["browserTitle"], band = any(app, "voiceBand"), yes = app.buttons["agentActYes"]
        XCTAssertTrue(waitForBarItem(title, timeout: 15))
        tapBarItem(app.buttons["aiButton"])
        // It comes once voice listens.
        XCTAssertTrue(waitOrDump(yes, timeout: 30, in: app), "Voice did not start, or the card did not come up.")
        XCTAssertTrue(wait(timeout: 5) { yes.isEnabled })
        yes.tap()
        XCTAssertTrue(app.buttons["agentHoldBack"].waitForExistence(timeout: 3))
        captureIfRequested("holding-voice")
        any(app, "agentActHeading").coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.1))
            .press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.99)), withVelocity: .fast, thenHoldForDuration: 0)
        XCTAssertTrue(waitForGone(app.buttons["agentHoldBack"], timeout: 10), "The card did not go down.")
        XCTAssertTrue(wait(timeout: 5) { band.label.hasPrefix("holding") }, band.label)
        captureIfRequested("holding-bar")
        XCTAssertTrue(waitForBarItem(title, timeout: 10))
        let start = title.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: -160, dy: 0)), withVelocity: .default, thenHoldForDuration: 0.2)
        XCTAssertTrue(toast("Held back. Nothing was done.", in: app).waitForExistence(timeout: 5), "The slide did not hold back.")
        XCTAssertTrue(band.exists, "The slide ended voice.")
        XCTAssertFalse(toast("Test: went ahead", in: app).exists)
    }
}
