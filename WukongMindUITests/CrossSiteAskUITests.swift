import XCTest

/// The cross-site card (docs/wukongmind/design-cross-site-ask.md, build 4): the page is on one local server and the
/// Agent's recorded tool calls post to a second local host. The card names that host and shows a cleaned preview with no
/// secret, nothing is sent before an answer, and Allow for this task lets the second call go without a second card.
final class CrossSiteAskUITests: DCUITestCase {
    private var page: FixtureWordPressServer!
    private var other: FixtureWordPressServer!
    private let urlSecret = "URLSECRET9137"
    private let headerSecret = "HEADERSECRET4421"
    /// The second host: another server and another name, so it is another site.
    /// Where the first call goes. A refused port by default: the run reads nothing from the other site, so the grant still applies to the second call.
    private var firstURL = "http://localhost:1/save"
    private var otherBase: String { "http://localhost:\(other.port)" }

    override func setUpWithError() throws {
        try super.setUpWithError()
        page = FixtureWordPressServer()
        other = FixtureWordPressServer()
        try page.start()
        try other.start()
        page.toolChatHandler = { [otherBase, urlSecret, headerSecret, weak self] messages in
            let results = messages.filter { ($0["role"] as? String) == "tool" }
            let calls = results.count
            // A declined send ends the run: the model does not retry it.
            let declined = (results.last?["content"] as? String)?.contains("declined") == true
            guard calls < 2, !declined else {
                return ["message": ["role": "assistant", "content": "Both notes were saved."], "done": true, "done_reason": "stop"]
            }
            let arguments: [String: Any] = [
                "method": "POST",
                "url": "\(calls == 0 ? self?.firstURL ?? "" : "\(otherBase)/again")?token=\(urlSecret)&note=trip",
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

    private func attach(_ app: XCUIApplication, named name: String) {
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }

    private func openCard(extra: [String] = []) throws -> XCUIApplication {
        try skipUnlessPhone("The AI drawer is an iPhone behavior.")
        let app = launch(["-dc-open", page.postURL, "-dc-fixture-model", page.baseURL] + extra)
        sendPrompt("Save my trip note", in: app)
        XCTAssertTrue(waitOrDump(any(app, "agentCrossSiteCard"), timeout: 30, in: app), "The cross-site card did not appear.")
        return app
    }

    func testCardHidesSecretsAndAllowForThisTaskSkipsTheSecondCard() throws {
        let app = try openCard()
        let card = any(app, "agentCrossSiteCard")
        XCTAssertEqual(card.label, "Asking first: this sends data to localhost")
        XCTAssertEqual(any(app, "agentCrossSiteHeading").label, "This sends data to localhost")
        let preview = any(app, "agentCrossSitePreview").label
        XCTAssertTrue(preview.hasPrefix("POST http://localhost:1/save?"), preview)
        XCTAssertTrue(preview.contains("Trip budget"), preview)
        for secret in [urlSecret, headerSecret, "Bearer"] {
            XCTAssertFalse(preview.contains(secret), "The preview shows \(secret).")
            XCTAssertEqual(app.staticTexts.matching(label(contains: secret)).count, 0, "\(secret) is on screen.")
        }
        XCTAssertTrue(preview.contains("With your login there"), preview)
        XCTAssertTrue(any(app, "agentCrossSiteOnce").exists)
        XCTAssertTrue(any(app, "agentCrossSiteDeny").exists)
        XCTAssertEqual(any(app, "agentCrossSiteTask").label, "Allow for this task on localhost")
        XCTAssertEqual(app.staticTexts.matching(label(contains: "You are on 127.0.0.1. localhost is a different site")).count, 1, "The page host and the receiver are not both named.")
        attach(app, named: "Cross-site card, light")

        any(app, "agentCrossSiteTask").tap()
        XCTAssertTrue(any(app, "agentAssistantReply").waitForExistence(timeout: 30), "The run did not finish.")
        XCTAssertEqual(other.requests.map(\.path), ["/again"], "The second call did not go ahead on the grant.")
        XCTAssertFalse(any(app, "agentCrossSiteCard").exists, "A second card showed after Allow for this task.")
    }

    func testDontAllowSendsNothing() throws {
        firstURL = "\(otherBase)/save"
        let app = try openCard()
        any(app, "agentCrossSiteDeny").tap()
        XCTAssertTrue(waitForGone(any(app, "agentCrossSiteCard"), timeout: 10))
        XCTAssertTrue(any(app, "agentAssistantReply").waitForExistence(timeout: 30), "The run did not finish.")
        XCTAssertTrue(other.requests.isEmpty, "A declined send reached the first URL.")
    }

    func testDarkAtAccessibilityTextSizeKeepsEveryButtonUsable() throws {
        let app = try openCard(extra: ["-AppleInterfaceStyle", "Dark", "-UIPreferredContentSizeCategoryName", UIContentSizeCategory.accessibilityExtraLarge.rawValue])
        attach(app, named: "Cross-site card, dark, accessibility size")
        for id in ["agentCrossSiteOnce", "agentCrossSiteTask", "agentCrossSiteDeny"] {
            let button = any(app, id)
            XCTAssertTrue(button.waitForExistence(timeout: 10), "\(id) is missing at an accessibility size.")
            XCTAssertTrue(app.frame.contains(button.frame), "\(id) is off screen at an accessibility size.")
            XCTAssertGreaterThanOrEqual(button.frame.height, 44)
        }
    }
}
