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
        XCTAssertFalse(forumAccountRow(in: app).exists, "A forum row appeared on an ordinary page.")
    }

    /// Every button that could be a Home: the house, a "<forum> home", "Sites".
    private func homeRows(in app: XCUIApplication) -> XCUIElementQuery {
        app.collectionViews.firstMatch.buttons.matching(NSPredicate(format: "label == 'Home' OR label ENDSWITH ' home' OR label == 'Sites'"))
    }

    private func blockAdsRow(in app: XCUIApplication) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "identifier == 'menuToggleAdsOnSite' OR label CONTAINS 'Block Ads on This Site'")).firstMatch
    }

    private func forumHomeRow(in app: XCUIApplication) -> XCUIElement {
        app.buttons.matching(NSPredicate(format: "label ENDSWITH ' home'")).firstMatch
    }

    /// Opens the page menu and checks that its one Home is the house.
    private func openMenuWithOneHome(in app: XCUIApplication) -> XCUIElement {
        openForumMenu(in: app)
        XCTAssertTrue(app.buttons["Settings"].waitForExistence(timeout: 10))
        let homes = homeRows(in: app)
        let labels = homes.allElementsBoundByIndex.map(\.label)
        if labels != ["Home"] { attachTree(app) }
        XCTAssertEqual(labels, ["Home"], "The menu must have exactly one Home.")
        return homes.firstMatch
    }

    private func openSiteRow(_ host: String, in app: XCUIApplication) {
        let site = app.buttons[host].firstMatch
        XCTAssertTrue(waitOrDump(site, timeout: 10, in: app), "No \(host) site row in the page menu.")
        site.tap()
        XCTAssertTrue(waitOrDump(blockAdsRow(in: app), timeout: 10, in: app), "No Block Ads in the \(host) submenu.")
    }

    func testOrdinaryPageAfterAForumHasOneHomeThatOpensTheStartPage() throws {
        let server = FixtureSpaForumServer()
        try server.start()
        defer { server.stop() }
        // The sample forum stays the last forum under the ordinary page.
        let app = launch(["-dc-sample", "-dc-page-state", "topic", "-dc-open", server.plainURL])
        showBrowser(in: app)
        XCTAssertTrue(app.webViews.firstMatch.staticTexts.firstMatch.waitForExistence(timeout: 20))
        let house = openMenuWithOneHome(in: app)
        XCTAssertFalse(blockAdsRow(in: app).exists, "Block Ads belongs in the site submenu.")
        capture("mn3-ordinary-menu")
        openSiteRow("127.0.0.1", in: app)
        XCTAssertFalse(forumHomeRow(in: app).exists, "A forum's home on an ordinary page.")
        capture("mn3-ordinary-site")
        dismissMenu(in: app)
        XCTAssertTrue(openMenuWithOneHome(in: app).waitForExistence(timeout: 5))
        house.tap()
        XCTAssertTrue(waitOrDump(any(app, "home"), timeout: 10, in: app), "The house did not open the start page.")

        // On the start page: still one Home, no site row, no account row.
        _ = openMenuWithOneHome(in: app)
        XCTAssertFalse(app.buttons["127.0.0.1"].exists, "A site row on the start page.")
        XCTAssertFalse(forumAccountRow(in: app).exists, "An account row on the start page.")
    }

    func testForumPageHasBlockAdsAndItsHomeInTheSiteSubmenu() {
        let app = launch(["-dc-sample", "-dc-page-state", "topic"])
        showBrowser(in: app)
        _ = openMenuWithOneHome(in: app)
        XCTAssertFalse(blockAdsRow(in: app).exists, "Block Ads belongs in the site submenu.")
        XCTAssertTrue(forumAccountRow(in: app).exists, "No account row on a forum page.")
        capture("mn3-forum-menu")
        openSiteRow("meta.discourse.org", in: app)
        XCTAssertTrue(app.descendants(matching: .any).matching(NSPredicate(format: "identifier == 'menuTextSize' OR label BEGINSWITH 'Text Size'")).firstMatch.exists, "No Text Size.")
        XCTAssertTrue(app.descendants(matching: .any).matching(NSPredicate(format: "identifier == 'menuToggleAppLinksOnSite' OR label CONTAINS 'Open links in apps'")).firstMatch.exists, "No app-link switch.")
        capture("mn3-forum-site")
        let forumHome = forumHomeRow(in: app)
        XCTAssertTrue(forumHome.exists, "The forum's own home is not in the site submenu.")
        forumHome.tap()
        app.buttons["browserTitle"].firstMatch.tap()
        let field = app.textFields["addressField"]
        XCTAssertTrue(waitOrDump(field, timeout: 10, in: app), "No address field.")
        XCTAssertTrue(wait(timeout: 10) { (field.value as? String)?.contains("/latest") == true }, "Forum home did not open /latest: \(field.value ?? "")")
    }

    func testTheHouseOnAForumPageOpensTheStartPage() {
        let app = launch(["-dc-sample", "-dc-page-state", "topic"])
        showBrowser(in: app)
        openMenuWithOneHome(in: app).tap()
        XCTAssertTrue(waitOrDump(any(app, "home"), timeout: 10, in: app), "The house did not open the start page.")
    }

    /// A forum with a sign-in page, signed out (the offline sample): its menu
    /// signs in and has no separate help for it.
func testSignedOutForumRowOffersSignInAndNoSignInHelp() {
        let app = launch(["-dc-sample", "-dc-page-state", "topic"])
        showBrowser(in: app)
        openForumMenu(in: app)
        let account = forumAccountRow(in: app)
        XCTAssertTrue(waitOrDump(account, timeout: 10, in: app), "No forum account row in the page menu.")
        XCTAssertTrue(account.label.hasPrefix("Sign in") && account.label.contains("Not signed in"), "Row: \(account.label)")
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
