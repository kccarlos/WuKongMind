import XCTest

/// iPhone 13 check of the Your step card (docs/wukongmind/design-your-step.md, build task 8) on a local checkout
/// page, at an accessibility text size (AX5) after typing in the page's own field (keyboard up, then dismissed to reach Continue, as the design says). Run with
/// `scripts/device-check.sh -only-testing:WukongMindUITests/PhysicalDeviceYourStepTests`; screenshots are attached
/// to the result.
final class PhysicalDeviceYourStepTests: DCUITestCase {
    func testCardFitsAndContinueWorksAtAX5() throws {
        let server = FixtureWordPressServer()
        try server.start()
        defer { server.stop() }
        server.toolChatHandler = { messages in
            if messages.contains(where: { ($0["role"] as? String) == "tool" }) {
                return ["message": ["role": "assistant", "content": "Thanks, the payment step is done."], "done": true, "done_reason": "stop"]
            }
            let call: [String: Any] = ["id": "call_run_js", "function": ["name": "run_js", "arguments": ["code": "document.getElementById('cc').focus();"]]]
            return ["message": ["role": "assistant", "content": "", "tool_calls": [call]], "done": true, "done_reason": "stop"]
        }
        let app = launch([
            "-dc-open", server.baseURL + "/checkout/", "-dc-fixture-model", server.baseURL, "-dc-state-debug",
            "-UIPreferredContentSizeCategoryName", UIContentSizeCategory.accessibilityExtraExtraExtraLarge.rawValue
        ])
        let input = app.textFields["agentPromptInput"]
        for _ in 0..<4 where !input.exists {
            showAssistant(in: app)
            _ = input.waitForExistence(timeout: 8)
        }
        XCTAssertTrue(waitOrDump(input, timeout: 10, in: app), "Composer input did not appear")
        input.tap()
        input.typeText("Pay for my order")
        app.buttons["agentSendButton"].tap()

        let card = any(app, "agentYourStepCard")
        XCTAssertTrue(waitOrDump(card, timeout: 30, in: app), "The Your step card did not appear.")
        XCTAssertEqual(card.label, "Your step: Complete the payment")
        XCTAssertTrue(wait(timeout: 5) { self.drawerState(in: app).label == "detent=medium" }, "The drawer is not at medium.")
        capture("your-step-1-card-ax5")

        // The person taps the page's own field above the drawer: the keyboard comes up.
        let field = app.webViews.textFields["Card number"].firstMatch
        XCTAssertTrue(waitForHittable(field), "The card field is not usable above the drawer.")
        field.tap()
        field.typeText("4929000012345678")
        let keyboard = app.keyboards.firstMatch
        XCTAssertTrue(keyboard.waitForExistence(timeout: 10), "The keyboard did not come up.")
        capture("your-step-2-keyboard-up-ax5")

        // The approved design: with the keyboard up the sheet is behind it, so the person dismisses the keyboard
        // (the page's own Done) to reach Continue.
        let done = app.buttons["Done"].firstMatch
        XCTAssertTrue(done.waitForExistence(timeout: 5), "The keyboard has no Done button.")
        done.tap()
        XCTAssertTrue(waitForGone(keyboard, timeout: 10), "The keyboard did not go down.")
        let continueButton = any(app, "agentYourStepContinue")
        XCTAssertTrue(continueButton.waitForExistence(timeout: 10), "Continue is gone with the keyboard down.")
        capture("your-step-3-keyboard-down-ax5")
        XCTAssertTrue(card.exists, "The card is gone after the keyboard went down.")
        // Hit points are not computed for Continue inside the sheet's scroll view ({-1, -1} even when it is on screen), so
        // check where it is: inside the screen and clear of the composer under it. The tap below is the proof it works.
        let window = app.windows.firstMatch.frame
        XCTAssertTrue(window.contains(continueButton.frame), "Continue is cut off by the screen edge: \(continueButton.frame).")
        XCTAssertLessThanOrEqual(continueButton.frame.maxY, input.frame.minY, "Continue is covered by the composer.")
        continueButton.tap()
        XCTAssertTrue(waitForGone(card, timeout: 10), "Continue did not dismiss the card.")
        XCTAssertTrue(any(app, "agentAssistantReply").waitForExistence(timeout: 30), "The run did not resume after Continue.")
        capture("your-step-4-resumed-ax5")
    }
}
