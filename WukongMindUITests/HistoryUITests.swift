import UIKit
import XCTest

/// History: one paged timeline of pages and AI items (design-history-page.md). Reachable from Home and from the
/// drawer's menu; the list pages 50 at a time; search, the All / Pages / AI control and the site filter narrow it.
/// The sample's Whole forum runs are the AI items; a seeded history file gives the 120 page rows.
final class HistoryUITests: DCUITestCase {
    private var historyFile: URL!

    override func setUpWithError() throws {
        try super.setUpWithError()
        historyFile = FileManager.default.temporaryDirectory.appendingPathComponent("ui-history-\(UUID().uuidString).sqlite")
        try HistorySeedGenerator.build(at: historyFile, seed: 7, pages: 120)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: historyFile)
        try super.tearDownWithError()
    }

    private func openHistoryFromHome(_ app: XCUIApplication) {
        openHome(in: app)
        let history = app.buttons["homeHistory"]
        XCTAssertTrue(waitForHittable(history), "Home has no History button.")
        history.tap()
        XCTAssertTrue(any(app, "historyView").waitForExistence(timeout: 10), "History did not open.")
    }

    private func loadedRows(_ app: XCUIApplication) -> Int {
        Int(any(app, "historyLoadedRows").label) ?? -1
    }

    private func pageRows(_ app: XCUIApplication) -> XCUIElementQuery {
        app.descendants(matching: .any).matching(identifier: "historyPageRow")
    }

    private func chooseType(_ type: String, in app: XCUIApplication) {
        let picker = app.segmentedControls["historyTypePicker"]
        XCTAssertTrue(picker.waitForExistence(timeout: 5), "History has no All / Pages / AI control.")
        picker.buttons[type].tap()
    }

    func testTheListPagesFiftyAtATimeAndTheTypeControlFilters() throws {
        try requireSharedFileSystem()
        let app = launch(["-dc-sample", "-dc-forums-home", "-dc-history-file", historyFile.path], orientation: isPhone ? .portrait : .landscapeLeft)
        openHistoryFromHome(app)
        XCTAssertTrue(wait(timeout: 10) { self.loadedRows(app) == 50 }, "The first page is not 50 rows (\(loadedRows(app))).")
        XCTAssertTrue(app.staticTexts["Today"].exists, "The newest rows are not under a Today header.")
        capture("base_phone_history")

        let list = any(app, "historyView")
        for _ in 0..<20 where loadedRows(app) == 50 { list.swipeUp() }
        XCTAssertTrue(wait(timeout: 10) { self.loadedRows(app) == 100 }, "Scrolling near the end did not load the next 50 (\(loadedRows(app))).")

        chooseType("AI", in: app)
        XCTAssertTrue(reveal(any(app, "agentRunRow"), in: app), "A Whole forum run is not listed under AI.")
        XCTAssertEqual(pageRows(app).count, 0)

        chooseType("Pages", in: app)
        XCTAssertTrue(wait(timeout: 10) { self.pageRows(app).count > 0 }, "No page rows under Pages.")
        XCTAssertFalse(any(app, "agentRunRow").exists)
        XCTAssertFalse(any(app, "historyFollowing").exists, "Following belongs to the unfiltered list.")
    }

    func testSearchAndTheSiteFilterNarrowTheList() throws {
        try requireSharedFileSystem()
        let app = launch(["-dc-sample", "-dc-forums-home", "-dc-history-file", historyFile.path], orientation: isPhone ? .portrait : .landscapeLeft)
        openHistoryFromHome(app)
        XCTAssertTrue(wait(timeout: 10) { self.loadedRows(app) == 50 })

        let search = app.textFields["historySearch"]
        XCTAssertTrue(search.waitForExistence(timeout: 5))
        search.tap()
        search.typeText("Page 77")
        let match = pageRows(app).matching(NSPredicate(format: "label BEGINSWITH 'Page 77 '")).firstMatch
        XCTAssertTrue(match.waitForExistence(timeout: 10), "Search did not find Page 77.")
        XCTAssertTrue(wait(timeout: 10) { self.loadedRows(app) < 50 }, "Search did not narrow the list.")
        app.buttons["Clear search"].tap()
        XCTAssertTrue(wait(timeout: 10) { self.loadedRows(app) == 50 }, "Clearing the search did not bring the list back.")

        app.buttons["historySiteFilter"].tap()
        let sheet = any(app, "historySiteSheet")
        XCTAssertTrue(sheet.waitForExistence(timeout: 5), "The site sheet did not open.")
        let site = app.descendants(matching: .any)
            .matching(NSPredicate(format: "identifier BEGINSWITH 'historySite-' AND identifier != 'historySite-all'")).firstMatch
        XCTAssertTrue(waitForHittable(site, timeout: 5), "The site sheet lists no sites.")
        site.tap()
        let chip = any(app, "historySiteChip")
        XCTAssertTrue(chip.waitForExistence(timeout: 5), "A chosen site shows no chip.\n\(app.debugDescription.split(separator: "\n").filter { $0.localizedCaseInsensitiveContains("history") }.joined(separator: "\n"))")
        XCTAssertFalse(any(app, "historyFollowing").exists, "Following belongs to the unfiltered list.")
        XCTAssertTrue(wait(timeout: 10) { self.loadedRows(app) < 50 }, "The site filter did not narrow the list (\(loadedRows(app)) rows).")
        XCTAssertEqual(pageRows(app).count, 0, "The sample forum's host has no seeded pages.")
        chip.tap()
        XCTAssertTrue(waitForGone(chip, timeout: 5), "The chip did not remove the filter.")
        XCTAssertTrue(wait(timeout: 10) { self.loadedRows(app) == 50 }, "Removing the chip did not bring the list back.")
    }

    func testHistoryOpensFromTheDrawerMenu() throws {
        try skipUnlessPhone("The drawer is an iPhone behavior.")
        let app = launch(["-dc-sample", "-dc-history-file", historyFile.path])
        showAssistant(in: app)
        let more = app.buttons["assistantMoreMenu"]
        XCTAssertTrue(waitForHittable(more, timeout: 20))
        more.tap()
        let history = app.buttons.matching(NSPredicate(format: "label == 'History' AND identifier != 'agentHistoryMenu'")).firstMatch
        XCTAssertTrue(history.waitForExistence(timeout: 10), "The drawer menu has no History.")
        history.tap()
        XCTAssertTrue(any(app, "historyView").waitForExistence(timeout: 10), "History did not open.")
    }

    func testTheTypeControlCollapsesToAMenuAtAccessibilitySize() throws {
        try requireSharedFileSystem()
        let app = launch(
            [
                "-UIPreferredContentSizeCategoryName",
                UIContentSizeCategory.accessibilityExtraExtraExtraLarge.rawValue,
                "-dc-sample", "-dc-forums-home", "-dc-force-width", "375", "-dc-history-file", historyFile.path
            ],
            orientation: .portrait
        )
        XCTAssertTrue(any(app, "home").waitForExistence(timeout: 15))
        let history = app.buttons["homeHistory"]
        XCTAssertTrue(waitForHittable(history, timeout: 10))
        history.tap()

        XCTAssertTrue(any(app, "historyView").waitForExistence(timeout: 10))
        let menu = app.buttons["historyTypeMenu"]
        XCTAssertTrue(menu.waitForExistence(timeout: 5), "At AX5 Dynamic Type, the All / Pages / AI control did not collapse into a menu.")
        XCTAssertFalse(app.segmentedControls["historyTypePicker"].exists, "At AX5 Dynamic Type, History still renders the segmented control.")
        menu.tap()
        let ai = app.buttons["AI"].firstMatch
        XCTAssertTrue(ai.waitForExistence(timeout: 5))
        ai.tap()
        XCTAssertTrue(reveal(any(app, "agentRunRow"), in: app), "Choosing AI from the AX5 menu did not filter to AI items.")
        XCTAssertEqual(pageRows(app).count, 0)
    }
}
