import XCTest

/// Long press on a link: the system's preview and items stay, ours come after them. What each item does:
/// `PageLinkMenuTests`.
final class PageLinkMenuUITests: DCUITestCase {
    func testTheSystemMenuStaysAndTheLinkOpensInABackgroundTab() throws {
        let server = FixtureSpaForumServer()
        try server.start()
        defer { server.stop() }
        let app = launch(["-dc-seed-forums", "-dc-no-forum-icons", "-dc-open", server.thread101URL])
        let link = app.webViews.links.firstMatch
        XCTAssertTrue(waitForHittable(link, timeout: Self.webKitLimit), "The page has no link.")
        link.press(forDuration: 1.5)
        let open = app.buttons["Open in Background Tab"].firstMatch
        XCTAssertTrue(waitOrDump(open, timeout: 20, in: app), "The link menu has no Open in Background Tab.")
        XCTAssertTrue(wait(timeout: Self.webKitLimit) { server.requestCount(forPath: "/threads/102") > 0 }, "The preview loaded nothing.")
        XCTAssertTrue(waitOrDump(any(app, "Preview"), timeout: 15, in: app), "The system's preview is gone.")
        capture("link-menu")
        let before = server.requestCount(forPath: "/threads/102")
        XCTAssertTrue(app.buttons["Copy Link"].firstMatch.exists, "The system's items are gone.")
        XCTAssertTrue(app.buttons["Bookmark Link"].firstMatch.exists)
        XCTAssertTrue(app.buttons["Summarize Link"].firstMatch.exists)
        open.tap()
        XCTAssertTrue(waitOrDump(app.staticTexts["Opened in a background tab."].firstMatch, timeout: 15, in: app), "No toast.")
        capture("link-toast")
        XCTAssertTrue(wait(timeout: Self.webKitLimit) { server.requestCount(forPath: "/threads/102") > before }, "The background tab loaded nothing.")
        XCTAssertTrue(app.webViews.staticTexts[FixtureSpaForumServer.thread101OP].firstMatch.exists, "The page in front changed.")
    }

    func testAMailLinkKeepsTheSystemMenuAlone() throws {
        let server = FixtureSpaForumServer()
        try server.start()
        defer { server.stop() }
        // After a simulator starts, the system loads its menu for addresses only with the first press, which then shows
        // none. So the menu is brought up in a launch of its own, with no result asserted; the test itself presses once.
        let warmUp = launch(["-dc-open", server.plainURL])
        let warmUpLink = warmUp.webViews.links["Write mail"].firstMatch
        XCTAssertTrue(waitForHittable(warmUpLink, timeout: Self.webKitLimit), "The warm-up page did not show.")
        for _ in 0..<3 {
            warmUpLink.press(forDuration: 1.5)
            if warmUp.buttons["Copy Email"].firstMatch.waitForExistence(timeout: 10) { break }
        }
        warmUp.terminate()

        let app = launch(["-dc-open", server.plainURL])
        let link = app.webViews.links["Write mail"].firstMatch
        XCTAssertTrue(waitForHittable(link, timeout: Self.webKitLimit), "The page has no link.")
        link.press(forDuration: 1.5)
        XCTAssertTrue(waitOrDump(app.buttons["Copy Email"].firstMatch, timeout: 20, in: app), "The system's menu did not open.")
        XCTAssertFalse(app.buttons["Bookmark Link"].exists)
        XCTAssertFalse(app.buttons["Open in Background Tab"].exists)
    }

    func testATapOnThePreviewOpensTheLink() throws {
        let server = FixtureSpaForumServer()
        try server.start()
        defer { server.stop() }
        let app = launch(["-dc-seed-forums", "-dc-no-forum-icons", "-dc-open", server.thread101URL])
        let link = app.webViews.links.firstMatch
        XCTAssertTrue(waitForHittable(link, timeout: Self.webKitLimit), "The page has no link.")
        link.press(forDuration: 1.5)
        let preview = any(app, "Preview")
        XCTAssertTrue(waitOrDump(preview, timeout: 20, in: app), "The system's preview is gone.")
        preview.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
        XCTAssertTrue(waitForGone(app.buttons["Bookmark Link"].firstMatch, timeout: 15), "The menu stayed.")
        XCTAssertTrue(waitOrDump(app.webViews.staticTexts[FixtureSpaForumServer.thread102OP].firstMatch, timeout: Self.webKitLimit, in: app), "The link did not open.")
    }
}
