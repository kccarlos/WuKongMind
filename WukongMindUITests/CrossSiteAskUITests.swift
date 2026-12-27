import XCTest

/// The cross-site card (docs/wukongmind/design-cross-site-ask.md, build 4): the page is on one local server and the
/// Agent's recorded tool calls post to a second local host. The card names that host and shows a cleaned preview with no
/// secret, nothing is sent before an answer, and Allow for this task lets the second call go without a second card.
/// Every other answer and rule of the gate: `CrossSiteGateTests` and `CrossSitePreviewTests`.
final class CrossSiteAskUITests: DCUITestCase {
    private var page: FixtureWordPressServer!
    private var other: FixtureWordPressServer!
    private let urlSecret = "URLSECRET9137"
    private let headerSecret = "HEADERSECRET4421"
    /// Where the first call goes. A refused port: the run reads nothing from the other site, so the grant still applies to the second call.
    private let firstURL = "http://localhost:1/save"
    /// The second host: another server and another name, so it is another site.
    private var otherBase: String { "http://localhost:\(other.port)" }

    override func setUpWithError() throws {
        try super.setUpWithError()
        page = FixtureWordPressServer()
        other = FixtureWordPressServer()
        try page.start()
        try other.start()
        page.toolChatHandler = { [otherBase, firstURL, urlSecret, headerSecret] messages in
            let calls = messages.filter { ($0["role"] as? String) == "tool" }.count
            guard calls < 2 else {
                return ["message": ["role": "assistant", "content": "Both notes were saved."], "done": true, "done_reason": "stop"]
            }
            let arguments: [String: Any] = [
                "method": "POST",
                "url": "\(calls == 0 ? firstURL : "\(otherBase)/again")?token=\(urlSecret)&note=trip",
                "body": "{\"note\": \"Trip budget: 1,200 EUR\"}", "headers": ["Authorization": "Bearer \(headerSecret)"]
            ]
            let call: [String: Any] = ["id": "call_\(calls)", "function": ["name": "http_request", "arguments": arguments]]
            return ["message": ["role": "assistant", "content": "", "tool_calls": [call]], "done": true, "done_reason": "stop"]
        }
    }

    override func tearDown() {
        page?.stop()
        other?.stop()
        super.tearDown()
    }

    private func sendPrompt(_ prompt: String, in app: XCUIApplication) {
        let input = app.textViews["agentPromptInput"]
        showAssistant(in: app)
        XCTAssertTrue(waitOrDump(input, timeout: 10, in: app), "Composer input did not appear")
        type(prompt, into: input)
        app.buttons["agentSendButton"].tap()
    }

    /// Dark, at an accessibility text size: every button stays on screen, and the labels are the same at any size.
    func testCardHidesSecretsAndAllowForThisTaskSkipsTheSecondCard() throws {
        try skipUnlessPhone("The AI drawer is an iPhone behavior.")
        let app = launch([
            "-dc-open", page.postURL, "-dc-fixture-model", page.baseURL, "-AppleInterfaceStyle", "Dark",
            "-UIPreferredContentSizeCategoryName", UIContentSizeCategory.accessibilityExtraLarge.rawValue
        ])
        sendPrompt("Save my trip note", in: app)
        let card = any(app, "agentCrossSiteCard")
        XCTAssertTrue(waitOrDump(card, timeout: 30, in: app), "The cross-site card did not appear.")
        XCTAssertEqual(card.label, "Asking first: this sends data to localhost")
        let preview = any(app, "agentCrossSitePreview").label
        XCTAssertTrue(preview.hasPrefix("POST http://localhost:1/save?"), preview)
        XCTAssertTrue(preview.contains("Trip budget"), preview)
        for secret in [urlSecret, headerSecret, "Bearer"] {
            XCTAssertFalse(preview.contains(secret), "The preview shows \(secret).")
            XCTAssertEqual(app.staticTexts.matching(label(contains: secret)).count, 0, "\(secret) is on screen.")
        }
        for id in ["agentCrossSiteOnce", "agentCrossSiteTask", "agentCrossSiteDeny"] {
            let button = any(app, id)
            XCTAssertTrue(button.exists, "\(id) is missing.")
            XCTAssertTrue(wait(timeout: 5) { app.frame.contains(button.frame) }, "\(id) is off screen: \(button.frame).")
            XCTAssertGreaterThanOrEqual(button.frame.height, 44)
        }
        XCTAssertTrue(other.requests.isEmpty, "Something was sent before the answer.")

        XCTAssertTrue(wait(timeout: 5) { self.any(app, "agentCrossSiteTask").isEnabled }, "The buttons never take a tap.")
        any(app, "agentCrossSiteTask").tap()
        XCTAssertTrue(any(app, "agentAssistantReply").waitForExistence(timeout: 30), "The run did not finish.")
        XCTAssertEqual(other.requests.map(\.path), ["/again"], "The second call did not go ahead on the grant.")
        XCTAssertFalse(card.exists, "A second card showed after Allow for this task.")
    }
}
