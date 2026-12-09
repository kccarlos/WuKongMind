import XCTest

/// iPhone 13 smoke of Find on Page, the page share sheet and an incoming https link, each in light and dark
/// (screenshots are attached to the result). Run with `scripts/device-check.sh`; the DEBUG
/// `-AppleInterfaceStyle` argument sets the scheme.
final class PhysicalDeviceFindShareLinkTests: DCUITestCase {
    private let schemes = ["light", "dark"]

    func testFindOnPageShowsMatches() throws {
        let server = FixtureSpaForumServer()
        try server.start()
        defer { server.stop() }
        for scheme in schemes {
            let app = launch(["-dc-seed-forums", "-dc-no-forum-icons", "-dc-open", server.plainURL, "-AppleInterfaceStyle", scheme])
            openForumMenu(in: app)
            let find = app.buttons["forumMenuFind"]
            XCTAssertTrue(waitOrDump(find, timeout: 15, in: app), "The menu has no Find on Page row (\(scheme)).")
            capture("find-1-menu-\(scheme)")
            find.tap()
            let field = app.searchFields.firstMatch
            XCTAssertTrue(waitOrDump(field, timeout: 10, in: app), "The system find bar did not open (\(scheme)).")
            field.typeText("Just")
            let found = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "1 of 1")).firstMatch
            XCTAssertTrue(waitOrDump(found, timeout: 10, in: app), "The find bar did not report the match (\(scheme)).")
            capture("find-2-matches-\(scheme)")
            app.terminate()
        }
    }

    func testShareSheetShowsPageTitleAndURL() throws {
        let server = FixtureSpaForumServer()
        try server.start()
        defer { server.stop() }
        for scheme in schemes {
            let app = launch(["-dc-seed-forums", "-dc-no-forum-icons", "-dc-open", server.plainURL, "-AppleInterfaceStyle", scheme])
            openForumMenu(in: app)
            let share = app.buttons["forumMenuShare"]
            XCTAssertTrue(waitOrDump(share, timeout: 15, in: app), "The menu has no Share row (\(scheme)).")
            share.tap()
            // The system link header: the page title over the address (it shows the host of the shared URL).
            let title = any(app, "LP.CaptionBar.TopCaption")
            XCTAssertTrue(waitOrDump(title, timeout: 15, in: app), "The share sheet does not show the page title (\(scheme)).")
            XCTAssertEqual(title.label, "Plain page", "The share sheet shows the wrong page title (\(scheme)).")
            let url = any(app, "LP.CaptionBar.BottomCaption")
            XCTAssertTrue(waitOrDump(url, timeout: 10, in: app), "The share sheet does not show the page address (\(scheme)).")
            XCTAssertTrue(url.label.contains("127.0.0.1"), "The share sheet shows the wrong address (\(scheme)): \(url.label)")
            XCTAssertFalse(app.descendants(matching: .any)["Add to Home Screen"].exists, "Add to Home Screen needs the default-browser entitlement.")
            capture("share-\(scheme)")
            app.terminate()
        }
    }

    func testIncomingHttpsLinkOpensInATab() throws {
        try requireNetwork()
        let page = "https://\(Self.forumHost)/top"
        for scheme in schemes {
            let app = launch(["-dc-no-provider", "-dc-incoming-link", page, "-AppleInterfaceStyle", scheme])
            XCTAssertTrue(
                waitOrDump(address(containing: "\(Self.forumHost)/top", in: app), timeout: 45, in: app),
                "The incoming https link did not open (\(scheme))."
            )
            XCTAssertFalse(any(app, "home").exists)
            capture("link-\(scheme)")
            app.terminate()
        }
    }
}
