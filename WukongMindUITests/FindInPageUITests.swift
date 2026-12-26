import XCTest

/// Find on Page (browser menu, below Share): asked for while the page is still
/// loading, it opens the system find bar once the page is there, and finds text.
final class FindInPageUITests: DCUITestCase {
    func testFindOnPageOpensTheSystemFindBarAndFindsText() throws {
        let server = FixtureSpaForumServer()
        try server.start()
        defer { server.stop() }
        server.holdPlain()
        let app = launch(["-dc-seed-forums", "-dc-no-forum-icons", "-dc-open", server.plainURL])
        openForumMenu(in: app)

        let find = app.buttons["forumMenuFind"]
        XCTAssertTrue(find.waitForExistence(timeout: 15), "The menu has no Find on Page row.")
        XCTAssertTrue(app.buttons["forumMenuShare"].exists)
        XCTAssertLessThan(app.buttons["forumMenuShare"].frame.minY, find.frame.minY, "Find on Page must sit below Share.")
        find.tap()
        XCTAssertTrue(waitForGone(find, timeout: 10), "The menu did not close.")
        server.releasePlain()

        let field = app.searchFields.firstMatch
        if !field.waitForExistence(timeout: Self.webKitLimit) { attachTree(app) }
        XCTAssertTrue(field.exists, "The system find bar did not open.")
        field.typeText("Just")
        let found = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "1 of 1")).firstMatch
        if !found.waitForExistence(timeout: Self.webKitLimit) { attachTree(app) }
        XCTAssertTrue(found.exists, "The find bar did not report the match for 'Just'.")
    }
}
