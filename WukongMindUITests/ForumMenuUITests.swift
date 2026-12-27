import UIKit
import XCTest

/// The browser menu on an ordinary page (a loopback fixture page) after a forum was the current one: one Share
/// row, the page's host as the site row with its submenu, and one Home that opens the start page.
final class ForumMenuUITests: DCUITestCase {
    /// Every button that could be a Home: the house, a "<forum> home", "Sites".
    private func homeRows(in app: XCUIApplication) -> XCUIElementQuery {
        app.collectionViews.firstMatch.buttons.matching(NSPredicate(format: "label == 'Home' OR label ENDSWITH ' home' OR label == 'Sites'"))
    }

    private func forumHomeRow(in app: XCUIApplication) -> XCUIElement {
        app.buttons.matching(NSPredicate(format: "label ENDSWITH ' home'")).firstMatch
    }

    private func blockAdsRow(in app: XCUIApplication) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "identifier == 'menuToggleAdsOnSite' OR label CONTAINS 'Block Ads on This Site'")).firstMatch
    }

    private func siteRow(_ identifier: String, _ label: String, in app: XCUIApplication) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "identifier == %@ OR label CONTAINS %@", identifier, label)).firstMatch
    }

    private func openSiteRow(_ host: String, in app: XCUIApplication) {
        let site = app.buttons[host].firstMatch
        XCTAssertTrue(waitOrDump(site, timeout: 10, in: app), "No \(host) site row in the page menu.")
        site.tap()
        XCTAssertTrue(waitOrDump(blockAdsRow(in: app), timeout: 10, in: app), "No Block Ads in the \(host) submenu.")
    }

    /// Opens the page menu and checks that its one Home is the house.
    private func openMenuWithOneHome(in app: XCUIApplication) -> XCUIElement {
        openForumMenu(in: app)
        XCTAssertTrue(waitOrDump(app.buttons["Settings"], timeout: 20, in: app), "The page menu did not open.")
        let homes = homeRows(in: app)
        let labels = homes.allElementsBoundByIndex.map(\.label)
        if labels != ["Home"] { attachTree(app) }
        XCTAssertEqual(labels, ["Home"], "The menu must have exactly one Home.")
        return homes.firstMatch
    }

    func testOrdinaryPageAfterAForumHasOneHomeThatOpensTheStartPage() throws {
        let server = FixtureSpaForumServer()
        try server.start()
        defer { server.stop() }
        // The sample forum stays the last forum under the ordinary page.
        let app = launch(["-dc-sample", "-dc-page-state", "topic", "-dc-drawer-first-run", "-dc-open", server.plainURL])
        showBrowser(in: app)
        XCTAssertTrue(app.webViews.firstMatch.staticTexts.firstMatch.waitForExistence(timeout: Self.webKitLimit), "The page did not load.")
        let house = openMenuWithOneHome(in: app)
        XCTAssertFalse(blockAdsRow(in: app).exists, "Block Ads belongs in the site submenu.")
        XCTAssertTrue(app.buttons["forumMenuShare"].exists, "The menu has no Share row.")
        XCTAssertFalse(app.buttons["Copy Link"].exists, "Share is one row: no Copy Link.")
        capture("mn3-ordinary-menu")
        openSiteRow("127.0.0.1", in: app)
        XCTAssertFalse(forumHomeRow(in: app).exists, "A forum's home on an ordinary page.")
        XCTAssertTrue(siteRow("menuToggleAppLinksOnSite", "Open links in apps", in: app).exists, "No app-link switch.")
        let desktopTitle = UIDevice.current.userInterfaceIdiom == .pad ? "Request Mobile Site" : "Request Desktop Site"
        XCTAssertTrue(siteRow("menuToggleDesktopSite", desktopTitle, in: app).exists, "No desktop site switch.")
        XCTAssertTrue(siteRow("menuTextSize", "Text Size", in: app).exists, "No Text Size.")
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
}
