import XCTest

/// Find on Page (browser menu, below Share): opens the system find bar and
/// finds text on a fixture page. Hidden on Home, where there is no page.
final class FindInPageUITests: DCUITestCase {
    func testFindOnPageOpensTheSystemFindBarAndFindsText() throws {
        let server = FixtureSpaForumServer()
        try server.start()
        defer { server.stop() }
        let app = launch(["-dc-seed-forums", "-dc-no-forum-icons", "-dc-open", server.plainURL])
        openForumMenu(in: app)

        let find = app.buttons["forumMenuFind"]
        XCTAssertTrue(find.waitForExistence(timeout: 15), "The menu has no Find on Page row.")
        XCTAssertTrue(app.buttons["forumMenuShare"].exists)
        XCTAssertLessThan(app.buttons["forumMenuShare"].frame.minY, find.frame.minY, "Find on Page must sit below Share.")
        find.tap()

        let field = app.searchFields.firstMatch
        if !field.waitForExistence(timeout: 10) { attachTree(app) }
        XCTAssertTrue(field.exists, "The system find bar did not open.")
        field.typeText("Just")
        let found = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "1 of 1")).firstMatch
        if !found.waitForExistence(timeout: 10) { attachTree(app) }
        XCTAssertTrue(found.exists, "The find bar did not report the match for 'Just'.")
    }

    func testFindOnPageIsHiddenOnHome() throws {
        // On Home even when an earlier run left a page to restore.
        let app = launch(["-dc-seed-forums", "-dc-no-forum-icons", "-dc-forums-home"])
        openForumMenu(in: app)
        XCTAssertTrue(app.buttons["Settings"].waitForExistence(timeout: 10), "The page menu did not open.")
        XCTAssertFalse(app.buttons["forumMenuFind"].exists, "Home has no page to search.")
    }
}
