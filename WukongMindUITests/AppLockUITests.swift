import XCTest

/// The app lock on screen, with a fake in place of Face ID (`-dc-app-lock-auth`: its answers in turn). The rules: `AppLockTests`.
final class AppLockUITests: DCUITestCase {
    /// A launch is covered, over the walkthrough too; a link that arrives meanwhile opens after the unlock.
    func testALockedLaunchShowsTheCoverAndALinkWaits() throws {
        let server = FixtureSpaForumServer()
        try server.start()
        defer { server.stop() }
        let app = launch(["-dc-no-provider", "-dc-app-lock", "on", "-dc-app-lock-auth", "cancel,pass"])
        let unlock = app.buttons["appLockUnlock"]
        XCTAssertTrue(waitOrDump(unlock, timeout: 20, in: app), "No cover.")
        XCTAssertFalse(app.buttons["forumSwitcher"].exists, "The app shows behind the cover.")

        var link = URLComponents()
        link.scheme = "wukongmind"
        link.host = "open"
        link.queryItems = [URLQueryItem(name: "url", value: server.plainURL), URLQueryItem(name: "action", value: "open")]
        app.open(try XCTUnwrap(link.url))
        XCTAssertTrue(waitForHittable(unlock), "The link lifted the cover.")
        XCTAssertEqual(server.requestCount(forPath: "/plain"), 0, "The link loaded while locked.")

        unlock.tap()
        XCTAssertTrue(waitForGone(unlock, timeout: 10))
        let text = app.webViews.staticTexts["Just a page."].firstMatch
        XCTAssertTrue(waitForHittable(text, timeout: Self.webKitLimit), "The link did not open after the unlock.")
    }

    func testTheCoverIsOverTheWalkthrough() {
        let app = launch(["-dc-reset", "-dc-no-provider", "-dc-app-lock", "on", "-dc-app-lock-auth", "cancel,pass"])
        let unlock = app.buttons["appLockUnlock"]
        XCTAssertTrue(waitOrDump(unlock, timeout: 20, in: app), "No cover.")
        let agree = app.switches["termsAgree"].firstMatch
        XCTAssertFalse(agree.exists, "The walkthrough shows behind the cover.")
        capture("app-lock-cover")
        unlock.tap()
        XCTAssertTrue(waitForHittable(agree, timeout: 20), "The walkthrough is not there after the unlock.")
    }

    /// Settings is a sheet: the cover goes over it after a trip to the Home Screen, and it is still there afterwards.
    func testComingBackAsksAgainOverAnOpenSheet() {
        let app = launch(["-dc-show-settings", "data", "-dc-app-lock", "on", "-dc-app-lock-auth", "pass,cancel,pass"])
        let toggle = app.switches["appLockSwitch"]
        XCTAssertTrue(waitForHittable(toggle, timeout: 30), "The app did not open.")

        XCUIDevice.shared.press(.home)
        XCTAssertTrue(wait(timeout: 15) { app.state == .runningBackground || app.state == .runningBackgroundSuspended }, "The app did not leave.")
        app.activate()
        let unlock = app.buttons["appLockUnlock"]
        XCTAssertTrue(waitOrDump(unlock, timeout: 15, in: app), "It did not lock.")
        XCTAssertFalse(toggle.exists, "Settings shows behind the cover.")

        unlock.tap()
        XCTAssertTrue(waitForGone(unlock, timeout: 10))
        XCTAssertTrue(waitForHittable(toggle), "Settings is gone after the unlock.")
    }

    func testTheSwitchAsksAndOffersHowSoon() {
        let app = launch(["-dc-show-settings", "data", "-dc-app-lock", "off", "-dc-app-lock-auth", "cancel,pass"])
        let toggle = app.switches["appLockSwitch"]
        XCTAssertTrue(waitForHittable(toggle, timeout: 30))
        XCTAssertEqual(toggle.label, "Require Face ID")
        XCTAssertFalse(any(app, "appLockDelay").exists)

        // Cancelled: stays off. The next answer is yes, so a second tap that did the first one's asking would not turn it on.
        // The row's own middle is its label: the switch is at the trailing end.
        let knob = toggle.coordinate(withNormalizedOffset: CGVector(dx: 0.9, dy: 0.5))
        knob.tap()
        XCTAssertEqual(toggle.value as? String, "0")
        knob.tap()
        XCTAssertTrue(wait(timeout: 10) { (toggle.value as? String) == "1" }, "It did not turn on.")
        XCTAssertTrue(any(app, "appLockDelay").waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["appLockUnlock"].exists, "Turning it on must not lock the screen.")
        capture("app-lock-settings")
    }
}
