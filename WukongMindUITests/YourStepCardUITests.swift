import XCTest

/// The Your step card (docs/wukongmind/design-your-step.md) on a local checkout page, at the largest accessibility
/// text size: the run hands the `run_js` call to the person, the drawer stays at its medium detent so the card field
/// is usable above it, Continue resumes the run, and what the person typed reaches neither the transcript nor the model.
/// That the audit log holds no code: `YourStepGateTests`; how fields are masked: `ReadPageMaskingTests`.
final class YourStepCardUITests: DCUITestCase {
    func testTheFieldStaysUsableAndContinueResumesWithoutTheTypedValue() throws {
        try skipUnlessPhone("The AI drawer is an iPhone behavior.")
        let typedValue = "4929000012345678"
        let server = FixtureWordPressServer()
        try server.start()
        defer { server.stop() }
        server.toolChatHandler = { messages in
            // The resume text tells the model to read the page again: that read is the one path by which the typed
            // value could reach a request or the transcript.
            let next: (name: String, arguments: [String: Any])? = switch messages.filter({ ($0["role"] as? String) == "tool" }).count {
            case 0: (name: "run_js", arguments: ["code": "document.getElementById('cc').focus();"])
            case 1: (name: "read_page", arguments: [:])
            default: nil
            }
            guard let next else {
                return ["message": ["role": "assistant", "content": "Thanks, the payment step is done."], "done": true, "done_reason": "stop"]
            }
            let call: [String: Any] = ["id": "call_\(next.name)", "function": ["name": next.name, "arguments": next.arguments]]
            return ["message": ["role": "assistant", "content": "", "tool_calls": [call]], "done": true, "done_reason": "stop"]
        }
        let app = launch([
            "-dc-open", server.baseURL + "/checkout/", "-dc-fixture-model", server.baseURL, "-dc-state-debug",
            "-UIPreferredContentSizeCategoryName", UIContentSizeCategory.accessibilityExtraExtraExtraLarge.rawValue
        ])
        showAssistant(in: app)
        let input = app.textViews["agentPromptInput"]
        XCTAssertTrue(waitOrDump(input, timeout: 10, in: app), "Composer input did not appear")
        type("Pay for my order", into: input)
        app.buttons["agentSendButton"].tap()

        let card = any(app, "agentYourStepCard")
        XCTAssertTrue(waitOrDump(card, timeout: 30, in: app), "The Your step card did not appear.")
        XCTAssertEqual(card.label, "Your step: Complete the payment")
        XCTAssertTrue(wait(timeout: 5) { self.drawerState(in: app).label == "detent=medium" }, "The drawer covers the page.")

        // The person types in the page's own field above the drawer.
        let field = app.webViews.textFields["Card number"].firstMatch
        XCTAssertTrue(waitForHittable(field), "The card field is not usable above the drawer.")
        type(typedValue, into: field)
        // The field's value follows the typing with a delay on a slow machine.
        _ = wait(timeout: 30) { field.value as? String == typedValue }
        XCTAssertEqual(field.value as? String, typedValue)

        // The approved design: with the keyboard up the sheet is behind it, so the person dismisses the keyboard
        // (the page's own Done) to reach Continue.
        let keyboard = app.keyboards.firstMatch
        XCTAssertTrue(keyboard.waitForExistence(timeout: 10), "The keyboard did not come up.")
        let done = app.buttons["Done"].firstMatch
        XCTAssertTrue(done.waitForExistence(timeout: 5), "The keyboard has no Done button.")
        done.tap()
        XCTAssertTrue(waitForGone(keyboard, timeout: 10), "The keyboard did not go down.")
        let continueButton = any(app, "agentYourStepContinue")
        XCTAssertTrue(continueButton.waitForExistence(timeout: 10), "Continue is gone with the keyboard down.")
        // Hit points are not computed for Continue inside the sheet's scroll view ({-1, -1} even when it is on screen), so
        // check where it is: inside the screen and clear of the composer under it. The tap below is the proof it works.
        XCTAssertTrue(wait(timeout: 5) {
            app.windows.firstMatch.frame.contains(continueButton.frame) && continueButton.frame.maxY <= input.frame.minY
        }, "Continue is cut off or under the composer: \(continueButton.frame), composer \(input.frame).")
        // By its place: XCUITest refuses `tap()` on a button whose label takes two lines here.
        continueButton.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
        XCTAssertTrue(waitForGone(card, timeout: 10), "Continue did not dismiss the card.")
        XCTAssertTrue(any(app, "agentAssistantReply").waitForExistence(timeout: 30), "The run did not resume after Continue.")

        let sent = server.requests.filter { $0.path == "/api/chat" }.map { String(decoding: $0.body, as: UTF8.self) }
        XCTAssertFalse(sent.contains { $0.contains(typedValue) }, "The typed value reached a model request.")
        XCTAssertTrue(sent.contains { $0.contains("your tool call was not run") }, "The model did not get the resume text.")
        XCTAssertTrue(sent.contains { $0.contains("value=[masked]") }, "The read after Continue did not reach the model with the field masked.")
        XCTAssertEqual(app.staticTexts.matching(label(contains: typedValue)).count, 0, "The typed value is in the transcript.")
    }
}
