import XCTest

/// Settings › Data & privacy › Clear browsing data: the sheet opens on its defaults, Clear data needs a box, and
/// a cache-only clear asks once and closes the sheet. `-ui-test-website-data` gives a non-persistent store.
final class ClearBrowsingDataUITests: DCUITestCase {
    /// Board frames 3 and 4: the sheet (Light, Dark, AX5) and the alert (Light, Dark) attached as screenshots; the
    /// four boxes and the filled button stay reachable.
    func testLightDarkAndAX5ScreenshotsKeepEveryControlReachable() throws {
        for (name, extra) in [("light", ["-AppleInterfaceStyle", "Light"]), ("dark", ["-AppleInterfaceStyle", "Dark"]),
                              ("ax5", ["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])] {
            let app = openSheet(extra)
            XCTAssertTrue(any(app, "clearHistoryBox").waitForExistence(timeout: 5), "The sheet did not open (\(name)).")
            attach(app, "clear-browsing-data-\(name)-top")
            for id in ["clearHistoryBox", "clearAIBox", "clearSiteDataBox", "clearCacheBox"] {
                let box = any(app, id)
                XCTAssertTrue(box.exists || reveal(box, in: app, swipes: 4), "\(id) is missing (\(name)).")
            }
            XCTAssertTrue(app.buttons["clearData"].exists || reveal(app.buttons["clearData"], in: app, swipes: 4), "Clear data is unreachable (\(name)).")
            attach(app, "clear-browsing-data-\(name)")
            if name != "ax5" {
                any(app, "clearSiteDataBox").tap()
                app.buttons["clearData"].tap()
                XCTAssertTrue(app.alerts.firstMatch.waitForExistence(timeout: 5), "Cookies did not ask (\(name)).")
                attach(app, "clear-browsing-data-\(name)-alert")
            }
        }
    }

    private func attach(_ app: XCUIApplication, _ name: String) {
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }

    private func openSheet(_ extra: [String] = []) -> XCUIApplication {
        let app = launch(["-dc-sample", "-dc-panel-settings", "-ui-test-website-data"] + extra)
        let dataRow = app.buttons["settingsRow-data"]
        XCTAssertTrue(reveal(dataRow, in: app), "Settings has no Data & privacy row.")
        dataRow.tap()
        let row = app.buttons["clearBrowsingDataRow"]
        XCTAssertTrue(reveal(row, in: app, swipes: 12), "Data & privacy has no Clear browsing data row.")
        row.tap()
        return app
    }

    func testTheSheetOpensOnItsDefaultsAndClearsTheCache() throws {
        let app = openSheet()

        let history = any(app, "clearHistoryBox"), cache = any(app, "clearCacheBox")
        XCTAssertTrue(history.waitForExistence(timeout: 5), "The sheet did not open.")
        func checked(_ element: XCUIElement) -> Bool { (element.value as? String) == "1" }
        XCTAssertTrue(checked(history) && checked(cache), "History and Cache are not checked by default.")
        XCTAssertFalse(checked(any(app, "clearAIBox")) || checked(any(app, "clearSiteDataBox")), "AI or cookies are checked by default.")

        cache.tap()
        app.buttons["clearData"].tap()
        XCTAssertTrue(app.staticTexts["Nothing to delete in that range."].waitForExistence(timeout: 5), "No notice.")
        history.tap()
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
