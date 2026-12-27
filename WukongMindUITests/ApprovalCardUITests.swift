import XCTest

/// The card of a waiting request over the page (docs/wukongmind/design-unified.md, "The card over the page"), in the real drawer. The rules
/// with a clock in them (0.5 s, 1 s) and the heights: `ApprovalCardTests`.
final class ApprovalCardUITests: DCUITestCase {
    private var page: FixtureWordPressServer!
    private let askNow = DispatchSemaphore(value: 0)

    override func setUpWithError() throws {
        try super.setUpWithError()
        page = FixtureWordPressServer()
        try page.start()
        page.toolChatHandler = { [askNow] messages in
            if messages.contains(where: { ($0["role"] as? String) == "tool" }) {
                return ["message": ["role": "assistant", "content": "Not sent."], "done": true, "done_reason": "stop"]
            }
            _ = askNow.wait(timeout: .now() + 60)
            let arguments: [String: Any] = ["method": "POST", "url": "http://localhost:1/save", "body": "{\"note\": \"Trip budget: 1,200 EUR\"}"]
            let call: [String: Any] = ["id": "call_1", "function": ["name": "http_request", "arguments": arguments]]
            return ["message": ["role": "assistant", "content": "", "tool_calls": [call]], "done": true, "done_reason": "stop"]
        }
    }

    override func tearDown() {
        askNow.signal()
        page?.stop()
        super.tearDown()
    }

    /// A run that will ask to send a note to another site, with the drawer closed again.
    private func startRun(in app: XCUIApplication) {
        showAssistant(in: app)
        let input = app.textViews["agentPromptInput"]
        XCTAssertTrue(waitOrDump(input, timeout: 10, in: app), "Composer input did not appear")
        type("Save my trip note", into: input)
        app.buttons["agentSendButton"].tap()
        closeDrawer(in: app)
        XCTAssertTrue(waitForGone(drawerState(in: app), timeout: 10), "The drawer did not close.")
    }

    private func pushDown(_ card: XCUIElement, in app: XCUIApplication) {
        let start = card.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.05))
        start.press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.99)), withVelocity: .fast, thenHoldForDuration: 0)
    }

    func testTheCardComesUpOverAStillPageAndPushingItDownAnswersNothing() throws {
        try skipUnlessPhone("The iPhone drawer.")
        let app = launch(["-dc-open", page.baseURL + "/approval/", "-dc-fixture-model", page.baseURL])
        startRun(in: app)
        let heading = app.webViews.staticTexts["Trip notes"].firstMatch
        XCTAssertTrue(heading.waitForExistence(timeout: 10))
        let before = heading.frame

        askNow.signal()
        let card = any(app, "agentCrossSiteCard"), once = app.buttons["agentCrossSiteOnce"], deny = app.buttons["agentCrossSiteDeny"]
        XCTAssertTrue(waitOrDump(card, timeout: 30, in: app), "The card did not come up over the page.")
        XCTAssertEqual(drawerState(in: app).label, "detent=card")
        XCTAssertTrue(wait(timeout: 5) { deny.isEnabled }, "The buttons never take a tap.")
        captureIfRequested("card")
        XCTAssertEqual(heading.frame, before, "The page moved.")
        XCTAssertTrue(heading.isHittable, "The page is covered.")
        XCTAssertGreaterThan(card.frame.minY, app.frame.height * 0.3, "The drawer is higher than the card.")
        XCTAssertTrue(app.frame.contains(deny.frame), "The last button is cut off: \(deny.frame).")
        XCTAssertFalse(app.textViews["agentPromptInput"].exists, "The conversation is in the way.")

        pushDown(card, in: app)
        XCTAssertTrue(waitForGone(card, timeout: 10), "The card did not go down.")
        let aiButton = app.buttons["aiButton"]
        XCTAssertTrue(wait(timeout: 10) { (aiButton.value as? String)?.contains("Needs your answer") == true }, "The request is gone: \(aiButton.value ?? "")")
        XCTAssertEqual(page.requests.filter { $0.path == "/api/chat" }.count, 1, "Pushing the card down answered.")

        app.buttons["dockNeedsYou"].tap()
        XCTAssertTrue(waitOrDump(once, timeout: 10, in: app), "The request is not in the conversation.")
        XCTAssertTrue(wait(timeout: 5) { deny.isEnabled })
        deny.tap()
        XCTAssertTrue(any(app, "agentAssistantReply").waitForExistence(timeout: 30), "The run did not go on after the answer.")
        XCTAssertFalse(card.exists)
    }

    /// The page is scrolled into the room the card gave it, then the card goes: the page is at its own end, the bar did not move.
    func testTheBarStaysStillWhenTheCardGoesAtThePagesEnd() throws {
        try skipUnlessPhone("The iPhone drawer.")
        let app = launch(["-dc-open", page.baseURL + "/approval/", "-dc-fixture-model", page.baseURL, "-dc-browse-debug"])
        startRun(in: app)
        askNow.signal()
        let card = any(app, "agentCrossSiteCard")
        XCTAssertTrue(waitOrDump(card, timeout: 30, in: app), "The card did not come up over the page.")
        XCTAssertTrue(wait(timeout: 10) { self.bar(in: app)["insetBottom", default: 0] > 100 }, "The page got no room: \(bar(in: app)).")
        XCTAssertTrue(wait(timeout: 60) {
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.34)).press(
                forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.12)), withVelocity: .fast, thenHoldForDuration: 0
            )
            let now = self.bar(in: app)
            return now["offsetY", default: 0] >= now["maxOffsetY", default: .infinity] - 1
        }, "The page did not reach its end: \(bar(in: app)).")
        XCTAssertTrue(wait(timeout: 10) { self.bar(in: app)["atRest"] == 1 })
        let last = app.webViews.staticTexts["Day 30: walk to the harbour, then the market."].firstMatch
        XCTAssertLessThan(last.frame.maxY, card.frame.minY, "The page's end stays under the card.")
        captureIfRequested("end-1-card")
        let before = bar(in: app)

        pushDown(card, in: app)
        XCTAssertTrue(waitForGone(card, timeout: 10), "The card did not go down.")
        XCTAssertTrue(wait(timeout: 10) { self.bar(in: app)["insetBottom", default: 999] < 100 }, "The room stayed: \(bar(in: app)).")
        captureIfRequested("end-2-gone")
        let after = bar(in: app)
        XCTAssertEqual(after["offsetY", default: -1], after["maxOffsetY", default: -2], accuracy: 1, "The page is not at its own end.")
        for key in ["p", "displayP", "minimized", "atRest", "minCount", "expCount"] {
            XCTAssertNotNil(before[key])
            XCTAssertEqual(after[key], before[key], "The bar moved: \(key).")
        }
    }

    /// The numbers of `-dc-browse-debug`.
    private func bar(in app: XCUIApplication) -> [String: Double] {
        let state = any(app, "browserBarDebugState")
        guard state.exists else { return [:] }
        return Dictionary(state.label.split(separator: " ").compactMap { token in
            let parts = token.split(separator: "=")
            guard parts.count == 2, let value = Double(parts[1]) else { return nil }
            return (String(parts[0]), value)
        }, uniquingKeysWith: { $1 })
    }

    func testAnotherPageMakesTheRequestVoid() throws {
        try skipUnlessPhone("The iPhone drawer.")
        let app = launch(["-dc-open", page.baseURL + "/approval/", "-dc-fixture-model", page.baseURL])
        startRun(in: app)
        askNow.signal()
        let card = any(app, "agentCrossSiteCard")
        XCTAssertTrue(waitOrDump(card, timeout: 30, in: app), "The card did not come up over the page.")
        app.webViews.links["Next page"].firstMatch.tap()
        XCTAssertTrue(app.staticTexts["The page changed. Nothing was sent."].waitForExistence(timeout: 15), "Nobody says that nothing was sent.")
        captureIfRequested("void")
        XCTAssertTrue(waitForGone(card, timeout: 10), "The void request is still on screen.")
        XCTAssertTrue(wait(timeout: 15) {
            self.page.requests.contains { $0.path == "/api/chat" && String(decoding: $0.body, as: UTF8.self).contains("nothing was sent") }
        }, "The model does not know that nothing was sent.")
    }

    /// Turned while the card rises, is up and is pushed down: still one request, unanswered, with its last button in reach.
    func testTurningTheScreenNeitherAnswersNorLosesTheRequest() throws {
        try skipUnlessPhone("The iPhone drawer.")
        let app = launch(["-dc-open", page.baseURL + "/approval/", "-dc-fixture-model", page.baseURL])
        startRun(in: app)
        askNow.signal()
        turn(.landscapeLeft, app)
        expectOneCard("landscape, turned while it rose", in: app)
        captureIfRequested("turn-1-landscape")
        turn(.portrait, app)
        expectOneCard("portrait", in: app)
        captureIfRequested("turn-2-portrait")
        turn(.landscapeRight, app)
        expectOneCard("landscape", in: app)

        let card = any(app, "agentCrossSiteCard")
        pushDown(card, in: app)
        XCTAssertTrue(waitForGone(card, timeout: 10), "The card did not go down.")
        turn(.portrait, app)
        let aiButton = app.buttons["aiButton"]
        XCTAssertTrue(wait(timeout: 10) { (aiButton.value as? String)?.contains("Needs your answer") == true }, "The request is gone: \(aiButton.value ?? "")")
        XCTAssertFalse(card.exists, "Turning brought a pushed-down card back.")
        XCTAssertEqual(chats, 1, "Turning answered.")
        tapBarItem(aiButton)
        answer(in: app)
    }

    /// iPad: on its side the window is wide enough for the panel, which takes the card over; upright the drawer has it again.
    func testTurningAnIPadMovesTheCardBetweenDrawerAndPanel() throws {
        try skipUnlessPad("Only an iPad swaps the drawer for the panel.")
        let app = launch(["-dc-open", page.baseURL + "/approval/", "-dc-fixture-model", page.baseURL])
        startRun(in: app)
        askNow.signal()
        expectOneCard("portrait", in: app)
        captureIfRequested("turn-pad-1-portrait")
        let panel = any(app, "aiPanel"), card = any(app, "agentCrossSiteCard")
        for turned in 1...2 {
            turn(.landscapeLeft, app)
            XCTAssertTrue(waitOrDump(panel, timeout: 10, in: app), "No panel on its side.")
            XCTAssertTrue(waitForGone(drawerState(in: app), timeout: 10), "The drawer stayed next to the panel.")
            XCTAssertTrue(wait(timeout: 10) { card.exists && panel.frame.contains(card.frame) }, "The card is not in the panel: \(card.frame) in \(panel.frame).")
            captureIfRequested("turn-pad-\(turned * 2)-landscape")
            turn(.portrait, app)
            expectOneCard("portrait again", in: app)
        }
        captureIfRequested("turn-pad-5-portrait")
        XCTAssertEqual(chats, 1, "Turning answered.")
        answer(in: app)
    }

    private var chats: Int { page.requests.filter { $0.path == "/api/chat" }.count }

    private func turn(_ orientation: UIDeviceOrientation, _ app: XCUIApplication) {
        XCUIDevice.shared.orientation = orientation
        XCTAssertTrue(wait(timeout: 10) {
            let window = app.windows.firstMatch.frame
            return orientation.isLandscape == (window.width > window.height)
        }, "The screen did not turn.")
    }

    private func expectOneCard(_ place: String, in app: XCUIApplication) {
        let card = any(app, "agentCrossSiteCard"), deny = app.buttons["agentCrossSiteDeny"]
        XCTAssertTrue(waitOrDump(card, timeout: 30, in: app), "\(place): no card.")
        XCTAssertTrue(wait(timeout: 10) { deny.isEnabled }, "\(place): the last button takes no taps.")
        XCTAssertEqual(app.buttons.matching(identifier: "agentCrossSiteDeny").count, 1, "\(place): two cards.")
        XCTAssertEqual(drawerState(in: app).label, "detent=card", place)
        XCTAssertGreaterThan(card.frame.minY, app.windows.firstMatch.frame.height * 0.15, "\(place): the page is covered.")
        scrollCard(to: deny, in: app)
        XCTAssertEqual(drawerState(in: app).label, "detent=card", "\(place): scrolling the card opened the conversation.")
        XCTAssertEqual(chats, 1, "\(place): answered.")
    }

    /// Scrolls the card, when it is higher than its room, until the whole button is on screen.
    private func scrollCard(to button: XCUIElement, in app: XCUIApplication) {
        let window = app.windows.firstMatch
        // From two places in turn: a system sheet sometimes keeps the drags from one place for itself (a plain one with a list does too).
        for turn in 0..<20 where button.frame.maxY > window.frame.maxY {
            let from: CGFloat = turn.isMultiple(of: 2) ? 0.8 : 0.65
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: from)).press(
                forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: from - 0.3)),
                withVelocity: .slow, thenHoldForDuration: 0.1
            )
        }
        XCTAssertLessThanOrEqual(button.frame.maxY, window.frame.maxY, "Out of reach: \(button.frame).")
    }

    private func answer(in app: XCUIApplication) {
        let deny = app.buttons["agentCrossSiteDeny"]
        XCTAssertTrue(wait(timeout: 10) { deny.exists && deny.isEnabled }, "The request is not there to answer.")
        deny.tap()
        XCTAssertTrue(wait(timeout: 30) { self.chats == 2 }, "The run did not go on after the answer.")
        XCTAssertTrue(waitForGone(any(app, "agentCrossSiteCard"), timeout: 10), "The answered card is still there.")
    }

    /// Two requests at the largest text size, where the card is higher than its room.
    func testTwoCardsComeOneByOneWithEveryButtonInReachAtTheLargestText() throws { try twoCards(.portrait) }
    func testTwoCardsComeOneByOneWithEveryButtonInReachInLandscape() throws { try twoCards(.landscapeLeft) }

    private func twoCards(_ orientation: UIDeviceOrientation) throws {
        try skipUnlessPhone("The iPhone drawer.")
        let app = launch([
            "-dc-open", page.baseURL + "/approval/", "-dc-test-present", "approval-cards", "-dc-test-present-after", "1",
            "-UIPreferredContentSizeCategoryName", UIContentSizeCategory.accessibilityExtraExtraExtraLarge.rawValue
        ], orientation: orientation)
        let send = any(app, "agentCrossSiteCard"), step = any(app, "agentYourStepCard")
        XCTAssertTrue(waitOrDump(send, timeout: 30, in: app), "The first card did not come up.")
        XCTAssertGreaterThan(send.frame.minY, app.frame.height * 0.15, "The drawer covers the page.")
        XCTAssertFalse(step.exists, "Two cards at once.")
        XCTAssertEqual(any(app, "agentCardsBehind").label, "1 more")
        captureIfRequested("two-\(orientation.rawValue)-first")
        tapInCard("agentCrossSiteDeny", in: app)
        XCTAssertTrue(waitOrDump(step, timeout: 10, in: app), "The second card did not follow.")
        XCTAssertFalse(any(app, "agentCardsBehind").exists)
        XCTAssertEqual(app.buttons["agentYourStepContinue"].label, "Done, continue")
        captureIfRequested("two-\(orientation.rawValue)-second")
        tapInCard("agentYourStepContinue", in: app)
        XCTAssertTrue(waitForGone(step, timeout: 10), "The answered card did not go.")
        XCTAssertTrue(waitForGone(drawerState(in: app), timeout: 10), "The drawer stayed after the last answer.")
    }

    /// Scrolls the card until the button is on screen, then taps it. The drawer must stay at the card's height.
    private func tapInCard(_ id: String, in app: XCUIApplication) {
        let button = app.buttons[id]
        XCTAssertTrue(wait(timeout: 10) { button.exists && button.isEnabled }, "\(id) takes no taps.")
        scrollCard(to: button, in: app)
        XCTAssertEqual(drawerState(in: app).label, "detent=card", "Scrolling the card opened the conversation.")
        button.tap()
    }
}
