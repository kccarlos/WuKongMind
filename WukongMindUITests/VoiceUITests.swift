import XCTest

/// The voice UI on a scripted session (`-dc-voice-fake`: a fake Gemini Live
/// transport and silent audio inside the app): the voice bar's states and
/// transcript, the typed-input path and ending. No network, microphone or key.
final class VoiceUITests: DCUITestCase {
    func testTheVoiceBarTalksAndEnds() throws {
        try skipUnlessPhone("The split layout shows voice in the panel's status row (next test), not in a Dock.")
        let app = launch(["-dc-sample", "-dc-page-state", "topic", "-dc-drawer-first-run", "-dc-voice-fake"])
        startVoice(in: app)

        // The bar connects, listens and shows the model's greeting.
        let bar = any(app, "voiceBar")
        XCTAssertTrue(bar.waitForExistence(timeout: 10), "The voice Dock did not appear.")
        XCTAssertTrue(any(app, "voiceBarState").isEnabled, "Voice state header must not be dimmed by a disabled button style.")
        // The Dock replaces the bar: one floating layer.
        XCTAssertFalse(app.buttons["aiButton"].exists, "The bar shows under the Dock.")
        let transcript = any(app, "voiceTranscript")
        XCTAssertTrue(transcript.waitForExistence(timeout: 10), "No transcript line.")
        if isEnglish(app) {
            XCTAssertTrue(wait(timeout: 5) { transcript.label.contains("listening") }, transcript.label)
        }

        // Typed instead of spoken (DEBUG builds): the reply comes back.
        let field = app.textFields["voiceTextField"]
        XCTAssertTrue(field.waitForExistence(timeout: 5), "No typed-input field in a DEBUG build.")
        field.tap()
        field.typeText("next post\n")
        XCTAssertTrue(wait(timeout: 5) { any(app, "voiceTranscript").label.contains("next post") }, "The typed turn got no reply.")

        // Mute, then end.
        let mute = app.buttons["voiceMute"]
        XCTAssertTrue(mute.exists)
        mute.tap()
        let end = app.buttons["voiceEnd"]
        XCTAssertTrue(waitForHittable(end))
        end.tap()
        let close = app.buttons["voiceBarClose"]
        XCTAssertTrue(close.waitForExistence(timeout: 5), "An ended session keeps its bar until closed.")
        close.tap()
        XCTAssertTrue(waitForGone(bar, timeout: 5))
        // Ending returns the bar.
        XCTAssertTrue(waitForBarItem(app.buttons["forumSwitcher"], timeout: 10), "The bar did not come back.")

        // Next tap starts again.
        startVoice(in: app)
        XCTAssertTrue(bar.waitForExistence(timeout: 10))
        app.buttons["voiceEnd"].tap()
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
