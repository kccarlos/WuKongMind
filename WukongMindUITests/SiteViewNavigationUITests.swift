import XCTest

/// A site's desktop setting reaches the very first request (design-desktop-site-text-size.md §5):
/// the User-Agent the loopback server sees, with and without the setting.
final class SiteViewNavigationUITests: DCUITestCase {
    func testFirstRequestCarriesTheDesktopUserAgentForASiteWithTheSetting() throws {
        let server = FixtureWordPressServer()
        try server.start()
        defer { server.stop() }
        launch(["-dc-site-view", server.postURL, "1", "100", "-dc-open", server.postURL])

        let agent = try XCTUnwrap(firstUserAgent(of: server), "The server saw no page request.")
        XCTAssertTrue(agent.contains("Macintosh"), "Not the desktop user agent: \(agent)")
    }

    func testFirstRequestCarriesTheDefaultUserAgentWithoutTheSetting() throws {
        let server = FixtureWordPressServer()
        try server.start()
        defer { server.stop() }
        launch(["-dc-site-view", server.postURL, "0", "100", "-dc-open", server.postURL])

        let agent = try XCTUnwrap(firstUserAgent(of: server), "The server saw no page request.")
        XCTAssertEqual(agent.contains("Macintosh"), UIDevice.current.userInterfaceIdiom == .pad, "Not the device default: \(agent)")
    }

    func testTextSizeAppliesAtCommitAndResetsOnASiteWithoutOne() throws {
        let server = FixtureWordPressServer()
        try server.start()
        defer { server.stop() }
        let app = launch(["-dc-site-view", server.baseURL + "/zoom", "0", "150", "-dc-open", server.baseURL + "/zoom"])
        let zoomed = try XCTUnwrap(pageWidth(in: app), "The page reported no width.")
        app.webViews.firstMatch.links["otherSite"].tap()
        // localhost has no setting: back to the default, 1.5 times as wide.
        XCTAssertTrue(wait(timeout: 30) { self.pageWidth(in: app).map { abs(Double($0) - Double(zoomed) * 1.5) <= 4 } ?? false },
                      "The next site kept the 150% layout (was \(zoomed)).")
    }

    func testACancelledNavigationKeepsTheCurrentPagesZoom() throws {
        let server = FixtureWordPressServer()
        try server.start()
        defer { server.stop() }
        let app = launch(["-dc-site-view", server.baseURL + "/zoom", "0", "150", "-dc-open", server.baseURL + "/zoom"])
        let zoomed = try XCTUnwrap(pageWidth(in: app), "The page reported no width.")
        app.webViews.firstMatch.links["downloadFile"].tap()
        XCTAssertTrue(wait(timeout: 30) { server.requests.contains { $0.path == "/file" } }, "The file was never requested.")
        Thread.sleep(forTimeInterval: 1)
        XCTAssertEqual(pageWidth(in: app), zoomed, "A cancelled navigation changed the page's zoom.")
    }

    func testARedirectToASiteWithTheSettingCarriesItsUserAgent() throws {
        let server = FixtureWordPressServer()
        try server.start()
        defer { server.stop() }
        // localhost has no setting and redirects to 127.0.0.1, which has the desktop one.
        launch(["-dc-site-view", server.baseURL + "/zoom", "1", "100", "-dc-open", "http://localhost:\(server.port)/redirect"])
        XCTAssertTrue(wait(timeout: 30) { server.requests.contains { $0.path == "/zoom" } }, "The redirect target was never requested.")
        let first = server.requests.first { $0.path == "/redirect" }?.headers["user-agent"] ?? ""
        let target = server.requests.first { $0.path == "/zoom" }?.headers["user-agent"] ?? ""
        XCTAssertFalse(first.contains("Macintosh"), "The site without a setting got the desktop agent: \(first)")
        XCTAssertTrue(target.contains("Macintosh"), "The redirect target lost its setting: \(target)")
    }

    func testBackAppliesEachSitesZoom() throws {
        let server = FixtureWordPressServer()
        try server.start()
        defer { server.stop() }
        let app = launch(["-dc-site-view", server.baseURL + "/zoom", "0", "150", "-dc-open", server.baseURL + "/zoom"])
        let zoomed = try XCTUnwrap(pageWidth(in: app), "The page reported no width.")
        app.webViews.firstMatch.links["otherSite"].tap()
        XCTAssertTrue(wait(timeout: 30) { self.pageWidth(in: app).map { $0 > zoomed } ?? false }, "The next site kept the 150% layout.")
        let back = app.buttons["browserBack"]
        XCTAssertTrue(back.waitForExistence(timeout: 10), "No Back button.")
        back.tap()
        XCTAssertTrue(wait(timeout: 30) { self.pageWidth(in: app) == zoomed }, "Back did not restore the 150% site's zoom (was \(zoomed)).")
    }

    /// The layout width the fixture `/zoom` page reports about itself.
    private func pageWidth(in app: XCUIApplication) -> Int? {
        var width: Int?
        _ = wait(timeout: 30) {
            let label = app.webViews.firstMatch.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'width='")).firstMatch.label
            width = Int(label.dropFirst("width=".count))
            return width != nil
        }
        return width
    }

    private func firstUserAgent(of server: FixtureWordPressServer) -> String? {
        var agent: String?
        _ = wait(timeout: 30) {
            agent = server.requests.first { $0.path == "/hello-world/" }?.headers["user-agent"]
            return agent != nil
        }
        return agent
    }
}
