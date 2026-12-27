import UIKit
import XCTest

/// The iPhone AI drawer on sample data (`-dc-sample`, a topic page), only what the running app can
/// show: a root sheet and an alert show over it and the drawer comes back at the same height; the
/// swipe rules (down from medium closes it; from large a slow drag stops at medium, a flick closes
/// it); the hint row over the bar.
/// The height comes from the DEBUG `drawerState` element; `-dc-test-present`
/// triggers the presentation.
final class DrawerUITests: DCUITestCase {
    private let sample = ["-dc-sample", "-dc-page-state", "topic"]
    private var animated = false
    override var disablesAnimations: Bool { !animated }

    override func setUpWithError() throws {
        try super.setUpWithError()
        animated = false
    }

    /// At the largest text size the header's title is whole and the composer keeps room to write.
    func testAccessibilityDrawerKeepsTitleAndComposerReadable() throws {
        try skipUnlessPhone("Drawer accessibility layout")
        let app = launch(sample + ["-dc-drawer-detent", "large",
            "-UIPreferredContentSizeCategoryName", UIContentSizeCategory.accessibilityExtraExtraExtraLarge.rawValue])
        let state = drawerState(in: app)
        XCTAssertTrue(waitOrDump(state, timeout: 20, in: app))
        XCTAssertTrue(wait(timeout: 10) { state.label == "detent=large" }, "Got \(state.label).")
        let title = any(app, "drawerTitle")
        let field = app.textViews["agentPromptInput"]
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        let font = UIFont.preferredFont(forTextStyle: .headline, compatibleWith:
            UITraitCollection(preferredContentSizeCategory: .accessibilityExtraExtraExtraLarge))
        let titleWidth = (title.label as NSString).size(withAttributes: [.font: font]).width
        XCTAssertGreaterThanOrEqual(title.frame.width, titleWidth - 2, "Header title must fit without truncation")
        XCTAssertGreaterThanOrEqual(field.frame.width, 180, "AX5 field must keep room to read and edit a question")
        XCTAssertGreaterThanOrEqual(app.buttons["composerMic"].frame.width, 44)
    }

    func testTypingFollowUpKeepsSummaryPosition() throws {
        let app = launch(sample)
        XCTAssertTrue(waitOrDump(any(app, "askBox"), timeout: 20, in: app))
        dragDrawer(in: app, to: 0.08)
        let marker = app.buttons["retrySummary"].firstMatch
        XCTAssertTrue(marker.waitForExistence(timeout: 5))
        let field = app.textViews["agentPromptInput"]
        // Measured from the conversation's own top: the iPad's floating sheet moves with the keyboard.
        let scroll = any(app, "agentScroll")
        func offset() -> CGFloat { marker.frame.minY - scroll.frame.minY }
        focus(field)
        let before = offset()
        field.typeText("Follow-up with more details")
        XCTAssertEqual(offset(), before, accuracy: 2, "Typing must not scroll the summary")
    }

    /// Sent questions fill the conversation; the round button floats over its bottom edge once it is
    /// scrolled up, and a tap reaches the bottom even while the scroll still has momentum.
    func testJumpToBottomDuringDeceleration() throws {
        let app = launch(["-dc-browser-agent-fixture-page", "-dc-browser-agent-demo", "recorded",
                          "-dc-drawer-detent", "large"])
        showAssistant(in: app)
        let status = any(app, "agentStatusLine")
        let input = app.textViews["agentPromptInput"].firstMatch
        let send = app.buttons["agentSendButton"].firstMatch
        // Fill the conversation until it scrolls.
        for _ in 0..<3 {
            XCTAssertTrue(wait(timeout: 40) { status.exists && status.label.contains("Done ·") })
            XCTAssertTrue(input.waitForExistence(timeout: 10))
            type("Another step please", into: input)
            XCTAssertTrue(send.waitForExistence(timeout: 5))
            send.tap()
        }
        XCTAssertTrue(wait(timeout: 40) { status.exists && status.label.contains("Done ·") })
        let scroll = any(app, "agentScroll")
        let jump = app.buttons["chatScrollToBottom"]
        // A short drag scrolls up a little; a swipe to the top would pull the whole drawer down.
        let from = scroll.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.45))
        let to = scroll.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.65))
        func scrollUp() {
            for _ in 0..<6 where !jump.exists {
                from.press(forDuration: 0.05, thenDragTo: to, withVelocity: .fast, thenHoldForDuration: 0)
            }
            XCTAssertTrue(jump.waitForExistence(timeout: 5), "No scroll-to-bottom button after scrolling up")
        }
        scrollUp()
        // The tap lands while the momentum of the last drag may still run.
        jump.tap()
        XCTAssertTrue(wait(timeout: 5) { !jump.exists }, "Tapping while momentum continues must reach the bottom")
        // VoiceOver / accessibility order across the LazyVStack -> eager newest-run seam stays top-to-bottom.
        let orderedYs = app.staticTexts.matching(identifier: "agentUserMessage")
            .allElementsBoundByIndex.filter { $0.frame.height > 0 }.map(\.frame.minY)
        XCTAssertGreaterThanOrEqual(orderedYs.count, 2)
        XCTAssertTrue(zip(orderedYs, orderedYs.dropFirst()).allSatisfy { $0 < $1 }, "Out-of-order prompt Ys: \(orderedYs)")

        // The button takes no band of its own: it sits inside the scroll view.
        scrollUp()
        XCTAssertLessThan(jump.frame.width, 60, "The button must be only the round control")
        XCTAssertLessThanOrEqual(jump.frame.maxY, scroll.frame.maxY + 1)
        XCTAssertGreaterThan(jump.frame.minY, scroll.frame.maxY - 80, "The button floats at the scroll view's bottom edge")
    }

    /// A Settings page request (Start a Voice Chat without voice set up).
    func testSettingsRequestShowsOverTheDrawer() throws {
        let app = try launchWithDrawer(presenting: "settings", at: "large")
        let page = app.navigationBars["Voice"]
        XCTAssertTrue(waitOrDump(page, timeout: 20, in: app), "Settings › Voice did not show over the drawer.")
        tapNavigationBack(in: app)
        let done = app.navigationBars["Settings"].buttons["Done"]
        XCTAssertTrue(done.waitForExistence(timeout: 10))
        done.tap()
        assertDrawer(at: "large", in: app, after: page)
    }

    /// A root sheet closed while the drawer waits to come back (asked for
    /// under the sheet): the drawer comes back, and a root alert still shows
    /// (the drawer never ends up half presented with neither host active).
    func testClosingARootSheetWhileTheDrawerIsPendingBringsItBack() throws {
        let app = try launchWithDrawer(presenting: "pending-drawer", at: "medium")
        let page = app.navigationBars["Voice"]
        XCTAssertTrue(waitOrDump(page, timeout: 20, in: app), "Settings › Voice did not show.")
        tapNavigationBack(in: app)
        let done = app.navigationBars["Settings"].buttons["Done"]
        XCTAssertTrue(done.waitForExistence(timeout: 10))
        done.tap()
        let state = drawerState(in: app)
        XCTAssertTrue(waitOrDump(state, timeout: 15, in: app), "The pending drawer did not come back.")
        let alert = app.alerts["WukongMind"]
        XCTAssertTrue(waitOrDump(alert, timeout: 20, in: app), "The root alert did not show after the drawer came back.")
        alert.buttons["OK"].tap()
        XCTAssertTrue(waitForGone(alert, timeout: 10))
    }

    /// Two heights, no peek: the AI button opens the drawer at medium and a
    /// swipe down from medium closes it; from large a slow drag stops at
    /// medium and a flick closes it.
    func testSwipingDownClosesTheDrawer() throws {
        try skipUnlessPhone("The AI drawer is an iPhone behavior.")
        // Interactive sheet detent settlement (slow drag from large stopping at medium)
        // relies on UIKit's sheet animation physics; `-dc-no-animations` disables it.
        animated = true
        let app = launch(sample)
        let state = drawerState(in: app)
        XCTAssertTrue(waitOrDump(state, timeout: 20, in: app), "The sample did not open the drawer.")
        XCTAssertTrue(wait(timeout: 5) { state.label == "detent=medium" }, "Got \(state.label).")

        dragDrawer(in: app, to: 0.99, settle: 0)
        XCTAssertTrue(waitForGone(state, timeout: 5), "A swipe down from medium must close the drawer.")

        let button = app.buttons["aiButton"]
        XCTAssertTrue(waitForBarItem(button, timeout: 10), "The bar's AI button is missing.")
        tapBarItem(button)
        XCTAssertTrue(state.waitForExistence(timeout: 10))
        XCTAssertTrue(wait(timeout: 5) { state.label == "detent=medium" }, "The AI button opens the drawer at medium.")

        dragDrawer(in: app, to: 0.08, settle: 0)
        XCTAssertTrue(wait(timeout: 5) { state.label == "detent=large" }, "Got \(state.label), wanted large.")
        dragDrawer(in: app, to: 0.55, settle: 0)
        XCTAssertTrue(wait(timeout: 5) { state.exists && state.label == "detent=medium" },
                      "A slow drag down from large must stop at medium; got \(state.exists ? state.label : "closed").")

        dragDrawer(in: app, to: 0.08, settle: 0)
        XCTAssertTrue(wait(timeout: 5) { state.label == "detent=large" }, "Got \(state.label), wanted large.")
        flickDrawer(in: app)
        XCTAssertTrue(waitForGone(state, timeout: 5), "A flick down from large must close the drawer.")
        XCTAssertTrue(waitForBarItem(button, timeout: 10), "The bar did not come back.")
    }

    func testCollapseClosesTheDrawer() throws {
        try skipUnlessPhone("The split panel has its own button in the bar.")
        let app = launch(sample)
        let state = drawerState(in: app)
        XCTAssertTrue(waitOrDump(state, timeout: 20, in: app), "The sample did not open the drawer.")
        captureIfRequested("6-collapse")
        let collapse = app.buttons["drawerCollapse"]
        XCTAssertTrue(waitForHittable(collapse), "No Collapse at the top of the drawer.")
        collapse.tap()
        XCTAssertTrue(waitForGone(state, timeout: 5), "Collapse did not close the drawer.")
        XCTAssertTrue(waitForBarItem(app.buttons["aiButton"], timeout: 10), "The bar did not come back.")
    }

    /// Typed while the Agent waits at a card: the text waits too, answers nothing, and is in the next request. No voice.
    func testTextTypedWhileTheAgentWorksReachesItBeforeItsNextStep() throws {
        let server = FixtureWordPressServer()
        try server.start()
        defer { server.stop() }
        let target = server.baseURL + "/wp-json/"
        server.toolChatHandler = { messages in
            let texts = messages.compactMap { $0["content"] as? String }
            if texts.contains(where: { $0.hasPrefix("The user added this") && $0.contains("and a drink") }) {
                return ["message": ["role": "assistant", "content": "With a drink."], "done": true, "done_reason": "stop"]
            }
            let call: [String: Any] = ["id": "call_post", "function": ["name": "http_request", "arguments": ["method": "POST", "url": target]]]
            return ["message": ["role": "assistant", "content": "", "tool_calls": [call]], "done": true, "done_reason": "stop"]
        }
        let app = launch(["-dc-open", server.postURL, "-dc-fixture-model", server.baseURL])
        showAssistant(in: app)
        let input = app.textViews["agentPromptInput"]
        XCTAssertTrue(waitOrDump(input, timeout: 10, in: app), "Composer input did not appear")
        type("Order lunch", into: input)
        app.buttons["agentSendButton"].tap()
        let deny = app.buttons["agentConfirmDeny"]
        XCTAssertTrue(waitOrDump(deny, timeout: 15, in: app), "The card did not appear.")
        let stop = app.buttons["agentStopButton"]
        XCTAssertTrue(stop.exists)
        XCTAssertFalse(app.buttons["agentSendButton"].exists, "Nothing to send yet")

        type("and a drink", into: input)
        captureIfRequested("6-adding")
        XCTAssertTrue(stop.exists, "Stop stays beside Send")
        app.buttons["agentSendButton"].tap()
        XCTAssertTrue(waitOrDump(any(app, "agentAdditionWaiting"), timeout: 5, in: app), "The text does not show as waiting.")
        XCTAssertTrue(deny.exists, "The text must not answer the card.")
        captureIfRequested("6-waiting")
        // `isHittable` stays false after the drawer went to medium, as it does for the Summary card's Cancel; the reply
        // below comes only if this tap answers the card.
        XCTAssertTrue(wait(timeout: 5) { any(app, "agentScroll").frame.contains(deny.frame) }, "The card left the drawer: \(deny.frame)")
        tapBarItem(deny)
        XCTAssertTrue(waitOrDump(any(app, "agentAssistantReply"), timeout: 15, in: app), "The Agent did not get the text.")
        XCTAssertFalse(any(app, "agentAdditionWaiting").exists)
        captureIfRequested("6-added")
    }

    /// The first topic opened: the drawer stays closed and the hint row over the bar has the tip.
    /// Its button opens the drawer at medium and writes the summary there (the DEBUG fake summary),
    /// at the top: no question was asked, so there is no card in the conversation. The tip shows once.
    func testTheHintRowOpensTheDrawerAndItsButtonSummarizes() throws {
        try skipUnlessPhone("The AI drawer is an iPhone behavior.")
        let app = launch(sample + ["-dc-drawer-first-run", "-dc-no-summary", "-dc-fake-summary"])
        let state = drawerState(in: app)
        let button = app.buttons["dockHintAction"]
        XCTAssertTrue(waitOrDump(button, timeout: 20, in: app), "The first topic shows no hint row.")
        XCTAssertFalse(state.exists, "The first topic must not open the drawer.")
        XCTAssertTrue(waitForHittable(button))
        button.tap()
        XCTAssertTrue(state.waitForExistence(timeout: 10), "The hint row's button did not open the drawer.")
        XCTAssertTrue(wait(timeout: 5) { state.label == "detent=medium" }, "Got \(state.label).")
        XCTAssertTrue(waitOrDump(app.buttons["retrySummary"].firstMatch, timeout: 30, in: app), "The summary was not written.")
        XCTAssertTrue(any(app, "summaryContent").exists, "The summary is not shown.")
        closeDrawer(in: app)
        XCTAssertTrue(waitForBarItem(app.buttons["aiButton"], timeout: 10))
        XCTAssertFalse(button.exists, "The tip shows once: gone after the drawer opened.")
    }

    /// §4.6: a topic with the drawer at medium → summarize (the DEBUG fake
    /// summary) → at large, tap `#12` → the page scrolls to post 12 and
    /// marks it, and the drawer steps down to medium. The sample page has
    /// posts 1–30 (SampleContent.topicPageHTML).
    func testCitationJumpScrollsThePageAndLowersTheDrawer() throws {
        try skipUnlessPhone("The AI drawer is an iPhone behavior.")
        let app = launch(sample + ["-dc-no-summary", "-dc-fake-summary", "-dc-browse-debug"])
        let state = drawerState(in: app)
        XCTAssertTrue(waitOrDump(state, timeout: 20, in: app), "The sample did not open the drawer.")
        XCTAssertTrue(wait(timeout: 8) { state.label == "detent=medium" }, "Got \(state.label).")
        let summarize = app.buttons["suggestion-summarize"].firstMatch
        XCTAssertTrue(waitForHittable(summarize), "The summarize suggestion is missing.")
        summarize.tap()

        let citation = app.links["#12"].firstMatch
        XCTAssertTrue(any(app, "capabilityThreadSummaryCard").waitForExistence(timeout: 30),
                      "The summary did not finish.")

        dragDrawer(in: app, to: 0.08)
        XCTAssertTrue(wait(timeout: 5) { state.label == "detent=large" }, "Got \(state.label), wanted large.")
        // The tree lists only the rows near the visible part of the drawer's scroll view, and a link
        // with a sliver showing under the header already counts as hittable (a tap there can miss
        // it): scroll until the whole link shows.
        let scroll = any(app, "agentScroll")
        func isWhole() -> Bool { citation.exists && scroll.frame.contains(citation.frame) }
        for _ in 0..<8 where !isWhole() {
            let isAbove = citation.exists && citation.frame.minY < scroll.frame.minY
            // Slow, and held at the end: no momentum, and the drawer itself does not move.
            scroll.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: isAbove ? 0.4 : 0.6)).press(
                forDuration: 0.05,
                thenDragTo: scroll.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: isAbove ? 0.6 : 0.4)),
                withVelocity: .slow,
                thenHoldForDuration: 0.2
            )
        }
        XCTAssertTrue(isWhole(), "The #12 link is not fully in view.")
        XCTAssertTrue(waitOrDump(citation, timeout: 10, in: app), "The summary has no #12 citation.")
        XCTAssertTrue(waitForHittable(citation))
        // The 20 pt link must stop moving (scroll deceleration) before it is tapped.
        var lastFrame = CGRect.null
        XCTAssertTrue(wait(timeout: 5) { defer { lastFrame = citation.frame }; return citation.frame == lastFrame },
                      "The #12 link kept moving.")
        citation.tap()

        XCTAssertTrue(wait(timeout: 5) { state.label == "detent=medium" },
                      "A citation tap at large must lower the drawer to medium; got \(state.label).")
        let browse = any(app, "browseDebugState")
        XCTAssertTrue(browse.waitForExistence(timeout: 10), "The browse state hook is missing.")
        let landed = wait(timeout: 40) {
            // Post 12 at the top (post 11's last pixels may still show under the header).
            (browse.label.hasSuffix("top=12") || browse.label.hasSuffix("top=11"))
                && browse.label.contains("highlighted=12 ")
        }
        attachText(browse.label, named: "browse state")
        XCTAssertTrue(landed, "The page did not scroll to post 12 and mark it: \(browse.label)")
    }

    /// A long press on a cited summary paragraph selects text and offers Copy, as in the Agent
    /// reply (the paragraph is one `Text`, its #N citations are inline links).
    func testLongPressOnACitedSummaryParagraphOffersCopy() throws {
        try skipUnlessPhone("The AI drawer is an iPhone behavior.")
        let app = launch(sample + ["-dc-no-summary", "-dc-fake-summary", "-dc-browse-debug"])
        let state = drawerState(in: app)
        let summarize = app.buttons["suggestion-summarize"].firstMatch
        XCTAssertTrue(waitForHittable(summarize, timeout: 30), "The summarize suggestion is missing.")
        summarize.tap()
        XCTAssertTrue(any(app, "capabilityThreadSummaryCard").waitForExistence(timeout: 30),
                      "The summary did not finish.")
        dragDrawer(in: app, to: 0.08)
        // The run's last step re-renders the card; a press before "Done" can be lost.
        XCTAssertTrue(wait(timeout: 20) { any(app, "agentStatusLine").label.hasPrefix("Done") }, "The run did not finish.")
        XCTAssertTrue(wait(timeout: 5) { state.label == "detent=large" }, "Got \(state.label), wanted large.")
        // One element holds the whole paragraph up to its last citation, so a selection can span it.
        let paragraph = app.staticTexts.matching(
            NSPredicate(format: "label BEGINSWITH 'A staff post collecting' AND label ENDSWITH '#1.'")).firstMatch
        XCTAssertTrue(waitOrDump(paragraph, timeout: 10, in: app), "The cited paragraph is not one text.")
        var lastFrame = CGRect.null
        XCTAssertTrue(wait(timeout: 5) { defer { lastFrame = paragraph.frame }; return paragraph.frame == lastFrame },
                      "The paragraph kept moving.")
        let point = paragraph.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.5))
        // The first touch after the drawer drag is swallowed by the sheet's gesture handoff.
        point.tap()
        point.press(forDuration: 1.2)
        XCTAssertTrue(app.menuItems["Copy"].waitForExistence(timeout: 5),
                      "A long press on a cited paragraph must start a selection with Copy.")
        capture("selection-cited-paragraph")
    }

    /// One running Summary card carries the percent, a bar and Cancel (no separate "Creating summary" card);
    /// Cancel ends the job. `-dc-fake-summary-slow` holds the run at 7% until then.
    func testRunningSummaryIsOneCardWithPercentBarAndCancel() throws {
        try skipUnlessPhone("The AI drawer is an iPhone behavior.")
        let app = launch(sample + ["-dc-fake-summary", "-dc-fake-summary-slow", "-AppleInterfaceStyle", "Dark"])
        let state = drawerState(in: app)
        XCTAssertTrue(waitOrDump(state, timeout: 20, in: app), "The sample did not open the drawer.")
        let summarize = app.buttons["suggestion-summarize"].firstMatch
        XCTAssertTrue(waitForHittable(summarize), "The summarize suggestion is missing.")
        summarize.tap()
        let cancel = app.buttons["summaryCardCancel"].firstMatch
        XCTAssertTrue(waitOrDump(cancel, timeout: 30, in: app), "The running Summary card has no Cancel.")
        XCTAssertTrue(any(app, "summaryCardProgressBar").exists, "The running Summary card has no bar.")
        XCTAssertTrue(wait(timeout: 10) { app.staticTexts["7%"].exists }, "The running Summary card shows no percent.")
        XCTAssertFalse(any(app, "workProgressCard").exists, "A separate progress card shows under the Summary card.")
        XCTAssertFalse(app.staticTexts["Creating summary"].exists)
        capture("pb1-running-summary")
        // `isHittable` is false for this header button even though it is on screen and tappable (XCUI computes
        // a {-1,-1} hit point), so reachability is its frame inside the window plus the tap below ending the job.
        XCTAssertTrue(app.windows.firstMatch.frame.contains(cancel.frame) && cancel.frame.height >= 40, "Cancel is not inside the screen: \(cancel.frame)")
        cancel.tap()
        XCTAssertTrue(wait(timeout: 15) { !cancel.exists }, "Cancel did not end the summary job.")
        XCTAssertFalse(any(app, "summaryCardProgressBar").exists)
    }

    /// A summary re-run from a finished card (Check for new replies) still shows its progress and a Cancel
    /// that ends the job: the finished card keeps the drawer's progress card.
    func testRerunOnFinishedSummaryCardShowsProgressAndCancel() throws {
        try skipUnlessPhone("The AI drawer is an iPhone behavior.")
        let app = launch(sample + ["-dc-fake-summary", "-dc-fake-summary-slow-rerun", "-AppleInterfaceStyle", "Dark"])
        let state = drawerState(in: app)
        XCTAssertTrue(waitOrDump(state, timeout: 20, in: app), "The sample did not open the drawer.")
        let summarize = app.buttons["suggestion-summarize"].firstMatch
        XCTAssertTrue(waitForHittable(summarize), "The summarize suggestion is missing.")
        summarize.tap()
        XCTAssertTrue(any(app, "capabilityThreadSummaryCard").firstMatch.waitForExistence(timeout: 30), "The first run did not finish a card.")
        let rerun = app.buttons["createSummary"].firstMatch
        let scroll = any(app, "agentScroll")
        for _ in 0..<6 where !rerun.isHittable { scroll.swipeUp() }
        XCTAssertTrue(waitForHittable(rerun), "Check for new replies is missing under the finished card.")
        rerun.tap()
        let progress = any(app, "workProgressCard")
        XCTAssertTrue(waitOrDump(progress, timeout: 30, in: app), "The re-run shows no progress under the finished card.")
        let cancel = progress.buttons["Cancel"].firstMatch
        XCTAssertTrue(waitForHittable(cancel), "The re-run has no reachable Cancel.")
        cancel.tap()
        XCTAssertTrue(wait(timeout: 15) { !progress.exists }, "Cancel did not end the re-run.")
    }

    /// WUKO-134: a thread with a saved summary shows it at the top; the summarize
    /// suggestion then shows exactly one Summary (the conversation card, with
    /// "Check for new replies" under it), and New conversation clears it all.
    func testSummarizeShowsOneSummaryAndNewConversationClearsIt() throws {
        try skipUnlessPhone("The AI drawer is an iPhone behavior.")
        let app = launch(sample + ["-dc-fake-summary", "-AppleInterfaceStyle", "Dark"])
        let state = drawerState(in: app)
        XCTAssertTrue(waitOrDump(state, timeout: 20, in: app), "The sample did not open the drawer.")
        let topSummary = any(app, "summaryContent")
        let card = app.descendants(matching: .any).matching(identifier: "capabilityThreadSummaryCard")
        let checkForReplies = app.buttons["createSummary"].firstMatch
        // An empty conversation on a thread with a saved summary keeps it at the top.
        XCTAssertTrue(waitOrDump(topSummary, timeout: 20, in: app), "The saved summary is not shown.")
        let summarize = app.buttons["suggestion-summarize"].firstMatch
        XCTAssertTrue(waitForHittable(summarize), "The summarize suggestion is missing.")
        XCTAssertTrue(wait(timeout: 8) { state.label == "detent=medium" }, "Got \(state.label).")
        captureIfRequested("wuko134-1-opened")
        let newConversation = app.buttons["agentNewConversationHeader"].firstMatch
        XCTAssertTrue(newConversation.isEnabled, "New conversation must be able to clear a top summary alone.")

        summarize.tap()
        XCTAssertTrue(card.firstMatch.waitForExistence(timeout: 30), "Missing summary card under summarize_topic.")
        captureIfRequested("wuko134-2a-landed")
        // The transcript is lazy: scroll up to the person's message, right under where
        // a top summary would be, so it would load. At large, short slow drags scroll
        // the text (a swipe down at medium would close the drawer).
        let scroll = any(app, "agentScroll")
        let userMessage = any(app, "agentUserMessage")
        dragDrawer(in: app, to: 0.08)
        XCTAssertTrue(wait(timeout: 5) { state.label == "detent=large" }, "Got \(state.label), wanted large.")
        for _ in 0..<12 where state.label == "detent=large" && !userMessage.isHittable {
            scroll.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.4)).press(
                forDuration: 0.05,
                thenDragTo: scroll.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.6)),
                withVelocity: .slow,
                thenHoldForDuration: 0.2
            )
        }
        XCTAssertTrue(userMessage.isHittable, "Did not reach the top of the conversation.")
        XCTAssertFalse(topSummary.exists, "The summary shows twice: at the top and in the conversation.")
        // Each Summary block has one jade "Summary" header (the card's id also tags its children).
        let summaryHeaders = app.staticTexts.matching(NSPredicate(format: "label == %@", "Summary"))
        XCTAssertEqual(summaryHeaders.count, 1, "Expected exactly one Summary block.")
        captureIfRequested("wuko134-2-summarized")
        for _ in 0..<6 where !checkForReplies.isHittable { scroll.swipeUp() }
        XCTAssertTrue(checkForReplies.isHittable, "Check for new replies is not reachable from the summary card.")
        XCTAssertTrue(app.buttons["retrySummary"].firstMatch.isHittable, "Retry is not reachable from the summary card.")
        captureIfRequested("wuko134-2b-card-actions")

        XCTAssertTrue(waitForHittable(newConversation), "New conversation is missing.")
        newConversation.tap()
        XCTAssertTrue(waitForGone(card.firstMatch, timeout: 5), "The conversation did not clear.")
        XCTAssertFalse(topSummary.exists, "New conversation left the top summary.")
        XCTAssertFalse(checkForReplies.exists, "New conversation left Check for new replies.")
        XCTAssertFalse(app.staticTexts["Check for new replies"].exists, "New conversation left Check for new replies.")
        XCTAssertTrue(any(app, "agentEmptyState").waitForExistence(timeout: 5), "The cleared drawer is not empty.")
        captureIfRequested("wuko134-3-new-conversation")
    }

    // MARK: Helpers

    private func launchWithDrawer(presenting kind: String, at detent: String) throws -> XCUIApplication {
        try skipUnlessPhone("The AI drawer is an iPhone behavior.")
        return launch(sample + [
            "-dc-drawer-detent", detent,
            // The app itself waits until the drawer is up at this height, then presents.
            "-dc-test-present", kind, "-dc-test-present-after", "1"
        ])
    }

    private func assertDrawer(at detent: String, in app: XCUIApplication, after presented: XCUIElement) {
        XCTAssertTrue(waitForGone(presented, timeout: 10), "The presentation did not close.")
        let state = drawerState(in: app)
        XCTAssertTrue(state.waitForExistence(timeout: 10), "The drawer did not come back.")
        XCTAssertTrue(wait(timeout: 5) { state.label == "detent=\(detent)" },
                      "The drawer came back at \(state.label), not \(detent).")
        // Still the drawer's content, not a copy at the root.
        XCTAssertTrue(any(app, "drawerHeader").exists)
    }
}
