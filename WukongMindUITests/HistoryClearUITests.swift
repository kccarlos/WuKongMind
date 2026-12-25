import XCTest

/// Clear in History inside the assistant panel (design-history-page.md sections 6 and 7): the menu counts, the
/// system alert asks first and Cancel closes it. What each range deletes, and that nothing goes without a
/// confirmation, are HistoryClearPlanTests.
final class HistoryClearUITests: DCUITestCase {
    private var historyFile: URL!

    override func setUpWithError() throws {
        try super.setUpWithError()
        historyFile = FileManager.default.temporaryDirectory.appendingPathComponent("ui-history-clear-\(UUID().uuidString).sqlite")
        try HistorySeedGenerator.build(at: historyFile, seed: 7, pages: 120)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: historyFile)
        try super.tearDownWithError()
    }

    /// The number in a menu row's label, `All, 1,284 items`; nil while the row has none yet.
    private func count(of row: XCUIElement) -> Int? {
        let digits = row.label.split(separator: ",", maxSplits: 1).last.map { $0.filter(\.isNumber) }
        return digits.flatMap { Int($0) }
    }

    private func openClearMenu(_ app: XCUIApplication) -> XCUIElement {
        let clear = app.buttons["historyClear"]
        XCTAssertTrue(waitForHittable(clear), "History has no Clear button.")
        clear.tap()
        let all = app.buttons["historyClear-2"]
        XCTAssertTrue(all.waitForExistence(timeout: 10), "The Clear menu did not open.")
        XCTAssertTrue(wait(timeout: 10) { self.count(of: all) != nil }, "The menu never showed the count for All (\(all.label)).")
        return all
    }

    /// History inside the AI panel (the drawer on iPhone, the split panel on iPad) has no navigation bar.
    func testClearInThePanelsHistoryAsksWithTheCount() throws {
        try requireSharedFileSystem()
        // On a page, not Home: only there does the assistant show History.
        let app = launch(["-dc-sample", "-dc-drawer-first-run", "-wk.historyRetentionDays", "0", "-dc-history-file", historyFile.path],
                         orientation: isPhone ? .portrait : .landscapeLeft)
        showAssistant(in: app)
        let more = app.buttons["assistantMoreMenu"].firstMatch
        XCTAssertTrue(waitOrDump(more, timeout: 10, in: app), "No assistant menu.")
        more.tap()
        app.buttons.matching(NSPredicate(format: "identifier == 'openHistoryMenu' OR label == 'History'")).firstMatch.tap()
        XCTAssertTrue(app.buttons["backToTopic"].waitForExistence(timeout: 10), "History did not open in the panel.")

        let all = openClearMenu(app)
        let total = try XCTUnwrap(count(of: all))
        XCTAssertGreaterThanOrEqual(total, 120, "All counts the seeded page visits.")
        all.tap()
        let alert = app.alerts.firstMatch
        XCTAssertTrue(alert.waitForExistence(timeout: 10), "All did not ask first.")
        XCTAssertTrue(alert.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "\(total.formatted()) items")).firstMatch.exists
                      || alert.label.contains(total.formatted()), "The alert does not repeat the count \(total) (\(alert.label)).")
        alert.buttons["Cancel"].tap()
        XCTAssertTrue(waitForGone(alert, timeout: 5))
        XCTAssertEqual(count(of: openClearMenu(app)), total, "Cancel changed what All would delete.")
    }
}
