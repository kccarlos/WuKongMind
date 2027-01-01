import XCTest

/// Settings, only what needs the running app: pushing and popping each page, a confirmation, the system
/// document picker, the keyboard and the favorites' gestures. What each page shows is unit tested.
final class SettingsNavigationUITests: DCUITestCase {
    /// Root row identifier suffix → the pushed page's navigation title.
    private let pages: [(row: String, title: String)] = [
        ("provider", "Models"),
        ("agent", "Agent"),
        ("scripts", "Scripts & tools"),
        ("sites", "Sites"),
        ("browser", "Browser"),
        ("voice", "Voice"),
        ("readaloud", "Read aloud"),
        ("sync", "iCloud Sync"),
        ("data", "Data & privacy"),
        ("help", "Help & about")
    ]

    /// Every root row opens its page and Back returns; Delete iCloud data asks first; Done closes the sheet.
    func testEachRootRowOpensItsPageAndBackReturns() throws {
        // `-dc-panel-settings` opens Settings (a sheet in every layout) once
        // the page is up.
        let app = launch(["-dc-sample", "-dc-panel-settings", "-dc-sync-status", "upToDate"])

        let root = any(app, "settingsRoot")
        XCTAssertTrue(root.waitForExistence(timeout: 20), "Settings did not open.")

        for page in pages {
            let row = app.buttons["settingsRow-\(page.row)"]
            XCTAssertTrue(revealRow(row, in: app), "Root row \(page.row) is missing.")
            row.tap()
            let bar = app.navigationBars[page.title]
            XCTAssertTrue(bar.waitForExistence(timeout: 10), "Row \(page.row) did not open “\(page.title)”.")
            if page.row == "sync" { assertDeleteCloudDataAsksFirst(in: app) }
            // A tap during the push animation is dropped: the back button takes a tap once it is hittable.
            XCTAssertTrue(waitForHittable(bar.buttons.element(boundBy: 0)), "No back button on “\(page.title)”.")
            tapNavigationBack(in: app)
            XCTAssertTrue(waitForGone(bar, timeout: 10), "Back did not leave “\(page.title)”.")
            XCTAssertTrue(app.navigationBars["Settings"].waitForExistence(timeout: 10))
        }

        // Done: back to the page and the AI view (the drawer's Ask box on iPhone, the panel's on iPad).
        closeSettings(in: app)
        XCTAssertTrue(waitForGone(root, timeout: 10))
        XCTAssertTrue(any(app, "agentPromptInput").waitForExistence(timeout: 10), "Closing Settings did not return to the assistant.")
    }

    private func assertDeleteCloudDataAsksFirst(in app: XCUIApplication) {
        let delete = app.buttons["syncDeleteCloudData"]
        XCTAssertTrue(reveal(delete, in: app, swipes: 4))
        delete.tap()
        let question = app.staticTexts["Delete iCloud data?"]
        XCTAssertTrue(question.waitForExistence(timeout: 5), "Delete iCloud data asks for confirmation.")
        let cancel = app.buttons["Cancel"]
        // A popover has no Cancel button and can cover the middle of the screen: tap the title, outside it.
        if cancel.exists { cancel.tap() } else {
            app.navigationBars["iCloud Sync"].coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
        }
        XCTAssertTrue(waitForGone(question, timeout: 5))
    }

    func testAgentWorkspaceRowOpensDocumentPicker() throws {
        let app = launch(["-dc-sample", "-dc-show-settings", "agent"])
        XCTAssertTrue(app.navigationBars["Agent"].waitForExistence(timeout: 20))

        let workspace = app.buttons["settingsRow-workspace"]
        XCTAssertTrue(reveal(workspace, in: app), "Workspace row is missing.")
        workspace.tap()

        // UIDocumentPickerViewController presents an out-of-process Files picker. The simulator's opens
        // at its root with a Cancel button; a device reopens in the last folder (Open, no Cancel).
        let picker = any(app, "Browse View (Picker)")
        let cancelButton = app.buttons["Cancel"]
        XCTAssertTrue(
            waitOrDump(picker, timeout: 15, in: app) || cancelButton.exists,
            "Tapping Workspace did not present the Files document picker."
        )
        capture("settings-agent-workspace-picker")
        if cancelButton.exists {
            cancelButton.tap()
        } else {
            // No Cancel in that browse view: drag the sheet down.
            let top = app.windows.firstMatch
            top.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.03))
                .press(forDuration: 0.05, thenDragTo: top.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.98)))
        }
        XCTAssertTrue(app.navigationBars["Agent"].waitForExistence(timeout: 10))
    }

    /// The path in `docs/wukongmind/app-store-review.md` §4.2 (Settings > Models > Providers & keys >
    /// [provider] > API key), with a saved key that typing replaces.
    func testSavedAPIKeyFieldTakesFocusToReplaceTheKey() throws {
        let app = launch(["-dc-sample", "-dc-forums-home", "-dc-show-settings", "root"])
        XCTAssertTrue(app.navigationBars["Settings"].waitForExistence(timeout: 20))
        let modelsRow = app.buttons["settingsRow-provider"]
        XCTAssertTrue(revealRow(modelsRow, in: app), "Settings › Models row is missing.")
        modelsRow.tap()
        XCTAssertTrue(app.navigationBars["Models"].waitForExistence(timeout: 10), "Models page did not open.")
        XCTAssertTrue(reveal(app.staticTexts["Providers & keys"], in: app, swipes: 3), "Providers & keys section header is missing.")
        let anthropic = app.buttons["providerRow-anthropic"]
        XCTAssertTrue(reveal(anthropic, in: app), "Anthropic provider row is missing.")
        anthropic.tap()
        XCTAssertTrue(app.navigationBars["Anthropic"].waitForExistence(timeout: 10), "Anthropic provider page did not open.")
        XCTAssertTrue(app.staticTexts["API key"].waitForExistence(timeout: 5), "API key section header is missing.")

        let field = app.secureTextFields["apiKeyField"]
        XCTAssertTrue(field.waitForExistence(timeout: 5))
        let bullets = any(app, "apiKeyMaskedBullets")
        XCTAssertTrue(waitForHittable(bullets, timeout: 5))
        bullets.tap()
        XCTAssertTrue(wait(timeout: 5) { field.value(forKey: "hasKeyboardFocus") as? Bool == true }, "Tapping a saved key's field should focus it.")
        field.typeText("NEWKEY")
        // The field's value follows the typing with a delay on a slow machine.
        _ = wait(timeout: 15) { field.value as? String == "••••••" }
        XCTAssertEqual(field.value as? String, "••••••", "Typing into a saved key's field should replace the key.")
    }

    /// Settings › Models favorites: tap = pick the role, hold = use for both,
    /// swipe = remove.
    func testFavoritesTapHoldAndSwipe() throws {
        let app = launch(["-dc-sample", "-dc-show-settings", "provider", "-dc-agent-model", "deepseek:deepseek-v4-flash"])
        XCTAssertTrue(app.navigationBars["Models"].waitForExistence(timeout: 20))
        let agent = any(app, "modelRole-browserAgent")
        let assistant = any(app, "modelRole-assistant")
        XCTAssertTrue(agent.waitForExistence(timeout: 5))

        // Tap: the role choice; Agent takes claude-sonnet-4-5.
        let claude = any(app, "favoriteModel-anthropic:claude-sonnet-4-5")
        XCTAssertTrue(reveal(claude, in: app))
        claude.tap()
        let useForAgent = app.buttons["Use for Agent"]
        XCTAssertTrue(waitOrDump(useForAgent, timeout: 5, in: app), "Tapping a favorite offers its roles.")
        useForAgent.tap()
        for _ in 0..<4 where !(agent.exists && agent.isHittable) {
            app.swipeDown()
        }
        XCTAssertTrue(reveal(agent, in: app, swipes: 5))
        XCTAssertTrue(wait(timeout: 5) { agent.label.contains("claude-sonnet-4-5") }, "Got “\(agent.label)”.")

        // Hold: both roles take deepseek-v4-flash.
        let deepseek = any(app, "favoriteModel-deepseek:deepseek-v4-flash")
        XCTAssertTrue(reveal(deepseek, in: app))
        deepseek.press(forDuration: 1.2)
        for _ in 0..<4 where !(agent.exists && agent.isHittable) {
            app.swipeDown()
        }
        XCTAssertTrue(reveal(agent, in: app, swipes: 5))
        XCTAssertTrue(wait(timeout: 5) {
            agent.label.contains("deepseek-v4-flash") && assistant.label.contains("deepseek-v4-flash")
        }, "Holding a favorite uses it for both; got “\(assistant.label)” and “\(agent.label)”.")
        XCTAssertFalse(app.buttons["Use for Agent"].exists, "Holding doesn't open the role choice.")

        // Swipe left: remove. The roles keep their model, so it can be starred again.
        XCTAssertTrue(reveal(deepseek, in: app))
        deepseek.swipeLeft()
        let remove = app.buttons["Remove"]
        XCTAssertTrue(remove.waitForExistence(timeout: 5))
        remove.tap()
        XCTAssertTrue(waitForGone(deepseek, timeout: 5))
        XCTAssertTrue(any(app, "starCurrentModel-browserAgent").waitForExistence(timeout: 5), "Star deepseek-v4-flash is offered.")
    }

    /// A root row, scrolled into view by dragging the Settings list itself
    /// (on iPad the sheet is smaller than the window, so a swipe across the
    /// app can miss it or overshoot).
    private func revealRow(_ row: XCUIElement, in app: XCUIApplication) -> Bool {
        let list = any(app, "settingsRoot")
        for attempt in 0..<12 {
            // Whole, not cut by the sheet's edge or under its bar (the top 50 points of the list). The last row
            // comes to rest close to the bottom edge, so no margin is asked for there: the list cannot scroll further.
            if row.waitForExistence(timeout: 1), row.isHittable,
               row.frame.minY >= list.frame.minY + 50, row.frame.maxY <= list.frame.maxY { return true }
            guard list.exists else { break }
            let down = attempt >= 6
            let start = list.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: down ? 0.35 : 0.7))
            start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: 0, dy: down ? 160 : -160)))
        }
        return reveal(row, in: app)
    }
}
