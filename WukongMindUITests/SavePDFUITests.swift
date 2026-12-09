import XCTest

/// Save as PDF from the page menu on a loopback fixture page: the share sheet opens with the file, and has no Print.
final class SavePDFUITests: DCUITestCase {
    func testSaveAsPDFOpensTheShareSheetWithoutPrint() throws {
        let server = FixtureSpaForumServer()
        try server.start()
        defer { server.stop() }
        let app = launch(["-dc-seed-forums", "-dc-no-forum-icons", "-dc-open", server.plainURL])
        openForumMenu(in: app)

        let save = app.buttons["forumMenuSavePDF"]
        XCTAssertTrue(save.waitForExistence(timeout: 15), "The menu has no Save as PDF row.")
        save.tap()

        let sheet = app.otherElements["ActivityListView"]
        XCTAssertTrue(sheet.waitForExistence(timeout: 20), "No share sheet after Save as PDF. \(app.debugDescription.suffix(2000))")
        XCTAssertFalse(app.buttons["Print"].exists, "Print must be excluded from the PDF share sheet.")
        XCTAssertFalse(app.otherElements["pdfProgressPill"].exists)
    }
}
