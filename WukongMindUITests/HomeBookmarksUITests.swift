import XCTest

/// HB2 (docs/wukongmind/design-home-bookmarks.md): the Bookmarks section on Home.
final class HomeBookmarksUITests: DCUITestCase {
    private let front = "https://news.example.com/"

    /// Rows as the store writes them, newest first: `Bookmark` dates are seconds since 2001.
    private func seededFile(_ pages: [(url: String, title: String)]) throws -> String {
        let path = NSTemporaryDirectory() + "home-bookmarks-\(UUID().uuidString).json"
        let rows = pages.enumerated().map { ["url": $1.url, "title": $1.title, "addedAt": Double(pages.count - $0)] as [String: Any] }
        try JSONSerialization.data(withJSONObject: rows).write(to: URL(fileURLWithPath: path))
        return path
    }

    private func row(_ app: XCUIApplication, _ url: String) -> XCUIElement { app.buttons["homeBookmark-\(url)"] }

    private func openedHome(_ file: String, _ extra: [String] = []) -> XCUIApplication {
        // The iPad board is landscape.
        let app = launch(["-dc-sample", "-dc-forums-home", "-dc-no-forum-icons", "-dc-bookmarks-file", file] + extra,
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
        XCTAssertTrue(wait(timeout: 15) { server.requestCount(forPath: "/threads/102") > fourthBefore },
                      "The new tab did not load the page.")

        openForumsHomeFromSwitcher(in: app)
        XCTAssertTrue(reveal(first, in: app))
        let before = server.requestCount(forPath: "/threads/101")
        first.tap()
        XCTAssertTrue(wait(timeout: 15) { server.requestCount(forPath: "/threads/101") > before }, "The tap did not load the page.")
    }

    /// A front page of a site with a tile is not repeated, so with nothing else to show there is no section; with no tile
    /// it is shown, and removing the last row removes the section.
    func testNoRowsNoSectionAndTheLastRemovalRemovesIt() throws {
        try requireSharedFileSystem()
        let hidden = try seededFile([("https://meta.discourse.org/", "A sample site's front page")])
        defer { try? FileManager.default.removeItem(atPath: hidden) }
        var app = openedHome(hidden)
        XCTAssertTrue(app.buttons["siteTile-meta.discourse.org"].waitForExistence(timeout: 10), "The sample site has a tile.")
        XCTAssertFalse(app.buttons["homeAllBookmarks"].waitForExistence(timeout: 3))
        XCTAssertFalse(app.staticTexts["Bookmarks"].exists)
        app.terminate()

        let one = try seededFile([(front, "News front page")])
        defer { try? FileManager.default.removeItem(atPath: one) }
        app = openedHome(one, ["-dc-no-forums"])
        let only = row(app, front)
        XCTAssertTrue(reveal(only, in: app), "A front page with no tile is shown.")
        only.press(forDuration: 1.0)
        app.buttons["Remove Bookmark"].tap()
        XCTAssertTrue(waitForGone(only, timeout: 5))
        XCTAssertFalse(app.buttons["homeAllBookmarks"].exists, "The last removal removes the section.")
    }

    /// AX5: the link under the title, the rows stacked and reachable.
    func testAX5RowsWrapAndAreReachable() throws {
        try requireSharedFileSystem()
        let file = try seededFile([("https://blog.example.com/a", "A title long enough to wrap onto a second and third line at AX5")])
        defer { try? FileManager.default.removeItem(atPath: file) }
        let app = openedHome(file, ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])
        let only = row(app, "https://blog.example.com/a")
        XCTAssertTrue(reveal(only, in: app, swipes: 20), "The row is not reachable at AX5.")
        XCTAssertGreaterThan(only.frame.height, 150, "The row is not stacked at AX5.")
        let all = app.buttons["homeAllBookmarks"]
        XCTAssertTrue(all.exists)
        XCTAssertLessThan(all.frame.minX, app.frame.width / 3, "The link moves under the title.")
        // The phone's first screen holds little more than the title at AX5.
        if isPhone { app.swipeUp(velocity: .slow) }
        capture("hb2-home-ax5-\(isPhone ? "iphone" : "ipad")")
    }

    /// The boards' Home (three rows under Sites), light, dark and right-to-left, for the review.
    func testScreenshots() throws {
        try requireSharedFileSystem()
        let file = try seededFile([
            ("https://forum.homelab.example/t/parts", "Quiet closet server: the parts list"),
            ("https://recipes.example.org/roast", "Roast chicken, the long way"),
            ("https://blog.example.com/allocator", "How the allocator works"),
        ])
        defer { try? FileManager.default.removeItem(atPath: file) }
        let device = isPhone ? "iphone" : "ipad"
        for (name, arguments) in [
            ("light", ["-AppleInterfaceStyle", "Light"]), ("dark", ["-AppleInterfaceStyle", "Dark"]),
            ("rtl", ["-AppleTextDirection", "YES", "-NSForceRightToLeftWritingDirection", "YES"]),
        ] {
            let app = openedHome(file, arguments)
            let last = row(app, "https://blog.example.com/allocator")
            XCTAssertTrue(reveal(last, in: app))
            capture("hb2-home-\(device)-\(name)")
            if name == "light" {
                last.press(forDuration: 1.0)
                XCTAssertTrue(app.buttons["Remove Bookmark"].waitForExistence(timeout: 5))
                capture("hb2-home-\(device)-menu")
            }
            app.terminate()
        }
    }
}
