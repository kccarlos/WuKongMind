import XCTest

/// One panel 2b: the suggestion row per page kind and the thread
/// suggestions that run the existing engines (DEBUG sample, no network AI).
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

    private func expectChips(_ ids: [String], absent: [String] = [], in app: XCUIApplication) {
        for id in ids {
            XCTAssertTrue(waitOrDump(chip(app, id), timeout: 20, in: app), "Missing suggestion \(id).")
        }
        for id in absent {
            XCTAssertFalse(chip(app, id).exists, "Suggestion \(id) must not show here.")
        }
    }

    /// A forum thread, a forum list, an article and an unknown page: the same six, in order.
    func testEveryPageShowsTheSameSuggestions() {
        let ids = ["summarize", "readAloud", "followReplies", "searchForum", "makeDark", "removeDistractions"]
        let pages = [("forum-thread", thread), ("forum-list", ["-dc-sample", "-dc-page-state", "forumHome"]),
                     ("article", ["-dc-sample", "-dc-page-state", "notForum"]),
                     ("unknown-page", ["-dc-sample", "-dc-page-state", "maybe"])]
        for (name, arguments) in pages {
            let app = launch(arguments)
            showAssistant(in: app)
            for id in ids {
                XCTAssertTrue(waitOrDump(chip(app, id), timeout: 20, in: app), "Missing suggestion \(id) on \(name).")
            }
            let order = ids.map { chip(app, $0).frame.minX }
            XCTAssertEqual(order, order.sorted(), "Wrong order on \(name): \(order)")
            XCTAssertFalse(app.buttons["suggestionPageBroken"].exists, "suggestionPageBroken must not show without active scripts.")
            capture("suggestions-\(name)")
            app.terminate()
        }
    }

    /// The boards PhoneNextSteps and PhoneNextStepsDark: the Agent's next steps come first, and a tap sends one.
    func testNextStepsComeFirstAndATapSendsTheChipsText() {
        for style in ["Light", "Dark"] {
            let app = launch(["-dc-browser-agent-demo", "next-steps", "-dc-drawer-detent", "large", "-AppleInterfaceStyle", style])
            showAssistant(in: app)
            // The demo launch asks one question itself.
            let step = app.buttons["suggestionNext"].firstMatch
            XCTAssertTrue(waitOrDump(step, timeout: 30, in: app), "Missing next step.")
            XCTAssertTrue(waitForHittable(step), "The next steps sit first, hittable without scrolling.")
            XCTAssertEqual(step.label, "Summarize the ferry thread")
            XCTAssertLessThan(step.frame.minX, chip(app, "summarize").frame.minX, "Next steps come before the page's suggestions.")
            capture("next-steps-\(style.lowercased())")

            step.tap()
            XCTAssertTrue(app.staticTexts["Summarize the ferry thread"].firstMatch.waitForExistence(timeout: 15), "The tap did not send the chip's text.")
            XCTAssertTrue(app.buttons["suggestionNext"].firstMatch.waitForNonExistence(timeout: 15), "A new turn replaces the next steps.")
            app.terminate()
        }
    }

    /// Settings › Agent › Suggestions (boards PhoneSuggestions and PhoneSuggestionsDark):
    /// add, restore, delete, edit and reorder; the row then shows exactly that list.
    func testTheRowShowsTheListMadeInSettings() {
        for style in ["Light", "Dark"] {
            let app = launch(thread + ["-dc-panel-settings", "-AppleInterfaceStyle", style])
            let agent = app.buttons["settingsRow-agent"]
            XCTAssertTrue(waitOrDump(agent, timeout: 30, in: app), "Settings did not open.")
            agent.tap()
            let page = app.buttons["settingsRow-suggestions"]
            XCTAssertTrue(reveal(page, in: app), "Missing the Suggestions row.")
            page.tap()

            func entry(_ text: String) -> XCUIElement {
                app.buttons.matching(identifier: "suggestionEntry").matching(NSPredicate(format: "label == %@", text)).firstMatch
            }
            let field = app.textFields["suggestionAddField"]
            func add(_ text: String) {
                type(text, into: field)
                app.buttons["suggestionAdd"].tap()
                // A device keeps its keyboard up over the list (the simulator has none): wait for it, then Return puts it away.
                if app.keyboards.firstMatch.waitForExistence(timeout: 3) { field.typeText("\n") }
                XCTAssertTrue(entry(text).waitForExistence(timeout: 10), "\(text) was not added.")
            }
            XCTAssertTrue(waitOrDump(entry("Make it dark"), timeout: 10, in: app), "Missing the built-ins.")
            captureIfRequested("suggestions-settings-\(style.lowercased())")

            // Restore Defaults asks first, because there is a suggestion of the person's own.
            add("Mine to lose")
            let restore = app.buttons["suggestionRestore"]
            XCTAssertTrue(reveal(restore, in: app))
            restore.tap()
            app.alerts.buttons["Restore Defaults"].tap()
            XCTAssertTrue(waitForGone(entry("Mine to lose"), timeout: 10), "Restore Defaults kept it.")

            XCTAssertTrue(reveal(entry("Make it dark"), in: app))
            entry("Make it dark").swipeLeft()
            captureIfRequested("suggestions-delete-\(style.lowercased())")
            app.buttons["Delete"].tap()
            XCTAssertTrue(waitForGone(entry("Make it dark"), timeout: 10), "Delete kept the built-in.")

            // Return adds too, and puts the keyboard away so the whole list can be dragged.
            type("Translate to Chinese\n", into: field)
            XCTAssertTrue(entry("Translate to Chinese").waitForExistence(timeout: 10), "Return did not add it.")
            XCTAssertTrue(waitForGone(app.keyboards.firstMatch, timeout: 10))
            captureIfRequested("suggestions-added-\(style.lowercased())")

            entry("Remove distractions").tap()
            let editor = app.alerts.textFields.firstMatch
            XCTAssertTrue(editor.waitForExistence(timeout: 10), "Tapping a row did not edit it.")
            editor.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.5)).tap()
            editor.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: "Remove distractions".count) + "Hide the ads…")
            // On a device a tap on Save while the keyboard is up does not save: tap the title first.
            let save = app.alerts.buttons["Save"]
            XCTAssertTrue(wait(timeout: 10) { editor.value as? String == "Hide the ads…" && save.isHittable }, "The typed text did not reach the alert.")
            app.alerts.firstMatch.staticTexts["Edit Suggestion"].tap()
            save.tap()
            XCTAssertTrue(entry("Hide the ads…").waitForExistence(timeout: 10), "The edit was not saved.")

            let edit = app.navigationBars.buttons["Edit"]
            edit.tap()
            let handle = app.buttons["Reorder Translate to Chinese"]
            XCTAssertTrue(waitOrDump(handle, timeout: 10, in: app), "Edit shows no handles.")
            // In Edit mode the rows are not buttons: their handles are what moves.
            let top = app.buttons["Reorder Summarize this page"]
            handle.press(forDuration: 0.6, thenDragTo: top)
            XCTAssertTrue(
                wait(timeout: 10) { handle.frame.minY < top.frame.minY },
                "The drag did not move the row."
            )
            captureIfRequested("suggestions-reorder-\(style.lowercased())")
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
                            "Search this site…", "Hide the ads…"]
            XCTAssertTrue(
                wait(timeout: 10) { chips.allElementsBoundByIndex.map(\.label) == expected },
                "The row shows \(chips.allElementsBoundByIndex.map(\.label))."
            )
            captureIfRequested("suggestions-row-\(style.lowercased())")
            app.terminate()
        }
    }

    func testPageBrokenSuggestionPromotesFirstWhenCurrentPageScriptsHaveErrors() {
        let app = launch([
            "-dc-browser-agent-demo", "empty",
            "-dc-scripts-sample", "page-error",
            "-dc-drawer-detent", "large"
        ])
        showAssistant(in: app)
        let broken = app.buttons["suggestionPageBroken"].firstMatch
        XCTAssertTrue(waitOrDump(broken, timeout: 20, in: app), "Missing suggestionPageBroken.")
        XCTAssertTrue(waitForHittable(broken), "suggestionPageBroken must sit first and hittable without scrolling when scripts have errors.")
    }

    // The two read-aloud tests use `-dc-podcast-fake` (silent audio): the real
    // AVSpeechSynthesizer starves the app's main thread on a CI runner, so UI
    // queries time out and the next launch fails (main CI 44130863162). They
    // test the flow, not the voice.

    /// Summarize runs `summarize_topic` (summary card under its row); Read it to me then runs `read_aloud`.
    func testSummarizeThenReadAloudUseTheExistingEngines() {
        let app = launch(thread + ["-dc-no-summary", "-dc-fake-summary", "-dc-podcast-fake"])
        showAssistant(in: app)
        scrollToChip(app, "summarize").tap()
        XCTAssertTrue(any(app, "capabilityThreadSummaryCard").waitForExistence(timeout: 30), "Missing summary card under summarize_topic.")
        captureIfRequested("suggestion-summary-done")

        let read = scrollToChip(app, "readAloud")
        read.tap()
        let listenRow = any(app, "capabilityListenRow")
        XCTAssertTrue(listenRow.waitForExistence(timeout: 15), "Missing listen card under read_aloud.")
        XCTAssertTrue(
            wait(timeout: 30) { (listenRow.value as? String) == "Pause" },
            "Read it to me did not start reading the summary aloud."
        )
        captureIfRequested("suggestion-read-aloud")
    }

    /// Read it to me with no summary yet: it summarizes first, then reads.
    func testReadAloudWithoutASummarySummarizesFirst() {
        let app = launch(thread + ["-dc-no-summary", "-dc-fake-summary", "-dc-podcast-fake"])
        showAssistant(in: app)
        scrollToChip(app, "readAloud").tap()
        let listenRow = any(app, "capabilityListenRow")
        XCTAssertTrue(listenRow.waitForExistence(timeout: 30), "Read it to me did not summarize and start listen row.")
        XCTAssertTrue(
            wait(timeout: 30) { (listenRow.value as? String) == "Pause" },
            "The summary was not read aloud once written."
        )
        if usesDrawerLayout(app) { dragDrawer(in: app, to: 0.08) }
        any(app, "agentScroll").swipeDown()
        XCTAssertTrue(any(app, "summaryContent").waitForExistence(timeout: 5), "Read it to me did not write the summary.")
    }

    /// Notify me follows the thread: the Agent says "Following.", the switch
    /// in This page is on, and the suggestion is gone.
    func testNotifyMeFollowsTheThread() {
        // `-dc-notifications-granted`: the system permission alert is not what this test
        // checks, and on a slow runner it raced the 60 s wait (main CI 44185565340).
        let app = launch(thread + ["-dc-notifications-granted"])
        showAssistant(in: app)
        let follow = scrollToChip(app, "followReplies")
        follow.tap()
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let allow = springboard.buttons["Allow"]
        let reply = app.staticTexts.matching(label(contains: "Following.")).firstMatch
        // A fresh simulator asks for notification permission, and the agent
        // waits for the answer. The alert can come late on a slow runner, so
        // tap Allow whenever it shows up while waiting for the reply.
        let followed = wait(timeout: 60) {
            if allow.exists { allow.tap() }
            return reply.exists
        }
        if !followed { attachTree(app) }
        XCTAssertTrue(followed, "No Following confirmation.")
        XCTAssertTrue(waitForGone(follow, timeout: 5), "Notify me stays after following.")
        captureIfRequested("suggestion-following")

        app.buttons["pageCapabilitiesSeal"].firstMatch.tap()
        let toggle = app.switches["pageTopicFollowing"].firstMatch
        XCTAssertTrue(waitOrDump(toggle, timeout: 10, in: app), "This page has no Following switch.")
        XCTAssertEqual(toggle.value as? String, "1", "The Following switch is off after Notify me.")
    }

    /// Search this forum… fills the box; sending routes the completed query to the one Agent conversation.
    func testSearchThisForumFillsTheBoxThenSendsToAgent() {
        let app = launch(thread)
        showAssistant(in: app)
        scrollToChip(app, "searchForum").tap()
        let input = app.textViews["agentPromptInput"]
        XCTAssertTrue(wait(timeout: 5) { (input.value as? String) == "Search this site " }, "Got \(String(describing: input.value)).")
        XCTAssertFalse(chip(app, "summarize").exists, "The row hides once the box has text.")
        input.typeText("for streaming bugs")
        app.buttons["agentSendButton"].tap()
        let userTurn = any(app, "agentUserMessage")
        XCTAssertTrue(waitOrDump(userTurn, timeout: 15, in: app), "The search did not send to the Agent.")
        XCTAssertTrue(
            app.staticTexts.matching(label(contains: "Search this site for streaming bugs")).firstMatch.waitForExistence(timeout: 10),
            "The sent search text is not shown in the Agent conversation."
        )
        captureIfRequested("suggestion-search-agent")
    }
}
