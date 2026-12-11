import XCTest

/// History's Clear menu and Settings › Keep history (design-history-page.md sections 6 and 7, board PhoneHistory
/// frames 2 and 3). Both ask first, with the count that is deleted; Cancel deletes nothing and keeps the setting.
/// The seeded history file holds 120 page visits, all older than a year, so every range but Last hour counts them.
final class HistoryClearUITests: DCUITestCase {
    private var historyFile: URL!
    private let args = ["-dc-sample", "-dc-forums-home", "-wk.historyRetentionDays", "0"]

    override func setUpWithError() throws {
        try super.setUpWithError()
        historyFile = FileManager.default.temporaryDirectory.appendingPathComponent("ui-history-clear-\(UUID().uuidString).sqlite")
        try HistorySeedGenerator.build(at: historyFile, seed: 7, pages: 120)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: historyFile)
        try super.tearDownWithError()
    }

    private var tag: String { isPhone ? "iphone" : "ipad" }

    /// Light, then dark (only when screenshots were asked for), then light again.
    private func captureBoth(_ name: String) {
        guard ProcessInfo.processInfo.environment["DC_SCREENSHOT_DIR"] != nil else { return }
        RunLoop.current.run(until: Date().addingTimeInterval(0.8))
        capture(name)
        XCUIDevice.shared.appearance = .dark
        RunLoop.current.run(until: Date().addingTimeInterval(0.6))
        capture(name + "-dark")
        XCUIDevice.shared.appearance = .light
        RunLoop.current.run(until: Date().addingTimeInterval(0.4))
    }

    private func launchApp(_ extra: [String] = []) -> XCUIApplication {
        launch(args + ["-dc-history-file", historyFile.path] + extra, orientation: isPhone ? .portrait : .landscapeLeft)
    }

    private func openHistory(_ app: XCUIApplication, rows: Int? = 50) {
        openHome(in: app)
        let history = app.buttons["homeHistory"]
        XCTAssertTrue(waitForHittable(history), "Home has no History button.")
        history.tap()
        XCTAssertTrue(any(app, "historyView").waitForExistence(timeout: 10), "History did not open.")
        XCTAssertTrue(wait(timeout: 10) { rows.map { Int(self.any(app, "historyLoadedRows").label) == $0 } ?? (self.loadedRows(app) > 0) }, "The first page did not load.")
    }

    private func loadedRows(_ app: XCUIApplication) -> Int { Int(any(app, "historyLoadedRows").label) ?? -1 }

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

    func testClearAsksWithTheCountAndCancelDeletesNothing() throws {
        try requireSharedFileSystem()
        let app = launchApp()
        openHistory(app)
        let all = openClearMenu(app)
        let total = try XCTUnwrap(count(of: all))
        XCTAssertGreaterThanOrEqual(total, 120, "All counts the seeded page visits.")
        XCTAssertTrue(app.buttons["historyClear-0"].label.hasPrefix("Last hour"))
        XCTAssertTrue(app.buttons["historyClear-1"].label.hasPrefix("Today"))
        captureBoth("hp6b-\(tag)-2-clear-menu")

        all.tap()
        let alert = app.alerts.firstMatch
        XCTAssertTrue(alert.waitForExistence(timeout: 10), "All did not ask first.")
        XCTAssertTrue(alert.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "\(total.formatted()) items")).firstMatch.exists
                      || alert.label.contains(total.formatted()), "The alert does not repeat the count \(total) (\(alert.label)).")
        XCTAssertTrue(alert.buttons["Cancel"].exists)
        captureBoth("hp6b-\(tag)-2-clear-alert")
        alert.buttons["Cancel"].tap()
        XCTAssertTrue(waitForGone(alert, timeout: 5))

        XCTAssertEqual(loadedRows(app), 50, "Cancel changed the list.")
        let again = openClearMenu(app)
        XCTAssertEqual(count(of: again), total, "Cancel changed what All would delete.")
    }

    func testAShorterLimitAsksWithTheCountAndCancelKeepsTheSetting() throws {
        // No retention override here: it would hide a stored change from the app.
        let app = launch(["-dc-sample", "-dc-panel-settings", "-dc-history-file", historyFile.path], orientation: isPhone ? .portrait : .landscapeLeft)
        XCTAssertTrue(any(app, "settingsRoot").waitForExistence(timeout: 20), "Settings did not open.")
        let data = app.buttons["settingsRow-data"]
        XCTAssertTrue(reveal(data, in: app), "No Data & privacy row.")
        data.tap()
        let keep = app.buttons["keepHistoryRow"]
        XCTAssertTrue(reveal(keep, in: app), "Data & privacy has no Keep history row.")
        XCTAssertTrue(keep.label.contains("Forever"), "The row does not show the limit (\(keep.label)).")
        captureBoth("hp6b-\(tag)-3-settings-row")
        keep.tap()

        let seven = app.buttons["keepHistory-7"]
        XCTAssertTrue(seven.waitForExistence(timeout: 10), "The Keep history page did not open.")
        XCTAssertTrue(app.buttons["keepHistory-0"].isSelected, "Forever is not marked as the chosen limit.")
        seven.tap()
        let alert = app.alerts.firstMatch
        XCTAssertTrue(alert.waitForExistence(timeout: 10), "A shorter limit did not ask first.")
        XCTAssertTrue(alert.label.hasPrefix("Delete ") && alert.label.hasSuffix(" items now?"), "Unexpected title: \(alert.label)")
        XCTAssertTrue(alert.buttons["Delete now"].exists)
        captureBoth("hp6b-\(tag)-3-keep-alert")
        let title = alert.label
        alert.buttons["Cancel"].tap()
        XCTAssertTrue(waitForGone(alert, timeout: 5))

        XCTAssertTrue(app.buttons["keepHistory-0"].isSelected, "Cancel changed the setting.")
        XCTAssertFalse(app.buttons["keepHistory-7"].isSelected)
        // Asking again with the same count: nothing was stored and nothing was deleted.
        seven.tap()
        XCTAssertTrue(alert.waitForExistence(timeout: 10), "Cancel stored the shorter limit.")
        XCTAssertEqual(alert.label, title, "Cancel deleted something.")
        alert.buttons["Cancel"].tap()
    }

    /// History inside the AI panel (the drawer on iPhone, the split panel on iPad) has no navigation bar.
    func testClearIsInTheAssistantPanelsHistoryToo() throws {
        try requireSharedFileSystem()
        // On a page, not Home: only there does the assistant show History.
        let app = launch(["-dc-sample", "-wk.historyRetentionDays", "0", "-dc-history-file", historyFile.path],
                         orientation: isPhone ? .portrait : .landscapeLeft)
        let more = app.buttons["assistantMoreMenu"].firstMatch
        if !more.waitForExistence(timeout: 5) { app.typeKey("a", modifierFlags: [.command, .shift]) }
        XCTAssertTrue(waitOrDump(more, timeout: 10, in: app), "No assistant menu.")
        more.tap()
        app.buttons.matching(NSPredicate(format: "identifier == 'openHistoryMenu' OR label == 'History'")).firstMatch.tap()
        XCTAssertTrue(app.buttons["backToTopic"].waitForExistence(timeout: 10), "History did not open in the panel.")
        let all = openClearMenu(app)
        captureBoth("hp6b-\(tag)-2-panel-clear-menu")
        all.tap()
        let alert = app.alerts.firstMatch
        XCTAssertTrue(alert.waitForExistence(timeout: 10), "All did not ask first.")
        alert.buttons["Cancel"].tap()
    }

    /// Accessibility size: the menu rows and the alert stay whole and reachable.
    func testTheMenuAndTheAlertAtAccessibilitySize() throws {
        try requireSharedFileSystem()
        let app = launchApp(["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])
        openHistory(app, rows: nil)
        let all = openClearMenu(app)
        captureBoth("hp6b-\(tag)-2-clear-menu-ax5")
        XCTAssertTrue(all.isHittable, "All is not reachable at AX5.")
        all.tap()
        let alert = app.alerts.firstMatch
        XCTAssertTrue(alert.waitForExistence(timeout: 10))
        XCTAssertTrue(alert.buttons["Cancel"].isHittable)
        captureBoth("hp6b-\(tag)-2-clear-alert-ax5")
        alert.buttons["Cancel"].tap()
    }
}
