import XCTest

/// DL3 of design-downloads.md: tap a file link, see the row in Downloads, delete it.
final class DownloadsUITests: DCUITestCase {
    private func openDownloads(_ app: XCUIApplication) {
        openForumMenu(in: app)
        let row = app.buttons["Downloads"]
        if !row.waitForExistence(timeout: 10) { app.swipeUp() }
        XCTAssertTrue(row.waitForExistence(timeout: 15), "The page menu has no Downloads row.")
        row.tap()
    }

    private func rows(_ app: XCUIApplication) -> XCUIElementQuery {
        app.descendants(matching: .any).matching(identifier: "downloadRow")
    }

    func testDownloadThenListThenDelete() throws {
        let server = FixtureWordPressServer()
        try server.start()
        defer { server.stop() }
        let app = launch(["-dc-seed-forums", "-dc-no-forum-icons", "-dc-open", server.baseURL + "/zoom"])
        let link = app.webViews.firstMatch.links["downloadFile"]
        XCTAssertTrue(link.waitForExistence(timeout: 30), "The fixture page has no file link.")
        link.tap()
        XCTAssertTrue(wait(timeout: 30) { server.requests.contains { $0.path == "/file" } }, "The file was never requested.")

        openDownloads(app)
        let first = rows(app).firstMatch
        XCTAssertTrue(first.waitForExistence(timeout: 20), "The download has no row.")
        XCTAssertTrue(first.label.hasPrefix("file"), "Unexpected row: \(first.label)")
        let before = rows(app).count

        first.swipeLeft()
        let delete = app.buttons["Delete"]
        XCTAssertTrue(delete.waitForExistence(timeout: 5), "Swiping the row shows no Delete.")
        delete.tap()
        XCTAssertTrue(wait(timeout: 10) { self.rows(app).count == before - 1 }, "The row is still listed after Delete.")
    }

    /// A real download at the largest accessibility text size; the screenshot goes to the result bundle.
    func testRowAtAX5() throws {
        let server = FixtureWordPressServer()
        try server.start()
        defer { server.stop() }
        let app = launch(["-dc-seed-forums", "-dc-no-forum-icons", "-dc-open", server.baseURL + "/zoom", "-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])
        let link = app.webViews.firstMatch.links["downloadFile"]
        XCTAssertTrue(link.waitForExistence(timeout: 30), "The fixture page has no file link.")
        link.tap()
        XCTAssertTrue(wait(timeout: 30) { server.requests.contains { $0.path == "/file" } }, "The file was never requested.")
        openDownloads(app)
        XCTAssertTrue(rows(app).firstMatch.waitForExistence(timeout: 20), "The download has no row.")
        XCTAssertTrue(app.buttons["downloadsDone"].isHittable, "Done is clipped at AX5.")
        for row in rows(app).allElementsBoundByIndex where row.exists {
            XCTAssertLessThanOrEqual(row.frame.maxX, app.windows.firstMatch.frame.maxX + 1, "A row overflows the sheet: \(row.label)")
        }
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = "DL3-frame-6-AX5"
        shot.lifetime = .keepAlways
        add(shot)
    }
}
