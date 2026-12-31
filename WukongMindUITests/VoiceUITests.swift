import XCTest

/// Voice around the address bar on a scripted session (`-dc-voice-fake`: a fake Gemini Live transport and silent
/// audio inside the app): the band, the words, the slides and ending. No network, microphone or key.
final class VoiceUITests: DCUITestCase {
    private let page = ["-dc-browse-debug", "-dc-bar-morph-fixture", "long", "-dc-bar", "automatic", "-dc-voice-fake"]

    func testVoiceTalksAndChatOpensFromTheRingsPlace() throws {
        try skipUnlessPhone("The split layout shows voice in the panel's status row (next test).")
        let app = launch(["-dc-sample", "-dc-page-state", "topic", "-dc-drawer-first-run", "-dc-voice-fake", "-dc-voice-type"])
        startVoice(in: app)
        let transcript = any(app, "voiceTranscript")
        XCTAssertTrue(transcript.waitForExistence(timeout: 10), "No caption.")
        if isEnglish(app) {
            XCTAssertTrue(transcript.label.contains("listening"), transcript.label)
        }

        // Typed instead of spoken (a debug field): the reply comes back.
        let field = app.textFields["voiceTextField"]
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        field.tap()
        field.typeText("next post\n")
        XCTAssertTrue(wait(timeout: 5) { transcript.exists && transcript.label.contains("next post") }, "The typed turn got no reply.")

        // The ring's place opens the chat; voice goes on in its status row.
        let chat = app.buttons["aiButton"]
        XCTAssertTrue(waitForBarItem(chat))
        tapBarItem(chat)
        let end = app.buttons["drawerVoiceEnd"]
        XCTAssertTrue(waitOrDump(end, timeout: 10, in: app), "Opening the chat ended voice.")
        end.tap()
        XCTAssertTrue(waitForGone(end, timeout: 5))
    }

    /// 139 pt goes back, 140 counts, and pulling back undoes it; on the whole bar and on the pill.
    func testSlidingMutesAndEnds() throws {
        try skipUnlessPhone("The iPhone bar.")
        let app = launch(page)
        let title = app.buttons["browserTitle"], band = any(app, "voiceBand")
        XCTAssertTrue(waitForBarItem(title, timeout: 15))
        startVoice(in: app)
        XCTAssertTrue(wait(timeout: 10) { band.exists && band.label == "listening on" }, "Voice did not start.")
        let words = any(app, "voiceWords")
        slide(on: title, by: 139)
        XCTAssertEqual(band.label, "listening on", "139 pt is not the end.")
        slide(on: title, by: 160)
        XCTAssertTrue(wait(timeout: 3) { band.label == "listening muted" }, band.label)
        XCTAssertTrue(app.buttons["voiceLine"].exists, "Nothing says that the microphone is off.")
        slide(on: title, by: 160)
        XCTAssertTrue(wait(timeout: 3) { band.label == "listening on" }, "The same slide unmutes.")

        // The pill, half the length of a slide: the finger leaves it.
        let web = app.webViews.firstMatch
        web.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.6))
            .press(forDuration: 0.06, thenDragTo: web.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.25)), withVelocity: .default, thenHoldForDuration: 0.35)
        let pill = app.buttons["browserChromeStrip"]
        XCTAssertTrue(pill.waitForExistence(timeout: 5))
        let pillFrame = pill.frame
        slide(on: pill, by: -139)
        XCTAssertTrue(band.exists)
        XCTAssertTrue(pill.exists, "A slide is not a tap on the pill.")
        slide(on: pill, by: -160)
        XCTAssertTrue(waitForGone(band, timeout: 5), "The slide left did not end voice.")
        XCTAssertTrue(waitForGone(words, timeout: 5), "Something still has to be closed by hand.")
        XCTAssertEqual(pill.frame, pillFrame)
    }

    /// He is gone before a notice shows, above the words, and comes back after it.
    func testWukongDucksBeforeANoticeShows() throws {
        try skipUnlessPhone("The iPhone bar.")
        let app = launch(page)
        startVoice(in: app)
        let wukong = any(app, "wukong"), toast = any(app, "tabClosedToast")
        XCTAssertTrue(wukong.waitForExistence(timeout: 10))
        openForumMenu(in: app)
        app.buttons["Add Bookmark"].firstMatch.tap()
        XCTAssertTrue(toast.waitForExistence(timeout: 15), "No notice.")
        XCTAssertFalse(wukong.exists, "He stands in the notice.")
        XCTAssertTrue(wait(timeout: 3) { toast.frame.maxY <= any(app, "voiceWords").frame.minY + 1 }, "The notice is on the words.")
        XCTAssertTrue(waitForGone(toast, timeout: 15))
        XCTAssertTrue(wukong.waitForExistence(timeout: 5), "He does not come back.")
    }

    /// Quiet, voice rests: one tap goes on with the same conversation. On iPad the split layout, with the panel's row.
    func testQuietVoiceRestsAndGoesOn() throws {
        let quiet = ["-dc-voice-clock"]
        let app = isPhone ? launch(page + quiet) : launch(["-dc-sample", "-dc-page-state", "topic", "-dc-voice-fake"] + quiet, orientation: .landscapeLeft)
        if !isPhone { XCTAssertTrue(waitOrDump(any(app, "aiPanel"), timeout: 20, in: app)) }
        startVoice(in: app)
        let goOn = app.buttons[isPhone ? "voiceLine" : "drawerVoiceGoOn"]
        let live = isPhone ? any(app, "voiceBand") : app.buttons["drawerVoiceEnd"]
        let start = isPhone ? app.buttons["aiButton"] : app.buttons.matching(identifier: "voiceButton").firstMatch
        XCTAssertTrue(live.waitForExistence(timeout: 15), "Voice did not start.")
        moveVoiceClock()
        XCTAssertTrue(waitOrDump(goOn, timeout: 20, in: app), "Nothing says that voice rests.")
        XCTAssertTrue(waitForGone(live, timeout: 5), "Voice still looks live.")
        capture("resting")
        if isEnglish(app) { XCTAssertTrue((start.value as? String ?? "").contains("A conversation rests"), "\(start.value ?? "")") }
        goOn.tap()
        XCTAssertTrue(live.waitForExistence(timeout: 15), "The tap did not go on.")
        if isPhone { assertSameConversation(in: app) }
    }

    /// The line over the page goes by itself; the ring goes on with the conversation after that.
    func testTheRingGoesOnWhenTheRestingLineIsGone() throws {
        try skipUnlessPhone("On iPad the panel's row stays.")
        let app = launch(page + ["-dc-voice-clock"])
        startVoice(in: app)
        let line = app.buttons["voiceLine"], start = app.buttons["aiButton"], wukong = any(app, "wukong"), toast = any(app, "tabClosedToast")
        XCTAssertTrue(wukong.waitForExistence(timeout: 10))
        moveVoiceClock()
        XCTAssertTrue(line.waitForExistence(timeout: 20), "Nothing says that voice rests.")
        XCTAssertTrue(waitForGone(wukong, timeout: 5), "He stands on the bar with nobody talking.")
        moveVoiceClock()
        XCTAssertTrue(waitForGone(line, timeout: 5), "The line stays over the page.")
        capture("resting-no-line")
        if isEnglish(app) { XCTAssertTrue((start.value as? String ?? "").contains("A conversation rests"), "\(start.value ?? "")") }
        // A notice shows as always.
        openForumMenu(in: app)
        app.buttons["Add Bookmark"].firstMatch.tap()
        XCTAssertTrue(toast.waitForExistence(timeout: 15), "The rest holds a notice back.")
        startVoice(in: app)
        assertSameConversation(in: app)
    }

    /// Voice's clock stands still under `-dc-voice-clock` (`SteppedVoiceClock`); this moves it past the next wait.
    private func moveVoiceClock() {
        CFNotificationCenterPostNotification(
            CFNotificationCenterGetDarwinNotifyCenter(), CFNotificationName("wukongmind.debug.voice-clock-step" as CFString), nil, nil, true
        )
    }

    private func assertSameConversation(in app: XCUIApplication) {
        guard isEnglish(app) else { return }
        let transcript = any(app, "voiceTranscript")
        XCTAssertTrue(wait(timeout: 15) { transcript.exists && transcript.label.contains("Where were we") }, "A new conversation, not the same.")
    }

    /// A start that fails keeps the bar, says why, and goes away by itself.
    func testAFailedStartSaysWhyAndGoes() throws {
        try skipUnlessPhone("The iPhone bar.")
        let app = launch(page + ["-dc-voice-fake-failure"])
        startVoice(in: app)
        let line = app.buttons["voiceLine"]
        XCTAssertTrue(line.waitForExistence(timeout: 20), "No reason above the bar.")
        XCTAssertTrue(app.buttons["browserTitle"].exists)
        XCTAssertTrue(waitForGone(line, timeout: 12), "The reason stays.")
        XCTAssertTrue(app.buttons["aiButton"].exists)
    }

    /// The window turns while voice listens and while it is muted, on the whole bar and on the pill. On iPad each turn
    /// swaps the iPhone bar for the split bar with the panel. A turn under a sliding finger: `VoiceLineTests`.
    func testVoiceGoesOnWhenTheScreenTurns() throws {
        let app = launch(page)
        startVoice(in: app)
        let band = any(app, "voiceBand")
        XCTAssertTrue(wait(timeout: 10) { band.exists && band.label == "listening on" }, "Voice did not start.")
        for turn in [UIDeviceOrientation.landscapeLeft, .portrait] {
            rotate(app, to: turn)
            assertOneVoice(in: app, says: "listening on")
        }
        slide(on: app.buttons["browserTitle"], by: 160)
        XCTAssertTrue(wait(timeout: 3) { band.label == "listening muted" }, band.label)
        for turn in [UIDeviceOrientation.landscapeLeft, .portrait] {
            rotate(app, to: turn)
            assertOneVoice(in: app, says: "listening muted")
        }

        let web = app.webViews.firstMatch
        web.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.6))
            .press(forDuration: 0.06, thenDragTo: web.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.25)), withVelocity: .default, thenHoldForDuration: 0.35)
        XCTAssertTrue(app.buttons["browserChromeStrip"].waitForExistence(timeout: 5))
        for turn in [UIDeviceOrientation.landscapeLeft, .portrait] {
            rotate(app, to: turn)
            assertOneVoice(in: app, says: "listening muted")
        }
    }

    private func rotate(_ app: XCUIApplication, to orientation: UIDeviceOrientation) {
        XCUIDevice.shared.orientation = orientation
        let isWide = orientation.isLandscape
        XCTAssertTrue(wait(timeout: 8) { let size = app.windows.firstMatch.frame.size; return (size.width > size.height) == isWide }, "The window did not turn.")
    }

    /// One band, around the bar and on the screen, and one place that says the state: above the iPhone bar, with
    /// Wukong on its edge, or in the split layout's panel.
    private func assertOneVoice(in app: XCUIApplication, says label: String, line: UInt = #line) {
        let bands = app.descendants(matching: .any).matching(identifier: "voiceBand")
        let words = app.descendants(matching: .any).matching(identifier: "voiceWords")
        let row = app.buttons.matching(identifier: "drawerVoiceMute")
        let bar = any(app, "browserBar"), pill = app.buttons["browserChromeStrip"]
        let wukongs = app.descendants(matching: .any).matching(identifier: "wukong")
        let holds = wait(timeout: 8) {
            guard bands.count == 1, bands.firstMatch.label == label else { return false }
            let inside = pill.exists ? pill.frame.insetBy(dx: 0, dy: 10) : bar.frame
            let band = bands.firstMatch.frame
            guard band.insetBy(dx: -1, dy: -1).contains(inside), band.width <= inside.width + 14,
                  app.windows.firstMatch.frame.contains(band) else { return false }
            guard usesDrawerLayout(app) else { return words.count == 0 && row.count == 1 && wukongs.count <= 1 }
            // He is back on the edge, once.
            return words.count == 1 && row.count == 0 && wukongs.count == 1 && abs(wukongs.firstMatch.frame.maxY - band.minY) < 1.5
        }
        XCTAssertTrue(
            holds,
            "\(bands.count) bands \(bands.firstMatch.exists ? "\(bands.firstMatch.label) \(bands.firstMatch.frame)" : ""), bar \(bar.exists ? bar.frame : .null), \(words.count) words, \(row.count) rows, \(wukongs.count) Wukongs \(wukongs.firstMatch.exists ? wukongs.firstMatch.frame : .null)",
            line: line
        )
    }

    private func slide(on element: XCUIElement, by distance: CGFloat) {
        let start = element.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: distance, dy: 0)), withVelocity: .default, thenHoldForDuration: 0.2)
    }

    /// Voice misheard: the sentence is edited in the chat, its request goes away with its card, and the new one runs.
    /// The microphone is off from the first key until the drawer closes.
    func testAMisheardSentenceIsCorrectedInTheChat() throws {
        try skipUnlessPhone("The drawer is an iPhone behavior.")
        let server = FixtureWordPressServer()
        try server.start()
        defer { server.stop() }
        let target = server.baseURL + "/wp-json/"
        server.toolChatHandler = { messages in
            let texts = messages.compactMap { $0["content"] as? String }
            if texts.contains(where: { $0.hasSuffix("The user's message:\nOrder the toffee, no, coffee") }) {
                return ["message": ["role": "assistant", "content": "Coffee it is."], "done": true, "done_reason": "stop"]
            }
            let call: [String: Any] = ["id": "call_post", "function": ["name": "http_request", "arguments": ["method": "POST", "url": target]]]
            return ["message": ["role": "assistant", "content": "", "tool_calls": [call]], "done": true, "done_reason": "stop"]
        }
        let app = launch([
            "-dc-open", server.postURL, "-dc-fixture-model", server.baseURL,
            "-dc-browse-debug", "-dc-voice-fake", "-dc-voice-fake-hears", "Order the toffee"
        ])
        startVoice(in: app)
        XCTAssertTrue(waitOrDump(any(app, "voiceBand"), timeout: 10, in: app), "Voice did not start.")
        tapBarItem(app.buttons["aiButton"])

        let deny = app.buttons["agentConfirmDeny"]
        XCTAssertTrue(waitOrDump(deny, timeout: 20, in: app), "The spoken request did not reach the Agent.")
        let correct = app.buttons["agentVoiceCorrect"]
        XCTAssertTrue(waitOrDump(correct, timeout: 5, in: app), "The sentence cannot be corrected.")
        // At medium the page's summary and the card leave no room for it.
        dragDrawer(in: app, to: 0.08, settle: 0)
        XCTAssertTrue(wait(timeout: 5) { drawerState(in: app).label == "detent=large" }, "The drawer did not go up.")
        XCTAssertTrue(wait(timeout: 5) { any(app, "agentScroll").frame.contains(correct.frame) }, "The sentence is not in the drawer.")
        captureIfRequested("6-spoken")
        tapBarItem(correct)
        XCTAssertTrue(waitOrDump(any(app, "correctionBanner"), timeout: 5, in: app))
        let mute = app.buttons["drawerVoiceMute"]
        if isEnglish(app) { XCTAssertTrue(wait(timeout: 5) { mute.label == "Unmute" }, "The microphone is still on: \(mute.label)") }
        captureIfRequested("6-editing")
        let input = app.textViews["agentPromptInput"]
        XCTAssertEqual(input.value as? String, "Order the toffee")
        typeCorrection(into: input)
        app.buttons["agentSendButton"].tap()

        XCTAssertTrue(waitForGone(deny, timeout: 10), "The old request's card stayed.")
        XCTAssertTrue(waitOrDump(any(app, "agentAssistantReply"), timeout: 15, in: app), "The corrected request did not run.")
        XCTAssertTrue(any(app, "agentVoiceEdited").exists)
        captureIfRequested("6-corrected")
        XCTAssertEqual(server.requests.filter { $0.path == "/wp-json/" && $0.method == "POST" }.count, 0)
        if isEnglish(app) { XCTAssertEqual(mute.label, "Unmute", "Still in the chat, still off") }

        app.buttons["drawerCollapse"].tap()
        let band = any(app, "voiceBand")
        XCTAssertTrue(waitOrDump(band, timeout: 10, in: app), "Voice did not go on after the chat.")
        XCTAssertTrue(wait(timeout: 5) { band.label.hasSuffix(" on") }, "The microphone did not come back: \(band.label)")
        captureIfRequested("6-listening-again")
    }

    /// The voice model hears a request and does nothing: the Agent works on it, and it looks as after any hand-off.
    func testWordsTheVoiceModelLeavesGoToTheAgent() throws {
        let server = FixtureWordPressServer()
        try server.start()
        defer { server.stop() }
        let answerNow = DispatchSemaphore(value: 0)
        defer { answerNow.signal() }
        server.toolChatHandler = { _ in
            answerNow.wait()
            answerNow.signal()
            return ["message": ["role": "assistant", "content": "The toffee is ordered."], "done": true, "done_reason": "stop"]
        }
        let app = launch([
            "-dc-open", server.postURL, "-dc-fixture-model", server.baseURL, "-dc-browse-debug",
            "-dc-voice-fake", "-dc-voice-fake-hears", "Order the toffee", "-dc-voice-fake-silent"
        ], orientation: isPhone ? .portrait : .landscapeLeft)
        startVoice(in: app)
        let band = any(app, "voiceBand")
        XCTAssertTrue(waitOrDump(band, timeout: 10, in: app), "Voice did not start.")
        XCTAssertTrue(wait(timeout: 15) { band.label.hasPrefix("working") }, "The Agent did not get the words: \(band.label)")
        capture("fallback-working")
        answerNow.signal()
        showAssistant(in: app)
        XCTAssertTrue(waitOrDump(any(app, "agentAssistantReply"), timeout: 20, in: app), "No answer.")
        XCTAssertEqual(app.descendants(matching: .any).matching(identifier: "agentVoiceUser").count, 1)
        capture("fallback-answer")
    }

    func testAMisheardSentenceOpensTheBoxOverTheOrdinaryCard() throws {
        try editSpokenSentence(over: "agentConfirmDeny", tool: "http_request") { ["method": "POST", "url": $0 + "/wp-json/"] }
    }

    func testAMisheardSentenceOpensTheBoxOverTheCrossSiteCard() throws {
        // A refused port on another host.
        try editSpokenSentence(over: "agentCrossSiteDeny", tool: "http_request") { _ in ["method": "POST", "url": "http://localhost:1/save", "body": "{}"] }
    }

    func testAMisheardSentenceOpensTheBoxOverTheYourStepCard() throws {
        try editSpokenSentence(over: "agentYourStepContinue", tool: "run_js") { _ in ["code": "document.getElementById('cc').focus();"] }
    }

    /// The app froze when the box took the keyboard under a waiting card. At the largest text size.
    private func editSpokenSentence(over card: String, tool: String, arguments: (String) -> [String: Any]) throws {
        let server = FixtureWordPressServer()
        try server.start()
        defer { server.stop() }
        // Asked with the chat open, so the card waits in the conversation instead of coming up alone over the page.
        let askNow = DispatchSemaphore(value: 0)
        defer { askNow.signal() }
        let call: [String: Any] = ["id": "call_card", "function": ["name": tool, "arguments": arguments(server.baseURL)]]
        server.toolChatHandler = { _ in
            askNow.wait()
            askNow.signal()
            return ["message": ["role": "assistant", "content": "", "tool_calls": [call]], "done": true, "done_reason": "stop"]
        }
        let app = launch([
            "-dc-open", server.baseURL + "/checkout/", "-dc-fixture-model", server.baseURL, "-dc-browse-debug",
            "-dc-voice-fake", "-dc-voice-fake-hears", "Order the toffee",
            "-UIPreferredContentSizeCategoryName", UIContentSizeCategory.accessibilityExtraExtraExtraLarge.rawValue
        ])
        startVoice(in: app)
        XCTAssertTrue(waitOrDump(any(app, "voiceBand"), timeout: 10, in: app), "Voice did not start.")
        tapBarItem(app.buttons["aiButton"])
        let chat = any(app, "agentScroll"), correct = app.buttons["agentVoiceCorrect"]
        XCTAssertTrue(waitOrDump(correct, timeout: 20, in: app), "The sentence cannot be corrected.")
        askNow.signal()
        XCTAssertTrue(waitOrDump(any(app, card), timeout: 20, in: app), "No \(card).")
        if usesDrawerLayout(app), drawerState(in: app).label != "detent=large" {
            dragDrawer(in: app, to: 0.08, settle: 0)
            XCTAssertTrue(wait(timeout: 5) { drawerState(in: app).label == "detent=large" }, "The drawer did not go up: \(drawerState(in: app).label)")
        }
        for _ in 0..<8 where !(correct.exists && chat.frame.contains(CGPoint(x: correct.frame.midX, y: correct.frame.midY))) {
            chat.swipeDown(velocity: .slow)
        }
        // A list that still scrolls takes the tap as "stop".
        XCTAssertTrue(waitUntilStill(correct), "The list did not come to rest.")
        tapBarItem(correct)
        XCTAssertTrue(waitOrDump(any(app, "correctionBanner"), timeout: 5, in: app), "The box did not open.")
        let input = app.textViews["agentPromptInput"]
        typeCorrection(into: input)
        captureIfRequested("correct-\(card)")
    }

    /// The keyboard's first letters can reach the box after `typeText` returns, so what follows waits for the whole sentence.
    private func typeCorrection(into input: XCUIElement) {
        // The box takes the keyboard after the update that shows it.
        XCTAssertTrue(wait(timeout: 10) { input.value(forKey: "hasKeyboardFocus") as? Bool == true }, "The box did not get the keyboard.")
        input.typeText(", no, coffee")
        XCTAssertTrue(
            wait(timeout: 10) { input.value as? String == "Order the toffee, no, coffee" },
            "The box holds \(String(describing: input.value))."
        )
    }

    /// Split layout: with History open in the AI panel, the voice status row
    /// stays above it with Mute and End (audit A7).
    func testVoiceCanBeMutedAndEndedOverHistoryInThePanel() throws {
        try skipUnlessPad("The split layout's panel hosts History; iPhone shows it as a sheet.")
        let app = launch(["-dc-sample", "-dc-page-state", "topic", "-dc-voice-fake"], orientation: .landscapeLeft)
        let panel = any(app, "aiPanel")
        XCTAssertTrue(waitOrDump(panel, timeout: 20, in: app))
        startVoice(in: app)
        let mute = app.buttons["drawerVoiceMute"]
        XCTAssertTrue(waitOrDump(mute, timeout: 15, in: app), "No voice status row in the panel.")

        openForumMenu(in: app)
        let history = app.buttons["History"].firstMatch
        XCTAssertTrue(history.waitForExistence(timeout: 5))
        history.tap()
        XCTAssertTrue(app.buttons["backToTopic"].waitForExistence(timeout: 10), "History did not open in the panel.")
        XCTAssertTrue(mute.exists, "The voice row went under History.")
        mute.tap()
        if isEnglish(app) { XCTAssertTrue(wait(timeout: 5) { mute.label == "Unmute" }, mute.label) }
        let end = app.buttons["drawerVoiceEnd"]
        XCTAssertTrue(waitForHittable(end))
        end.tap()
        XCTAssertTrue(waitForGone(mute, timeout: 10), "End did not end voice.")
    }

    /// "Tab closed" and the download toasts rest where the words are: they go above them.
    func testAToastStandsAboveTheWords() throws {
        let app = launch(page)
        startVoice(in: app)
        let words = any(app, "voiceWords"), undo = app.buttons["tabClosedUndoButton"]
        XCTAssertTrue(words.waitForExistence(timeout: 10))
        app.buttons["browserTabsButton"].coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).press(forDuration: 1)
        let close = app.buttons["Close This Tab"]
        XCTAssertTrue(close.waitForExistence(timeout: 5), "The tabs button has no menu.")
        close.tap()
        XCTAssertTrue(undo.waitForExistence(timeout: 5), "No toast.")
        var seen = ""
        XCTAssertTrue(wait(timeout: 3) {
            guard undo.exists, words.exists else { return false }
            seen = "toast \(undo.frame), words \(words.frame)"
            return undo.frame.maxY <= words.frame.minY
        }, seen)
        captureIfRequested("voice-toast")
    }

    /// The split bar's microphone; on iPhone a tap on the gold ring.
    private func startVoice(in app: XCUIApplication) {
        // Bar items: iOS 27's toolbar reports them as not hittable, so
        // wait for a frame on screen and tap the coordinate.
        let mic = app.buttons.matching(identifier: "voiceButton").firstMatch
        if waitForBarItem(mic, timeout: 5) {
            tapBarItem(mic)
            return
        }
        let ai = app.buttons["aiButton"]
        XCTAssertTrue(waitForBarItem(ai, timeout: 10), "The bar has neither a microphone nor an AI button.")
        tapBarItem(ai)
    }

    private func isEnglish(_ app: XCUIApplication) -> Bool {
        Locale.preferredLanguages.first?.hasPrefix("en") ?? true
    }
}
