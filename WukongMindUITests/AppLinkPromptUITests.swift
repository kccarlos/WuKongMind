import XCTest

/// A tapped link to another app's scheme asks first, in a banner over the page. What asks, opens or stays in the
/// app is decided in `LinkPolicyTests`.
final class AppLinkPromptUITests: DCUITestCase {
    func testAppSchemeLinkAsksFirst() throws {
        let server = FixtureSpaForumServer()
        try server.start()
        defer { server.stop() }
        let app = launch(["-dc-open", server.plainURL])
        let link = app.webViews.links["Open Twitter app"].firstMatch
        XCTAssertTrue(waitForHittable(link, timeout: Self.webKitLimit), "Fixture app-scheme link did not load.")
        link.tap()
        XCTAssertTrue(waitOrDump(any(app, "appOpenBanner"), timeout: 10, in: app), "App-scheme link did not show the prompt banner.")
        XCTAssertTrue(app.buttons["appOpenBannerOpen"].exists, "Prompt banner has no Open button.")
        XCTAssertEqual(app.state, .runningForeground, "App-scheme link opened externally without asking.")
    }
}
