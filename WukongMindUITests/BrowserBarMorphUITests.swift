import UIKit
import XCTest

/// The morphing bar over a real page: drag to the pill and back, the keyboard from a page field, the Voice dock,
/// going back without a Back button, the page menu, and the iPad split top bar. Progress, settling, geometry, short pages and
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

    /// The software keyboard is up and can be seen. A simulator that has seen a hardware keyboard may have it, but below the screen.
    private func expectKeyboardOnScreen(in app: XCUIApplication) {
        let keyboard = app.keyboards.firstMatch, window = app.windows.firstMatch.frame
        XCTAssertTrue(
            wait(timeout: 8) { keyboard.exists && keyboard.frame.minY < window.maxY },
            "No software keyboard came up on screen: \(keyboard.exists ? "\(keyboard.frame) in \(window)" : "none"). The simulator's AutomaticMinimizationEnabled must be off (scripts/check-ios-cloud.sh)."
        )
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

        let app = launch(["-dc-browse-debug", "-dc-bar-morph-fixture", "long", "-dc-bar", "automatic"])
        let webView = app.webViews.firstMatch
        XCTAssertTrue(webView.waitForExistence(timeout: Self.webKitLimit))

        let title = app.buttons["browserTitle"]
        let pill = app.buttons["browserChromeStrip"]
        let reload = app.buttons["browserReload"]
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
        XCTAssertFalse(reload.exists, "Side buttons are removed past p >= 0.5.")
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
    }

    /// While voice runs the bar is the same bar: same frames, same morph, and every button does what it did.
    func testVoiceLeavesTheBarAsItIs() throws {
        try skipUnlessPhone("The iPhone bar; the split bar is covered by the panel's tests.")
        let app = launch(["-dc-browse-debug", "-dc-bar-morph-fixture", "long", "-dc-bar", "automatic", "-dc-voice-fake"])
        let webView = app.webViews.firstMatch
        XCTAssertTrue(webView.waitForExistence(timeout: Self.webKitLimit))
        let title = app.buttons["browserTitle"], pill = app.buttons["browserChromeStrip"], ring = app.buttons["aiButton"]
        let atTop: (BarDebugSnapshot) -> Bool = { $0.maxOffsetY > 1500 && $0.isAtRest && $0.progress <= 0.001 }
        let collapsed: (BarDebugSnapshot) -> Bool = { $0.isAtRest && $0.progress >= 0.999 && $0.insetBottom == 0 }
        XCTAssertNotNil(waitForDebug(in: app, timeout: 15, where: atTop))
        XCTAssertTrue(waitForBarItem(ring))
        controlledDrag(on: webView, fromNormalizedY: 0.6, toNormalizedY: 0.3)
        XCTAssertNotNil(waitForDebug(in: app, timeout: 8, where: collapsed))
        let pillFrame = pill.frame
        pill.tap()
        XCTAssertNotNil(waitForDebug(in: app, timeout: 8) { $0.isAtRest && $0.progress <= 0.001 })
        // The wait above ends a thousandth before the end of the morph, which is a fraction of a point in the frames.
        XCTAssertTrue(waitUntilStill(any(app, "browserBar")), "The bar did not come to rest.")
        // Read after the round trip: until its first morph the name's accessibility frame leaves out its neighbours.
        let wholeFrame = any(app, "browserBar").frame, titleFrame = title.frame, ringFrame = ring.frame
        XCTAssertFalse(any(app, "voiceBand").exists)

        tapBarItem(ring)
        let band = any(app, "voiceBand")
        XCTAssertTrue(band.waitForExistence(timeout: 10), "No band around the bar.")
        XCTAssertTrue(wait(timeout: 5) { band.label.hasPrefix("listening") || band.label.hasPrefix("speaking") }, band.label)
        XCTAssertEqual(any(app, "browserBar").frame, wholeFrame)
        XCTAssertEqual(title.frame, titleFrame)
        XCTAssertEqual(ring.frame, ringFrame, "The chat button has the ring's place.")
        // `browserBar`'s frame leaves out the capsule's padding: the band is around that too.
        XCTAssertEqual(band.frame, wholeFrame.insetBy(dx: -6, dy: -6))
        let words = any(app, "voiceWords")
        XCTAssertTrue(words.waitForExistence(timeout: 5))
        XCTAssertLessThanOrEqual(words.frame.maxY, wholeFrame.minY, "The words are above the bar, not in it.")
        XCTAssertFalse(any(app, "browserBar").descendants(matching: .any)["voiceLine"].exists)

        // It scrolls into the pill and back, the band with it.
        controlledDrag(on: webView, fromNormalizedY: 0.6, toNormalizedY: 0.3)
        XCTAssertNotNil(waitForDebug(in: app, timeout: 8, where: collapsed), "The bar no longer morphs while talking.")
        XCTAssertEqual(pill.frame, pillFrame)
        XCTAssertEqual(band.frame.width, pillFrame.width, accuracy: 0.5, "\(band.frame) \(pillFrame)")
        // `pill` reaches 10 pt above what is drawn, for the finger.
        XCTAssertLessThanOrEqual(words.frame.maxY, band.frame.minY, "The words are above the pill.")
        pill.tap()
        XCTAssertNotNil(waitForDebug(in: app, timeout: 8) { $0.isAtRest && $0.progress <= 0.001 }, "A tap on the pill still opens the bar.")

        // The address, with voice still on.
        tapBarItem(title)
        XCTAssertTrue(app.textFields["addressField"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["addressVoice"].exists, "Nothing says that voice is on while the address is edited.")
        XCTAssertFalse(words.exists)
        app.buttons["addressCancel"].tap()
        XCTAssertTrue(band.waitForExistence(timeout: 5))

        // Over a page's keyboard the pill floats with the band.
        controlledDrag(on: webView, fromNormalizedY: 0.3, toNormalizedY: 0.7)
        let field = webView.textFields.firstMatch
        XCTAssertTrue(waitUntilStill(field), "The page did not come to rest.")
        field.tap()
        expectKeyboardOnScreen(in: app)
        // While the pill changes from the bar's place to the keyboard's there is none for a moment, and `frame` fails the test then.
        XCTAssertTrue(wait(timeout: 10) {
            guard let pill = try? pill.snapshot(), let keyboard = try? app.keyboards.firstMatch.snapshot() else { return false }
            return pill.frame.maxY <= keyboard.frame.minY
        }, "The pill is not above the keyboard.")
        XCTAssertTrue(band.exists)
        XCTAssertTrue(wait(timeout: 5) { words.exists && words.frame.maxY <= band.frame.minY }, "The words are behind the keyboard.")
    }

    /// Wukong stands on the bar's edge, goes down with it and never sideways; the bar is where it is without him.
    func testWukongStandsOnTheBarAndMovesNothing() throws {
        try skipUnlessPhone("The iPhone bar.")
        var bars: [[CGRect]] = []
        for showsHim in [true, false] {
            let app = launch(["-dc-browse-debug", "-dc-bar-morph-fixture", "long", "-dc-bar", "automatic", "-dc-voice-fake"] + (showsHim ? [] : ["-dc-no-wukong"]))
            let webView = app.webViews.firstMatch, ring = app.buttons["aiButton"]
            let band = any(app, "voiceBand"), wukong = any(app, "wukong"), words = any(app, "voiceWords")
            XCTAssertNotNil(waitForDebug(in: app, timeout: 15) { $0.maxOffsetY > 1500 && $0.isAtRest && $0.progress <= 0.001 })
            XCTAssertTrue(waitForBarItem(ring))
            tapBarItem(ring)
            XCTAssertTrue(wait(timeout: 10) { band.exists && band.label == "listening on" }, "Voice did not start.")
            let whole = any(app, "browserBar").frame
            XCTAssertTrue(words.waitForExistence(timeout: 5))
            XCTAssertLessThanOrEqual(words.frame.maxY, whole.minY + 1)
            XCTAssertEqual(wukong.waitForExistence(timeout: showsHim ? 5 : 1), showsHim)
            let place = showsHim ? wukong.frame : .zero
            if showsHim { XCTAssertEqual(place.maxY, band.frame.minY, accuracy: 1.5) }

            controlledDrag(on: webView, fromNormalizedY: 0.6, toNormalizedY: 0.3)
            XCTAssertNotNil(waitForDebug(in: app, timeout: 8) { $0.isAtRest && $0.progress >= 0.999 })
            bars.append([whole, band.frame])
            if showsHim {
                XCTAssertEqual(wukong.frame.minX, place.minX, accuracy: 0.5, "He went sideways.")
                XCTAssertEqual(wukong.frame.maxY, band.frame.minY, accuracy: 1.5)
            }
            app.terminate()
        }
        XCTAssertEqual(bars[0], bars[1])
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
        expectKeyboardOnScreen(in: app)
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
        expectKeyboardOnScreen(in: app)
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

    // MARK: Going back without a Back button

    /// The crawl fixture's page `number` is on screen.
    private func isShown(_ number: Int, in app: XCUIApplication) -> Bool {
        app.webViews.firstMatch.staticTexts.matching(label(contains: "CRAWL-MARKER-0\(number)")).firstMatch
            .waitForExistence(timeout: Self.webKitLimit)
    }

    /// Opens the crawl fixture and taps "Next page" until page `last` shows.
    private func launchCrawl(upTo last: Int) throws -> (app: XCUIApplication, server: FixtureSpaForumServer) {
        try requireSharedFileSystem()  // The crawl pages are read from the Mac's source tree.
        let server = FixtureSpaForumServer()
        try server.start()
        addTeardownBlock { server.stop() }
        let app = launch(["-dc-open", "\(server.baseURL)/crawl/page-01.html", "-dc-bar", "automatic"])
        XCTAssertTrue(isShown(1, in: app), "Page 01 did not finish loading.")
        for number in 1..<last {
            let next = app.webViews.firstMatch.links["Next page"].firstMatch
            XCTAssertTrue(next.waitForExistence(timeout: 10))
            next.tap()
            XCTAssertTrue(isShown(number + 1, in: app), "Next page did not load page \(number + 1).")
        }
        return (app, server)
    }

    /// A finger drawn in from a screen edge. A flick by default: a slow drag of XCUITest slows down before it lifts,
    /// and the web view then stays on its page (Safari too).
    private func swipe(
        in app: XCUIApplication, from start: CGFloat, to end: CGFloat, velocity: XCUIGestureVelocity = 2000
    ) {
        app.coordinate(withNormalizedOffset: CGVector(dx: start, dy: 0.5)).press(
            forDuration: 0.05,
            thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: end, dy: 0.5)),
            withVelocity: velocity,
            thenHoldForDuration: 0
        )
    }

    func testEdgeSwipesGoBackAndForward() throws {
        try skipUnlessPhone("The iPhone bar has no Back button; the edge swipe stands for it.")
        // The first edge swipe after a simulator starts can go unseen (1 of 20, always the first). So one is made in a
        // launch of its own, with no result asserted; the test itself swipes once each way.
        let (warmUp, _) = try launchCrawl(upTo: 2)
        swipe(in: warmUp, from: 0, to: 0.5)
        warmUp.terminate()

        let (app, _) = try launchCrawl(upTo: 2)
        XCTAssertFalse(app.buttons["browserBack"].exists, "The iPhone bar has no Back button.")
        swipe(in: app, from: 0, to: 0.5)
        XCTAssertTrue(isShown(1, in: app), "The swipe from the left edge did not go back.")
        swipe(in: app, from: 1, to: 0.5)
        XCTAssertTrue(isShown(2, in: app), "The swipe from the right edge did not go forward.")
    }

    /// Home over a page: its first row, the left edge swipe and the gold ring all lead back to that page.
    func testHomeOverAPageLeadsBackToThatPage() throws {
        try skipUnlessPhone("On iPad the bar keeps its Back button.")
        let (app, _) = try launchCrawl(upTo: 2)
        let home = any(app, "home")
        let row = app.buttons["homeBackToPage"]

        openForumsHomeFromSwitcher(in: app)
        XCTAssertTrue(row.waitForExistence(timeout: 10), "Home over a page has no row that leads back to it.")
        XCTAssertEqual(row.label, "Back to 127.0.0.1")
        captureIfRequested("home-over-page")
        row.tap()
        XCTAssertTrue(waitForGone(home, timeout: 5) && isShown(2, in: app), "The row did not lead back to the page.")

        openForumsHomeFromSwitcher(in: app)
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        swipe(in: app, from: 0, to: 0.2, velocity: 100)
        XCTAssertTrue(home.exists, "A short, slow swipe must not leave Home.")
        swipe(in: app, from: 0, to: 0.5)
        XCTAssertTrue(waitForGone(home, timeout: 5) && isShown(2, in: app), "The edge swipe did not lead back to the page.")

        openForumsHomeFromSwitcher(in: app)
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        let ring = app.buttons["aiButton"]
        XCTAssertTrue(waitForBarItem(ring))
        tapBarItem(ring)
        XCTAssertTrue(drawerState(in: app).waitForExistence(timeout: 10), "The ring on Home did not open the chat.")
        XCTAssertTrue(!home.exists && isShown(2, in: app), "The chat did not open over the page.")
    }

    func testPageMenuInsideTheAddressFieldListsPagesBothWaysAndReloadWorks() throws {
        try skipUnlessPhone("B2 covers the iPhone address field's page menu, reload, and back/forward history.")
        let (app, server) = try launchCrawl(upTo: 4)
        let webView = app.webViews.firstMatch
        let pageMenu = app.buttons["forumSwitcher"]
        let title = app.buttons["browserTitle"]
        let reload = app.buttons["browserReload"]
        let ai = app.buttons["aiButton"]
        XCTAssertTrue(waitForBarItem(title, timeout: 10))
        XCTAssertTrue(pageMenu.exists && reload.exists && ai.exists)

        // Page menu and Reload sit inside the address field, which now starts at the bar's left end.
        XCTAssertLessThan(pageMenu.frame.minX, 24, "The address field starts at the bar's left end.")
        XCTAssertLessThanOrEqual(pageMenu.frame.maxX, title.frame.minX + 1, "Page menu leads the domain inside the address field.")
        XCTAssertLessThanOrEqual(title.frame.maxX, reload.frame.minX + 1, "Reload trails the domain inside the address field.")
        XCTAssertLessThanOrEqual(reload.frame.maxX, ai.frame.minX + 1, "Reload sits inside the address field before Agent.")

        let menu = app.collectionViews.firstMatch
        func openMenu() {
            tapBarItem(pageMenu)
            XCTAssertTrue(menu.buttons["Forward"].waitForExistence(timeout: 5), "The page menu did not open.")
        }
        func pick(_ page: String) {
            let pages = menu.buttons["Pages before and after"]
            XCTAssertTrue(pages.waitForExistence(timeout: 5) && pages.isEnabled, "The page menu lists no pages.")
            pages.tap()
            let item = app.collectionViews.buttons.matching(label(contains: page)).firstMatch
            XCTAssertTrue(item.waitForExistence(timeout: 5), "\(page) is missing from the list.")
            item.tap()
        }

        // 1. The third page back, then one forward from the list, then the menu's own Back and Forward.
        openMenu()
        XCTAssertFalse(menu.buttons["Forward"].isEnabled, "Forward is disabled before going back.")
        pick("page 01")
        XCTAssertTrue(isShown(1, in: app), "The list did not go three pages back.")
        openMenu()
        XCTAssertFalse(menu.buttons["Back"].isEnabled, "Back is disabled on the first page.")
        pick("page 02")
        XCTAssertTrue(isShown(2, in: app), "The list did not go forward.")
        openMenu()
        menu.buttons["Back"].tap()
        XCTAssertTrue(isShown(1, in: app), "Back in the page menu did not go back.")
        openMenu()
        menu.buttons["Forward"].tap()
        XCTAssertTrue(isShown(2, in: app), "Forward in the page menu did not go forward.")

        // 2. Reload inside the address field reloads the page.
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

    /// The page's scripts: counted on the page menu's button, no longer on the ring, and listed from a row in the menu.
    func testScriptsOfThePageAreOnThePageMenu() throws {
        try skipUnlessPhone("On iPad the count stays on the panel button.")
        let app = launch(["-dc-bar-morph-fixture", "short", "-dc-scripts-sample", "manager"])
        let pageMenu = app.buttons["forumSwitcher"]
        XCTAssertTrue(waitForBarItem(pageMenu, timeout: 15))
        XCTAssertTrue(
            wait(timeout: 10) { (pageMenu.value as? String)?.hasSuffix("on this page") == true },
            "The page menu does not say the script count: \(pageMenu.value ?? "")"
        )
        XCTAssertFalse((app.buttons["aiButton"].value as? String ?? "").contains("script"), "The ring still says the scripts.")
        captureIfRequested("script-count")
        tapBarItem(pageMenu)
        let row = app.collectionViews.buttons.matching(label(contains: "Scripts on this page")).firstMatch
        XCTAssertTrue(row.waitForExistence(timeout: 5), "The page menu has no row for the page's scripts.")
        captureIfRequested("page-menu")
        row.tap()
        XCTAssertTrue(app.buttons["pageScriptsManage"].waitForExistence(timeout: 5), "The row did not open the page's scripts.")
        captureIfRequested("page-scripts")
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
