import XCTest

/// The Agent presses a message's own Send button on the page in front, on the real drawer or panel: nothing is sent before
/// the person has seen whom it is for and what it says, and answered. The rules: `PageActionToolsTests`.
final class PageActionCardUITests: DCUITestCase {
    private var page: FixtureWordPressServer!
    private let askNow = DispatchSemaphore(value: 0)

    override func setUpWithError() throws {
        try super.setUpWithError()
        page = FixtureWordPressServer()
        try page.start()
        page.toolChatHandler = { [askNow] messages in
            let results = messages.filter { ($0["role"] as? String) == "tool" }.compactMap { $0["content"] as? String }
            func call(_ name: String, _ arguments: [String: Any]) -> [String: Any] {
                let call: [String: Any] = ["id": "call_\(name)", "function": ["name": name, "arguments": arguments]]
                return ["message": ["role": "assistant", "content": "", "tool_calls": [call]], "done": true, "done_reason": "stop"]
            }
            switch results.count {
            case 0:
                return call("read_page", ["mode": "interactive"])
            case 1:
                _ = askNow.wait(timeout: .now() + 60)
                let line = results[0].split(separator: "\n").first { $0.contains("<button") && $0.contains("Send") } ?? ""
                return call("click", ["ref": line.firstMatch(of: #/\[(\d+)\]/#).flatMap { Int($0.1) } ?? -1])
            default:
                return ["message": ["role": "assistant", "content": "The message is out."], "done": true, "done_reason": "stop"]
            }
        }
    }

    override func tearDown() {
        askNow.signal()
        page?.stop()
        super.tearDown()
    }

    private func startRun(in app: XCUIApplication) {
        showAssistant(in: app)
        let input = app.textViews["agentPromptInput"]
        XCTAssertTrue(waitOrDump(input, timeout: 10, in: app), "Composer input did not appear")
        type("Send my message", into: input)
        app.buttons["agentSendButton"].tap()
    }

    /// The form goes to another site: the card comes up over the page by itself.
    func testASendToAnotherSiteIsShownWholeOverThePageAndGoesOutOnce() throws {
        let app = launch(["-dc-open", page.baseURL + "/message/?to=elsewhere", "-dc-fixture-model", page.baseURL])
        startRun(in: app)
        closeDrawer(in: app)
        XCTAssertTrue(waitForGone(drawerState(in: app), timeout: 10), "The drawer did not close.")
        askNow.signal()

        let card = any(app, "agentCrossSiteCard"), once = app.buttons["agentCrossSiteOnce"]
        XCTAssertTrue(waitOrDump(card, timeout: 30, in: app), "The card did not come up over the page.")
        XCTAssertEqual(drawerState(in: app).label, "detent=card")
        XCTAssertEqual(any(app, "agentCrossSitePreview").label, "Send to Ada?\nSee you at noon.\nBring the notes.")
        XCTAssertFalse(any(app, "agentCrossSiteTask").exists, "A send can't be allowed for the whole task.")
        XCTAssertTrue(app.webViews.staticTexts["Not sent yet"].exists, "Sent before the answer.")
        XCTAssertTrue(wait(timeout: 5) { once.isEnabled }, "The buttons never take a tap.")
        captureIfRequested("send-elsewhere")
        once.tap()
        XCTAssertTrue(app.webViews.staticTexts["Sent 1 time"].waitForExistence(timeout: 15), "The page got no click.")
        XCTAssertTrue(waitForGone(card, timeout: 10), "The answered card is still there.")
    }

    /// The page's own site at the largest text size: the card waits in the conversation, its buttons are whole, and a yes can be held back there too.
    func testASendAtTheLargestTextKeepsItsButtonsWhole() throws {
        let app = launch([
            "-dc-open", page.baseURL + "/message/", "-dc-fixture-model", page.baseURL, "-dc-confirmation-hold", "30",
            "-UIPreferredContentSizeCategoryName", UIContentSizeCategory.accessibilityExtraExtraExtraLarge.rawValue
        ])
        startRun(in: app)
        askNow.signal()
        let heading = any(app, "agentActHeading"), yes = app.buttons["agentActYes"], no = app.buttons["agentActNo"], back = app.buttons["agentHoldBack"]
        XCTAssertTrue(waitOrDump(heading, timeout: 30, in: app), "The card did not appear.")
        XCTAssertEqual(heading.label, "Send to Ada?")
        XCTAssertEqual(any(app, "agentActText").label, "See you at noon.\nBring the notes.")
        XCTAssertTrue(wait(timeout: 5) { no.isEnabled }, "The buttons never take a tap.")
        // By its place: XCUITest finds no hit point for a card in the drawer's scroll view.
        let composer = app.textViews["agentPromptInput"]
        for _ in 0..<8 where no.frame.maxY > composer.frame.minY {
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.6)).press(
                forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.35)), withVelocity: .slow, thenHoldForDuration: 0.1
            )
        }
        XCTAssertLessThanOrEqual(no.frame.maxY, composer.frame.minY, "Out of reach.")
        captureIfRequested("send-largest-text")
        // One line each: a word broken in two makes one higher.
        XCTAssertEqual(no.frame.height, yes.frame.height, accuracy: 1, "\(yes.frame), \(no.frame)")
        XCTAssertGreaterThanOrEqual(no.frame.minY, yes.frame.maxY)
        yes.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
        XCTAssertTrue(back.waitForExistence(timeout: 3), "Nothing can hold it back.")
        XCTAssertTrue(wait(timeout: 2) { back.frame.maxY <= composer.frame.minY }, "Below the edge: \(back.frame)")
        captureIfRequested("send-largest-text-held")
        back.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
        XCTAssertTrue(waitForGone(heading, timeout: 10), "The answered card is still there.")
        XCTAssertTrue(any(app, "agentAssistantReply").waitForExistence(timeout: 30), "The run did not go on after the answer.")
        XCTAssertTrue(app.webViews.staticTexts["Not sent yet"].exists, "Sent in spite of being held back.")
    }
}
