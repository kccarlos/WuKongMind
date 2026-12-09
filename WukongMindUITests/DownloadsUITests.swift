import XCTest

/// DL3 of design-downloads.md: tap a file link, see the row in Downloads, delete it. The screenshots go to the result
/// bundle next to the canvas frame numbers (1 page menu, 5 empty sheet, 6 rows, 7 swipe), in light and dark.
final class DownloadsUITests: DCUITestCase {
    override func tearDown() {
        XCUIDevice.shared.appearance = .light
        super.tearDown()
    }

    private func snap(_ app: XCUIApplication, _ name: String) {
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }

    private func openDownloads(_ app: XCUIApplication, snapshot: String? = nil) {
        openForumMenu(in: app)
        let row = app.buttons["Downloads"]
        if !row.waitForExistence(timeout: 10) { app.swipeUp() }
        XCTAssertTrue(row.waitForExistence(timeout: 15), "The page menu has no Downloads row.")
        if let snapshot { snap(app, snapshot) }
        row.tap()
    }

    private func rows(_ app: XCUIApplication) -> XCUIElementQuery {
        app.descendants(matching: .any).matching(identifier: "downloadRow")
    }

    private func download(_ app: XCUIApplication, _ server: FixtureWordPressServer, count: Int) {
        let link = app.webViews.firstMatch.links["downloadFile"]
        XCTAssertTrue(link.waitForExistence(timeout: 30), "The fixture page has no file link.")
        link.tap()
        XCTAssertTrue(wait(timeout: 30) { server.requests.filter { $0.path == "/file" }.count >= count }, "The file was never requested.")
        Thread.sleep(forTimeInterval: 1)
    }

    private func downloadThenListThenDelete(dark: Bool) throws {
        let tag = dark ? "dark" : "light"
        XCUIDevice.shared.appearance = dark ? .dark : .light
        let server = FixtureWordPressServer()
        try server.start()
        defer { server.stop() }
        let app = launch(["-dc-seed-forums", "-dc-no-forum-icons", "-dc-open", server.baseURL + "/zoom"])
        download(app, server, count: 1)
        download(app, server, count: 2)

        openDownloads(app, snapshot: "DL3-frame-1-page-menu-\(tag)")
        let first = rows(app).firstMatch
        XCTAssertTrue(first.waitForExistence(timeout: 20), "The download has no row.")
        XCTAssertTrue(first.label.hasPrefix("file"), "Unexpected row: \(first.label)")
        let before = rows(app).count
        XCTAssertGreaterThanOrEqual(before, 2, "Two downloads should list two rows.")
        snap(app, "DL3-frame-6-rows-\(tag)")

        first.swipeLeft()
        let delete = app.buttons["Delete"]
        XCTAssertTrue(delete.waitForExistence(timeout: 5), "Swiping the row shows no Delete.")
        snap(app, "DL3-frame-7-swipe-\(tag)")
        if !delete.exists { first.swipeLeft() }
        delete.tap()
        XCTAssertTrue(wait(timeout: 10) { self.rows(app).count < before }, "The row is still listed after Delete.")

        // Delete what is left (earlier runs may have left rows) to reach the empty state.
        while rows(app).firstMatch.exists {
            let count = rows(app).count
            rows(app).firstMatch.swipeLeft()
            app.buttons["Delete"].tap()
            XCTAssertTrue(wait(timeout: 10) { self.rows(app).count < count }, "Delete did not remove the row.")
        }
        XCTAssertTrue(app.staticTexts["No downloads yet"].waitForExistence(timeout: 10), "No empty state.")
        snap(app, "DL3-frame-5-empty-\(tag)")
    }

    func testDownloadThenListThenDelete() throws { try downloadThenListThenDelete(dark: false) }

    func testDownloadThenListThenDeleteDark() throws { try downloadThenListThenDelete(dark: true) }

    /// A real download at the largest accessibility text size.
    func testRowAtAX5() throws {
        let server = FixtureWordPressServer()
        try server.start()
        defer { server.stop() }
        let app = launch(["-dc-seed-forums", "-dc-no-forum-icons", "-dc-open", server.baseURL + "/zoom", "-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])
        download(app, server, count: 1)
        openDownloads(app)
        XCTAssertTrue(rows(app).firstMatch.waitForExistence(timeout: 20), "The download has no row.")
        XCTAssertTrue(app.buttons["downloadsDone"].isHittable, "Done is clipped at AX5.")
        for row in rows(app).allElementsBoundByIndex where row.exists {
            XCTAssertLessThanOrEqual(row.frame.maxX, app.windows.firstMatch.frame.maxX + 1, "A row overflows the sheet: \(row.label)")
        }
        snap(app, "DL3-AX5")
    }
}
