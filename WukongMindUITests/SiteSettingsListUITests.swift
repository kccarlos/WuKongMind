import XCTest

/// Settings › Sites › "Sites with their own setting" (B9 DS4): the rows, and the Reset swipe.
final class SiteSettingsListUITests: DCUITestCase {
    private func openSites(style: String) -> XCUIApplication {
        let app = launch(["-dc-sample", "-dc-seed-site-settings", "-AppleInterfaceStyle", style])
        openSettings(in: app)
        let sitesRow = app.buttons["settingsRow-sites"]
        XCTAssertTrue(reveal(sitesRow, in: app, swipes: 3))
        sitesRow.tap()
        return app
    }

    private func checkRowsAndSwipe(style: String) {
        let app = openSites(style: style)
        let both = app.descendants(matching: .any)["appLinkSite-x.com"]
        XCTAssertTrue(reveal(both, in: app, swipes: 6), "No x.com row.")
        XCTAssertTrue(both.label.contains("Opens apps") && both.label.contains("Desktop site") && both.label.contains("Text 125%"), both.label)
        let sizeOnly = app.descendants(matching: .any)["appLinkSite-forum.example.com"]
        XCTAssertTrue(sizeOnly.exists)
        XCTAssertTrue(sizeOnly.label.contains("Text 150%") && !sizeOnly.label.contains("Opens apps"), sizeOnly.label)
        app.swipeUp()
        XCTAssertTrue(app.staticTexts["Set from the menu of a page. Swipe a site and tap Reset to go back to the default for that site."].exists, "No footer.")
        both.swipeLeft()
        XCTAssertTrue(app.buttons["Reset"].waitForExistence(timeout: 5), "No Reset swipe action.")
        capture("sv4-sites-\(style.lowercased())-swiped")
    }

    func testRowsAndResetSwipeLight() { checkRowsAndSwipe(style: "Light") }

    func testRowsAndResetSwipeDark() { checkRowsAndSwipe(style: "Dark") }

    func testResetClearsEveryOverrideOfTheHost() {
        let app = openSites(style: "Light")
        let both = app.descendants(matching: .any)["appLinkSite-x.com"]
        XCTAssertTrue(reveal(both, in: app, swipes: 6))
        both.swipeLeft()
        app.buttons["Reset"].tap()
        XCTAssertTrue(waitForGone(both, timeout: 5), "x.com stays listed after Reset.")
        XCTAssertTrue(app.descendants(matching: .any)["appLinkSite-news.example.org"].exists, "Reset removed another host.")
    }
}
