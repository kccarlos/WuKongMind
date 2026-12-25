import UIKit
import XCTest

/// History from Home (design-history-page.md): search with the real keyboard, and the site sheet over History.
/// Paging, filters and grouping are HistoryListModelTests and HistoryDayGroupsTests.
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
}
