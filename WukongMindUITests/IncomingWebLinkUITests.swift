import XCTest

/// With http and https declared, the system can hand the app a plain web
/// link. `-dc-incoming-link` delivers it on a cold launch the way
/// `onOpenURL` does (a UI test cannot make the app the default browser).
final class IncomingWebLinkUITests: DCUITestCase {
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
