import XCTest

/// The browser menu on an ordinary page (a loopback fixture page) after
/// a forum was the current one (`-dc-seed-forums`): Share is one row with no
/// Copy Link, and the site row is the page's host, not the last forum.
final class ForumMenuUITests: DCUITestCase {
    func testShareIsOneRowAndSiteRowShowsTheHostOnAnOrdinaryPage() throws {
        let server = FixtureSpaForumServer()
        try server.start()
        defer { server.stop() }
        let app = launch(["-dc-seed-forums", "-dc-no-forum-icons", "-dc-open", server.plainURL])
        openForumMenu(in: app)

        let share = app.buttons["forumMenuShare"]
        XCTAssertTrue(share.waitForExistence(timeout: 15), "The menu has no Share row.")
        XCTAssertFalse(app.buttons["Copy Link"].exists, "Copy Link must be gone.")

        let host = URL(string: server.plainURL)?.host() ?? ""
        let site = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", host)).firstMatch
        let menu = app.collectionViews.firstMatch.debugDescription
        XCTAssertTrue(site.waitForExistence(timeout: 5), "No site row for \(host). Menu: \(menu.suffix(3000))")
        XCTAssertFalse(site.label.contains("Not signed in"), "Row: \(site.debugDescription) Menu: \(menu.suffix(2500))")
        XCTAssertFalse(app.buttons["forumMenuAccount"].exists, "A forum row appeared on an ordinary page.")
    }

    /// A forum with a sign-in page, signed out (the offline sample): its menu
    /// signs in and has no separate help for it.
    func testSignedOutForumRowOffersSignInAndNoSignInHelp() {
        let app = launch(["-dc-sample", "-dc-page-state", "topic"])
        showBrowser(in: app)
        openForumMenu(in: app)
        let account = app.descendants(matching: .any).matching(NSPredicate(format: "identifier == 'forumMenuAccount' OR label CONTAINS 'Not signed in'")).firstMatch
        XCTAssertTrue(waitOrDump(account, timeout: 10, in: app), "No forum account row in the page menu.")
        account.tap()
        XCTAssertTrue(waitOrDump(app.buttons["Sign in"].firstMatch, timeout: 10, in: app), "No Sign in row.")
        capture("mn1-forum-submenu")
        XCTAssertFalse(app.buttons["Sign-in help"].exists, "Sign-in help is still in the menu.")
    }

    func testAddBookmarkShowsTheToastAndASecondTapSaysAlreadySaved() throws {
        let server = FixtureSpaForumServer()
        try server.start()
        defer { server.stop() }
        let file = NSTemporaryDirectory() + "bookmarks-\(UUID().uuidString).json"
        defer { try? FileManager.default.removeItem(atPath: file) }
        let app = launch(["-dc-seed-forums", "-dc-no-forum-icons", "-dc-open", server.plainURL, "-dc-bookmarks-file", file])
        openForumMenu(in: app)
        let add = app.buttons["forumMenuAddBookmark"]
        XCTAssertTrue(add.waitForExistence(timeout: 15), "The menu has no Add Bookmark row.")
        add.tap()
        let toast = app.staticTexts["tabClosedToast"]
        XCTAssertTrue(toast.waitForExistence(timeout: 5))
        XCTAssertEqual(toast.label, "Bookmark added.")
        XCTAssertEqual(app.buttons["tabClosedUndoButton"].label, "View", "A bookmark toast offers View, not Undo.")

        openForumMenu(in: app)
        XCTAssertTrue(app.buttons["forumMenuAddBookmark"].waitForExistence(timeout: 5))
        app.buttons["forumMenuAddBookmark"].tap()
        XCTAssertTrue(app.staticTexts["Already in Bookmarks."].waitForExistence(timeout: 5))
    }
}
