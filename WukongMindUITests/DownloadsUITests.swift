import XCTest

/// DL3/DL4 of design-downloads.md, what only the app can show: a real download from a page, its toast, and in
/// Downloads the system's preview and share sheet and the swipe to delete. Rows, states, names, toasts'
/// timing and files are unit tested (DownloadRowTests, DownloadStoreTests, DownloadToastTests, DownloadWiringTests).
final class DownloadsUITests: DCUITestCase {
    private func rows(_ app: XCUIApplication) -> XCUIElementQuery {
        app.descendants(matching: .any).matching(identifier: "downloadRow")
    }

    private func report(_ app: XCUIApplication) -> XCUIElement {
        rows(app).matching(NSPredicate(format: "label BEGINSWITH 'report'")).firstMatch
    }

    private func openDownloads(_ app: XCUIApplication) {
        openForumMenu(in: app)
        app.buttons["Downloads"].tap()
        XCTAssertTrue(app.buttons["downloadsDone"].waitForExistence(timeout: 15), "The Downloads sheet did not open.")
    }

    func testDownloadOpensSharesAndSwipesAway() throws {
        let server = FixtureWordPressServer()
        try server.start()
        defer { server.stop() }
<<<<<<< HEAD
        let app = launch(["-dc-seed-forums", "-dc-no-forum-icons", "-dc-reset-downloads", "-dc-open", server.baseURL + "/zoom"] + (ProcessInfo.processInfo.environment["NO_FRAUD"] == "1" ? ["-ui-test-no-fraud-check"] : []))
=======
        let app = launch(["-dc-seed-forums", "-dc-no-forum-icons", "-dc-reset-downloads", "-ui-test-no-fraud-check", "-dc-open", server.baseURL + "/zoom"])
>>>>>>> fix/ui-tests-on-a-slow-runner

        let link = app.webViews.firstMatch.links["textDownload"]
        XCTAssertTrue(link.waitForExistence(timeout: 30), "The fixture page has no textDownload link.")
        // `-dc-reset-downloads` empties the list when the sheet first opens, so open it before downloading.
        openDownloads(app)
        XCTAssertTrue(app.staticTexts["No downloads yet"].waitForExistence(timeout: 10), "The reset left rows behind.")
        app.buttons["downloadsDone"].tap()
        XCTAssertTrue(waitForGone(app.buttons["downloadsDone"], timeout: 10))
        link.tap()
        let toast = app.buttons.matching(identifier: "tabClosedUndoButton").matching(NSPredicate(format: "label BEGINSWITH 'Open'")).firstMatch
        if !toast.waitForExistence(timeout: 30) {
            print("DIAGTREE " + app.debugDescription.replacingOccurrences(of: "\n", with: "\nDIAGTREE "))
            print("DIAGTAP again, link hittable \(link.isHittable) frame \(link.frame)")
            link.tap()
        }
        XCTAssertTrue(toast.waitForExistence(timeout: Self.webKitLimit), "No finished toast.")

        openDownloads(app)
        let row = report(app)
        XCTAssertTrue(waitForHittable(row, timeout: 15), "The downloaded file has no row.")
        XCTAssertEqual(rows(app).count, 1)

        row.tap()
        let done = app.buttons["quickLookDone"]
        XCTAssertTrue(done.waitForExistence(timeout: 15), "A tap on a finished row did not open it.")
        let text = app.descendants(matching: .any).matching(NSPredicate(format: "value CONTAINS %@ OR label CONTAINS %@", "UPS notes", "UPS notes")).firstMatch
        XCTAssertTrue(text.waitForExistence(timeout: 20), "Quick Look does not show the file.")
        done.tap()

        XCTAssertTrue(waitForHittable(row), "The preview did not close.")
        row.press(forDuration: 1)
        let share = app.buttons["Share"]
        XCTAssertTrue(share.waitForExistence(timeout: 5), "The row menu has no Share.")
        share.tap()
        let close = app.buttons.matching(NSPredicate(format: "identifier == 'header.closeButton' OR label == 'Close'")).firstMatch
        XCTAssertTrue(close.waitForExistence(timeout: 20), "No share sheet.")
        XCTAssertTrue(waitForHittable(close), "The share sheet cannot be closed.")
        close.tap()
        XCTAssertTrue(waitForGone(close, timeout: 10))

        XCTAssertTrue(waitForHittable(row))
        row.swipeLeft()
        let delete = app.buttons["Delete"]
        XCTAssertTrue(delete.waitForExistence(timeout: 5), "Swiping the row shows no Delete.")
        delete.tap()
        XCTAssertTrue(app.staticTexts["No downloads yet"].waitForExistence(timeout: 10), "The row is still listed after Delete.")
    }
}
