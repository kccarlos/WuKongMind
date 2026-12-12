import XCTest

/// BM3 (docs/wukongmind/design-bookmarks.md sections 4.2, 6 and 9): the Bookmarks sheet from the page menu.
final class BookmarksUITests: DCUITestCase {
    /// A bookmarks file holding the fixture server's two pages, the page the app opens on first (newest).
    private func seededFile(_ server: FixtureSpaForumServer) throws -> String {
        let path = NSTemporaryDirectory() + "bookmarks-\(UUID().uuidString).json"
        // `Bookmark` is Codable with the default date strategy: seconds since 2001.
        let rows = [(server.plainURL, "Newest page, with a title long enough to wrap at AX5", 2.0), (server.thread101URL, "Older page", 1.0)].map {
            ["url": $0, "title": $1, "addedAt": $2] as [String: Any]
        }
        try JSONSerialization.data(withJSONObject: rows).write(to: URL(fileURLWithPath: path))
        return path
    }

    private func openBookmarks(in app: XCUIApplication) {
        openForumMenu(in: app)
        let entry = app.buttons["Bookmarks"].firstMatch
        XCTAssertTrue(app.buttons["forumMenuAddBookmark"].waitForExistence(timeout: 10), "The page menu did not open.")
        // At AX5 the menu rows are tall and the last section starts below the screen: drag the menu up.
        for _ in 0..<6 where !entry.exists || !entry.isHittable {
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.85))
                .press(forDuration: 0.1, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.3)))
        }
        XCTAssertTrue(entry.exists, "The menu has no Bookmarks row.")
        entry.tap()
    }

    func testDeleteOneThenOpenTheOtherLoadsItInTheCurrentTab() throws {
        try requireSharedFileSystem()
        let server = FixtureSpaForumServer()
        try server.start()
        defer { server.stop() }
        let file = try seededFile(server)
        defer { try? FileManager.default.removeItem(atPath: file) }
        let app = launch(["-dc-seed-forums", "-dc-no-forum-icons", "-dc-open", server.plainURL, "-dc-bookmarks-file", file])
        openBookmarks(in: app)

        let list = app.collectionViews["bookmarksList"]
        XCTAssertTrue(list.waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["2 bookmarks"].waitForExistence(timeout: 5))
        let newest = app.buttons["bookmarkRow-\(server.plainURL)"]
        let older = app.buttons["bookmarkRow-\(server.thread101URL)"]
        XCTAssertTrue(newest.waitForExistence(timeout: 5))
        XCTAssertTrue(older.exists)
        XCTAssertLessThan(newest.frame.minY, older.frame.minY, "Newest first.")

        newest.swipeLeft()
        let delete = app.buttons["Delete"]
        XCTAssertTrue(delete.waitForExistence(timeout: 5), "The swipe shows no Delete action.")
        delete.tap()
        XCTAssertTrue(app.staticTexts["1 bookmark"].waitForExistence(timeout: 5))
        XCTAssertFalse(newest.exists)

        let before = server.requestCount(forPath: "/threads/101")
        older.tap()
        XCTAssertTrue(list.waitForNonExistence(timeout: 10), "Tapping a row closes the sheet.")
        let deadline = Date().addingTimeInterval(15)
        while server.requestCount(forPath: "/threads/101") <= before, Date() < deadline { Thread.sleep(forTimeInterval: 0.25) }
        XCTAssertGreaterThan(server.requestCount(forPath: "/threads/101"), before, "The tab did not load the bookmarked page.")
    }

    /// BM4 (section 4.4, board frame 9): a saved page shows in the address suggestions with its mark, light and dark,
    /// and Return runs it. The screenshots are attached for the PR.
    func testSavedPageAppearsInAddressSuggestionsAndOpens() throws {
        try requireSharedFileSystem()
        let server = FixtureSpaForumServer()
        try server.start()
        defer { server.stop() }
        let file = try seededFile(server)
        defer { try? FileManager.default.removeItem(atPath: file) }
        for style in ["Light", "Dark"] {
            let app = launch(["-dc-seed-forums", "-dc-no-forum-icons", "-dc-open", server.thread101URL, "-dc-bookmarks-file", file, "-AppleInterfaceStyle", style])
            let title = app.buttons["browserTitle"]
            XCTAssertTrue(waitForBarItem(title, timeout: 15) && waitForHittable(title, timeout: 5), "browserTitle not ready")
            tapBarItem(title)
            let field = app.textFields["addressField"]
            XCTAssertTrue(field.waitForExistence(timeout: 5))
            field.typeText("newest")
            let row = app.buttons["addressSuggestion-bookmark-\(server.plainURL)"]
            XCTAssertTrue(row.waitForExistence(timeout: 10), "The saved page is not in the suggestions (\(style)).")
            capture("bm4-suggestions-\(isPhone ? "iphone" : "ipad")-\(style.lowercased())")
            row.tap()
            XCTAssertTrue(waitForGone(field, timeout: 10), "Tapping the row did not close the address bar (\(style)).")
            app.terminate()
        }
    }

    func testDeleteAllAsksFirstThenEmptiesTheList() throws {
        try requireSharedFileSystem()
        let server = FixtureSpaForumServer()
        try server.start()
        defer { server.stop() }
        let file = try seededFile(server)
        defer { try? FileManager.default.removeItem(atPath: file) }
        let app = launch(["-dc-seed-forums", "-dc-no-forum-icons", "-dc-open", server.plainURL, "-dc-bookmarks-file", file])
        openBookmarks(in: app)

        let deleteAll = app.buttons["bookmarksDeleteAll"]
        XCTAssertTrue(deleteAll.waitForExistence(timeout: 10))
        deleteAll.tap()
        XCTAssertTrue(app.staticTexts["Delete all 2 bookmarks?"].waitForExistence(timeout: 5))
        let confirm = app.buttons.matching(NSPredicate(format: "label == 'Delete All Bookmarks' AND identifier != 'bookmarksDeleteAll'")).firstMatch
        XCTAssertTrue(confirm.waitForExistence(timeout: 5), "The confirmation has a destructive Delete All Bookmarks button.")
        confirm.tap()
        XCTAssertTrue(app.staticTexts["No bookmarks yet"].waitForExistence(timeout: 5))
        XCTAssertFalse(deleteAll.exists, "Delete All is hidden when the list is empty.")
    }

    /// Section 6: at AX5 the sheet opens at .large, the title is not cut to one line and Delete is reachable.
    func testAX5ShowsTheFullTitleAndTheDeleteSwipe() throws {
        try requireSharedFileSystem()
        let server = FixtureSpaForumServer()
        try server.start()
        defer { server.stop() }
        let file = try seededFile(server)
        defer { try? FileManager.default.removeItem(atPath: file) }
        let app = launch([
            "-dc-seed-forums", "-dc-no-forum-icons", "-dc-open", server.plainURL, "-dc-bookmarks-file", file,
            "-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL",
        ])
        openBookmarks(in: app)

        let row = app.buttons["bookmarkRow-\(server.plainURL)"]
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        XCTAssertTrue(row.label.hasPrefix("Newest page"), "The row's title is its label: \(row.label)")
        XCTAssertTrue(row.isHittable, "The first row is reachable.")
        // Stacked at AX5: icon above a title that wraps (a one-line row is about 44 pt).
        XCTAssertGreaterThan(row.frame.height, 100, "The row is not stacked at AX5.")
        let sheet = app.collectionViews["bookmarksList"].frame
        XCTAssertGreaterThan(sheet.height, app.frame.height * 0.5, "At AX5 the sheet opens at .large.")

        row.swipeLeft()
        XCTAssertTrue(app.buttons["Delete"].waitForExistence(timeout: 5), "Delete is reachable by swipe at AX5.")
    }
}
