import XCTest

/// The Your step card (docs/wukongmind/design-your-step.md, build task 4) on a local checkout page: the run hands
/// the `run_js` call to the person, the drawer drops to its medium detent so the card field stays usable above it,
/// Continue resumes the run, and what the person typed into the page reaches neither the transcript, the model nor
/// the audit log.
final class YourStepCardUITests: DCUITestCase {
    private var server: FixtureWordPressServer!
    /// Typed into the page's own field; it must appear nowhere the Agent or the app records.
    private let sentinel = "4929000012345678"

    override func setUpWithError() throws {
        try super.setUpWithError()
        server = FixtureWordPressServer()
        try server.start()
        server.toolChatHandler = { messages in
            // The resume text tells the model to read the page again: that read is the one path by which the typed
            // value could reach a request, the transcript or the audit log.
            let name: String? = switch messages.filter({ ($0["role"] as? String) == "tool" }).count {
            case 0: "run_js"
            case 1: "read_page"
            default: nil
            }
            if let name {
                let arguments: [String: Any] = name == "run_js" ? ["code": "document.getElementById('cc').focus();"] : [:]
                let call: [String: Any] = ["id": "call_\(name)", "function": ["name": name, "arguments": arguments]]
                return ["message": ["role": "assistant", "content": "", "tool_calls": [call]], "done": true, "done_reason": "stop"]
            }
            return ["message": ["role": "assistant", "content": "Thanks, the payment step is done."], "done": true, "done_reason": "stop"]
        }
    }

    override func tearDown() {
        server?.stop()
        super.tearDown()
    }

    private func sendPrompt(_ prompt: String, in app: XCUIApplication) {
        let input = app.textFields["agentPromptInput"]
        for _ in 0..<4 where !input.exists {
            showAssistant(in: app)
            _ = input.waitForExistence(timeout: 8)
        }
        XCTAssertTrue(waitOrDump(input, timeout: 10, in: app), "Composer input did not appear")
        input.tap()
        input.typeText(prompt)
        app.buttons["agentSendButton"].tap()
    }

    /// XCUITest's own tap: with the keyboard up from typing in the page it reports Continue not hittable and scrolls to it on its retry.
    private func tapContinue(_ button: XCUIElement) {
        XCTAssertTrue(button.waitForExistence(timeout: 10), "Continue did not show.")
        button.tap()
    }

    /// The card shows at the medium detent with the field usable above it, Continue resumes, and the typed value
    /// is in the page only.
    func testCardShowsContinueResumesAndTheTypedValueStaysOnThePage() throws {
        try skipUnlessPhone("The AI drawer is an iPhone behavior.")
        let app = launch(["-dc-open", server.baseURL + "/checkout/", "-dc-fixture-model", server.baseURL, "-dc-state-debug"])
        sendPrompt("Pay for my order", in: app)

        let card = any(app, "agentYourStepCard")
        XCTAssertTrue(waitOrDump(card, timeout: 30, in: app), "The Your step card did not appear.")
        XCTAssertEqual(card.label, "Your step: Complete the payment")
        XCTAssertTrue(any(app, "agentYourStepContinue").exists)
        XCTAssertFalse(any(app, "agentConfirmDeny").exists, "A Your step has no Don't allow.")
        XCTAssertEqual(drawerState(in: app).label, "detent=medium")

        // The person types in the page's own field, above the drawer.
        let field = app.webViews.textFields["Card number"].firstMatch
        XCTAssertTrue(waitForHittable(field), "The card field is not usable above the drawer.")
        field.tap()
        field.typeText(sentinel)
        XCTAssertEqual(field.value as? String, sentinel)

        let continueButton = any(app, "agentYourStepContinue")
        tapContinue(continueButton)
        XCTAssertTrue(waitForGone(card, timeout: 10), "Continue did not dismiss the card.")
        XCTAssertTrue(any(app, "agentAssistantReply").waitForExistence(timeout: 30), "The run did not resume after Continue.")

        // The model never saw the value, and it is not in the drawer's text.
        let sent = server.requests.filter { $0.path == "/api/chat" }.map { String(decoding: $0.body, as: UTF8.self) }
        XCTAssertFalse(sent.isEmpty)
        XCTAssertFalse(sent.contains { $0.contains(sentinel) }, "The typed value reached a model request.")
        XCTAssertTrue(sent.contains { $0.contains("your tool call was not run") }, "The model did not get the resume text.")
        // The page was read after Continue, with the field filled in: the value is masked in what the model got.
        XCTAssertTrue(sent.contains { $0.contains("value=[masked]") }, "The read after Continue did not reach the model with the field masked.")
        XCTAssertEqual(app.staticTexts.matching(label(contains: sentinel)).count, 0, "The typed value is in the transcript.")
    }

    /// The audit log's step for the handed-over call holds neither the code nor the typed value.
    func testAuditLogHoldsNeitherTheCodeNorTheTypedValue() throws {
        try skipUnlessPhone("The AI drawer is an iPhone behavior.")
        let app = launch(["-dc-open", server.baseURL + "/checkout/", "-dc-fixture-model", server.baseURL])
        sendPrompt("Pay for my order", in: app)
        let continueButton = any(app, "agentYourStepContinue")
        XCTAssertTrue(waitOrDump(continueButton, timeout: 30, in: app), "The Your step card did not appear.")
        let field = app.webViews.textFields["Card number"].firstMatch
        XCTAssertTrue(waitForHittable(field))
        field.tap()
        field.typeText(sentinel)
        tapContinue(continueButton)
        XCTAssertTrue(any(app, "agentAssistantReply").waitForExistence(timeout: 30))

        app.terminate()
        let relaunched = launch(["-dc-open", server.baseURL + "/checkout/", "-dc-show-settings", "agent"])
        XCTAssertTrue(waitOrDump(any(relaunched, "browserAgentMaxSteps"), timeout: 20, in: relaunched), "Settings did not open on the Agent page.")
        let row = relaunched.buttons["settingsRow-auditLog"]
        for _ in 0..<10 where !row.exists || !row.isHittable { relaunched.swipeUp() }
        XCTAssertTrue(row.isHittable, "The audit log row did not appear.")
        row.tap()
        let task = relaunched.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'auditTaskRow-'")).firstMatch
        XCTAssertTrue(waitOrDump(task, timeout: 10, in: relaunched), "The audit log has no task.")
        task.tap()
        XCTAssertTrue(waitOrDump(any(relaunched, "auditStepRow-1"), timeout: 10, in: relaunched), "The audit log has no step for the handed-over call.")
        XCTAssertTrue(waitOrDump(any(relaunched, "auditStepRow-2"), timeout: 10, in: relaunched), "The audit log has no step for the read after Continue.")
        for needle in [sentinel, "getElementById"] {
            XCTAssertEqual(relaunched.staticTexts.matching(label(contains: needle)).count, 0, "The audit log holds \(needle).")
        }
    }

    /// At an accessibility text size the drawer would open large; a pending Your step keeps it at medium.
    func testAccessibilityTextSizeKeepsTheDrawerAtMediumWhileTheCardIsPending() throws {
        try skipUnlessPhone("The AI drawer is an iPhone behavior.")
        let app = launch([
            "-dc-open", server.baseURL + "/checkout/", "-dc-fixture-model", server.baseURL, "-dc-state-debug",
            "-UIPreferredContentSizeCategoryName", UIContentSizeCategory.accessibilityExtraLarge.rawValue
        ])
        sendPrompt("Pay for my order", in: app)
        XCTAssertTrue(waitOrDump(any(app, "agentYourStepCard"), timeout: 30, in: app), "The Your step card did not appear.")
        XCTAssertTrue(wait(timeout: 5) { self.drawerState(in: app).label == "detent=medium" }, "The drawer covers the page at an accessibility size.")
    }
}
