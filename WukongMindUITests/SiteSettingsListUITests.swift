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
        XCTAssertTrue(both.label.contains("Opens apps") && both.label.contains(isPhone ? "Desktop site" : "Mobile site") && both.label.contains("Text 125%"), both.label)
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

    /// B9 frame 10: at AX5 the x.com summary wraps instead of truncating, and the footer wraps too.
    private func checkRowWrapsAtAX5(style: String) {
        let app = launch([
            "-dc-sample", "-dc-seed-site-settings", "-dc-show-settings", "sites", "-AppleInterfaceStyle", style,
            "-UIPreferredContentSizeCategoryName", UIContentSizeCategory.accessibilityExtraExtraExtraLarge.rawValue
        ])
        let both = app.descendants(matching: .any)["appLinkSite-x.com"]
        XCTAssertTrue(reveal(both, in: app, swipes: 12), "No x.com row.")
        XCTAssertTrue(both.label.contains("Opens apps") && both.label.contains(isPhone ? "Desktop site" : "Mobile site") && both.label.contains("Text 125%"), both.label)
        // iPhone: the summary wraps to three lines (a wrapped row is about 250 pt, a one-line summary about 150 pt).
        // iPad: the summary fits on one line, so only a floor of host line plus summary line.
        let minimumHeight: CGFloat = isPhone ? 180 : 120
        XCTAssertGreaterThan(both.frame.height, minimumHeight, "x.com row did not wrap at AX5 (height \(both.frame.height)).")
        app.swipeUp() // x.com into the frame, not under the fold
        XCTAssertTrue(both.exists && both.isHittable, "x.com row left the screen.")
        capture("sv4-sites-ax5-\(isPhone ? "iphone" : "ipad")-\(style.lowercased())")
        let footer = app.staticTexts["Set from the menu of a page. Swipe a site and tap Reset to go back to the default for that site."]
        for _ in 0..<8 where !footer.exists || !footer.isHittable { app.swipeUp() }
        XCTAssertTrue(footer.exists, "No footer.")
        XCTAssertGreaterThan(footer.frame.height, 100, "Footer did not wrap at AX5 (height \(footer.frame.height)).")
    }

    func testRowWrapsAtAX5Light() { checkRowWrapsAtAX5(style: "Light") }

    func testRowWrapsAtAX5Dark() { checkRowWrapsAtAX5(style: "Dark") }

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
