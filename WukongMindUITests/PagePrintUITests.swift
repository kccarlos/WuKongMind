import XCTest

/// Print lives in the page's share sheet (no menu row): Share shows Print, tapping it opens
/// the system print dialog, and Cancel returns to the page.
final class PagePrintUITests: DCUITestCase {
    func testSharePrintOpensThePrintDialogAndCancelReturnsToThePage() throws {
        let server = FixtureSpaForumServer()
        try server.start()
        defer { server.stop() }
        let app = launch(["-dc-seed-forums", "-dc-no-forum-icons", "-dc-open", server.baseURL + "/plain"])
        openForumMenu(in: app)

        let share = app.buttons["forumMenuShare"]
        XCTAssertTrue(share.waitForExistence(timeout: 15), "The menu has no Share row.")
        share.tap()

        let print = app.cells["Print"]
        if !print.waitForExistence(timeout: 15) { attachTree(app) }
        XCTAssertTrue(print.exists, "The share sheet has no Print action.")
        print.tap()

        let cancel = app.buttons["Cancel"]
        if !cancel.waitForExistence(timeout: 15) { attachTree(app) }
        XCTAssertTrue(cancel.exists, "The print dialog did not open.")
        cancel.tap()
        XCTAssertTrue(waitForGone(cancel, timeout: 10))
    }
}
