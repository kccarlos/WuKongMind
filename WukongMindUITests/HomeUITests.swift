import UIKit
import XCTest

/// Home, the start page (design-unified.md §3): the two journeys through it. Which sites and rows it shows,
/// pinning and ordering are HomeTests and HomeBookmarksTests.
final class HomeUITests: DCUITestCase {
    private func siteTiles(_ app: XCUIApplication) -> XCUIElementQuery {
        app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'siteTile-'"))
    }

    /// On Home, the bar shows its own address field; tapping it edits in
    /// `addressField` and opens the typed address.
    func testHomeAddressFieldOpensAnAddressAndTheBarHidesItsOwn() throws {
        let server = FixtureWordPressServer()
        try server.start()
        defer { server.stop() }
        let app = launch(["-dc-sample", "-dc-forums-home", "-dc-no-forums", "-dc-page-state", "loading"])
        let home = openHome(in: app)
        XCTAssertFalse(app.textFields["homeAddress"].exists, "Home no longer renders homeAddress.")
        let barTitle = app.buttons["browserTitle"]
        XCTAssertTrue(waitForBarItem(barTitle, timeout: 10), "The bar must show browserTitle on Home.")
        tapBarItem(barTitle)
        let field = app.textFields["addressField"]
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        field.typeText(server.baseURL + "\n")
        XCTAssertTrue(waitForGone(home, timeout: 15), "The typed address did not open.")
    }

    /// Motion task 4 (iPhone): tap field -> Home over page, scroll lowers keyboard
    /// and keeps Home, Cancel preserves scroll offset, push + Back returns to page,
    /// tile opens in same tab, new tab has `browserTitle` and no `homeAddress`.
    func testHomeOverPageScrollCancelPushTileAndNewTab() throws {
        try skipUnlessPhone("Motion task 4 targets iPhone Home over the page.")
        let app = launch(["-dc-seed-forums", "-dc-bar-morph-fixture", "long", "-dc-browse-debug"])
        let title = app.buttons["browserTitle"]
        let debugState = any(app, "browserBarDebugState")
        XCTAssertTrue(waitForBarItem(title, timeout: 15) && debugState.waitForExistence(timeout: 10))
        // A swipe before the fixture page has laid out scrolls nothing: wait until there is something to scroll.
        XCTAssertTrue(
            wait(timeout: 10) { barDebugValue("maxOffsetY", in: debugState.label) > 0 },
            "The long fixture page never became scrollable: \(debugState.label)"
        )
        app.webViews.firstMatch.swipeUp()
        let pill = app.buttons["browserChromeStrip"]
        XCTAssertTrue(pill.waitForExistence(timeout: 5), "Scrolling did not collapse the bar.")
        tapBarItem(pill)
        XCTAssertTrue(waitForGone(pill, timeout: 5))
        XCTAssertTrue(waitForBarItem(title, timeout: 5))
        let offsetBefore = barDebugValue("offsetY", in: debugState.label)
        XCTAssertGreaterThan(offsetBefore, 0)

        tapBarItem(title)
        let home = any(app, "home"), field = app.textFields["addressField"]
        XCTAssertTrue(home.waitForExistence(timeout: 5) && field.waitForExistence(timeout: 5))
        XCTAssertFalse(app.textFields["homeAddress"].exists)
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))

        app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.40))
            .press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.15)))
        XCTAssertTrue(waitForGone(app.keyboards.firstMatch, timeout: 5))
        XCTAssertTrue(home.exists && field.exists)

        app.buttons["addressCancel"].tap()
        XCTAssertTrue(waitForGone(home, timeout: 5))
        XCTAssertEqual(barDebugValue("offsetY", in: debugState.label), offsetBefore, accuracy: 2)

        tapBarItem(title)
        XCTAssertTrue(home.waitForExistence(timeout: 5) && waitForHittable(app.buttons["homeSettings"], timeout: 5))
        app.buttons["homeSettings"].tap()
        XCTAssertTrue(any(app, "settingsRoot").waitForExistence(timeout: 10))
        app.buttons["Done"].tap()
        XCTAssertTrue(waitForGone(any(app, "settingsRoot"), timeout: 5) && !home.exists)
        XCTAssertTrue(waitForBarItem(title, timeout: 5), "Returning from Settings should show the page and its bar.")

        tapBarItem(title)
        XCTAssertTrue(home.waitForExistence(timeout: 5))
        let tile = siteTiles(app).firstMatch
        XCTAssertTrue(reveal(tile, in: app))
        tile.tap()
        XCTAssertTrue(waitForGone(home, timeout: 10))

        let tabsBtn = app.buttons["browserTabsButton"]
        XCTAssertTrue(waitForBarItem(tabsBtn, timeout: 10))
        tapBarItem(tabsBtn)
        XCTAssertTrue(app.buttons["tabOverviewNewTab"].waitForExistence(timeout: 5))
        app.buttons["tabOverviewNewTab"].tap()
        XCTAssertTrue(home.waitForExistence(timeout: 10) && app.buttons["browserTitle"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.textFields["homeAddress"].exists || app.keyboards.firstMatch.exists)
    }

    private func barDebugValue(_ key: String, in label: String) -> Double {
        label.split(separator: " ").first { $0.hasPrefix(key + "=") }.flatMap { Double($0.dropFirst(key.count + 1)) } ?? -1
    }
}
