import XCTest

/// ⌘1, ⌘2, ⌘9, ⌘= and ⌘0 on a hardware keyboard, with a page in front.
final class TabKeysUITests: DCUITestCase {
    private var server: FixtureWordPressServer!

    override func setUpWithError() throws {
        try super.setUpWithError()
        server = FixtureWordPressServer()
        try server.start()
    }

    override func tearDown() {
        server?.stop()
        super.tearDown()
    }

    func testNumberKeysChangeTheTabAndZoomKeysThePage() throws {
        let app = launch(["-dc-open", server.baseURL + "/zoom", "-dc-seed-open-tabs", "3", "-dc-drawer-first-run"],
                         orientation: isPhone ? .portrait : .landscapeLeft)
        let page = app.webViews.firstMatch
        // The page writes its own width: text that is larger makes it narrower.
        let report = page.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'width='")).firstMatch
        let width = { report.exists ? Int(report.label.dropFirst("width=".count)) ?? 0 : 0 }
        XCTAssertTrue(waitOrDump(report, timeout: Self.webKitLimit, in: app), "The page did not load.")
        // The keys must also work while the page has the keyboard.
        page.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()

        let home = any(app, "home")
        app.typeKey("9", modifierFlags: .command)
        XCTAssertTrue(waitOrDump(home, timeout: 20, in: app), "⌘9 did not show the last tab.")
        app.typeKey("1", modifierFlags: .command)
        XCTAssertTrue(waitForGone(home, timeout: 20), "⌘1 did not show the first tab.")
        app.typeKey("2", modifierFlags: .command)
        XCTAssertTrue(waitOrDump(home, timeout: 20, in: app), "⌘2 did not show the second tab.")
        app.typeKey("1", modifierFlags: .command)
        XCTAssertTrue(waitForGone(home, timeout: 20))

        XCTAssertTrue(waitOrDump(report, timeout: 20, in: app))
        let normal = width()
        XCTAssertGreaterThan(normal, 0)
        // ⌘+ and ⌘- do not reach the app in some launches of the simulator: TabKeysTests covers them.
        app.typeKey("=", modifierFlags: .command)
        XCTAssertTrue(wait(timeout: 20) { width() > 0 && width() < normal }, "⌘= did not zoom in.")
        XCTAssertEqual(Double(width()), Double(normal) / 1.15, accuracy: 4, "⌘= is one step.")
        app.typeKey("0", modifierFlags: .command)
        XCTAssertTrue(wait(timeout: 20) { width() == normal }, "⌘0 did not go back.")
    }
}
