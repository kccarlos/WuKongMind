import XCTest

/// The bar's AI button tells what a run does while the drawer is closed, through one real run: Working, Needs your
/// answer, Answer ready, and nothing once it was seen. The words and the state table: `AgentRingStateTests`.
final class AgentRingUITests: DCUITestCase {
    func testTheClosedDrawersButtonFollowsTheRun() throws {
        try skipUnlessPhone("The iPhone bar's AI button.")
        let server = FixtureWordPressServer()
        try server.start()
        defer { server.stop() }
        // The model answers only when the test says so: no clock, so a slow drawer close cannot miss a state.
        let askNow = DispatchSemaphore(value: 0), finishNow = DispatchSemaphore(value: 0)
        defer { askNow.signal(); finishNow.signal() }
        let target = server.baseURL + "/wp-json/"
        server.toolChatHandler = { messages in
            if messages.contains(where: { ($0["role"] as? String) == "tool" }) {
                _ = finishNow.wait(timeout: .now() + 60)
                return ["message": ["role": "assistant", "content": "Not sent."], "done": true, "done_reason": "stop"]
            }
            _ = askNow.wait(timeout: .now() + 60)
            let call: [String: Any] = ["id": "call_post", "function": ["name": "http_request", "arguments": ["method": "POST", "url": target]]]
            return ["message": ["role": "assistant", "content": "", "tool_calls": [call]], "done": true, "done_reason": "stop"]
        }

        let app = launch(["-dc-open", server.postURL, "-dc-fixture-model", server.baseURL])
        let aiButton = app.buttons["aiButton"]
        func reads(_ words: String) -> Bool { wait(timeout: 15) { (aiButton.value as? String)?.contains(words) == true } }
        showAssistant(in: app)
        let input = app.textViews["agentPromptInput"]
        XCTAssertTrue(waitOrDump(input, timeout: 10, in: app), "Composer input did not appear")
        type("Post a request", into: input)
        app.buttons["agentSendButton"].tap()
        closeDrawer(in: app)
        XCTAssertTrue(reads("Working"), "Got: \(aiButton.value ?? "")")

        askNow.signal()
        XCTAssertTrue(reads("Needs your answer"), "Got: \(aiButton.value ?? "")")
        tapBarItem(aiButton)
        let deny = app.buttons["agentConfirmDeny"]
        XCTAssertTrue(waitForHittable(deny) && wait(timeout: 5) { deny.isEnabled }, "The confirmation card did not appear.")
        deny.tap()
        XCTAssertTrue(waitForGone(deny, timeout: 10), "The confirmation card did not go.")
        closeDrawer(in: app)
        XCTAssertTrue(reads("Working"), "Got: \(aiButton.value ?? "")")

        finishNow.signal()
        XCTAssertTrue(reads("Answer ready"), "Got: \(aiButton.value ?? "")")
        tapBarItem(aiButton)
        XCTAssertTrue(waitOrDump(any(app, "agentAssistantReply"), timeout: 10, in: app), "The answer did not show.")
        closeDrawer(in: app)
        XCTAssertTrue(wait(timeout: 5) {
            let value = aiButton.value as? String ?? ""
            return !value.contains("Answer ready") && !value.contains("Working")
        }, "The seen answer still shows: \(aiButton.value ?? "")")
    }
}
