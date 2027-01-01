import XCTest

/// The suggestion row on a thread: the list made in Settings, and the main journey, summarize then
/// listen (DEBUG sample, no network AI). Which chips show where: `SuggestionRoutingTests`.
final class SuggestionRowUITests: DCUITestCase {
    private let thread = ["-dc-sample", "-dc-page-state", "topic", "-dc-not-following"]

    private func chip(_ app: XCUIApplication, _ id: String) -> XCUIElement {
        app.buttons["suggestion-\(id)"].firstMatch
    }

    /// The row scrolls sideways: swipe until the chip can be tapped.
    @discardableResult
    private func scrollToChip(_ app: XCUIApplication, _ id: String) -> XCUIElement {
        let element = chip(app, id)
        XCTAssertTrue(waitOrDump(element, timeout: 20, in: app), "Missing suggestion \(id).")
        // Swipe only once the row itself is on screen: right after launch the
        // drawer is still sliding up, the row's visible frame is empty and a
        // swipe there does nothing useful while the retries scroll the row past
        // the chip (WUKO-153: "Suggestion readAloud cannot be tapped").
        let row = any(app, "suggestionRow")
        var swipes = 0
        while !element.isHittable, swipes < 4 {
            guard waitForHittable(row, timeout: 20) else { break }
            if element.isHittable { break }
            row.swipeLeft()
            swipes += 1
        }
        XCTAssertTrue(waitForHittable(element), "Suggestion \(id) cannot be tapped.")
        return element
    }

    /// Settings › Agent › Suggestions by hand: add with Return, swipe to delete, drag to reorder;
    /// the row then shows exactly that list. The list's rules are in `SuggestionRoutingTests`.
    func testTheRowShowsTheListMadeInSettings() {
        let app = launch(thread + ["-dc-panel-settings"])
        let agent = app.buttons["settingsRow-agent"]
        XCTAssertTrue(waitOrDump(agent, timeout: 30, in: app), "Settings did not open.")
        agent.tap()
        let page = app.buttons["settingsRow-suggestions"]
        XCTAssertTrue(reveal(page, in: app), "Missing the Suggestions row.")
        page.tap()

        func entry(_ text: String) -> XCUIElement {
            app.buttons.matching(identifier: "suggestionEntry").matching(NSPredicate(format: "label == %@", text)).firstMatch
        }
        XCTAssertTrue(waitOrDump(entry("Make it dark"), timeout: 10, in: app), "Missing the built-ins.")
        entry("Make it dark").swipeLeft()
        app.buttons["Delete"].tap()
        XCTAssertTrue(waitForGone(entry("Make it dark"), timeout: 10), "Delete kept the built-in.")

        // Return adds, and puts the keyboard away so the whole list can be dragged.
        type("Translate to Chinese\n", into: app.textFields["suggestionAddField"])
        XCTAssertTrue(entry("Translate to Chinese").waitForExistence(timeout: 10), "Return did not add it.")
        XCTAssertTrue(waitForGone(app.keyboards.firstMatch, timeout: 10))

        app.navigationBars.buttons["Edit"].tap()
        let handle = app.buttons["Reorder Translate to Chinese"]
        XCTAssertTrue(waitOrDump(handle, timeout: 10, in: app), "Edit shows no handles.")
        let top = app.buttons["Reorder Summarize this page"]
        handle.press(forDuration: 0.6, thenDragTo: top)
        XCTAssertTrue(wait(timeout: 10) { handle.frame.minY < top.frame.minY }, "The drag did not move the row.")
        app.navigationBars.buttons["Done"].tap()

        tapNavigationBack(in: app)
        XCTAssertTrue(app.navigationBars["Agent"].waitForExistence(timeout: 10))
        tapNavigationBack(in: app)
        XCTAssertTrue(app.navigationBars["Settings"].waitForExistence(timeout: 10))
        closeSettings(in: app)
        showAssistant(in: app)
        let chips = any(app, "suggestionRow").buttons
        XCTAssertTrue(chips.firstMatch.waitForExistence(timeout: 20), "No suggestion row.")
        let expected = ["Translate to Chinese", "Summarize this page", "Read it to me", "Follow this discussion",
                        "Search this site…", "Remove distractions"]
        XCTAssertTrue(
            wait(timeout: 10) { chips.allElementsBoundByIndex.map(\.label) == expected },
            "The row shows \(chips.allElementsBoundByIndex.map(\.label))."
        )
    }

    /// `-dc-podcast-fake` speaks silence through the real player: this tests the flow, not the voice.
    /// Summarize runs `summarize_topic` (summary card under its row); Read it to me then runs `read_aloud`.
    func testSummarizeThenReadAloudUseTheExistingEngines() {
        let app = launch(thread + ["-dc-no-summary", "-dc-fake-summary", "-dc-podcast-fake"])
        showAssistant(in: app)
        scrollToChip(app, "summarize").tap()
        XCTAssertTrue(any(app, "capabilityThreadSummaryCard").waitForExistence(timeout: 30), "Missing summary card under summarize_topic.")

        let read = scrollToChip(app, "readAloud")
        read.tap()
        let listenRow = any(app, "capabilityListenRow")
        XCTAssertTrue(listenRow.waitForExistence(timeout: 15), "Missing listen card under read_aloud.")
        XCTAssertTrue(
            wait(timeout: 30) { (listenRow.value as? String) == "Pause" },
            "Read it to me did not start reading the summary aloud."
        )
    }

    /// Gemini is not asked for next steps: the app offers its own once the answer is there, and a tap sends one.
    func testAGeminiAnswerGetsNextSteps() {
        let app = launch([
            "-dc-sample", "-dc-browser-agent-fixture-page", "-dc-browser-agent-demo", "next-steps",
            "-dc-demo-gemini", "-dc-drawer-detent", "large"
        ])
        showAssistant(in: app)
        XCTAssertTrue(waitOrDump(any(app, "agentAssistantReply"), timeout: 30, in: app), "No answer.")
        let next = app.buttons.matching(identifier: "suggestionNext")
        XCTAssertTrue(waitOrDump(next.firstMatch, timeout: 10, in: app), "No next steps.")
        let first = next.firstMatch.label
        XCTAssertEqual(first, "Summarize the first one")
        XCTAssertEqual(next.element(boundBy: 1).label, "Compare them in a table")
        capture("gemini-next-steps")
        next.firstMatch.tap()
        let sent = app.staticTexts.matching(identifier: "agentUserMessage").matching(NSPredicate(format: "label == %@", first))
        XCTAssertTrue(waitOrDump(sent.firstMatch, timeout: 20, in: app), "The tap sent nothing.")
        XCTAssertTrue(waitForGone(next.firstMatch, timeout: 20), "A short answer needs no next steps.")
    }
}
