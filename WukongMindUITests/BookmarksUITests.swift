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
        XCTAssertTrue(wait(timeout: Self.webKitLimit) { server.requestCount(forPath: "/threads/101") > before }, "The tab did not load the bookmarked page.")
    }

    /// A new folder, a bookmark moved into it with a new title, found by search, and the question before the folder goes.
    func testFolderEditSearchAndDeleteWithItsContent() throws {
        try requireSharedFileSystem()
        let server = FixtureSpaForumServer()
        try server.start()
        defer { server.stop() }
        let file = try seededFile(server)
        defer { try? FileManager.default.removeItem(atPath: file) }
        let app = launch(["-dc-seed-forums", "-dc-no-forum-icons", "-dc-open", server.plainURL, "-dc-bookmarks-file", file])
        openBookmarks(in: app)
        let row = app.buttons["bookmarkRow-\(server.thread101URL)"]
        XCTAssertTrue(row.waitForExistence(timeout: 10))

        tapBarItem(app.buttons["bookmarksNewFolder"])
        let name = app.textFields["bookmarkEditName"]
        XCTAssertTrue(name.waitForExistence(timeout: 5))
        type("Recipes", into: name)
        tapBarItem(app.buttons["bookmarkEditSave"])
        let folder = app.buttons["bookmarkFolder-Recipes"]
        XCTAssertTrue(folder.waitForExistence(timeout: 5), "The new folder is not in the list.")

        row.press(forDuration: 1)
        let edit = app.buttons["bookmarkMenuEdit"]
        XCTAssertTrue(edit.waitForExistence(timeout: 5), "No Edit in the row's menu.")
        edit.tap()
        XCTAssertTrue(name.waitForExistence(timeout: 5), "The editor did not open.")
        type(" soup", into: name)
        app.buttons["bookmarkEditFolder"].tap()
        let choice = app.collectionViews.buttons.matching(NSPredicate(format: "label ENDSWITH 'Recipes' AND NOT identifier BEGINSWITH 'bookmark'")).firstMatch
        XCTAssertTrue(choice.waitForExistence(timeout: 5), "The picker does not offer the folder.")
        choice.tap()
        XCTAssertTrue(app.buttons["bookmarkEditSave"].waitForExistence(timeout: 5))
        tapBarItem(app.buttons["bookmarkEditSave"])
        // The closing editor covers the list, and a tap on the search field during it can leave UIKit waiting.
        XCTAssertTrue(waitForGone(name, timeout: 5), "The editor did not close.")
        XCTAssertTrue(waitForGone(row, timeout: 5), "The moved bookmark is still at the top level.")

        let search = app.searchFields.firstMatch
        type("soup", into: search)
        XCTAssertTrue(row.waitForExistence(timeout: 5), "Search did not find the bookmark in its folder.")
        XCTAssertTrue((row.value as? String)?.contains("Recipes") == true, "The result does not say its folder.")

        // Folders are found too, and work from the results.
        search.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: 4) + "recip")
        XCTAssertTrue(folder.waitForExistence(timeout: 5))
        folder.tap()
        XCTAssertTrue(app.navigationBars["Recipes"].waitForExistence(timeout: 5))
        XCTAssertTrue(row.waitForExistence(timeout: 5), "The folder does not show its bookmark.")
        app.navigationBars["Recipes"].buttons.element(boundBy: 0).tap()

        XCTAssertTrue(folder.waitForExistence(timeout: 5))
        folder.swipeLeft()
        app.buttons["Delete"].firstMatch.tap()
        XCTAssertTrue(app.alerts.staticTexts[
            "The folder and the 1 bookmark in it are deleted. This can't be undone."].waitForExistence(timeout: 5), "No question before the folder is deleted.")
        app.alerts.buttons["Delete Folder"].tap()
        XCTAssertTrue(waitForGone(folder, timeout: 5))
    }

    func testCommandDSavesThePage() throws {
        try skipUnlessPad("hardware keyboard shortcuts")
        try requireSharedFileSystem()
        let server = FixtureSpaForumServer()
        try server.start()
        defer { server.stop() }
        let file = NSTemporaryDirectory() + "bookmarks-\(UUID().uuidString).json"
        defer { try? FileManager.default.removeItem(atPath: file) }
        let app = launch(["-dc-seed-forums", "-dc-no-forum-icons", "-dc-open", server.plainURL, "-dc-bookmarks-file", file])
        let page = app.webViews.firstMatch
        XCTAssertTrue(page.waitForExistence(timeout: Self.webKitLimit))
        XCTAssertTrue(wait(timeout: Self.webKitLimit) { server.requestCount(forPath: "/plain") > 0 })
        // The first key events of a simulator session can be dropped until a touch has gone through UIKit.
        page.tap()
        app.typeKey("d", modifierFlags: .command)
        XCTAssertTrue(app.staticTexts["Bookmark added."].waitForExistence(timeout: 10), "⌘D did not save the page.")
    }
}
