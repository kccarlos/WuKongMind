import XCTest

/// Tab groups in the tab overview, with real taps. What happens to the tabs is TabGroupsTests.
final class TabGroupsUITests: DCUITestCase {
    /// Two Home tabs, the overview open.
    private func launchOverview() -> XCUIApplication {
        let app = launch(
            ["-AppleLanguages", "(en)", "-AppleLocale", "en_US", "-dc-forums-home", "-dc-seed-open-tabs", "2", "-dc-drawer-first-run"],
            orientation: isPhone ? .portrait : .landscapeLeft
        )
        let button = app.buttons["browserTabsButton"].firstMatch
        XCTAssertTrue(waitOrDump(button, timeout: 20, in: app), "No Tabs button.")
        button.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
        XCTAssertTrue(waitOrDump(any(app, "tabOverviewCard-t2"), timeout: 20, in: app), "The overview does not show both tabs.")
        XCTAssertTrue(waitUntilStill(any(app, "tabOverviewCard-t2"), timeout: 20), "The overview does not come to rest.")
        return app
    }

    /// Opens the menu of the groups and taps a row. A group's row also says its number of tabs: "Work, 2 tabs". Rows are
    /// found by their text: the system does not pass on identifiers of menu rows, nor of an alert's field.
    private func choose(_ title: String, in app: XCUIApplication, line: UInt = #line) {
        app.buttons["tabOverviewCount"].firstMatch.tap()
        chooseInMenu(title, in: app, line: line)
    }

    private func chooseInMenu(_ title: String, in app: XCUIApplication, line: UInt = #line) {
        let row = app.collectionViews.buttons.matching(NSPredicate(format: "label == %@ OR label BEGINSWITH %@", title, title + ", ")).firstMatch
        XCTAssertTrue(waitOrDump(row, timeout: 20, in: app), "The menu has no \(title).", line: line)
        XCTAssertTrue(waitUntilStill(row, timeout: 20), "The menu does not come to rest.", line: line)
        row.tap()
    }

    private func saveName(_ name: String, in app: XCUIApplication, line: UInt = #line) {
        let field = app.alerts.textFields.firstMatch
        XCTAssertTrue(waitOrDump(field, timeout: 20, in: app), "Nothing asks for a name.", line: line)
        XCTAssertFalse(app.alerts.buttons["Save"].isEnabled, "A group needs a name.", line: line)
        type(name, into: field)
        app.alerts.buttons["Save"].tap()
    }

    private func assertShown(_ text: String, in app: XCUIApplication, line: UInt = #line) {
        let title = app.buttons["tabOverviewCount"].firstMatch
        XCTAssertTrue(wait(timeout: 20) { title.exists && title.label == text }, "Got \(title.label)", line: line)
    }

    func testMakeTwoGroupsGoBetweenThemAndDeleteOne() throws {
        let app = launchOverview()
        assertShown("2 tabs", in: app)
        choose("New Group from 2 Tabs", in: app)
        saveName("Work", in: app)
        assertShown("Work, 2 tabs", in: app)

        choose("New Group", in: app)
        saveName("Trip", in: app)
        assertShown("Trip, 1 tab", in: app)
        XCTAssertTrue(waitForGone(any(app, "tabOverviewCard-t1"), timeout: 20), "A tab of another group still shows.")
        XCTAssertTrue(any(app, "tabOverviewCard-t3").exists, "A new group opens with a Home tab.")

        choose("Work", in: app)
        assertShown("Work, 2 tabs", in: app)
        XCTAssertTrue(waitOrDump(any(app, "tabOverviewCard-t1"), timeout: 20, in: app), "The chosen group's tabs do not show.")

        choose("Delete Group", in: app)
        XCTAssertTrue(waitOrDump(app.staticTexts["Delete “Work”?"].firstMatch, timeout: 20, in: app), "Deleting does not ask first.")
        let delete = app.buttons["Delete Group"].firstMatch
        XCTAssertTrue(waitOrDump(delete, timeout: 20, in: app), "The question has no Delete Group.")
        XCTAssertTrue(waitUntilStill(delete, timeout: 20), "The question does not come to rest.")
        delete.tap()
        XCTAssertTrue(waitOrDump(any(app, "tabClosedToast"), timeout: 20, in: app), "Nothing says that the group is gone.")
        assertShown("1 tab", in: app)
        XCTAssertFalse(any(app, "tabOverviewCard-t1").exists, "A tab of the deleted group still shows.")
    }

    func testLongPressOnACardMovesTheTabToANewGroupAndTheTabsButtonMovesItOn() throws {
        let app = launchOverview()
        any(app, "tabOverviewCard-t2").press(forDuration: 1)
        chooseInMenu("Move to Group", in: app)
        chooseInMenu("New Group", in: app)
        saveName("Work", in: app)
        XCTAssertTrue(waitForGone(any(app, "tabOverviewCard-t2"), timeout: 20), "The moved tab still shows.")
        assertShown("1 tab", in: app)
        choose("Work", in: app)
        assertShown("Work, 1 tab", in: app)
        let card = any(app, "tabOverviewCard-t2")
        XCTAssertTrue(waitOrDump(card, timeout: 20, in: app), "The tab is not in its new group.")
        XCTAssertTrue(waitUntilStill(card, timeout: 20), "The card does not come to rest.")
        card.tap()
        XCTAssertTrue(waitForGone(any(app, "tabOverview"), timeout: 20), "The card does not open.")

        let button = app.buttons["browserTabsButton"].firstMatch
        XCTAssertTrue(waitOrDump(button, timeout: 20, in: app), "No Tabs button.")
        button.press(forDuration: 1)
        chooseInMenu("Move to Group", in: app)
        chooseInMenu("Tabs", in: app)
        XCTAssertTrue(waitOrDump(any(app, "tabClosedToast"), timeout: 20, in: app), "Nothing says where the tab went.")
        button.tap()
        assertShown("2 tabs", in: app)
    }
}
