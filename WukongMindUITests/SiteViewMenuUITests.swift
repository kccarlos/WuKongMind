import XCTest

/// The site submenu's Request Desktop Site and Text Size rows (design-desktop-site-text-size.md §3, frames 1-7, 9, 11).
final class SiteViewMenuUITests: DCUITestCase {
    private var isPad: Bool { UIDevice.current.userInterfaceIdiom == .pad }
    private var requestTitle: String { isPad ? "Request Mobile Site" : "Request Desktop Site" }

    private func openSiteMenu(in app: XCUIApplication) {
        _ = width(in: app) // the page is loaded: its host is known
        openForumMenu(in: app)
        let site = app.buttons["127.0.0.1"].firstMatch
        XCTAssertTrue(waitOrDump(site, timeout: 10, in: app), "No site row in the page menu.")
        site.tap()
    }

    /// Opens the forum's own menu (the account row), which holds the same rows.
    private func openForumAccountMenu(in app: XCUIApplication) {
        openForumMenu(in: app)
        let account = app.descendants(matching: .any).matching(NSPredicate(format: "identifier == 'forumMenuAccount' OR label CONTAINS[c] 'sign'")).firstMatch
        XCTAssertTrue(waitOrDump(account, timeout: 10, in: app), "No forum account row in the page menu.")
        account.tap()
    }

    /// A menu row by identifier, else by its label (menu rows may not carry identifiers).
    private func row(_ identifier: String, _ label: String, in app: XCUIApplication) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "identifier == %@ OR label BEGINSWITH %@", identifier, label)).firstMatch
    }

    private func width(in app: XCUIApplication) -> Int? {
        let label = app.webViews.firstMatch.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'width='")).firstMatch
        return label.waitForExistence(timeout: 30) ? Int(label.label.dropFirst("width=".count)) : nil
    }

    private func chooseTextSize(_ percent: String, in app: XCUIApplication) {
        let row = row("menuTextSize", "Text Size", in: app)
        XCTAssertTrue(waitOrDump(row, timeout: 10, in: app), "No Text Size row.")
        row.tap()
        let preset = app.buttons[percent].firstMatch
        XCTAssertTrue(waitOrDump(preset, timeout: 10, in: app), "No \(percent) preset.")
        preset.tap()
    }

    func testBothRowsOnAnOrdinaryPage() throws {
        let server = FixtureWordPressServer()
        try server.start()
        defer { server.stop() }
        let app = launch(["-dc-site-view", server.baseURL + "/zoom", "0", "100", "-dc-open", server.baseURL + "/zoom"])
        openSiteMenu(in: app)
        let request = row("menuToggleDesktopSite", requestTitle, in: app)
        XCTAssertTrue(waitOrDump(request, timeout: 10, in: app), "No \(requestTitle) row.")
        capture("ds3-frame1-site-submenu")
        XCTAssertTrue(request.label.contains(requestTitle), "Label: \(request.label)")
        XCTAssertFalse(request.isSelected, "Off by default.")
        let size = row("menuTextSize", "Text Size", in: app)
        XCTAssertTrue(size.exists, "No Text Size row.")
        XCTAssertTrue(size.label.hasPrefix("Text Size") && size.label.contains("100%"), "Label: \(size.label)")
    }

    func testNoRowsOnHome() throws {
        let app = launch(["-dc-sample", "-dc-forums-home"])
        openForumMenu(in: app)
        XCTAssertFalse(app.buttons["127.0.0.1"].exists, "A host row on Home.")
        XCTAssertFalse(row("menuToggleDesktopSite", requestTitle, in: app).exists, "The desktop row on Home.")
        XCTAssertFalse(row("menuTextSize", "Text Size", in: app).exists, "The text size row on Home.")
        capture("ds3-frame7-no-host")
    }

    func testRowsOnAForumPage() throws {
        let app = try launchOnForum()
        openForumAccountMenu(in: app)
        XCTAssertTrue(waitOrDump(row("menuToggleDesktopSite", requestTitle, in: app), timeout: 10, in: app), "No \(requestTitle) row in the forum menu.")
        XCTAssertTrue(row("menuTextSize", "Text Size", in: app).exists, "No Text Size row in the forum menu.")
        capture("ds3-frame6-forum-menu")
    }

    func testTheToggleReloadsAndThePageReportsTheOtherLayout() throws {
        let server = FixtureWordPressServer()
        try server.start()
        defer { server.stop() }
        let page = server.baseURL + "/desk"
        let app = launch(["-dc-site-view", page, "0", "100", "-dc-open", page])
        _ = try XCTUnwrap(width(in: app), "The page reported no width.")
        let platform = { app.webViews.firstMatch.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'platform='")).firstMatch.label }
        let platformBefore = platform()
        let loads = server.requests.filter { $0.path == "/desk" }.count
        openSiteMenu(in: app)
        let request = row("menuToggleDesktopSite", requestTitle, in: app)
        XCTAssertTrue(waitOrDump(request, timeout: 10, in: app))
        request.tap()
        XCTAssertTrue(wait(timeout: 30) { server.requests.filter { $0.path == "/desk" }.count > loads }, "The toggle did not reload the page.")
        // The reload asks for the other layout: the desktop user agent on iPhone, the phone one on iPad.
        let agent = server.requests.last { $0.path == "/desk" }?.headers["user-agent"] ?? ""
        XCTAssertEqual(agent.contains("Macintosh"), !isPad, "The reload kept its layout: \(agent)")
        // And the page reports it: the platform it sees follows the content mode (its layout width does not: 980 in both on iPhone).
        XCTAssertTrue(wait(timeout: 30) { platform() != platformBefore }, "The page kept its platform (\(platformBefore)).")
        capture("ds3-frame2-switch-on")
        openSiteMenu(in: app)
        XCTAssertTrue(row("menuToggleDesktopSite", requestTitle, in: app).isSelected, "The checkmark is off after turning it on.")
    }

    func testASiteWithASettingShowsItInTheMenu() throws {
        let server = FixtureWordPressServer()
        try server.start()
        defer { server.stop() }
        let page = server.baseURL + "/zoom"
        let app = launch(["-dc-site-view", page, "1", "125", "-dc-open", page])
        openSiteMenu(in: app)
        XCTAssertTrue(row("menuToggleDesktopSite", requestTitle, in: app).waitForExistence(timeout: 10))
        XCTAssertTrue(row("menuToggleDesktopSite", requestTitle, in: app).isSelected, "The checkmark is off for a site with the setting.")
        XCTAssertTrue(row("menuTextSize", "Text Size", in: app).label.contains("125%"), "Label: \(row("menuTextSize", "Text Size", in: app).label)")
        capture("ds3-frame4-125-applied")
    }

    func testTextSizeChangesZoomWithoutAReloadAndHundredRemovesIt() throws {
        let server = FixtureWordPressServer()
        try server.start()
        defer { server.stop() }
        let app = launch(["-dc-site-view", server.baseURL + "/zoom", "0", "100", "-dc-open", server.baseURL + "/zoom"])
        let before = try XCTUnwrap(width(in: app), "The page reported no width.")
        let loads = server.requests.filter { $0.path == "/zoom" }.count
        openSiteMenu(in: app)
        let size = row("menuTextSize", "Text Size", in: app)
        XCTAssertTrue(waitOrDump(size, timeout: 10, in: app))
        size.tap()
        capture("ds3-frame3-text-size-presets")
        app.buttons["150%"].firstMatch.tap()
        XCTAssertTrue(wait(timeout: 30) { self.width(in: app).map { abs(Double($0) - Double(before) / 1.5) <= 4 } ?? false },
                      "150% did not change the page's width (was \(before)).")
        XCTAssertEqual(server.requests.filter { $0.path == "/zoom" }.count, loads, "Choosing a size reloaded the page.")
        openSiteMenu(in: app)
        XCTAssertTrue(row("menuTextSize", "Text Size", in: app).label.contains("150%"), "Label: \(row("menuTextSize", "Text Size", in: app).label)")
        chooseTextSize("100%", in: app)
        XCTAssertTrue(wait(timeout: 30) { self.width(in: app) == before }, "100% did not restore the width.")
    }

    func testASecondTabOnTheSameHostKeepsItsLayoutUntilItReloads() throws {
        let server = FixtureWordPressServer()
        try server.start()
        defer { server.stop() }
        let app = launch(["-dc-site-view", server.baseURL + "/zoom", "0", "100", "-dc-open", server.baseURL + "/zoom"])
        let before = try XCTUnwrap(width(in: app), "The page reported no width.")
        app.webViews.firstMatch.links["sameSiteTab"].tap()
        XCTAssertTrue(wait(timeout: 30) { server.requests.filter { $0.path == "/zoom" }.count >= 2 }, "The second tab never loaded.")
        XCTAssertEqual(try XCTUnwrap(width(in: app)), before)
        openSiteMenu(in: app)
        chooseTextSize("150%", in: app)
        XCTAssertTrue(wait(timeout: 30) { self.width(in: app).map { $0 < before } ?? false }, "The second tab did not zoom.")
        // Back to the first tab.
        app.buttons["browserTabsButton"].firstMatch.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
        // Tabs from earlier launches may be listed: the first tab of this launch is the one opened just before the current one.
        let cards = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'tabOverviewCard-'"))
        XCTAssertTrue(cards.firstMatch.waitForExistence(timeout: 10), "No tab cards.")
        capture("ds3-frame5-tab-overview")
        func number(_ card: XCUIElement) -> Int { Int(card.identifier.dropFirst("tabOverviewCard-t".count)) ?? 0 }
        let all = cards.allElementsBoundByIndex.sorted { number($0) < number($1) }
        let current = try XCTUnwrap(all.firstIndex { $0.label.contains("current tab") }, "No current tab card.")
        XCTAssertGreaterThan(current, 0, "No tab before the current one.")
        all[current - 1].tap()
        let shown = width(in: app)
        if shown != before { attachTree(app) }
        XCTAssertEqual(shown, before, "The other tab changed its layout at once.")
        app.buttons["browserReload"].tap()
        XCTAssertTrue(wait(timeout: 30) { self.width(in: app).map { $0 < before } ?? false }, "The first tab did not load with the setting after a reload.")
    }

    func testTextSizeRowStaysHittableAtAX5() throws {
        let server = FixtureWordPressServer()
        try server.start()
        defer { server.stop() }
        let app = launch(["-dc-site-view", server.baseURL + "/zoom", "0", "100", "-dc-open", server.baseURL + "/zoom", "-UIPreferredContentSizeCategoryName", UIContentSizeCategory.accessibilityExtraExtraExtraLarge.rawValue])
        openSiteMenu(in: app)
        let request = row("menuToggleDesktopSite", requestTitle, in: app)
        let size = row("menuTextSize", "Text Size", in: app)
        XCTAssertTrue(waitOrDump(size, timeout: 10, in: app), "No Text Size row at AX5.")
        // The menu scrolls at this size: each row can be brought into view and tapped.
        // Swipe on the menu itself (on iPad it is a popover beside the page centre).
        let neighbour = row("menuToggleAppLinksOnSite", "Open links in apps", in: app)
        for _ in 0..<6 where !(request.isHittable && size.isHittable) { neighbour.swipeUp() }
        XCTAssertTrue(request.isHittable, "\(requestTitle) is not hittable at AX5.")
        XCTAssertTrue(size.isHittable, "Text Size is not hittable at AX5.")
        capture("ds3-frame9-ax5")
    }

    func testDarkSubmenuForTheScreenshots() throws {
        let server = FixtureWordPressServer()
        try server.start()
        defer { server.stop() }
        let app = launch(["-dc-site-view", server.baseURL + "/zoom", "0", "100", "-dc-open", server.baseURL + "/zoom", "-AppleInterfaceStyle", "Dark"])
        openSiteMenu(in: app)
        XCTAssertTrue(waitOrDump(row("menuTextSize", "Text Size", in: app), timeout: 10, in: app))
        capture("ds3-dark-site-submenu")
    }
}
