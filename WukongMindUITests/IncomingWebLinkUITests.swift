import XCTest

/// With http and https declared, the system can hand the app a plain web
/// link. `-dc-incoming-link` delivers it on a cold launch the way
/// `onOpenURL` does (a UI test cannot make the app the default browser).
final class IncomingWebLinkUITests: DCUITestCase {
    /// A fresh install: the link arrives under the walkthrough, and its last
    /// step opens that page instead of the suggested site.
    func testHttpsLinkSurvivesTheFirstRunWalkthrough() throws {
        try requireNetwork()
        let page = "https://\(Self.forumHost)/top"
        let app = launch(["-dc-reset", "-dc-no-provider", "-dc-incoming-link", page])

        let agree = app.switches["termsAgree"].firstMatch
        XCTAssertTrue(waitForHittable(agree))
        agree.tap()
        app.buttons["termsContinue"].tap()
        XCTAssertTrue(any(app, "onboarding").waitForExistence(timeout: 20), "The walkthrough did not appear.")
        let later = app.buttons["onboardingSkipStep"]
        XCTAssertTrue(waitForHittable(later))
        later.tap()
        let open = app.buttons["onboardingOpen"]
        XCTAssertTrue(waitForHittable(open))
        open.tap()

        XCTAssertTrue(waitForGone(any(app, "onboarding"), timeout: 10))
        XCTAssertTrue(
            waitOrDump(address(containing: "\(Self.forumHost)/top", in: app), timeout: 30, in: app),
            "The walkthrough replaced the incoming link."
        )
    }

    func testHttpsLinkOpensThatPageOnFirstLaunchPastOnboarding() throws {
        try requireNetwork()
        let page = "https://\(Self.forumHost)/top"
        let app = launch(["-dc-no-provider", "-dc-incoming-link", page])

        XCTAssertTrue(
            waitOrDump(address(containing: "\(Self.forumHost)/top", in: app), timeout: 30, in: app),
            "The incoming https link did not open."
        )
        XCTAssertFalse(any(app, "home").exists)
        XCTAssertFalse(app.otherElements["onboarding"].exists)
        // A plain link only opens the page: no Assistant, no provider prompt.
        RunLoop.current.run(until: Date().addingTimeInterval(3))
        XCTAssertFalse(app.navigationBars["Connect an AI provider"].exists)
        if usesDrawerLayout(app) {
            XCTAssertFalse(drawerState(in: app).exists, "An incoming link must not open the AI drawer.")
        }
    }
}
