import XCTest

/// Links handed to the app from outside: the share extension's `wukongmind://open` link and, because http and https
/// are declared, a plain web link. The page is on a local server.
final class IncomingWebLinkUITests: DCUITestCase {
    private var server: FixtureSpaForumServer!

    override func setUpWithError() throws {
        try super.setUpWithError()
        server = FixtureSpaForumServer()
        try server.start()
    }

    override func tearDown() {
        server?.stop()
        super.tearDown()
    }

    /// The system hands the link over (`onOpenURL`): the page shows, with nothing of Home over it.
    func testSharedLinkShowsThePageInPlaceOfHome() throws {
        let app = launch(["-dc-no-provider"])
        XCTAssertTrue(app.buttons["forumSwitcher"].waitForExistence(timeout: 20))
        var link = URLComponents()
        link.scheme = "wukongmind"
        link.host = "open"
        link.queryItems = [URLQueryItem(name: "url", value: server.plainURL), URLQueryItem(name: "action", value: "open")]
        app.open(try XCTUnwrap(link.url))
        assertPageShows(in: app)
    }

    /// A fresh install: the link arrives under the walkthrough, and its last
    /// step opens that page instead of the suggested site.
    func testHttpsLinkSurvivesTheFirstRunWalkthrough() throws {
        let app = launch(["-dc-reset", "-dc-no-provider", "-dc-incoming-link", server.plainURL])
        let agree = app.switches["termsAgree"].firstMatch
        XCTAssertTrue(waitForHittable(agree))
        agree.tap()
        app.buttons["termsContinue"].tap()
        let later = app.buttons["onboardingSkipStep"]
        XCTAssertTrue(waitForHittable(later, timeout: 60), "The walkthrough did not appear.")
        later.tap()
        let open = app.buttons["onboardingOpen"]
        XCTAssertTrue(waitForHittable(open))
        // The page is already loaded under the walkthrough, so its text alone does not show what the last step opened.
        XCTAssertTrue(wait(timeout: Self.webKitLimit) { self.server.requestCount(forPath: "/plain") > 0 }, "The link did not load on arrival.")
        let loads = server.requestCount(forPath: "/plain")
        open.tap()
        XCTAssertTrue(wait(timeout: Self.webKitLimit) { self.server.requestCount(forPath: "/plain") > loads }, "The last step did not open the link.")
        assertPageShows(in: app)
        XCTAssertFalse(any(app, "onboarding").exists)
    }

    /// The address shows the new page at once, but Home stays over it until the page commits
    /// (`ForumBrowser.holdsHomeUntilCommit`), so wait for the page's own text: it cannot be reached under Home.
    private func assertPageShows(in app: XCUIApplication) {
        let text = app.webViews.staticTexts["Just a page."].firstMatch
        if !waitForHittable(text, timeout: 30) {
            attachTree(app)
            XCTFail("The page of the link is not in front.")
        }
        XCTAssertTrue(waitForGone(any(app, "home"), timeout: 5), "Home still covers the page.")
        XCTAssertTrue(address(containing: "127.0.0.1", in: app).exists, "The bar does not show the page's address.")
    }
}
