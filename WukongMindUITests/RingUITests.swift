import XCTest

/// The gold ring: a tap talks, a pull opens the chat, and neither ever does both. Voice is the scripted session of
/// `-dc-voice-fake`: no network, microphone or key.
final class RingUITests: DCUITestCase {
    private let page = ["-dc-browse-debug", "-dc-bar-morph-fixture", "long", "-dc-bar", "automatic"]

    func testAPullOpensTheChatAndNeverStartsVoice() throws {
        try skipUnlessPhone("The ring is the iPhone bar's.")
        let app = launch(page + ["-dc-voice-fake"])
        let ring = app.buttons["aiButton"], band = any(app, "voiceBand"), chat = drawerState(in: app)
        XCTAssertTrue(waitForBarItem(ring, timeout: 15))
        pull(ring, by: 43)
        XCTAssertFalse(chat.exists, "43 pt is not enough.")
        XCTAssertFalse(band.exists, "A pull started voice.")
        pull(ring, by: 44)
        XCTAssertTrue(chat.waitForExistence(timeout: 5), "44 pt did not open the chat.")
        closeDrawer(in: app)
        XCTAssertTrue(waitForBarItem(ring))
        XCTAssertFalse(band.exists, "A pull started voice.")

        tapBarItem(ring)
        XCTAssertTrue(band.waitForExistence(timeout: 10), "A tap did not start voice.")
        XCTAssertFalse(chat.exists, "A tap opened the chat too.")
    }

    /// From the chat's button and the address; voice goes on each time.
    func testPullingTheChatOpenKeepsVoiceRunning() throws {
        let (app, band, end) = try talking()
        for name in ["aiButton", "browserTitle"] {
            pull(app.buttons[name], by: 60)
            XCTAssertTrue(end.waitForExistence(timeout: 5), "Pulling \(name) did not open the chat over voice.")
            closeDrawer(in: app)
            XCTAssertTrue(band.waitForExistence(timeout: 5), "Pulling \(name) ended voice.")
        }
    }

    /// On its own: voice ends by itself after 20 quiet seconds.
    func testPullingThePillOpensTheChatOverVoice() throws {
        let (app, _, end) = try talking()
        let web = app.webViews.firstMatch
        web.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.6))
            .press(forDuration: 0.06, thenDragTo: web.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.25)), withVelocity: .default, thenHoldForDuration: 0.35)
        let pill = app.buttons["browserChromeStrip"]
        XCTAssertTrue(pill.waitForExistence(timeout: 5), "Scrolling did not leave the pill.")
        pull(pill, by: 60)
        XCTAssertTrue(end.waitForExistence(timeout: 5), "Pulling the pill did not open the chat over voice.")
    }

    private func talking() throws -> (app: XCUIApplication, band: XCUIElement, end: XCUIElement) {
        try skipUnlessPhone("The ring is the iPhone bar's.")
        let app = launch(page + ["-dc-voice-fake"])
        let ring = app.buttons["aiButton"], band = any(app, "voiceBand")
        XCTAssertTrue(waitForBarItem(ring, timeout: 15))
        // Before voice starts, which ends by itself: a page still loading does not scroll, and the bar stays whole.
        XCTAssertTrue(app.webViews.staticTexts.firstMatch.waitForExistence(timeout: Self.webKitLimit), "The page did not load.")
        tapBarItem(ring)
        XCTAssertTrue(band.waitForExistence(timeout: 10), "A tap did not start voice.")
        return (app, band, app.buttons["drawerVoiceEnd"])
    }

    func testWithTheBarOnTopTheChatIsPulledDown() throws {
        try skipUnlessPhone("The ring is the iPhone bar's.")
        let app = launch(["-dc-browse-debug", "-dc-bar-morph-fixture", "long", "-dc-bar", "top", "-dc-voice-fake"])
        let ring = app.buttons["aiButton"], chat = drawerState(in: app)
        XCTAssertTrue(waitForBarItem(ring, timeout: 15))
        pull(ring, by: -43)
        XCTAssertFalse(chat.exists, "43 pt is not enough.")
        pull(ring, by: -60)
        XCTAssertTrue(chat.waitForExistence(timeout: 5), "Pulling down did not open the chat.")
    }

    func testAStruckOutMicrophoneSaysWhyAndOffersTheChat() throws {
        try skipUnlessPhone("The ring is the iPhone bar's.")
        let app = launch(page + ["-dc-voice-fake", "-dc-voice-mic-denied"])
        let ring = app.buttons["aiButton"]
        XCTAssertTrue(waitForBarItem(ring, timeout: 15))
        tapBarItem(ring)
        XCTAssertTrue(app.buttons["voiceLine-openSettings"].waitForExistence(timeout: 5), "No way to iOS Settings.")
        XCTAssertFalse(any(app, "voiceBand").exists)
        app.buttons["voiceLine-typeInstead"].tap()
        XCTAssertTrue(drawerState(in: app).waitForExistence(timeout: 5))
    }

    /// The ring talks although an answer waits: the row above the bar opens it.
    func testAReadyAnswerIsARowAboveTheBar() throws {
        try skipUnlessPhone("The ring is the iPhone bar's.")
        let app = launch(["-dc-sample", "-dc-page-state", "topic", "-dc-answer-ready", "-dc-voice-fake"])
        closeDrawer(in: app)
        let row = app.buttons["dockAnswerReady"], ring = app.buttons["aiButton"]
        XCTAssertTrue(waitOrDump(row, timeout: 10, in: app))
        tapBarItem(ring)
        XCTAssertTrue(app.descendants(matching: .any)["voiceWords"].waitForExistence(timeout: 10), "The ring did not talk.")
        XCTAssertFalse(drawerState(in: app).exists)
    }

    func testTheTipShowsAndCloses() throws {
        try skipUnlessPhone("The ring is the iPhone bar's.")
        let app = launch(page + ["-dc-voice-fake", "-dc-ring-tip"])
        let done = app.buttons["dockRingTipDone"]
        XCTAssertTrue(waitOrDump(done, timeout: 15, in: app))
        done.tap()
        XCTAssertTrue(waitForGone(done, timeout: 5))
    }

    // MARK: Turning the screen

    /// The band, then the chat pulled open over voice: both stay, and voice goes on.
    func testTurningTheScreenKeepsVoiceAndTheChat() throws {
        try skipUnlessPhone("The ring is the iPhone bar's; the iPad's test is below.")
        let app = launch(page + ["-dc-voice-fake"])
        let ring = app.buttons["aiButton"], band = any(app, "voiceBand"), end = app.buttons["drawerVoiceEnd"]
        XCTAssertTrue(waitForBarItem(ring, timeout: 15))
        tapBarItem(ring)
        XCTAssertTrue(band.waitForExistence(timeout: 10))
        turn(app, .landscapeLeft)
        XCTAssertTrue(band.waitForExistence(timeout: 5), "Turning ended voice.")
        XCTAssertTrue(waitForBarItem(ring))
        captureIfRequested("ring-turned-voice")
        pull(ring, by: 60)
        XCTAssertTrue(end.waitForExistence(timeout: 5), "Pulling does nothing in landscape.")
        captureIfRequested("ring-turned-chat")
        turn(app, .portrait)
        XCTAssertTrue(end.waitForExistence(timeout: 5), "Turning closed the chat or ended voice.")
        captureIfRequested("ring-back-chat")
        closeDrawer(in: app)
        XCTAssertTrue(band.waitForExistence(timeout: 5))
    }

    func testTurningTheIPadKeepsVoice() throws {
        try skipUnlessPad("The iPhone's test is above.")
        let app = launch(page + ["-dc-voice-fake"])
        let mic = app.buttons.matching(identifier: "voiceButton").firstMatch
        let start = waitForBarItem(mic, timeout: 15) ? mic : app.buttons["aiButton"]
        XCTAssertTrue(waitForBarItem(start))
        tapBarItem(start)
        let band = any(app, "voiceBand")
        XCTAssertTrue(band.waitForExistence(timeout: 10))
        captureIfRequested("pad-portrait-voice")
        for orientation in [UIDeviceOrientation.landscapeLeft, .portrait] {
            turn(app, orientation)
            XCTAssertTrue(band.waitForExistence(timeout: 5), "Turning ended voice.")
            XCTAssertEqual(app.descendants(matching: .any).matching(identifier: "voiceBand").count, 1)
            captureIfRequested("pad-turned-voice-\(orientation.rawValue)")
        }
    }

    /// Every line of the lesson page can be read both ways up, on iPhone and iPad.
    func testTheLessonPageTurns() throws {
        let app = launch(["-dc-sample", "-dc-forums-home", "-dc-show-settings", "gestures"])
        let names = ["tap", "pull", "slideRight", "slideLeft"]
        XCTAssertTrue(waitOrDump(any(app, "voiceGesture-tap"), timeout: 15, in: app))
        for orientation in [UIDeviceOrientation.landscapeLeft, .portrait] {
            turn(app, orientation)
            let window = app.windows.firstMatch
            for name in orientation.isLandscape ? names : names.reversed() {
                let line = any(app, "voiceGesture-\(name)")
                for _ in 0..<6 where !window.frame.contains(line.frame) {
                    let down = line.frame.minY < window.frame.minY
                    let start = window.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: down ? 0.4 : 0.8))
                    start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: 0, dy: down ? 150 : -150)), withVelocity: .slow, thenHoldForDuration: 0.1)
                }
                XCTAssertTrue(line.isHittable && window.frame.contains(line.frame), "\(name) can't be read: \(line.frame) in \(window.frame)")
                captureIfRequested("lesson-\(name)-\(orientation.isLandscape ? "landscape" : "portrait")")
            }
        }
    }

    private func turn(_ app: XCUIApplication, _ orientation: UIDeviceOrientation) {
        XCUIDevice.shared.orientation = orientation
        let window = app.windows.firstMatch
        XCTAssertTrue(wait(timeout: 10) { (window.frame.width > window.frame.height) == orientation.isLandscape }, "The screen did not turn.")
    }

    /// The way for people who can't pull.
    func testTheMenuHasTheChat() throws {
        try skipUnlessPhone("The ring is the iPhone bar's.")
        let app = launch(page + ["-dc-voice-fake"])
        openForumMenu(in: app)
        let chat = app.buttons.matching(NSPredicate(format: "identifier == 'forumMenuChat' OR label BEGINSWITH 'Chat'")).firstMatch
        XCTAssertTrue(waitOrDump(chat, timeout: 5, in: app))
        chat.tap()
        XCTAssertTrue(drawerState(in: app).waitForExistence(timeout: 5))
        closeDrawer(in: app)
        XCTAssertFalse(any(app, "voiceBand").exists)
    }

    private func pull(_ element: XCUIElement, by distance: CGFloat) {
        let start = element.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: 0, dy: -distance)), withVelocity: .slow, thenHoldForDuration: 0.3)
    }
}
