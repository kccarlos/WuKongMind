import XCTest

/// HB2 (docs/wukongmind/design-home-bookmarks.md): the Bookmarks section on Home.
final class HomeBookmarksUITests: DCUITestCase {
    /// Rows as the store writes them, newest first: `Bookmark` dates are seconds since 2001.
    private func seededFile(_ pages: [(url: String, title: String)]) throws -> String {
        let path = NSTemporaryDirectory() + "home-bookmarks-\(UUID().uuidString).json"
        let rows = pages.enumerated().map { ["url": $1.url, "title": $1.title, "addedAt": Double(pages.count - $0)] as [String: Any] }
        try JSONSerialization.data(withJSONObject: rows).write(to: URL(fileURLWithPath: path))
        return path
    }

    private func row(_ app: XCUIApplication, _ url: String) -> XCUIElement { app.buttons["homeBookmark-\(url)"] }

    private func openedHome(_ file: String) -> XCUIApplication {
        // The iPad board is landscape.
        let app = launch(["-dc-sample", "-dc-forums-home", "-dc-no-forum-icons", "-dc-bookmarks-file", file],
                         orientation: isPhone ? .portrait : .landscapeLeft)
        openHome(in: app)
        return app
    }

    /// Newest 3 with title and host, All Bookmarks opens the sheet, the long-press menu removes (the next one fills in),
    /// Open in New Tab opens it, and a tap loads the page.
    func testShowsThreeRemovesAndOpens() throws {
        try requireSharedFileSystem()
        let server = FixtureSpaForumServer()
        try server.start()
        defer { server.stop() }
        let file = try seededFile([
            (server.thread101URL, "Quiet closet server"), ("https://recipes.example.org/roast", ""),
            ("https://blog.example.com/allocator", "How the allocator works"), (server.thread102URL, "Fourth page"),
        ])
        defer { try? FileManager.default.removeItem(atPath: file) }
        let app = openedHome(file)

        let first = row(app, server.thread101URL)
        XCTAssertTrue(reveal(first, in: app), "No bookmark row on Home.")
        XCTAssertEqual(first.label, "Quiet closet server")
        let untitled = row(app, "https://recipes.example.org/roast")
        XCTAssertEqual(untitled.label, "recipes.example.org", "A page with no title shows its host.")
        XCTAssertEqual(untitled.value as? String, "recipes.example.org")
        XCTAssertFalse(row(app, server.thread102URL).exists, "Only three rows.")

        let all = app.buttons["homeAllBookmarks"]
        XCTAssertTrue(reveal(all, in: app))
        all.tap()
        XCTAssertTrue(app.collectionViews["bookmarksList"].waitForExistence(timeout: 10))
        app.collectionViews["bookmarksList"].buttons["bookmarkRow-https://blog.example.com/allocator"].swipeLeft()
        app.buttons["Delete"].tap()
        app.buttons["Done"].firstMatch.tap()
        XCTAssertTrue(waitForGone(row(app, "https://blog.example.com/allocator"), timeout: 5), "Home kept a row the sheet deleted.")
        XCTAssertTrue(row(app, server.thread102URL).waitForExistence(timeout: 5), "The next newest takes its place.")

        XCTAssertTrue(reveal(untitled, in: app))
        untitled.press(forDuration: 1.0)
        let remove = app.buttons["Remove Bookmark"]
        XCTAssertTrue(remove.waitForExistence(timeout: 5), "No Remove Bookmark in the menu.")
        XCTAssertTrue(app.buttons["Open in New Tab"].exists)
        remove.tap()
        XCTAssertTrue(waitForGone(untitled, timeout: 5))

        let fourth = row(app, server.thread102URL)
        XCTAssertTrue(reveal(fourth, in: app))
        fourth.press(forDuration: 1.0)
        let newTab = app.buttons["Open in New Tab"]
        XCTAssertTrue(newTab.waitForExistence(timeout: 5))
        let fourthBefore = server.requestCount(forPath: "/threads/102")
        newTab.tap()
        XCTAssertTrue(wait(timeout: Self.webKitLimit) { server.requestCount(forPath: "/threads/102") > fourthBefore },
                      "The new tab did not load the page.")

        openForumsHomeFromSwitcher(in: app)
        XCTAssertTrue(reveal(first, in: app))
        let before = server.requestCount(forPath: "/threads/101")
        first.tap()
        XCTAssertTrue(wait(timeout: Self.webKitLimit) { server.requestCount(forPath: "/threads/101") > before }, "The tap did not load the page.")
    }
}
