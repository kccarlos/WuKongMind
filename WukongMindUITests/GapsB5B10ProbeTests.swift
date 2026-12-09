import XCTest

/// Probes for docs/wukongmind/gaps-b5-b10.md: tries Downloads, Bookmarks, Reopen closed tabs,
/// Request desktop site / text size, and Print / PDF the way a person would (menu, long-press,
/// share sheet) and records what is on screen. The assertions state today's gaps; when a
/// feature lands, its assertion fails and the doc row is due an update.
final class GapsB5B10ProbeTests: DCUITestCase {
    private let wanted = ["download", "bookmark", "favorite", "favourite", "reading list", "reopen", "recently closed",
                          "restore", "undo", "desktop", "text size", "zoom", "font", "print", "pdf", "files"]

    /// Every button, cell and text on screen, so the evidence names what a person could tap.
    private func visibleLabels(_ app: XCUIApplication) -> [String] {
        var seen = Set<String>()
        var out: [String] = []
        for query in [app.buttons, app.cells, app.staticTexts, app.menuItems] {
            for element in query.allElementsBoundByIndex where element.exists {
                let label = element.label
                if !label.isEmpty, seen.insert(label).inserted { out.append(label) }
            }
        }
        return out
    }

    private func record(_ name: String, _ app: XCUIApplication) -> [String] {
        let labels = visibleLabels(app)
        let hits = labels.filter { label in wanted.contains { label.lowercased().contains($0) } }
        let text = "PROBE \(name)\nlabels: \(labels)\nmatches for \(wanted): \(hits)"
        attachText(text, named: name)
        print("GAP-PROBE \(text)")
        capture(name)
        return hits
    }

    private func openMenu(_ app: XCUIApplication) {
        openForumMenu(in: app)
        XCTAssertTrue(app.buttons["Settings"].waitForExistence(timeout: 10), "The page menu did not open.")
    }

    // B5: a link to a file the page cannot show.
    func testB5DownloadLinkDoesNothingAndNothingListsDownloads() throws {
        let server = FixtureSpaForumServer()
        try server.start()
        defer { server.stop() }
        let app = launch(["-dc-seed-forums", "-dc-no-forum-icons", "-dc-open", "\(server.baseURL)/gaps"])
        let link = app.webViews.links["Download the zip"].firstMatch
        XCTAssertTrue(link.waitForExistence(timeout: 20), "The fixture page did not load.")
        link.tap()
        sleep(4)
        XCTAssertGreaterThan(server.requestCount(forPath: "/file.zip"), 0, "The tap did not reach the server.")
        let hits = record("B5-after-tapping-a-zip-link", app)
        XCTAssertTrue(hits.filter { $0 != "Download the zip" }.isEmpty, "A download UI appeared: \(hits)")
        XCTAssertTrue(app.webViews.links["Download the zip"].exists, "The page should be unchanged (the response is cancelled).")
        openMenu(app)
        XCTAssertTrue(record("B5-page-menu", app).filter { $0 != "Download the zip" }.isEmpty, "The page menu already has an entry matching the probe words.")
    }

    // B7: page menu, share sheet and Home tile long-press.
    func testB7NoBookmarksInMenuShareSheetOrHome() throws {
        let server = FixtureSpaForumServer()
        try server.start()
        defer { server.stop() }
        let app = launch(["-dc-seed-forums", "-dc-no-forum-icons", "-dc-open", server.plainURL])
        openMenu(app)
        XCTAssertTrue(record("B7-page-menu", app).isEmpty)
        app.buttons["forumMenuShare"].tap()
        sleep(3)
        _ = record("B7-B10-share-sheet", app)
        app.swipeUp()
        sleep(1)
        _ = record("B7-B10-share-sheet-scrolled", app)
        app.terminate()

        let home = launch(["-dc-seed-forums", "-dc-no-forum-icons", "-dc-forums-home"])
        XCTAssertTrue(any(home, "home").waitForExistence(timeout: 20), "Home did not appear.")
        let tile = home.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH 'siteTile-'")).firstMatch
        XCTAssertTrue(tile.waitForExistence(timeout: 10), "Home has no site tile.")
        tile.press(forDuration: 1.2)
        sleep(1)
        let hits = record("B7-home-tile-long-press", home)
        XCTAssertTrue(hits.isEmpty, "Home tile menu has an entry matching the probe words: \(hits)")
    }

    // B8: close a tab, let the toast go, look for a way back.
    func testB8ClosedTabCanOnlyBeUndoneForFiveSeconds() throws {
        let server = FixtureSpaForumServer()
        try server.start()
        defer { server.stop() }
        let app = launch(["-dc-seed-forums", "-dc-no-forum-icons", "-dc-open", server.plainURL])
        let tabs = app.buttons["browserTabsButton"].firstMatch
        XCTAssertTrue(waitForBarItem(tabs, timeout: 20))
        pressBarItem(tabs, duration: 1.0)
        let close = app.buttons["Close This Tab"]
        XCTAssertTrue(close.waitForExistence(timeout: 5), "The tabs long-press menu did not open.")
        _ = record("B8-tabs-long-press-menu", app)
        close.tap()
        let undo = app.buttons["tabClosedUndoButton"].firstMatch
        XCTAssertTrue(undo.waitForExistence(timeout: 5), "No Undo toast after closing.")
        _ = record("B8-undo-toast-visible", app)
        XCTAssertTrue(waitForGone(undo, timeout: 12), "The Undo toast never went away.")
        pressBarItem(tabs, duration: 1.0)
        XCTAssertTrue(app.buttons["New Tab"].waitForExistence(timeout: 5))
        XCTAssertTrue(record("B8-tabs-long-press-menu-after-toast", app).isEmpty, "A reopen entry exists.")
        app.buttons["New Tab"].tap()
        tapBarItem(tabs)
        sleep(2)
        XCTAssertTrue(record("B8-tab-overview-after-toast", app).isEmpty, "The overview has a reopen entry.")
    }

    // B9 and B10: page menu, site menu and Settings.
    func testB9B10NoDesktopSiteTextSizeOrPrintInMenusOrSettings() throws {
        let server = FixtureSpaForumServer()
        try server.start()
        defer { server.stop() }
        let app = launch(["-dc-seed-forums", "-dc-no-forum-icons", "-dc-open", server.plainURL])
        openMenu(app)
        XCTAssertTrue(record("B9-B10-page-menu", app).isEmpty)
        let site = app.buttons["127.0.0.1"].firstMatch
        XCTAssertTrue(site.waitForExistence(timeout: 5), "The site row is missing.")
        site.tap()
        sleep(1)
        XCTAssertTrue(record("B9-site-submenu", app).isEmpty)
        app.terminate()

        let settings = launch(["-dc-seed-forums", "-dc-no-forum-icons", "-dc-open", server.plainURL])
        openMenu(settings)
        settings.buttons["Settings"].tap()
        sleep(2)
        let hits = record("B9-B10-settings-root", settings)
        XCTAssertTrue(hits.filter { !$0.lowercased().contains("website data") }.isEmpty, "Settings has an entry matching the probe words: \(hits)")
    }
}
