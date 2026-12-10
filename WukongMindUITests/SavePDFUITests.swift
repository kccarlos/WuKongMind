import XCTest

/// Save as PDF from the page menu on a loopback fixture page.
final class SavePDFUITests: DCUITestCase {
    func testSaveAsPDFSharesAPDFNamedAfterThePage() throws {
        let server = FixtureSpaForumServer()
        try server.start()
        defer { server.stop() }
        let app = launch(["-dc-seed-forums", "-dc-no-forum-icons", "-dc-pdf-debug", "-dc-open", server.plainURL])
        openForumMenu(in: app)

        let save = app.buttons["forumMenuSavePDF"]
        XCTAssertTrue(save.waitForExistence(timeout: 15), "The menu has no Save as PDF row.")
        save.tap()

        XCTAssertTrue(app.otherElements["ActivityListView"].waitForExistence(timeout: 20), "No share sheet after Save as PDF.")
        let item = app.staticTexts["pdfShareItem"]
        XCTAssertTrue(item.waitForExistence(timeout: 5), "The share sheet carries no PDF item.")
        XCTAssertEqual(item.label, "Plain page.pdf %PDF")
        XCTAssertFalse(app.otherElements["pdfProgressPill"].exists)
    }

    func testNoSaveAsPDFRowOnHome() throws {
        // On Home even when an earlier run left a page to restore.
        let app = launch(["-dc-seed-forums", "-dc-no-forum-icons", "-dc-forums-home"])
        openForumMenu(in: app)
        XCTAssertTrue(app.buttons["Settings"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["forumMenuSavePDF"].exists, "Home has no page to save.")
    }
}
