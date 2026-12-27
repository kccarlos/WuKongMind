import XCTest

/// App Review 5.1.2(i) & 5.1.1(i): the full-screen consent pages over the running app. That nothing is sent before
/// Allow, and what Don't Allow and Withdraw do: `AIDataConsentTests`.
final class AIConsentUITests: DCUITestCase {
    private let sample = ["-dc-sample", "-dc-page-state", "topic"]

    /// Separate live voice consent page shows before starting voice.
    func testVoiceConsentPageShowsBeforeVoice() throws {
        try skipUnlessPhone("The browser bar voice button is an iPhone behavior.")
        let app = launch(["-dc-sample", "-dc-forums-home", "-dc-voice-fake", "-dc-ask-voice-consent"])
        let mic = app.buttons.matching(identifier: "voiceButton").firstMatch
        if waitForBarItem(mic, timeout: 5) {
            tapBarItem(mic)
        } else {
            let ai = app.buttons["aiButton"]
            XCTAssertTrue(waitForBarItem(ai, timeout: 10), "Neither voiceButton nor aiButton found.")
            pressBarItem(ai, duration: 1.0)
        }

        let page = any(app, "voiceConsentPage")
        XCTAssertTrue(waitOrDump(page, timeout: 10, in: app), "Live voice consent page did not appear.")
        let title = any(app, "voiceConsentTitle")
        XCTAssertTrue(title.waitForExistence(timeout: 5))
        XCTAssertEqual(title.label, "Send microphone audio to Google AI Studio?")
        for line in [
            "The title and site name of each page you view while voice is on",
            "The last three rounds of your typed chat, with the answers",
            "Titles of up to eight older chats, and the passages found when you ask about one"
        ] {
            XCTAssertTrue(app.staticTexts[line].exists, "The page does not say: \(line)")
        }
        XCTAssertTrue(app.links["voiceConsentAppPrivacy"].exists || any(app, "voiceConsentAppPrivacy").exists, "App privacy policy link is missing on voice consent page.")

        app.buttons["voiceConsentDecline"].tap()
        XCTAssertTrue(waitForGone(page, timeout: 10), "Don't Allow did not close voice consent page.")
    }

    /// WUKO-205: Agent on one provider (Google Vertex AI) and Summaries on another
    /// (Anthropic). After allowing the Agent's provider, `summarize_topic` shows the
    /// consent page for the second provider, and Allow completes the summary card.
    func testAgentToolOnSecondProviderAsksForConsentAndProceedsAfterAllow() throws {
        try skipUnlessPhone("The AI drawer is an iPhone behavior.")
        let app = launch(
            sample + [
                "-dc-no-summary",
                "-dc-fake-summary",
                "-dc-agent-model", "vertexai:gemini-2.5-flash",
                "-dc-ask-ai-consent"
            ]
        )
        let state = drawerState(in: app)
        XCTAssertTrue(waitOrDump(state, timeout: 20, in: app), "The sample did not open the drawer.")

        let summarize = app.buttons["suggestion-summarize"].firstMatch
        XCTAssertTrue(waitForHittable(summarize, timeout: 15), "Summarize suggestion is missing.")
        summarize.tap()

        // 1. Agent's provider (Google Vertex AI) asks first.
        let page = any(app, "aiConsentPage")
        XCTAssertTrue(waitOrDump(page, timeout: 10, in: app), "Consent page for the Agent's provider did not appear.")
        let title = any(app, "aiConsentTitle")
        XCTAssertTrue(title.waitForExistence(timeout: 5))
        XCTAssertEqual(title.label, "Send web page content to Google Vertex AI?")
        XCTAssertTrue(any(app, "aiConsentTerms").exists, "Provider terms link is missing.")
        XCTAssertTrue(any(app, "aiConsentAppPrivacy").exists, "App privacy policy link is missing.")
        XCTAssertFalse(any(app, "capabilityThreadSummaryCard").exists, "Nothing may run before the answer.")
        app.buttons["aiConsentAllow"].tap()

        // 2. `summarize_topic` uses Summaries' provider (Anthropic), which asks next.
        let secondTitle = app.staticTexts["Send web page content to Anthropic?"].firstMatch
        XCTAssertTrue(
            waitOrDump(secondTitle, timeout: 15, in: app),
            "Consent page for the tool's second provider (Anthropic) did not appear."
        )
        XCTAssertFalse(any(app, "capabilityThreadSummaryCard").exists, "Summary must not run before allowing the second provider.")

        app.buttons["aiConsentAllow"].tap()
        XCTAssertTrue(waitForGone(page, timeout: 10), "Allow did not close the second consent page.")
        XCTAssertTrue(waitOrDump(any(app, "capabilityThreadSummaryCard"), timeout: 30, in: app), "Summary card did not appear after allowing the second provider.")
    }
}
