import XCTest

/// The one journey through a provider's `Models` list that needs the running app: the role page's link
/// scrolls to the list, the keyboard adds a model by name, and the row's native `⋯` menu removes it.
/// Seals, states, ordering, collapsing and the menu's items are unit tested.
final class ProviderModelsUITests: DCUITestCase {
    private func tapTrailingMore(on row: XCUIElement) {
        row.coordinate(withNormalizedOffset: CGVector(dx: 1, dy: 0.5))
            .withOffset(CGVector(dx: -22, dy: 0))
            .tap()
    }

    func testRolePageOpensModelsAndAModelIsAddedByNameAndRemoved() throws {
        let app = launch([
            "-AppleLanguages", "(en)", "-AppleLocale", "en_US",
            "-dc-sample",
            "-dc-forums-home",
            "-dc-show-settings", "provider",
            "-dc-agent-model", "anthropic:claude-sonnet-5-5"
        ])

        XCTAssertTrue(app.navigationBars["Models"].waitForExistence(timeout: 20))

        // 1. Role page's Model row opens the provider page scrolled to Models.
        let agentRoleRow = any(app, "modelRole-browserAgent")
        XCTAssertTrue(waitOrDump(agentRoleRow, timeout: 5, in: app))
        agentRoleRow.tap()

        XCTAssertTrue(app.navigationBars["Agent"].waitForExistence(timeout: 10))
        XCTAssertFalse(app.textFields["modelField"].exists, "Per-role model text field is replaced by the provider Models link.")
        let modelsLink = app.buttons["providerModelsLink"]
        XCTAssertTrue(reveal(modelsLink, in: app, swipes: 3))
        XCTAssertTrue(modelsLink.label.contains("claude-sonnet-5-5"), "Got “\(modelsLink.label)”.")

        modelsLink.tap()
        XCTAssertTrue(app.navigationBars["Anthropic"].waitForExistence(timeout: 10))

        // Verify the page scrolled directly to Models without manual swiping:
        // the top provider header row is scrolled out of the upper viewport while
        // the first model row sits in the upper half of the window.
        let firstInitialRow = any(app, "modelRow-claude-sonnet-4-5")
        XCTAssertTrue(waitOrDump(firstInitialRow, timeout: 5, in: app))
        let windowFrame = app.windows.firstMatch.frame
        XCTAssertTrue(
            wait(timeout: 5) { firstInitialRow.frame.minY < windowFrame.midY },
            "Expected Anthropic page to open scrolled to Models; first row minY=\(firstInitialRow.frame.minY), window midY=\(windowFrame.midY)."
        )

        let addButton = any(app, "addModelByNameButton")
        XCTAssertTrue(reveal(addButton, in: app, swipes: 4))
        addButton.tap()

        let field = app.textFields["addModelByNameField"]
        let confirmAdd = app.buttons["confirmAddModelByName"]
        XCTAssertTrue(waitOrDump(field, timeout: 5, in: app))
        XCTAssertFalse(confirmAdd.isEnabled, "Add button must be disabled while the model ID field is empty.")
        field.typeText("my-gateway/claude-x")
        XCTAssertTrue(wait(timeout: 3) { confirmAdd.isEnabled })
        confirmAdd.tap()

        let addedRow = any(app, "modelRow-my-gateway/claude-x")
        for _ in 0..<4 where !addedRow.exists {
            app.swipeDown()
        }
        XCTAssertTrue(waitOrDump(addedRow, timeout: 5, in: app))
        XCTAssertTrue(reveal(addedRow, in: app, swipes: 4))
        XCTAssertTrue(addedRow.label.contains("added by name"), "Got “\(addedRow.label)”.")

        tapTrailingMore(on: addedRow)
        let remove = app.buttons.matching(NSPredicate(format: "label CONTAINS 'Remove' AND NOT label CONTAINS 'favorites'")).firstMatch
        XCTAssertTrue(waitOrDump(remove, timeout: 5, in: app))
        remove.tap()
        XCTAssertTrue(waitForGone(addedRow, timeout: 5), "Remove should delete the added-by-name model row.")
    }
}
