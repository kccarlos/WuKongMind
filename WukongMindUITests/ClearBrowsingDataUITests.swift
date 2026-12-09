import XCTest

/// Settings › Data & privacy › Clear browsing data: the sheet opens on its defaults, Clear data needs a box, and
/// a cache-only clear asks once and closes the sheet. `-ui-test-website-data` gives a non-persistent store.
final class ClearBrowsingDataUITests: DCUITestCase {
    func testTheSheetOpensOnItsDefaultsAndClearsTheCache() throws {
        let app = launch(["-dc-sample", "-dc-panel-settings", "-ui-test-website-data"])
        let dataRow = app.buttons["settingsRow-data"]
        XCTAssertTrue(reveal(dataRow, in: app), "Settings has no Data & privacy row.")
        dataRow.tap()
        let row = app.buttons["clearBrowsingDataRow"]
        XCTAssertTrue(reveal(row, in: app, swipes: 4), "Data & privacy has no Clear browsing data row.")
        row.tap()

        let history = any(app, "clearHistoryBox"), cache = any(app, "clearCacheBox")
        XCTAssertTrue(history.waitForExistence(timeout: 5), "The sheet did not open.")
        func checked(_ element: XCUIElement) -> Bool { (element.value as? String) == "1" }
        XCTAssertTrue(checked(history) && checked(cache), "History and Cache are not checked by default.")
        XCTAssertFalse(checked(any(app, "clearAIBox")) || checked(any(app, "clearSiteDataBox")), "AI or cookies are checked by default.")

        history.tap()
        cache.tap()
        XCTAssertFalse(app.buttons["clearData"].isEnabled, "Clear data is enabled with no box checked.")
        cache.tap()
        app.buttons["clearData"].tap()
        let confirm = app.alerts.buttons.element(boundBy: 0)
        XCTAssertTrue(confirm.waitForExistence(timeout: 5), "Clearing the cache did not ask.")
        XCTAssertEqual(app.alerts.firstMatch.label, "Clear cache?")
        app.alerts.buttons["Clear"].tap()
        XCTAssertTrue(waitForGone(history, timeout: 15), "The sheet stayed open after clearing.")
    }
}
