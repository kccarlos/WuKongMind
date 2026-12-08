import XCTest

/// Settings › Data & privacy › Website data lists what a site stored and removes it.
/// `-ui-test-website-data` gives the app a non-persistent store with one seeded cookie.
final class WebsiteDataUITests: DCUITestCase {
    func testRemovingASiteRemovesItsRow() throws {
        let app = launch(["-dc-sample", "-dc-panel-settings", "-ui-test-website-data"])
        let dataRow = app.buttons["settingsRow-data"]
        XCTAssertTrue(reveal(dataRow, in: app), "Settings has no Data & privacy row.")
        dataRow.tap()

        let pageRow = app.buttons["websiteDataRow"]
        XCTAssertTrue(reveal(pageRow, in: app, swipes: 4), "Data & privacy has no Website data row.")
        pageRow.tap()

        let site = any(app, "websiteDataSite-seeded.example")
        XCTAssertTrue(site.waitForExistence(timeout: 15), "The seeded site is not listed.")
        XCTAssertEqual(site.value as? String, "Cookies", "The row does not say it holds cookies.")

        site.swipeLeft()
        let remove = app.buttons["Remove"].firstMatch
        XCTAssertTrue(remove.waitForExistence(timeout: 5), "Swiping the row shows no Remove.")
        remove.tap()

        let confirm = app.buttons["Remove"].firstMatch
        XCTAssertTrue(confirm.waitForExistence(timeout: 5), "Remove did not ask for confirmation.")
        confirm.tap()

        XCTAssertTrue(waitForGone(site, timeout: 15), "The row stayed after removing the site.")
        XCTAssertTrue(app.staticTexts["No sites have stored data."].waitForExistence(timeout: 5), "The empty state is missing.")

        // The data is gone from the store, not only from the list: reopening the page reads the store again.
        app.navigationBars["Website data"].buttons.firstMatch.tap()
        XCTAssertTrue(reveal(pageRow, in: app, swipes: 4), "Did not return to Data & privacy.")
        pageRow.tap()
        XCTAssertTrue(app.staticTexts["No sites have stored data."].waitForExistence(timeout: 15), "The store still holds data for the site.")
        XCTAssertFalse(any(app, "websiteDataSite-seeded.example").exists)
    }
}
