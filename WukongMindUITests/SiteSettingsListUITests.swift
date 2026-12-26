import XCTest

/// Settings › Sites › "Sites with their own setting" (B9 DS4): the Reset swipe. What the rows say is unit tested.
final class SiteSettingsListUITests: DCUITestCase {
    func testResetClearsEveryOverrideOfTheHost() {
        let app = launch(["-dc-sample", "-dc-seed-site-settings"])
        openSettings(in: app)
        let sitesRow = app.buttons["settingsRow-sites"]
        XCTAssertTrue(reveal(sitesRow, in: app, swipes: 3))
        sitesRow.tap()
        let both = app.descendants(matching: .any)["appLinkSite-x.com"]
        XCTAssertTrue(reveal(both, in: app, swipes: 6))
        both.swipeLeft()
        let reset = app.buttons["Reset"]
        XCTAssertTrue(waitForHittable(reset), "Swiping the row shows no Reset.")
        reset.tap()
        XCTAssertTrue(waitForGone(both, timeout: 5), "x.com stays listed after Reset.")
        XCTAssertTrue(app.descendants(matching: .any)["appLinkSite-news.example.org"].exists, "Reset removed another host.")
    }
}
