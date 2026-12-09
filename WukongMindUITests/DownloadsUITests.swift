import XCTest

/// DL3 of design-downloads.md: tap file links, see the rows in Downloads, delete them. The screenshots go to the result
/// bundle next to the canvas frame numbers (1 page menu, 5 empty sheet, 6 every row state, 7 swipe), in light and dark.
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
        // A tap right after launch can hit an avatar that has no position yet.
        XCTAssertTrue(waitForBarItem(app.buttons["forumSwitcher"], timeout: 20), "The page menu button never appeared.")
        Thread.sleep(forTimeInterval: 1.5)
        openForumMenu(in: app)
        let row = app.buttons["Downloads"]
        if !row.waitForExistence(timeout: 10) {
            app.swipeUp()
            if !row.waitForExistence(timeout: 5) { openForumMenu(in: app) }  // the menu sometimes needs a second tap
        }
        XCTAssertTrue(row.waitForExistence(timeout: 15), "The page menu has no Downloads row.")
        if let snapshot { snap(app, snapshot) }
        row.tap()
        XCTAssertTrue(app.buttons["downloadsDone"].waitForExistence(timeout: 15), "The Downloads sheet did not open.")
    }

    private func rows(_ app: XCUIApplication) -> XCUIElementQuery {
        app.descendants(matching: .any).matching(identifier: "downloadRow")
    }

    /// The large detent: drag the sheet's top edge up.
    private func expandSheet(_ app: XCUIApplication) {
        // From the sheet's grabber (just above Done), in the middle of the window, so the list does not scroll.
        let window = app.windows.firstMatch
        Thread.sleep(forTimeInterval: 3)  // the presentation animation at AX5 outlasts the accessibility tree's updates
        let before = settledTop(app)
        window.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: window.frame.midX, dy: before - 8)).press(
            forDuration: 0.1, thenDragTo: window.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.05)))
        // Done sits in the nav bar: at the large detent it is well above where it was at the medium one.
        XCTAssertLessThan(settledTop(app), before - 50, "The sheet did not reach the large detent.")
    }

    /// The top of Done once the sheet has stopped moving (it animates after the presentation and after a drag).
    private func settledTop(_ app: XCUIApplication) -> CGFloat {
        var last = CGFloat.nan
        var same = 0
        for _ in 0..<30 {
            Thread.sleep(forTimeInterval: 0.5)
            let now = app.buttons["downloadsDone"].frame.minY
            same = now == last ? same + 1 : 0
            if same == 2 { return now }  // three equal reads in a row
            last = now
        }
        return last
    }

    private func download(_ link: String, _ path: String, _ app: XCUIApplication, _ server: FixtureWordPressServer) {
        let element = app.webViews.firstMatch.links[link]
        XCTAssertTrue(element.waitForExistence(timeout: 30), "The fixture page has no \(link) link.")
        element.tap()
        XCTAssertTrue(wait(timeout: 30) { server.requests.contains { $0.path == path } }, "\(path) was never requested.")
        Thread.sleep(forTimeInterval: 2)
    }

    private func downloadThenListThenDelete(dark: Bool) throws {
        let tag = dark ? "dark" : "light"
        XCUIDevice.shared.appearance = dark ? .dark : .light
        let server = FixtureWordPressServer()
        try server.start()
        defer { server.stop() }
        let app = launch(["-dc-seed-forums", "-dc-no-forum-icons", "-dc-reset-downloads", "-dc-open", server.baseURL + "/zoom"])

        // The first open empties the list, so the two downloads below must be its only rows.
        openDownloads(app)
        XCTAssertTrue(app.staticTexts["No downloads yet"].waitForExistence(timeout: 10), "The reset left rows behind.")
        app.buttons["downloadsDone"].tap()
        download("downloadFile", "/file", app, server)
        download("downloadFile2", "/file2", app, server)

        openDownloads(app, snapshot: "DL3-frame-1-page-menu-\(tag)")
        XCTAssertTrue(wait(timeout: 20) { self.rows(app).count == 2 }, "Two downloads should give exactly two rows, saw \(self.rows(app).count).")
        let labels = rows(app).allElementsBoundByIndex.prefix(2).map(\.label)
        // An earlier run's file may already be in the folder, so a name can carry a number ("file 2").
        XCTAssertTrue(labels[0].hasPrefix("file2") && labels[1].hasPrefix("file") && !labels[1].hasPrefix("file2"), "Unexpected rows: \(labels)")
        snap(app, "DL3-frame-6-rows-\(tag)")

        rows(app).firstMatch.swipeLeft()
        let delete = app.buttons["Delete"]
        XCTAssertTrue(delete.waitForExistence(timeout: 5), "Swiping the row shows no Delete.")
        snap(app, "DL3-frame-7-swipe-\(tag)")
        let before = rows(app).count
        delete.tap()
        XCTAssertTrue(wait(timeout: 10) { self.rows(app).count == before - 1 }, "The row is still listed after Delete.")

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

    /// One row per state (downloading, finished, missing file, failed, stopped, disk full) at the large detent.
    private func everyRowState(dark: Bool, extra: [String] = [], name: String) {
        XCUIDevice.shared.appearance = dark ? .dark : .light
        let app = launch(["-dc-seed-forums", "-dc-no-forum-icons", "-dc-seed-downloads"] + extra)
        openDownloads(app)
        XCTAssertTrue(rows(app).firstMatch.waitForExistence(timeout: 20), "No seeded rows.")
        expandSheet(app)
        // The list is lazy: at the largest text size only some rows are on screen.
        if extra.isEmpty { XCTAssertTrue(wait(timeout: 20) { self.rows(app).count == 7 }, "Seven seeded rows expected, saw \(rows(app).count).") }
        XCTAssertTrue(app.buttons["downloadsDone"].isHittable, "Done is clipped.")
        XCTAssertTrue(app.buttons["downloadsClear"].isHittable, "The list starts scrolled under the bar.")
        for row in rows(app).allElementsBoundByIndex where row.exists {
            XCTAssertLessThanOrEqual(row.frame.maxX, app.windows.firstMatch.frame.maxX + 1, "A row overflows the sheet: \(row.label)")
        }
        snap(app, name)
    }

    func testEveryRowStateLight() { everyRowState(dark: false, name: "DL3-frame-6-every-state-light") }

    func testEveryRowStateDark() { everyRowState(dark: true, name: "DL3-frame-6-every-state-dark") }

    func testEveryRowStateAtAX5() {
        everyRowState(dark: false, extra: ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"], name: "DL3-AX5")
    }
}
