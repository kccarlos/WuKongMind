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
        // Without voice the bar takes no slide.
        slide(on: title, by: 160)
        XCTAssertFalse(band.exists)
        XCTAssertTrue(title.exists)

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
    /// swaps the iPhone bar for the split bar with the panel.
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

    /// The finger has slid far enough and still lies there when the window turns: nothing is muted or ended.
    func testASlideDoesNothingWhenTheScreenTurnsUnderIt() throws {
        for distance: CGFloat in [170, -170] {
            let app = launch(page)
            startVoice(in: app)
            let band = any(app, "voiceBand"), title = app.buttons["browserTitle"]
            XCTAssertTrue(wait(timeout: 10) { band.exists && band.label == "listening on" }, "Voice did not start.")
            let turned = expectation(description: "turned")
            // The main queue runs on while the slide waits for its finger.
            DispatchQueue.main.asyncAfter(deadline: .now() + 2) {
                XCUIDevice.shared.orientation = .landscapeLeft
                turned.fulfill()
            }
            slide(on: title, by: distance, holdingFor: 6)
            wait(for: [turned], timeout: 10)
            rotate(app, to: .landscapeLeft)
            assertOneVoice(in: app, says: "listening on")
            app.terminate()
        }
    }

    private func rotate(_ app: XCUIApplication, to orientation: UIDeviceOrientation) {
        XCUIDevice.shared.orientation = orientation
        let isWide = orientation.isLandscape
        XCTAssertTrue(wait(timeout: 8) { let size = app.windows.firstMatch.frame.size; return (size.width > size.height) == isWide }, "The window did not turn.")
    }

    /// One band, around the bar and on the screen, and one place that says the state: above the iPhone bar, or in the
    /// split layout's panel.
    private func assertOneVoice(in app: XCUIApplication, says label: String, line: UInt = #line) {
        let bands = app.descendants(matching: .any).matching(identifier: "voiceBand")
        let words = app.descendants(matching: .any).matching(identifier: "voiceWords")
        let row = app.buttons.matching(identifier: "drawerVoiceMute")
        let bar = any(app, "browserBar"), pill = app.buttons["browserChromeStrip"]
        let holds = wait(timeout: 8) {
            guard bands.count == 1, bands.firstMatch.label == label else { return false }
            let inside = pill.exists ? pill.frame.insetBy(dx: 0, dy: 10) : bar.frame
            let band = bands.firstMatch.frame
            guard band.insetBy(dx: -1, dy: -1).contains(inside), band.width <= inside.width + 14,
                  app.windows.firstMatch.frame.contains(band) else { return false }
            return usesDrawerLayout(app) ? words.count == 1 && row.count == 0 : words.count == 0 && row.count == 1
        }
        XCTAssertTrue(
            holds,
            "\(bands.count) bands \(bands.firstMatch.exists ? "\(bands.firstMatch.label) \(bands.firstMatch.frame)" : ""), bar \(bar.exists ? bar.frame : .null), \(words.count) words, \(row.count) rows",
            line: line
        )
    }

    private func slide(on element: XCUIElement, by distance: CGFloat, holdingFor hold: TimeInterval = 0.2) {
        let start = element.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: distance, dy: 0)), withVelocity: .default, thenHoldForDuration: hold)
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

    /// The bar's microphone (the iPhone Forums home has one too; on a page a
    /// long press on the AI button starts voice).
    private func startVoice(in app: XCUIApplication) {
        // Bar items: iOS 27's toolbar reports them as not hittable, so
        // wait for a frame on screen and tap the coordinate.
        let mic = app.buttons.matching(identifier: "voiceButton").firstMatch
        if waitForBarItem(mic, timeout: 5) {
            tapBarItem(mic)
            return
        }
        // On a page the bar has no mic: a long press on the AI button starts voice.
        let ai = app.buttons["aiButton"]
        XCTAssertTrue(waitForBarItem(ai, timeout: 10), "The bar has neither a microphone nor an AI button.")
        pressBarItem(ai, duration: 1.0)
    }

    private func isEnglish(_ app: XCUIApplication) -> Bool {
        Locale.preferredLanguages.first?.hasPrefix("en") ?? true
    }
}
