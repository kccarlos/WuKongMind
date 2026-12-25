import XCTest

/// The site submenu's Text Size and Request Desktop Site rows on a real page (design-desktop-site-text-size.md §3).
/// Which user agent and zoom each navigation gets is unit tested (SiteViewWiringTests).
final class SiteViewMenuUITests: DCUITestCase {
    private var isPad: Bool { UIDevice.current.userInterfaceIdiom == .pad }
    private var requestTitle: String { isPad ? "Request Mobile Site" : "Request Desktop Site" }

    private func openSiteMenu(in app: XCUIApplication, host: String = "127.0.0.1") {
        if host == "127.0.0.1" { _ = width(in: app) } // the page is loaded: its host is known
        openForumMenu(in: app)
        let site = app.buttons[host].firstMatch
        XCTAssertTrue(waitOrDump(site, timeout: 10, in: app), "No site row in the page menu.")
        site.tap()
    }

    /// A menu row by identifier, else by its label (menu rows may not carry identifiers).
    private func row(_ identifier: String, _ label: String, in app: XCUIApplication) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "identifier == %@ OR label BEGINSWITH %@", identifier, label)).firstMatch
    }

    private func width(in app: XCUIApplication) -> Int? {
        let label = app.webViews.firstMatch.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'width='")).firstMatch
        return label.waitForExistence(timeout: 30) ? Int(label.label.dropFirst("width=".count)) : nil
    }

    func testTheMenusTextSizeAndDesktopSiteChangeTheOpenPage() throws {
        let server = FixtureWordPressServer()
        try server.start()
        defer { server.stop() }
        let page = server.baseURL + "/zoom"
        let app = launch(["-dc-site-view", page, "0", "100", "-dc-open", page])
        let before = try XCTUnwrap(width(in: app), "The page reported no width.")
        let loads = { server.requests.filter { $0.path == "/zoom" }.count }
        let loaded = loads()

        // Text Size applies to the open page at once, with no reload.
        openSiteMenu(in: app)
        let size = row("menuTextSize", "Text Size", in: app)
        XCTAssertTrue(waitOrDump(size, timeout: 10, in: app), "No Text Size row.")
        size.tap()
        let preset = app.buttons["150%"].firstMatch
        XCTAssertTrue(waitOrDump(preset, timeout: 10, in: app), "No 150% preset.")
        preset.tap()
        XCTAssertTrue(wait(timeout: 30) { self.width(in: app).map { abs(Double($0) - Double(before) / 1.5) <= 4 } ?? false },
                      "150% did not change the page's width (was \(before)).")
        XCTAssertEqual(loads(), loaded, "Choosing a size reloaded the page.")

        // The toggle reloads and asks for the other layout.
        openSiteMenu(in: app)
        let request = row("menuToggleDesktopSite", requestTitle, in: app)
        XCTAssertTrue(waitOrDump(request, timeout: 10, in: app), "No \(requestTitle) row.")
        request.tap()
        XCTAssertTrue(wait(timeout: 30) { loads() > loaded }, "The toggle did not reload the page.")
        let agent = server.requests.last { $0.path == "/zoom" }?.headers["user-agent"] ?? ""
        XCTAssertEqual(agent.contains("Macintosh"), !isPad, "The reload kept its layout: \(agent)")
    }
}
