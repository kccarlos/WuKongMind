import XCTest

/// P1 W12: a local WordPress site (`FixtureWordPressServer`, loopback, never
/// the network) opened in the in-app browser. The page is recognized, a
/// summary reads the article and every comment and runs against a fixture
/// Ollama endpoint on the same server (`-dc-fixture-model`), and a follow-up
/// chat answers. The comments the summary reads come through the page's own
/// `fetch()` (the in-page loader) with `X-WP-Total` readable, so no extra
/// page is probed.
final class WordPressUITests: DCUITestCase {
    private var server: FixtureWordPressServer!

    override func setUpWithError() throws {
        try super.setUpWithError()
        server = FixtureWordPressServer()
        try server.start()
    }

    override func tearDown() {
        server?.stop()
        super.tearDown()
    }

    private func launchOnPost() -> XCUIApplication {
        launch(["-dc-open", server.postURL, "-dc-fixture-model", server.baseURL])
    }

    /// Since WUKO-134 (#137) the conversation rests at its end after a run, which puts the
    /// summary above the view at medium. A finished card is lazy, so what is in it may not
    /// exist there. At large the whole conversation fits.
    private func showWholeConversationAfterRun(in app: XCUIApplication) {
        XCTAssertTrue(waitOrDump(any(app, "agentAssistantReply"), timeout: 60, in: app), "The summary run did not finish.")
        if usesDrawerLayout(app) {
            dragDrawer(in: app, to: 0.08)
            XCTAssertTrue(wait(timeout: 5) { self.drawerState(in: app).label == "detent=large" })
        }
    }

    func testGroupedCitationScrollsToItsNativeCommentWithoutReloading() throws {
        server.pageComments = """
        <div style="height:2400px"></div>
        <article class="comment" id="comment-5001"><b class="comment-author"><span class="fn">user1</span></b>
        <p class="comment-content">CITATION TARGET 5001</p></article>
        <div style="height:2400px"></div>
        """
        server.streamedSummary = (["Readers agree [#2 #3]."], 0.01)
        let app = launchOnPost()
        showAssistant(in: app)
        let summarize = app.buttons["suggestion-summarize"].firstMatch
        XCTAssertTrue(waitOrDump(summarize, timeout: 30, in: app))
        XCTAssertTrue(waitForHittable(summarize))
        summarize.tap()
        showWholeConversationAfterRun(in: app)
        let first = app.links["#2"].firstMatch
        let last = app.links["#3"].firstMatch
        XCTAssertTrue(waitOrDump(first, timeout: 60, in: app))
        XCTAssertTrue(last.exists, "Both bracketed citations must render as inline links")
        let before = server.requests.filter { $0.path == "/hello-world/" }.count
        capture("grouped-citations-before-jump")
        first.tap()
        let target = app.webViews.staticTexts["CITATION TARGET 5001"].firstMatch
        // Check on-screen frame before `isHittable`: `XCUIElement.isHittable` fails the test if polled while smooth-scroll still has the DOM node off-screen.
        XCTAssertTrue(wait(timeout: 10) { target.exists && target.frame.minY > 0 && target.frame.minY < app.frame.height / 2 && target.isHittable })
        XCTAssertEqual(server.requests.filter { $0.path == "/hello-world/" }.count, before,
                       "An on-page comment must scroll without reloading")
        attachText("Target frame: \(target.frame); page loads: \(before)", named: "native citation landing")
        capture("native-comment-after-jump")
    }

    func testAWordPressPostIsRecognizedAndSummarizedThroughTheInPageLoader() throws {
        let app = launchOnPost()
        showAssistant(in: app)

        // The row is on every page: the card and the comments handed to the model prove the post was recognized.
        let summarize = app.buttons["suggestion-summarize"].firstMatch
        XCTAssertTrue(waitOrDump(summarize, timeout: 30, in: app), "A WordPress post offers no summary.")
        XCTAssertTrue(waitForHittable(summarize))
        summarize.tap()
        showWholeConversationAfterRun(in: app)

        XCTAssertTrue(waitOrDump(any(app, "capabilityThreadSummaryCard"), timeout: 10, in: app), "Missing summary card under summarize_topic.")
        // One summary on screen: the card, not also the top section (WUKO-134).
        XCTAssertFalse(any(app, "summaryContent").exists, "The summary shows twice.")
        XCTAssertTrue(
            wait(timeout: 30) { self.server.modelRequests.contains { $0.contains("Comment number 250") } },
            "The model was not handed the last comment; requests: \(server.modelRequests.map(\.count))"
        )
        let handed = try XCTUnwrap(server.modelRequests.first { $0.contains("Comment number 250") })
        XCTAssertTrue(handed.contains("The opening article of the fixture blog"), "The article is missing from the model input.")
        XCTAssertTrue(handed.contains("Comment number 1 "), "The first comment is missing from the model input.")
        XCTAssertTrue(
            wait(timeout: 20) { app.staticTexts.containing(self.label(contains: FixtureWordPressServer.summaryMarker)).firstMatch.exists },
            "The model's summary is not shown."
        )

        // In-page loader: the comments were read in three pages by the shown
        // page itself (a Referer), and no fourth page was probed because
        // X-WP-Total reached the app.
        let comments = server.commentRequests.filter { $0.query["post"] == "\(FixtureWordPressServer.postID)" && $0.query["per_page"] == "100" }
        attachText(comments.map { "\($0.line) referer=\($0.headers["referer"] ?? "-")" }.joined(separator: "\n"), named: "comment requests")
        XCTAssertEqual(comments.compactMap { $0.query["page"] }.sorted(), ["1", "2", "3"], "Exactly three comment pages: the total came from X-WP-Total.")
        XCTAssertTrue(comments.allSatisfy { $0.headers["referer"]?.hasPrefix(server.baseURL) == true },
                      "Comments were not read by the page's own fetch (the in-page loader).")

        // Unified Agent composer is pinned below the summary.
        XCTAssertTrue(app.textViews["agentPromptInput"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.buttons["composerMic"].exists)
    }
}
