import UIKit
import XCTest

/// The morphing bar over a real page: drag to the pill and back, the keyboard from a page field, the Voice dock,
/// the page menu and Back's history, and the iPad split top bar. Progress, settling, geometry, short pages and
/// VoiceOver metadata are BrowserBarMorphTests.
final class BrowserBarMorphUITests: DCUITestCase {
    override var disablesAnimations: Bool { false }

    private struct BarDebugSnapshot {
        var progress: Double
        var displayProgress: Double
        var isMinimized: Bool
        var isAtRest: Bool
        var insetTop: Int
        var insetBottom: Int
        var adjustedBottom: Int
        var offsetY: Int
        var maxOffsetY: Int
        var minimizeCount: Int
        var expandCount: Int

        static func parse(_ raw: String) -> BarDebugSnapshot? {
            var values: [String: String] = [:]
            for token in raw.split(separator: " ") {
                let parts = token.split(separator: "=", maxSplits: 1)
                guard parts.count == 2 else { continue }
                values[String(parts[0])] = String(parts[1])
            }
            guard let p = values["p"].flatMap(Double.init),
                  let displayP = values["displayP"].flatMap(Double.init),
                  let minimized = values["minimized"].flatMap(Int.init),
                  let atRest = values["atRest"].flatMap(Int.init),
                  let insetBottom = values["insetBottom"].flatMap(Int.init),
                  let adjustedBottom = values["adjustedBottom"].flatMap(Int.init),
                  let offsetY = values["offsetY"].flatMap(Int.init),
                  let maxOffsetY = values["maxOffsetY"].flatMap(Int.init),
                  let minCount = values["minCount"].flatMap(Int.init),
                  let expCount = values["expCount"].flatMap(Int.init)
            else {
                return nil
            }
            let insetTop = values["insetTop"].flatMap(Int.init) ?? 0
            return BarDebugSnapshot(
                progress: p,
                displayProgress: displayP,
                isMinimized: minimized == 1,
                isAtRest: atRest == 1,
                insetTop: insetTop,
                insetBottom: insetBottom,
                adjustedBottom: adjustedBottom,
                offsetY: offsetY,
                maxOffsetY: maxOffsetY,
                minimizeCount: minCount,
                expandCount: expCount
            )
        }
    }

    private func debugSnapshot(in app: XCUIApplication) -> BarDebugSnapshot? {
        let element = any(app, "browserBarDebugState")
        guard element.exists else { return nil }
        return BarDebugSnapshot.parse(element.label)
    }

    private func waitForDebug(
        in app: XCUIApplication,
        timeout: TimeInterval = 10,
        where predicate: (BarDebugSnapshot) -> Bool
    ) -> BarDebugSnapshot? {
        var latest: BarDebugSnapshot?
        let matched = wait(timeout: timeout) {
            guard let snap = debugSnapshot(in: app) else { return false }
            latest = snap
            return predicate(snap)
        }
        return matched ? latest : nil
    }

    /// Performs a controlled vertical drag on the web view and holds at the end so `willDecelerate` is `false`.
    private func controlledDrag(
        on webView: XCUIElement,
        fromNormalizedY startY: CGFloat,
        toNormalizedY endY: CGFloat,
        holdDuration: TimeInterval = 0.35
    ) {
        let start = webView.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: startY))
        let end = webView.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: endY))
        start.press(
            forDuration: 0.06,
            thenDragTo: end,
            withVelocity: .default,
            thenHoldForDuration: holdDuration
        )
    }

    func testScrollingCollapsesToPillTapExpandsAndRestInsetsSwitch() throws {
        try skipUnlessPhone("B1 covers the iPhone morphing bar; iPad split bar collapse is B3.")

        let app = launch(["-dc-browse-debug", "-dc-bar-morph-fixture", "long", "-dc-bar", "automatic", "-dc-voice-fake"])
        let webView = app.webViews.firstMatch
        XCTAssertTrue(webView.waitForExistence(timeout: Self.webKitLimit))

        let title = app.buttons["browserTitle"]
        let pill = app.buttons["browserChromeStrip"]
        let back = app.buttons["browserBack"]
        let aiButton = app.buttons["aiButton"]

        guard let initial = waitForDebug(
            in: app,
            timeout: 15,
            where: { $0.maxOffsetY > 1500 && $0.isAtRest && $0.progress <= 0.001 }
        ) else {
            attachTree(app)
            XCTFail("Long fixture page did not settle in expanded state.")
            return
        }

        XCTAssertTrue(title.exists, "Expanded bar shows browserTitle.")
        XCTAssertFalse(pill.exists, "Expanded bar hides collapsed pill tap target.")
        XCTAssertEqual(initial.insetBottom, 86, "Web-view bottom inset is 86 at expanded rest.")
        XCTAssertEqual(initial.adjustedBottom, 86)

        // 1. Drag straight to collapsed (`p = 1`) without coasting: collapses to pill and switches inset to 0 at rest.
        controlledDrag(on: webView, fromNormalizedY: 0.68, toNormalizedY: 0.28)

        guard let collapsedAfterDrag = waitForDebug(
            in: app,
            timeout: 8,
            where: { $0.isAtRest && $0.progress >= 0.999 && $0.insetBottom == 0 }
        ) else {
            attachTree(app)
            XCTFail("Dragging down did not rest collapsed with insetBottom == 0.")
            return
        }

        XCTAssertTrue(pill.waitForExistence(timeout: 3), "Collapsed pill button exists.")
        XCTAssertTrue(pill.label.contains("news.example.org"), "Collapsed pill label names the domain: \(pill.label)")
        XCTAssertFalse(back.exists, "Side buttons are removed past p >= 0.5.")
        XCTAssertFalse(aiButton.exists, "Agent button is removed past p >= 0.5.")
        XCTAssertEqual(collapsedAfterDrag.insetBottom, 0)
        XCTAssertEqual(collapsedAfterDrag.adjustedBottom, 0)

        // 2. Drag straight back to expanded (`p = 0`) without coasting: switches inset back to 86 at rest.
        controlledDrag(on: webView, fromNormalizedY: 0.30, toNormalizedY: 0.70)

        guard let expandedAfterDrag = waitForDebug(
            in: app,
            timeout: 8,
            where: { $0.isAtRest && $0.progress <= 0.001 && $0.insetBottom == 86 }
        ) else {
            attachTree(app)
            XCTFail("Dragging straight back to expanded did not restore insetBottom == 86.")
            return
        }
        XCTAssertTrue(title.exists)
        XCTAssertFalse(pill.exists)
        XCTAssertEqual(expandedAfterDrag.insetBottom, 86)
        XCTAssertEqual(expandedAfterDrag.adjustedBottom, 86)

        // 3. Collapse again, then tap the pill: springs open and switches inset back to 86 at rest with no offset jump.
        controlledDrag(on: webView, fromNormalizedY: 0.68, toNormalizedY: 0.28)
        guard let collapsedBeforeTap = waitForDebug(in: app, timeout: 8, where: { $0.isAtRest && $0.progress >= 0.999 && $0.insetBottom == 0 }) else {
            attachTree(app)
            XCTFail("Second drag down did not rest collapsed.")
            return
        }
        XCTAssertTrue(pill.waitForExistence(timeout: 3))

        tapBarItem(pill)

        guard let expandedAfterTap = waitForDebug(
            in: app,
            timeout: 8,
            where: { $0.isAtRest && $0.progress <= 0.001 && $0.insetBottom == 86 }
        ) else {
            attachTree(app)
            XCTFail("Tapping the collapsed pill did not expand the bar and restore insetBottom == 86.")
            return
        }
        XCTAssertTrue(waitForBarItem(title, timeout: 5))
        XCTAssertTrue(aiButton.exists)
        XCTAssertFalse(pill.exists)
        XCTAssertEqual(expandedAfterTap.insetBottom, 86)
        XCTAssertEqual(expandedAfterTap.adjustedBottom, 86)
        XCTAssertLessThanOrEqual(
            abs(expandedAfterTap.offsetY - collapsedBeforeTap.offsetY),
            1,
            "Switching contentInset.bottom from 0 to 86 at rest must not jump the page offset."
        )

        // 4. Tapping `browserTitle` after morph cycles opens `addressField`; Cancel returns to the expanded bar.
        tapBarItem(title)
        let addressField = app.textFields["addressField"]
        let openedAddress = addressField.waitForExistence(timeout: 5)
        if !openedAddress { attachTree(app) }
        XCTAssertTrue(openedAddress, "Tapping browserTitle after morph opens addressField.")
        app.buttons["addressCancel"].tap()
        XCTAssertTrue(title.waitForExistence(timeout: 5))

        // 5. The Voice dock hides the bar and locks it expanded; closing Voice brings it back and unlocks scrolling.
        XCTAssertTrue(waitForBarItem(aiButton, timeout: 10))
        pressBarItem(aiButton, duration: 1.0)
        let voiceBar = any(app, "voiceBar")
        XCTAssertTrue(voiceBar.waitForExistence(timeout: 10), "The Voice Dock appeared.")
        XCTAssertTrue(waitForGone(title, timeout: 3), "The bar hides while the Voice Dock is shown.")
        let minimized = debugSnapshot(in: app)?.minimizeCount ?? 0
        let offset = debugSnapshot(in: app)?.offsetY ?? 0
        controlledDrag(on: webView, fromNormalizedY: 0.45, toNormalizedY: 0.15)
        guard let underVoice = waitForDebug(in: app, timeout: 6, where: { $0.isAtRest && $0.offsetY > offset + 60 }) else {
            attachTree(app)
            XCTFail("The page did not scroll under the Voice Dock.")
            return
        }
        XCTAssertEqual(underVoice.progress, 0, accuracy: 0.001, "Progress stays locked at 0 under the Voice Dock.")
        XCTAssertEqual(underVoice.minimizeCount, minimized, "Scrolling under the Voice Dock must not minimize the bar.")

        let voiceEnd = app.buttons["voiceEnd"]
        XCTAssertTrue(waitForHittable(voiceEnd))
        voiceEnd.tap()
        let voiceClose = app.buttons["voiceBarClose"]
        XCTAssertTrue(voiceClose.waitForExistence(timeout: 5))
        voiceClose.tap()
        XCTAssertTrue(waitForGone(voiceBar, timeout: 5))
        XCTAssertTrue(title.waitForExistence(timeout: 5), "The bar returns when the Voice Dock closes.")
        controlledDrag(on: webView, fromNormalizedY: 0.68, toNormalizedY: 0.32)
        XCTAssertTrue(pill.waitForExistence(timeout: 5), "Closing Voice unlocks the bar.")
    }

    func testPageFormKeyboardFreezesProgressAndKeepsRestBottomInset() throws {
        try skipUnlessPhone("Covers iPhone page-form keyboard safe-area isolation and progress freeze.")

        let app = launch(["-dc-browse-debug", "-dc-bar-morph-fixture", "long", "-dc-bar", "automatic"])
        let webView = app.webViews.firstMatch
        XCTAssertTrue(webView.waitForExistence(timeout: Self.webKitLimit))
        XCTAssertNotNil(waitForDebug(in: app, timeout: 15) { $0.maxOffsetY > 1500 && $0.isAtRest && $0.insetBottom == 86 })

        // 1. Focus top page form field while expanded (`p = 0`): keyboard height must NOT leak into `insetBottom` (stays 86).
        let topField = webView.textFields["Filter notes"]
        XCTAssertTrue(topField.waitForExistence(timeout: 10))
        topField.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 8), "Focusing a page input raises the system keyboard.")
        // The app has heard of the keyboard once the bar is gone.
        let hidBar = waitForGone(app.buttons["browserTitle"], timeout: 5)
        if !hidBar { attachTree(app) }
        XCTAssertTrue(hidBar, "Bottom bar hides under the page-form keyboard.")

        guard let expandedKeyboardSnap = debugSnapshot(in: app) else {
            XCTFail("Missing browserBarDebugState while page form keyboard is up.")
            return
        }
        XCTAssertEqual(expandedKeyboardSnap.progress, 0, accuracy: 0.001, "Progress stays frozen at 0 while keyboard is up.")
        XCTAssertEqual(expandedKeyboardSnap.insetBottom, 86, "Keyboard height must not leak into expandedBottomInset (expected 86, got \(expandedKeyboardSnap.insetBottom)).")
        // Dragging on the visible upper half of the page while keyboard is up keeps `p` frozen at 0 and `insetBottom` at 86.
        controlledDrag(on: webView, fromNormalizedY: 0.35, toNormalizedY: 0.14)
        if let afterFrozenDrag = debugSnapshot(in: app) {
            XCTAssertEqual(afterFrozenDrag.progress, 0, accuracy: 0.001, "Scrolling while page-form keyboard is up must not advance p.")
            XCTAssertEqual(afterFrozenDrag.insetBottom, 86)
        }

        // Dismiss WebKit's input focus via the accessory Done button or Enter key; bar returns expanded (`p = 0, insetBottom = 86`).
        let dismissPageKeyboard = {
            let accessoryDone = app.toolbars.buttons["Done"].firstMatch
            if accessoryDone.exists, accessoryDone.isHittable {
                accessoryDone.tap()
            } else {
                app.typeText("\n")
            }
        }
        dismissPageKeyboard()
        let restoredTitle = app.buttons["browserTitle"]
        XCTAssertTrue(restoredTitle.waitForExistence(timeout: 5), "Expanded bottom bar reappears after dismissing the page-form keyboard.")
        XCTAssertGreaterThan(restoredTitle.frame.minY, webView.frame.midY, "Restored bar sits at the bottom.")
        XCTAssertNotNil(waitForDebug(in: app, timeout: 5) { $0.isAtRest && $0.progress <= 0.001 && $0.insetBottom == 86 })

        // 2. Scrolling after dismiss proves `p` unfroze (`p = 1, insetBottom = 0`); focus mid-page form field and dismiss again.
        controlledDrag(on: webView, fromNormalizedY: 0.68, toNormalizedY: 0.32)
        let pill = app.buttons["browserChromeStrip"]
        XCTAssertTrue(pill.waitForExistence(timeout: 5), "Bar unfroze after keyboard dismiss and collapsed to pill on scroll.")
        XCTAssertNotNil(waitForDebug(in: app, timeout: 8) { $0.isAtRest && $0.progress >= 0.999 && $0.insetBottom == 0 })

        let midField = webView.textFields["Reply note"]
        XCTAssertTrue(midField.waitForExistence(timeout: 5))
        if midField.frame.minY < 60 || midField.frame.maxY > webView.frame.maxY - 120 {
            controlledDrag(on: webView, fromNormalizedY: 0.55, toNormalizedY: 0.40)
            XCTAssertNotNil(waitForDebug(in: app, timeout: 5) { $0.isAtRest })
        }
        midField.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 8), "Focusing mid-page input raises the keyboard.")
        let hidPill = waitForGone(pill, timeout: 5)
        if !hidPill { attachTree(app) }
        XCTAssertTrue(hidPill, "Collapsed bottom pill hides under the page-form keyboard.")
        if let collapsedKeyboardSnap = debugSnapshot(in: app) {
            XCTAssertEqual(collapsedKeyboardSnap.progress, 1.0, accuracy: 0.001)
            XCTAssertEqual(collapsedKeyboardSnap.insetBottom, 0, "Collapsed insetBottom stays 0 while keyboard is up.")
        }

        // Dismissing the mid-page keyboard restores the collapsed pill (`p = 1, insetBottom = 0`), and tapping it expands to `p = 0`.
        dismissPageKeyboard()
        XCTAssertTrue(pill.waitForExistence(timeout: 5), "Collapsed bottom pill reappears after dismissing the page-form keyboard.")
        XCTAssertGreaterThan(pill.frame.minY, webView.frame.midY)
        XCTAssertNotNil(waitForDebug(in: app, timeout: 5) { $0.isAtRest && $0.progress >= 0.999 && $0.insetBottom == 0 })

        tapBarItem(pill)
        XCTAssertTrue(restoredTitle.waitForExistence(timeout: 5), "Tapping restored pill expands the bar.")
        XCTAssertNotNil(waitForDebug(in: app, timeout: 5) { $0.isAtRest && $0.progress <= 0.001 && $0.insetBottom == 86 })
    }

    func testPageMenuInsideAddressFieldForwardInMenuAndBackLongPressAndReloadWorks() throws {
        try skipUnlessPhone("B2 covers the iPhone address field's page menu, reload, and back/forward history.")
        try requireSharedFileSystem()  // The crawl pages are read from the Mac's source tree.

        let server = FixtureSpaForumServer()
        try server.start()
        defer { server.stop() }

        let page1URL = "\(server.baseURL)/crawl/page-01.html"
        let app = launch(["-dc-open", page1URL, "-dc-bar", "automatic"])
        let webView = app.webViews.firstMatch
        XCTAssertTrue(webView.waitForExistence(timeout: Self.webKitLimit))
        XCTAssertTrue(
            webView.staticTexts.matching(label(contains: "CRAWL-MARKER-01")).firstMatch.waitForExistence(timeout: Self.webKitLimit),
            "Page 01 did not finish loading."
        )

        let back = app.buttons["browserBack"]
        let pageMenu = app.buttons["forumSwitcher"]
        let title = app.buttons["browserTitle"]
        let reload = app.buttons["browserReload"]
        let ai = app.buttons["aiButton"]

        XCTAssertTrue(waitForBarItem(title, timeout: 10))
        XCTAssertTrue(back.exists && pageMenu.exists && reload.exists && ai.exists)

        // Page menu and Reload sit strictly inside the address field between Back and Agent.
        XCTAssertLessThanOrEqual(back.frame.maxX, pageMenu.frame.minX + 1, "Page menu sits after Back.")
        XCTAssertLessThanOrEqual(pageMenu.frame.maxX, title.frame.minX + 1, "Page menu leads the domain inside the address field.")
        XCTAssertLessThanOrEqual(title.frame.maxX, reload.frame.minX + 1, "Reload trails the domain inside the address field.")
        XCTAssertLessThanOrEqual(reload.frame.maxX, ai.frame.minX + 1, "Reload sits inside the address field before Agent.")

        // 1. Page menu opens from inside the address field and exposes Forward (disabled before forward history).
        tapBarItem(pageMenu)
        let menuCollection = app.collectionViews.firstMatch
        XCTAssertTrue(menuCollection.waitForExistence(timeout: 5), "Tapping Page menu inside the address field did not open the menu.")
        let menuForward = menuCollection.buttons["Forward"]
        XCTAssertTrue(menuForward.waitForExistence(timeout: 5), "Forward is missing from the page menu.")
        XCTAssertFalse(menuForward.isEnabled, "Forward is disabled before going back.")
        dismissMenu(in: app)
        XCTAssertTrue(waitForGone(menuCollection, timeout: 5))

        // 2. Navigate to page 02, tap Back to return to page 01, then use Forward in the Page menu.
        let nextLink = webView.links["Next page"].firstMatch
        XCTAssertTrue(nextLink.waitForExistence(timeout: 10))
        nextLink.tap()
        XCTAssertTrue(
            webView.staticTexts.matching(label(contains: "CRAWL-MARKER-02")).firstMatch.waitForExistence(timeout: Self.webKitLimit),
            "Tapping Next page did not load page 02."
        )
        XCTAssertTrue(wait(timeout: 5) { back.isEnabled }, "Back enables after navigating to page 02.")

        tapBarItem(back)
        XCTAssertTrue(
            webView.staticTexts.matching(label(contains: "CRAWL-MARKER-01")).firstMatch.waitForExistence(timeout: Self.webKitLimit),
            "Tapping Back did not return to page 01."
        )
        XCTAssertTrue(wait(timeout: 5) { !back.isEnabled }, "Back disables at the start of history.")

        tapBarItem(pageMenu)
        XCTAssertTrue(menuForward.waitForExistence(timeout: 5))
        XCTAssertTrue(menuForward.isEnabled, "Forward in the page menu enables when forward history exists.")
        menuForward.tap()
        XCTAssertTrue(
            webView.staticTexts.matching(label(contains: "CRAWL-MARKER-02")).firstMatch.waitForExistence(timeout: Self.webKitLimit),
            "Tapping Forward in the page menu did not return to page 02."
        )

        // 3. Go back to page 01 again, then long-press Back (even while Back tap is disabled!) to go Forward from history.
        tapBarItem(back)
        XCTAssertTrue(
            webView.staticTexts.matching(label(contains: "CRAWL-MARKER-01")).firstMatch.waitForExistence(timeout: Self.webKitLimit)
        )
        pressBarItem(back, duration: 1.0)
        let historyMenu = app.collectionViews.firstMatch
        XCTAssertTrue(historyMenu.waitForExistence(timeout: 5), "Long-pressing Back did not open the history menu.")
        let forwardSection = historyMenu.descendants(matching: .any)["Forward"].firstMatch
        XCTAssertTrue(forwardSection.exists, "Back's long-press history menu has no Forward section.")
        let page2HistoryItem = historyMenu.buttons.matching(label(contains: "page 02")).firstMatch
        XCTAssertTrue(page2HistoryItem.waitForExistence(timeout: 5), "Page 02 is missing from Back's long-press Forward history.")
        page2HistoryItem.tap()
        XCTAssertTrue(
            webView.staticTexts.matching(label(contains: "CRAWL-MARKER-02")).firstMatch.waitForExistence(timeout: Self.webKitLimit),
            "Selecting Page 02 from Back's long-press Forward history did not navigate forward."
        )

        // 4. Open /threads/101 and verify the trailing Reload button inside the address field reloads the page.
        tapBarItem(title)
        let addressField = app.textFields["addressField"]
        XCTAssertTrue(addressField.waitForExistence(timeout: 5))
        addressField.typeText(server.thread101URL + "\n")
        XCTAssertTrue(webView.staticTexts["Load #1"].waitForExistence(timeout: Self.webKitLimit), "Initial thread load did not show Load #1.")
        let countBefore = server.requestCount(forPath: "/threads/101")

        XCTAssertTrue(waitForBarItem(reload, timeout: 5))
        tapBarItem(reload)
        XCTAssertTrue(webView.staticTexts["Load #2"].waitForExistence(timeout: Self.webKitLimit), "Tapping Reload inside the address field did not reload.")
        XCTAssertGreaterThanOrEqual(server.requestCount(forPath: "/threads/101"), countBefore + 1)
    }

    func testIPadSplitScrollingCollapsesTopBarToPillCentredOnPageColumnAndTapExpands() throws {
        try skipUnlessPad("B3 covers the iPad split morphing bar.")

        let app = launch(
            [
                "-dc-browse-debug",
                "-dc-bar-morph-fixture", "long",
                "-AppleInterfaceStyle", "Light"
            ],
            orientation: .landscapeLeft
        )
        let webView = app.webViews.firstMatch
        XCTAssertTrue(webView.waitForExistence(timeout: Self.webKitLimit))

        let window = app.windows.firstMatch
        let panel = any(app, "aiPanel")
        let panelTitle = any(app, "drawerTitle")
        let title = app.buttons["browserTitle"]
        let pill = app.buttons["browserChromeStrip"]
        let back = app.buttons["browserBack"]
        let forward = app.buttons["browserForward"]
        let menu = app.buttons["forumSwitcher"]
        let reload = app.buttons["browserReload"]
        let tabs = app.buttons["browserTabsButton"]
        let toggle = app.buttons["aiPanelToggle"]

        XCTAssertTrue(waitOrDump(panel, timeout: 15, in: app), "Landscape iPad starts with the side panel open.")
        XCTAssertTrue(panelTitle.exists)
        XCTAssertTrue(toggle.waitForExistence(timeout: 10))
        XCTAssertFalse(app.buttons["aiButton"].exists, "iPad split uses aiPanelToggle, not aiButton.")

        guard let initialOpen = waitForDebug(
            in: app,
            timeout: 15,
            where: { $0.maxOffsetY > 1500 && $0.isAtRest && $0.progress <= 0.001 && $0.insetTop == 58 }
        ) else {
            attachTree(app)
            XCTFail("iPad split long fixture did not settle expanded with insetTop == 58.")
            return
        }

        XCTAssertEqual(initialOpen.insetTop, 58)
        XCTAssertEqual(initialOpen.insetBottom, 0)
        XCTAssertTrue(title.exists, "Expanded split bar shows browserTitle.")
        XCTAssertTrue(back.exists)
        XCTAssertTrue(forward.exists)
        XCTAssertTrue(menu.exists)
        XCTAssertTrue(reload.exists)
        XCTAssertTrue(tabs.exists)
        XCTAssertFalse(pill.exists, "Expanded split bar hides browserChromeStrip.")
        XCTAssertLessThan(title.frame.minY, 90, "Expanded split bar sits at the top of the page column.")
        XCTAssertLessThanOrEqual(
            toggle.frame.maxX,
            panel.frame.minX + 2,
            "Expanded split bar stays inside the page column without overlapping the side panel."
        )

        // 1. Panel OPEN: scrolling down collapses the top bar to a 200 pt pill centred over the page column;
        //    the Agent panel on the right stays uncollapsed.
        controlledDrag(on: webView, fromNormalizedY: 0.65, toNormalizedY: 0.25)

        guard let collapsedOpen = waitForDebug(
            in: app,
            timeout: 8,
            where: { $0.isAtRest && $0.progress >= 0.999 && $0.isMinimized }
        ) else {
            attachTree(app)
            XCTFail("Scrolling down with panel open did not rest collapsed.")
            return
        }

        XCTAssertTrue(pill.waitForExistence(timeout: 3), "Collapsed pill appears at the top.")
        XCTAssertTrue(pill.label.contains("news.example.org"), "Collapsed pill announces domain: \(pill.label)")
        XCTAssertFalse(back.exists, "Back fades out and leaves layout past p >= 0.5.")
        XCTAssertFalse(forward.exists, "Forward fades out and leaves layout past p >= 0.5.")
        XCTAssertFalse(menu.exists, "Page menu fades out and leaves layout past p >= 0.5.")
        XCTAssertFalse(reload.exists, "Reload fades out and leaves layout past p >= 0.5.")
        XCTAssertFalse(tabs.exists, "Tabs button fades out and leaves layout past p >= 0.5.")
        XCTAssertFalse(toggle.exists, "Agent ring leaves layout when collapsed.")
        XCTAssertTrue(panel.exists, "Agent panel never collapses when the top bar collapses.")
        XCTAssertTrue(panelTitle.exists, "Agent panel keeps its header while the bar is collapsed.")
        XCTAssertEqual(collapsedOpen.insetTop, 58)
        XCTAssertEqual(collapsedOpen.insetBottom, 0)
        XCTAssertLessThan(pill.frame.minY, 80, "Collapsed pill sits just below the status bar.")
        XCTAssertEqual(pill.frame.width, 200, accuracy: 3, "iPad collapsed pill width is 200 pt.")
        XCTAssertEqual(
            pill.frame.midX,
            webView.frame.midX,
            accuracy: 3,
            "With panel open, collapsed pill is centred over the page column (webView.midX=\(webView.frame.midX)), not the full window (window.midX=\(window.frame.midX))."
        )
        XCTAssertLessThan(
            pill.frame.midX,
            window.frame.midX - 150,
            "Open side panel shifts the page column centre well left of the window centre."
        )

        // Tap the pill with the panel open: springs back to the expanded bar over the page column.
        let offsetBeforeOpenTap = collapsedOpen.offsetY
        tapBarItem(pill)

        guard let expandedAfterOpenTap = waitForDebug(
            in: app,
            timeout: 8,
            where: { $0.isAtRest && $0.progress <= 0.001 && !$0.isMinimized }
        ) else {
            attachTree(app)
            XCTFail("Tapping collapsed pill with panel open did not expand the top bar.")
            return
        }
        XCTAssertTrue(waitForBarItem(title, timeout: 5))
        XCTAssertTrue(toggle.exists)
        XCTAssertFalse(pill.exists)
        XCTAssertLessThanOrEqual(abs(expandedAfterOpenTap.offsetY - offsetBeforeOpenTap), 1, "Expanding top bar does not jump scroll offset.")

        // 2. Panel CLOSED: hide the side panel, verify full-width expanded bar, collapse to centred pill, and tap to expand.
        toggle.tap()
        XCTAssertTrue(waitForGone(panel, timeout: 5), "Tapping aiPanelToggle hides the side panel.")
        XCTAssertEqual(webView.frame.midX, window.frame.midX, accuracy: 3, "With panel closed, page column spans the full window.")

        controlledDrag(on: webView, fromNormalizedY: 0.65, toNormalizedY: 0.25)

        guard waitForDebug(
            in: app,
            timeout: 8,
            where: { $0.isAtRest && $0.progress >= 0.999 && $0.isMinimized }
        ) != nil else {
            attachTree(app)
            XCTFail("Scrolling down with panel closed did not rest collapsed.")
            return
        }

        XCTAssertTrue(pill.waitForExistence(timeout: 3))
        XCTAssertFalse(toggle.exists, "With panel hidden and bar collapsed, Agent ring is two taps away.")
        XCTAssertEqual(pill.frame.width, 200, accuracy: 3)
        XCTAssertEqual(
            pill.frame.midX,
            webView.frame.midX,
            accuracy: 3,
            "With panel closed, collapsed pill is centred over the full-width page column."
        )
        XCTAssertEqual(pill.frame.midX, window.frame.midX, accuracy: 3)

        // First tap expands the bar; second tap on the ring re-opens the Agent panel.
        tapBarItem(pill)
        XCTAssertNotNil(waitForDebug(in: app, timeout: 8) { $0.isAtRest && $0.progress <= 0.001 && !$0.isMinimized })
        XCTAssertTrue(waitForBarItem(toggle, timeout: 5))
        XCTAssertFalse(pill.exists)

        toggle.tap()
        XCTAssertTrue(panel.waitForExistence(timeout: 5), "Second tap on the ring opens the Agent panel.")
    }
}
