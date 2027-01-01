import XCTest

/// A notice about a run, through the system: the offer on the first return, the person leaves, the run asks for a yes,
/// and a tap on the notice shows its card. The states and the words: `RunNoticesTests`.
final class RunNoticesUITests: DCUITestCase {
    private let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")

    func testTheNoticeOfAWaitingRunOpensItsCard() throws {
        let server = FixtureWordPressServer()
        try server.start()
        defer { server.stop() }
        // The model answers only when the app is away.
        let askNow = DispatchSemaphore(value: 0)
        defer { askNow.signal() }
        let target = server.baseURL + "/wp-json/"
        server.toolChatHandler = { messages in
            if messages.contains(where: { ($0["role"] as? String) == "tool" }) {
                return ["message": ["role": "assistant", "content": "Not sent."], "done": true, "done_reason": "stop"]
            }
            _ = askNow.wait(timeout: .now() + 120)
            let call: [String: Any] = ["id": "call_post", "function": ["name": "http_request", "arguments": ["method": "POST", "url": target]]]
            return ["message": ["role": "assistant", "content": "", "tool_calls": [call]], "done": true, "done_reason": "stop"]
        }

        let app = launch(["-dc-open", server.postURL, "-dc-fixture-model", server.baseURL, "-dc-run-notices-offer"])
        showAssistant(in: app)
        let input = app.textViews["agentPromptInput"]
        XCTAssertTrue(waitOrDump(input, timeout: 10, in: app), "Composer input did not appear")
        type("Post a request", into: input)
        app.buttons["agentSendButton"].tap()
        XCTAssertTrue(app.buttons["agentStopButton"].waitForExistence(timeout: 10), "The run did not start.")

        leave(app)
        app.activate()
        let offer = app.alerts["Tell you when a task ends?"]
        XCTAssertTrue(waitOrDump(offer, timeout: 15, in: app), "No offer on the return to a run that was going.")
        capture("run-notices-offer")
        offer.buttons["Turn on"].tap()
        // iOS asks once per install.
        let allow = springboard.alerts.buttons["Allow"]
        if allow.waitForExistence(timeout: 10) { allow.tap() }
        XCTAssertTrue(waitForGone(springboard.alerts.firstMatch, timeout: 10))

        leave(app)
        askNow.signal()
        let notice = springboard.descendants(matching: .any)
            .matching(NSPredicate(format: "label CONTAINS 'The task needs you before it can go on.'")).firstMatch
        XCTAssertTrue(notice.waitForExistence(timeout: 30), "No notice.")
        capture("run-notices-banner")
        notice.tap()
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 15), "The tap did not open the app.")
        XCTAssertTrue(waitOrDump(app.buttons["agentConfirmDeny"], timeout: 15, in: app), "The tap did not show the card.")
    }

    private func leave(_ app: XCUIApplication) {
        XCUIDevice.shared.press(.home)
        XCTAssertTrue(wait(timeout: 15) { app.state == .runningBackground || app.state == .runningBackgroundSuspended }, "The app did not leave.")
    }
}
