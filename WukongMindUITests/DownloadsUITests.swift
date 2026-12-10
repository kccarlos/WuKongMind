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

    /// The large detent: a tap on the sheet's own grabber, wherever the sheet is.
    private func expandSheet(_ app: XCUIApplication) {
        let before = settledTop(app)
        app.buttons["Sheet Grabber"].tap()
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

    private func toastButton(_ app: XCUIApplication, _ title: String) -> XCUIElement {
        app.buttons.matching(identifier: "tabClosedUndoButton").matching(NSPredicate(format: "label BEGINSWITH %@", title)).firstMatch
    }

    private func row(_ app: XCUIApplication, _ name: String) -> XCUIElement {
        rows(app).matching(NSPredicate(format: "label BEGINSWITH %@", name)).firstMatch
    }

    private func tapLink(_ link: String, _ app: XCUIApplication) {
        let element = app.webViews.firstMatch.links[link]
        XCTAssertTrue(element.waitForExistence(timeout: 30), "The fixture page has no \(link) link.")
        element.tap()
    }

    private func percent(_ element: XCUIElement) -> Int {
        Int(element.label.split(separator: " ").dropLast().last ?? "") ?? -1
    }

    private func menu(_ name: String, _ item: String, _ app: XCUIApplication, snapshot: String? = nil) {
        let target = row(app, name)
        XCTAssertTrue(target.waitForExistence(timeout: 10), "No \(name) row.")
        target.press(forDuration: 1)
        for title in ["Open", "Share", "Show in Files", "Delete"] {
            XCTAssertTrue(app.buttons[title].waitForExistence(timeout: 5), "The row menu has no \(title).")
        }
        if let snapshot { snap(app, snapshot) }
        app.buttons[item].tap()
    }

    /// DL4's frames: the three toasts (2-4), live progress in the list, the row menu (8), Open (9), Share (10) and
    /// Show in Files (11).
    private func toastsAndRowMenu(dark: Bool) throws {
        let tag = (isPhone ? "iphone-" : "ipad-") + (dark ? "dark" : "light")
        XCUIDevice.shared.appearance = dark ? .dark : .light
        let server = FixtureWordPressServer()
        try server.start()
        defer { server.stop() }
        let app = launch(["-dc-seed-forums", "-dc-no-forum-icons", "-dc-reset-downloads", "-dc-open", server.baseURL + "/zoom"])
        openDownloads(app)
        app.buttons["downloadsDone"].tap()

        tapLink("slowDownload", app)
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "Downloading rack-photos")).firstMatch.waitForExistence(timeout: 20), "No started toast.")
        Thread.sleep(forTimeInterval: 0.6) // past the slide in
        snap(app, "DL4-frame-2-started-\(tag)")
        openDownloads(app)
        let slow = row(app, "rack-photos")
        XCTAssertTrue(slow.waitForExistence(timeout: 15), "The running download has no row.")
        let first = percent(slow)
        XCTAssertTrue(wait(timeout: 15) { self.percent(slow) > first }, "The row's progress did not move: \(slow.label)")
        snap(app, "DL4-frame-6-progress-\(tag)")
        app.buttons["Cancel download"].firstMatch.tap()
        app.buttons["downloadsDone"].tap()

        tapLink("textDownload", app)
        XCTAssertTrue(toastButton(app, "Open").waitForExistence(timeout: 20), "No finished toast.")
        snap(app, "DL4-frame-3-finished-\(tag)")
        // Swipe down dismisses it, well before its 5 seconds are up.
        let message = app.staticTexts["tabClosedToast"]
        let centre = message.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        centre.press(forDuration: 0.05, thenDragTo: centre.withOffset(CGVector(dx: 0, dy: 80)))
        XCTAssertTrue(message.waitForNonExistence(timeout: 1), "Swipe down did not dismiss the toast.")

        // A tap on the toast's body opens the list, where a tap on a finished row opens the file.
        tapLink("textDownload", app)
        XCTAssertTrue(toastButton(app, "Open").waitForExistence(timeout: 20), "No finished toast.")
        message.tap()
        XCTAssertTrue(app.buttons["downloadsDone"].waitForExistence(timeout: 10), "The toast's body did not open Downloads.")
        row(app, "report").tap()
        XCTAssertTrue(app.buttons["quickLookDone"].waitForExistence(timeout: 15), "A tap on a finished row did not open it.")
        app.buttons["quickLookDone"].tap()
        app.buttons["downloadsDone"].tap()

        tapLink("brokenDownload", app)
        XCTAssertTrue(toastButton(app, "Downloads").waitForExistence(timeout: 20), "No failed toast.")
        snap(app, "DL4-frame-4-failed-\(tag)")
        toastButton(app, "Downloads").tap()
        XCTAssertTrue(app.buttons["downloadsDone"].waitForExistence(timeout: 15), "The toast's button did not open Downloads.")

        menu("report", "Open", app, snapshot: "DL4-frame-8-row-menu-\(tag)")
        let text = app.descendants(matching: .any).matching(NSPredicate(format: "value CONTAINS %@ OR label CONTAINS %@", "UPS notes", "UPS notes")).firstMatch
        XCTAssertTrue(text.waitForExistence(timeout: 20), "Quick Look does not show the file.")
        snap(app, "DL4-frame-9-quick-look-\(tag)")
        app.buttons["quickLookDone"].tap()

        menu("report", "Share", app)
        let close = app.buttons.matching(NSPredicate(format: "identifier == 'header.closeButton' OR label == 'Close'")).firstMatch
        XCTAssertTrue(close.waitForExistence(timeout: 20) && wait(timeout: 10) { close.isHittable }, "No share sheet.")
        snap(app, "DL4-frame-10-share-\(tag)")
        close.tap()

        // The system picker has been seen to open above Downloads (the root, or an empty app folder), so a second
        // presentation is allowed; it must be in Downloads. Inside a folder an iPhone has no Cancel: swipe it down.
        let inDownloads = app.buttons["Downloads, Actions Menu"]
        for attempt in 1...2 where !inDownloads.exists {
            if attempt == 2 {
                let cancel = app.buttons["Cancel"].firstMatch
                if cancel.exists { cancel.tap() } else { swipeSheetDown(app) }
            }
            menu("report", "Show in Files", app)
            _ = inDownloads.waitForExistence(timeout: 15)
        }
        XCTAssertTrue(inDownloads.exists, "The Files picker is not at Downloads.")
        snap(app, "DL4-frame-11-files-\(tag)")
    }

    private func swipeSheetDown(_ app: XCUIApplication) {
        let top = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.08))
        top.press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.95)))
    }

    func testToastsAndRowMenu() throws { try toastsAndRowMenu(dark: false) }

    func testToastsAndRowMenuDark() throws { try toastsAndRowMenu(dark: true) }

    private func finishedToastAtAX5(dark: Bool) throws {
        let tag = (isPhone ? "iphone-" : "ipad-") + (dark ? "dark" : "light")
        XCUIDevice.shared.appearance = dark ? .dark : .light
        let server = FixtureWordPressServer()
        try server.start()
        defer { server.stop() }
        let app = launch(["-dc-seed-forums", "-dc-no-forum-icons", "-dc-open", server.baseURL + "/zoom",
                          "-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])
        XCTAssertTrue(waitForBarItem(app.buttons["forumSwitcher"], timeout: 20), "The browser never appeared.")
        tapLink("textDownload", app)
        let open = toastButton(app, "Open")
        XCTAssertTrue(open.waitForExistence(timeout: 20), "No finished toast.")
        XCTAssertTrue(open.isHittable, "Open is clipped.")
        Thread.sleep(forTimeInterval: 0.6) // past the cross-fade from the started toast
        snap(app, "DL4-frame-13-finished-AX5-\(tag)")
    }

    func testFinishedToastAtAX5() throws { try finishedToastAtAX5(dark: false) }

    func testFinishedToastAtAX5Dark() throws { try finishedToastAtAX5(dark: true) }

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
