import XCTest

/// iPad only: rotation across the split threshold, the panel resize handle, hardware-keyboard shortcuts, Home over
/// the page column, and dialogs over the split layout. Uses `-dc-sample` (offline data; nothing is
/// saved). Which layout a width gets, panel collapse and width limits are IPadLayoutTests and DockTests.
///
/// Set `TEST_RUNNER_DC_SCREENSHOT_DIR=/some/dir` on `xcodebuild` to also
/// write each screenshot there.
final class IPadLayoutUITests: DCUITestCase {
    private let sample = ["-dc-sample", "-dc-page-state", "topic"]

    /// Landscape (≥ 850 pt) is page + AI panel under the split bar; portrait
    /// (< 850 pt) is the iPhone layout, bottom bar and drawer, on iPad too.
    func testWidthDecidesTheLayoutAcrossRotation() throws {
        try skipUnlessPad("iPad layout")
        let app = launch(sample, orientation: .landscapeLeft)
        let panel = any(app, "aiPanel")
        let bar = any(app, "browserBar")
        XCTAssertTrue(waitOrDump(panel, timeout: 20, in: app), "Landscape should show the AI panel beside the page.")
        XCTAssertTrue(app.buttons["aiPanelToggle"].exists, "The split bar has the panel toggle.")
        XCTAssertTrue(any(app, "panelResizeHandle").exists)
        XCTAssertFalse(app.buttons["aiButton"].exists, "The AI button belongs to the bottom bar.")
        assertSplitBarInsidePageColumn(bar: bar, panel: panel, in: app)
        snapshot("layout-1-landscape")

        XCUIDevice.shared.orientation = .portrait
        XCTAssertTrue(waitForGone(panel, timeout: 8), "Portrait (below 850 pt) should use the drawer layout.")
        XCTAssertFalse(app.buttons["aiPanelToggle"].exists)
        let ai = app.buttons["aiButton"]
        XCTAssertTrue(waitForBarItem(ai, timeout: 10), "Portrait should have the bottom bar's AI button.")
        assertElementWithinWindow(bar, in: app, context: "Portrait browser bar after rotating from landscape")
        snapshot("layout-2-portrait")
        tapBarItem(ai)
        XCTAssertTrue(drawerState(in: app).waitForExistence(timeout: 10), "The AI button should open the drawer on iPad portrait.")

        XCUIDevice.shared.orientation = .landscapeLeft
        XCTAssertTrue(panel.waitForExistence(timeout: 10), "Rotating back should show the panel.")
        XCTAssertTrue(waitForGone(drawerState(in: app), timeout: 8), "The drawer gives way to the panel.")
        assertSplitBarInsidePageColumn(bar: bar, panel: panel, in: app)
        snapshot("layout-3-landscape-again")

        // Rotating on the Forums home: animating the split change on top of the rotation once made the home
        // List loop in UICollectionView self-sizing and crash.
        app.terminate()
        let homeApp = launch(["-dc-sample", "-dc-forums-home"], orientation: .landscapeLeft)
        let home = any(homeApp, "home")
        XCTAssertTrue(waitOrDump(home, timeout: 20, in: homeApp))
        for _ in 0..<2 {
            XCUIDevice.shared.orientation = .portrait
            XCTAssertTrue(wait(timeout: 8) { let w = homeApp.windows.firstMatch.frame; return w.height > w.width })
            XCUIDevice.shared.orientation = .landscapeLeft
            XCTAssertTrue(wait(timeout: 8) { let w = homeApp.windows.firstMatch.frame; return w.width > w.height })
            XCTAssertTrue(home.waitForExistence(timeout: 5), "Home was lost by the rotation.")
        }
        XCTAssertEqual(homeApp.state, .runningForeground)
    }

    func testDraggingTheHandleResizesAndRemembersThePanel() throws {
        try skipUnlessPad("iPad layout")
        var app = launch(sample, orientation: .landscapeLeft)
        let handle = any(app, "panelResizeHandle")
        XCTAssertTrue(waitOrDump(handle, timeout: 20, in: app))
        // The width is stored: start from the default, whatever an earlier run left.
        handle.doubleTap()
        let before = handle.frame.midX

        let start = handle.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        start.press(forDuration: 0.2, thenDragTo: start.withOffset(CGVector(dx: -120, dy: 0)))
        let dragged = handle.frame.midX
        XCTAssertLessThan(dragged, before - 40, "Dragging left should widen the panel.")
        snapshot("resize-dragged")

        // Remembered across launches.
        app.terminate()
        app = launch(sample, orientation: .landscapeLeft)
        let relaunched = any(app, "panelResizeHandle")
        XCTAssertTrue(relaunched.waitForExistence(timeout: 20))
        XCTAssertEqual(relaunched.frame.midX, dragged, accuracy: 4)

        // Double-tap resets to the default width.
        relaunched.doubleTap()
        XCTAssertTrue(wait(timeout: 3) { abs(relaunched.frame.midX - before) < 4 }, "Double-tap should reset the width.")
    }

    func testKeyboardShortcutsDriveTheWorkspace() throws {
        try skipUnlessPad("hardware keyboard shortcuts")
        let app = launch(sample, orientation: .landscapeLeft)
        let title = any(app, "drawerTitle")
        XCTAssertTrue(waitOrDump(title, timeout: 20, in: app))
        // Let the sample page finish loading: a topic change resets the mode.
        XCTAssertTrue(app.buttons.matching(label(contains: "meta.discourse.org")).firstMatch.waitForExistence(timeout: 20))
        // In a fresh simulator session the first key events can be dropped until a touch has gone through UIKit;
        // a double-tap on the resize handle (resets the width) is that touch.
        any(app, "panelResizeHandle").doubleTap()

        // ⌥⌘0 hides and shows the panel.
        let panel = any(app, "aiPanel")
        app.typeKey("0", modifierFlags: [.command, .option])
        XCTAssertTrue(waitForGone(panel, timeout: 5), "⌥⌘0 should hide the panel.")
        app.typeKey("0", modifierFlags: [.command, .option])
        XCTAssertTrue(panel.waitForExistence(timeout: 3), "⌥⌘0 should show the panel.")

        app.typeKey("l", modifierFlags: .command)
        let field = app.textFields["addressField"]
        XCTAssertTrue(field.waitForExistence(timeout: 5), "⌘L should edit the address.")
        // (Esc isn't delivered by XCUITest's simulated keyboard; ⌘. is the
        // other cancel shortcut, so the Esc paths are checked with it.)
        app.typeKey(".", modifierFlags: .command)
        XCTAssertTrue(waitForGone(field, timeout: 5), "⌘. should leave the address unchanged.")

        app.typeKey("y", modifierFlags: [.command, .shift])
        XCTAssertTrue(app.buttons["backToTopic"].waitForExistence(timeout: 5), "⇧⌘Y should show History in the panel.")
        app.buttons["backToTopic"].tap()
        XCTAssertTrue(title.waitForExistence(timeout: 5))

        app.typeKey(",", modifierFlags: .command)
        XCTAssertTrue(any(app, "settingsRoot").waitForExistence(timeout: 5), "⌘, should open Settings.")
        snapshot("keyboard-settings")
        app.typeKey(".", modifierFlags: .command)
        XCTAssertTrue(waitForGone(any(app, "settingsRoot"), timeout: 5), "⌘. should close Settings.")
        XCTAssertTrue(title.waitForExistence(timeout: 5))

        // Hiding the panel on History: it comes back on the topic.
        app.typeKey("y", modifierFlags: [.command, .shift])
        XCTAssertTrue(app.buttons["backToTopic"].waitForExistence(timeout: 5))
        app.typeKey("0", modifierFlags: [.command, .option])
        XCTAssertTrue(waitForGone(panel, timeout: 3))
        app.typeKey("0", modifierFlags: [.command, .option])
        XCTAssertTrue(title.waitForExistence(timeout: 5), "The panel should come back on the topic, not Settings.")

        app.typeKey("h", modifierFlags: [.command, .shift])
        XCTAssertTrue(any(app, "home").waitForExistence(timeout: 5), "⌘⇧H should show the Forums home.")
        // On Home ⌘, and ⇧⌘Y open their sheets (no panel there).
        app.typeKey(",", modifierFlags: .command)
        XCTAssertTrue(any(app, "settingsRoot").waitForExistence(timeout: 5), "⌘, should open Settings on Home.")
        app.typeKey(".", modifierFlags: .command)
        XCTAssertTrue(waitForGone(any(app, "settingsRoot"), timeout: 5))
        app.typeKey("y", modifierFlags: [.command, .shift])
        XCTAssertTrue(any(app, "historyView").waitForExistence(timeout: 5), "⇧⌘Y should open History on Home.")
        app.typeKey(".", modifierFlags: .command)
        XCTAssertTrue(waitForGone(any(app, "historyView"), timeout: 5))
        app.typeKey("[", modifierFlags: .command)
        XCTAssertTrue(waitForGone(any(app, "home"), timeout: 5), "⌘[ should go back to the page.")

        app.typeKey("t", modifierFlags: .command)
        XCTAssertTrue(any(app, "home").waitForExistence(timeout: 5), "⌘T should open a new Home tab.")
        app.typeKey("w", modifierFlags: .command)
        XCTAssertTrue(any(app, "tabClosedToast").waitForExistence(timeout: 5), "⌘W should close the tab with Undo.")
    }

    /// Motion task 6: ⌘L shows Home over the page column while the AI panel stays
    /// visible; typing shows suggestions; ↓ highlights the second row; Esc/⌘.
    /// returns to the page; compact width uses the same overlay.
    func testAddressBarShowsHomeOverPageAndKeyboardNavigation() throws {
        try skipUnlessPad("Motion task 6 iPad Home over the page")
        let app = launch(sample + ["-dc-seed-forums"], orientation: .landscapeLeft)
        let panel = any(app, "aiPanel")
        let drawerTitle = any(app, "drawerTitle")
        XCTAssertTrue(waitOrDump(panel, timeout: 20, in: app), "Split AI panel did not appear")
        XCTAssertTrue(drawerTitle.waitForExistence(timeout: 10), "AI panel content not visible")
        XCTAssertTrue(app.buttons.matching(label(contains: "meta.discourse.org")).firstMatch.waitForExistence(timeout: 20))
        // Warm up the simulator hardware keyboard path.
        any(app, "panelResizeHandle").doubleTap()

        // 1. ⌘L shows Home over the page column while the AI panel stays visible.
        app.typeKey("l", modifierFlags: .command)
        let field = app.textFields["addressField"]
        let home = any(app, "home")
        XCTAssertTrue(waitOrDump(field, timeout: 5, in: app), "⌘L should open addressField")
        XCTAssertTrue(waitOrDump(home, timeout: 5, in: app), "Home should appear over the page column on iPad split")
        XCTAssertTrue(panel.exists, "AI panel must stay visible while Home covers the page column")
        XCTAssertTrue(drawerTitle.exists, "AI panel content must stay visible and usable")
        snapshot("ipad-split-home-overlay")

        // 2. Typing replaces Home with suggestions; ↓ highlights row 2.
        field.typeText("what is swift?")
        let askRow = app.buttons["addressSuggestion-askAgent"]
        let webRow = app.buttons["addressSuggestion-webSearch"]
        XCTAssertTrue(waitOrDump(askRow, timeout: 5, in: app), "Ask the Agent should be row 1")
        XCTAssertTrue(webRow.exists, "Search the web should be row 2")
        XCTAssertFalse(home.exists, "Suggestions must replace Home while typing")
        snapshot("ipad-split-suggestions")

        app.typeKey(.downArrow, modifierFlags: [])
        XCTAssertTrue(
            wait(timeout: 3) { webRow.isSelected },
            "Pressing ↓ should select the second suggestion row"
        )
        snapshot("ipad-split-suggestions-second-selected")

        // ⌘. leaves editing without opening the row. (Return runs the highlighted row: BookmarkSuggestionTests.)
        app.typeKey(".", modifierFlags: .command)
        XCTAssertTrue(waitForGone(field, timeout: 5), "⌘. should close address editing")
        XCTAssertTrue(waitForGone(any(app, "addressSuggestions"), timeout: 5), "Suggestions should close with editing")
        XCTAssertTrue(panel.exists, "AI panel must remain visible")

        // 3. ⌘L then ⌘. (XCUITest does not deliver Esc; both use .cancelAction) returns to the page.
        app.typeKey("l", modifierFlags: .command)
        XCTAssertTrue(waitOrDump(field, timeout: 5, in: app), "⌘L should reopen addressField")
        XCTAssertTrue(waitOrDump(home, timeout: 5, in: app), "Home should reappear over the page")
        app.typeKey(".", modifierFlags: .command)
        XCTAssertTrue(waitForGone(field, timeout: 5), "⌘. should close addressField")
        XCTAssertTrue(waitForGone(home, timeout: 5), "⌘. should dismiss Home overlay")
        XCTAssertTrue(panel.exists, "AI panel must remain visible after ⌘.")

        // 4. Compact width (portrait): tapping browserTitle shows Home over the page.
        app.terminate()
        let compactApp = launch(sample + ["-dc-drawer-first-run", "-dc-seed-forums"], orientation: .portrait)
        let compactTitle = compactApp.buttons["browserTitle"]
        XCTAssertTrue(waitForBarItem(compactTitle, timeout: 15), "Compact barTitle did not appear")
        XCTAssertFalse(any(compactApp, "aiPanel").exists, "Portrait should use compact layout")
        tapBarItem(compactTitle)
        let compactField = compactApp.textFields["addressField"]
        XCTAssertTrue(waitOrDump(compactField, timeout: 5, in: compactApp), "Compact addressField did not appear")
        XCTAssertTrue(waitOrDump(any(compactApp, "home"), timeout: 5, in: compactApp), "Home should appear over the page in compact width")
        snapshot("ipad-compact-home-overlay")
        compactApp.buttons["addressCancel"].tap()
        XCTAssertTrue(waitForGone(compactField, timeout: 5), "Cancel should dismiss addressField in compact width")
    }

    /// "Remove…" from a pinned tile's context menu shows the dialog after the
    /// menu closes, and "Remove Forum" removes the tile.
    func testRemovingAPinnedForumFromItsContextMenu() throws {
        try skipUnlessPad("iPad context menu popover")
        let app = launch(["-dc-sample", "-dc-forums-home"], orientation: .landscapeLeft)
        let home = any(app, "home")
        XCTAssertTrue(waitOrDump(home, timeout: 20, in: app))
        let tiles = app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH 'siteTile-'"))
        let tile = tiles.firstMatch
        XCTAssertTrue(tile.waitForExistence(timeout: 10))
        let identifier = tile.identifier

        tile.press(forDuration: 1.2)
        let remove = app.buttons["Remove…"]
        XCTAssertTrue(waitOrDump(remove, timeout: 5, in: app), "The tile's context menu has no Remove….")
        snapshot("remove-context-menu")
        remove.tap()
        let confirm = app.buttons["Remove Site"]
        XCTAssertTrue(waitOrDump(confirm, timeout: 5, in: app), "The removal dialog did not appear.")
        snapshot("remove-dialog")
        confirm.tap()
        XCTAssertTrue(waitForGone(any(app, identifier), timeout: 5), "\(identifier) was not removed.")
    }

    private func assertElementWithinWindow(
        _ element: XCUIElement,
        in app: XCUIApplication,
        context: String,
        file: StaticString = #filePath,
        line: UInt = #line
    ) {
        let ok = wait(timeout: 5) {
            guard element.exists else { return false }
            let win = app.windows.firstMatch.frame
            let frame = element.frame
            return frame.width > 0
                && frame.minX >= win.minX - 1
                && frame.maxX <= win.maxX + 1
                && frame.minY >= win.minY - 1
                && frame.maxY <= win.maxY + 1
        }
        XCTAssertTrue(
            ok,
            "\(context): element frame \(element.frame) is outside window \(app.windows.firstMatch.frame)",
            file: file,
            line: line
        )
    }

    private func assertSplitBarInsidePageColumn(
        bar: XCUIElement,
        panel: XCUIElement,
        in app: XCUIApplication,
        file: StaticString = #filePath,
        line: UInt = #line
    ) {
        let ok = wait(timeout: 5) {
            guard bar.exists, panel.exists else { return false }
            let win = app.windows.firstMatch.frame
            let b = bar.frame
            let p = panel.frame
            return b.width > 0 && p.width > 0
                && b.minX >= win.minX - 1
                && b.maxX <= p.minX + 1
                && p.maxX <= win.maxX + 1
        }
        XCTAssertTrue(
            ok,
            "Split browser bar \(bar.frame) should sit strictly left of AI panel \(panel.frame) inside window \(app.windows.firstMatch.frame)",
            file: file,
            line: line
        )
    }

    private func snapshot(_ name: String) {
        let shot = XCUIScreen.main.screenshot()
        let attachment = XCTAttachment(screenshot: shot)
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
        if let directory = ProcessInfo.processInfo.environment["DC_SCREENSHOT_DIR"] {
            let device = UIDevice.current.name.replacingOccurrences(of: " ", with: "_")
            let url = URL(fileURLWithPath: directory).appendingPathComponent("\(device)-\(name).png")
            try? shot.pngRepresentation.write(to: url)
        }
    }
}
