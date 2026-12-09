import XCTest

/// A site's desktop setting reaches the very first request (design-desktop-site-text-size.md §5):
/// the User-Agent the loopback server sees, with and without the setting.
final class SiteViewNavigationUITests: DCUITestCase {
    func testFirstRequestCarriesTheDesktopUserAgentForASiteWithTheSetting() throws {
        let server = FixtureWordPressServer()
        try server.start()
        defer { server.stop() }
        launch(["-dc-desktop-site", server.postURL, "-dc-open", server.postURL])

        let agent = try XCTUnwrap(firstUserAgent(of: server), "The server saw no page request.")
        XCTAssertTrue(agent.contains("Macintosh"), "Not the desktop user agent: \(agent)")
    }

    func testFirstRequestCarriesTheDefaultUserAgentWithoutTheSetting() throws {
        let server = FixtureWordPressServer()
        try server.start()
        defer { server.stop() }
        launch(["-dc-open", server.postURL])

        let agent = try XCTUnwrap(firstUserAgent(of: server), "The server saw no page request.")
        XCTAssertEqual(agent.contains("Macintosh"), UIDevice.current.userInterfaceIdiom == .pad, "Not the device default: \(agent)")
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
