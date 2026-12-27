import UIKit
import XCTest

/// Real turns of the device (and, on iPad, a window the person makes narrower): after each one the bar stands where
/// a fresh launch in that position puts it, and nothing that was open is lost, doubled, cut off or answered.
/// Runs on every iPhone and iPad; the iPad turns between the iPhone bar (under 850 pt) and the split bar.
final class RotationUITests: RotationTestCase {
    // MARK: The bar

    func testTheFullBarAndThePillTurn() throws {
        let app = launchLong()
        let upright = settled(app)
        checkBar(upright, .full, "full-1-portrait")
        let side = turn(app, to: .landscapeLeft)
        checkBar(side, .full, "full-2-landscape")
        checkBar(turn(app, to: .landscapeRight), .full, "full-3-landscape-right")
        let back = turn(app, to: .portrait)
        checkBar(back, .full, "full-4-portrait")
        compare(back, upright, "Back in portrait")

        makePill(app, "portrait")
        let pill = settled(app)
        checkBar(pill, .pill, "pill-1-portrait")
        let sidePill = turn(app, to: .landscapeLeft)
        checkBar(sidePill, .pill, "pill-2-landscape")
        XCTAssertEqual(Double(sidePill.topPost ?? 0), Double(pill.topPost ?? 0), accuracy: 1, "The reader's place was lost.")
        let uprightPill = turn(app, to: .portrait)
        checkBar(uprightPill, .pill, "pill-3-portrait")
        XCTAssertEqual(Double(uprightPill.topPost ?? 0), Double(pill.topPost ?? 0), accuracy: 1, "The reader's place was lost on the way back.")
        turn(app, to: .landscapeLeft)
        tapBarItem(app.buttons["browserChromeStrip"])
        checkBar(settled(app) { $0.count("browserTitle") == 1 && $0.debugValue("atRest") == 1 }, .full, "pill-4-tapped-in-landscape")
        makePill(app, "landscape")
        checkBar(settled(app), .pill, "pill-5-shrunk-in-landscape")
        checkBar(turn(app, to: .portrait), .pill, "pill-6-portrait")

        app.terminate()
        let fresh = launchLong(.landscapeLeft)
        compare(side, settled(fresh), "In landscape")
        makePill(fresh, "fresh landscape")
        compare(sidePill, settled(fresh), "The pill in landscape")
    }

    /// A finger holds the bar half shrunk while the device turns.
    func testTurningWhileTheBarIsHalfShrunk() throws {
        for (start, end) in [(UIDeviceOrientation.portrait, UIDeviceOrientation.landscapeLeft), (.landscapeLeft, .portrait)] {
            let name = "half-to-\(end.isLandscape ? "landscape" : "portrait")"
            let app = launchLong(start)
            let height = app.webViews.firstMatch.frame.height
            turn(to: end) { drag(app, from: 0.6, to: 0.6 - 42 / height, hold: 5) }
            let seen = settled(app) { $0.isLandscape == end.isLandscape && $0.debugValue("atRest") == 1 }
            checkBar(seen, seen.count("browserChromeStrip") == 1 ? .pill : .full, name)
            app.terminate()
        }
    }

    // MARK: What is open over the page

    func testHomeOverAPageTurns() throws {
        let app = launchLong()
        openForumsHomeFromSwitcher(in: app)
        XCTAssertTrue(any(app, "home").waitForExistence(timeout: 10))
        let upright = settled(app)
        note("home-1-portrait", upright)
        for (index, orientation) in [UIDeviceOrientation.landscapeLeft, .portrait].enumerated() {
            let seen = turn(app, to: orientation)
            note("home-\(index + 2)", seen)
            XCTAssertEqual(seen.count("home"), 1, "Home after turn \(index + 1).")
            XCTAssertEqual(seen.count("browserBar"), 1, "The bar on Home after turn \(index + 1).")
            XCTAssertEqual(seen.frame("browserBar").midX, seen.window.midX, accuracy: 1.5)
            XCTAssertTrue(seen.window.contains(seen.frame("browserBar")))
            if index == 1 { compare(seen, upright, "Home back in portrait") }
        }
        turn(app, to: .landscapeLeft)
        // Split upright too (a large iPad): there the bar's Back leaves Home.
        let row = app.buttons[upright.count("browserBack") == 1 ? "browserBack" : "homeBackToPage"]
        XCTAssertTrue(row.exists && row.isHittable, "Home over a page lost its way back to the page.")
        row.tap()
        XCTAssertTrue(waitForGone(any(app, "home"), timeout: 5))
        let seen = settled(app)
        checkBar(seen, .full, "home-4-left")
        checkPlace(seen, 0, "home-4-left")
    }

    func testThePageMenuTurns() throws {
        let app = launchLong()
        let menu = app.buttons["forumSwitcher"]
        for (index, orientation) in [UIDeviceOrientation.landscapeLeft, .portrait].enumerated() {
            tapBarItem(menu)
            let row = app.collectionViews.buttons.firstMatch
            XCTAssertTrue(row.waitForExistence(timeout: 5), "The page menu did not open.")
            let seen = turn(app, to: orientation)
            note("menu-\(index + 1)-turned", seen)
            let stays = row.exists
            print("ROT| menu stays open: \(stays)")
            if stays { dismissMenu(in: app) }
            XCTAssertTrue(waitForGone(row, timeout: 5), "The page menu stays after the turn.")
            checkBar(settled(app), .full, "menu-\(index + 1)-closed")
        }
    }

    func testEditingTheAddressTurns() throws {
        let app = launchLong()
        tapBarItem(app.buttons["browserTitle"])
        let field = app.textFields["addressField"]
        XCTAssertTrue(field.waitForExistence(timeout: 8))
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 8))
        field.typeText("kept words")
        let upright = settled(app)
        note("edit-1-portrait", upright)
        for (index, orientation) in [UIDeviceOrientation.landscapeLeft, .portrait, .landscapeRight].enumerated() {
            let seen = turn(app, to: orientation)
            let name = "edit-\(index + 2)-turned"
            note(name, seen)
            XCTAssertEqual(seen.count("addressField"), 1, "\(name): the field.")
            XCTAssertEqual(seen.words["addressField"], "kept words", "\(name): the typed address.")
            XCTAssertEqual(seen.showsKeyboard, upright.showsKeyboard, "\(name): the keyboard came or went.")
            if seen.showsKeyboard {
                XCTAssertLessThanOrEqual(seen.frame("addressField").maxY, seen.keyboard.minY + 1, "\(name): the keyboard covers the field.")
            }
            XCTAssertTrue(seen.window.contains(seen.frame("addressField")) && seen.window.contains(seen.frame("addressCancel")), "\(name): cut off.")
            XCTAssertEqual(seen.count("browserBar"), 0, "\(name): the bar shows under the field.")
        }
        field.typeText("!")
        XCTAssertEqual(field.value as? String, "kept words!", "Typing goes on after a turn.")
        app.buttons["addressCancel"].tap()
        XCTAssertTrue(waitForGone(field, timeout: 5))
        let seen = settled(app) { $0.keyboard == .zero }
        checkBar(seen, .full, "edit-5-cancelled")
        checkPlace(seen, 0, "edit-5-cancelled")
        checkBar(turn(app, to: .portrait), .full, "edit-6-portrait")
    }

    /// A field of the page has the keyboard: the bar stays away until the keyboard goes.
    func testTypingInThePageTurns() throws {
        let app = launchLong()
        app.webViews.firstMatch.textFields["Filter notes"].tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 8))
        // The split bar stands at the top, out of the keyboard's way.
        let typesOnScreen = settled(app).showsKeyboard
        if usesDrawerLayout(app), typesOnScreen { XCTAssertTrue(waitForGone(app.buttons["browserTitle"], timeout: 5)) }
        for (index, orientation) in [UIDeviceOrientation.landscapeLeft, .portrait].enumerated() {
            let seen = turn(app, to: orientation)
            note("page-field-\(index + 1)-turned", seen)
            if isPhone || seen.window.width < 850, typesOnScreen {
                XCTAssertEqual(seen.count("browserBar") + seen.count("browserChromeStrip"), 0, "The bar shows over the page's keyboard.")
            }
        }
        app.typeText("\n")
        checkBar(settled(app) { $0.keyboard == .zero }, .full, "page-field-3-done")
    }

    func testTheDrawerTurns() throws {
        for detent in ["medium", "large"] {
            let app = launchLong()
            let ring = app.buttons["aiButton"]
            try XCTSkipIf(!isPhone && !ring.exists, "This iPad is split upright too: no drawer.")
            XCTAssertTrue(waitForBarItem(ring))
            tapBarItem(ring)
            XCTAssertTrue(drawerState(in: app).waitForExistence(timeout: 10))
            if detent == "large" { dragDrawer(in: app, to: 0.03) }
            let before = settled(app)
            note("drawer-\(detent)-1-portrait", before)
            XCTAssertEqual(before.words["drawerState"], "detent=\(detent)")
            let side = turn(app, to: .landscapeLeft)
            note("drawer-\(detent)-2-landscape", side)
            if isPhone {
                XCTAssertEqual(side.count("drawerState"), 1, "The drawer closed.")
                XCTAssertTrue(side.window.contains(side.frame("drawerHeader")), "The drawer's header is cut off.")
            } else if side.window.width >= 850 {
                XCTAssertEqual(side.count("aiPanel"), 1, "The panel takes the drawer's place.")
                XCTAssertEqual(side.count("drawerState"), 0, "The drawer is still up beside the panel.")
                checkBar(side, .full, "drawer-\(detent)-2-landscape-bar")
            }
            let back = turn(app, to: .portrait)
            note("drawer-\(detent)-3-portrait", back)
            if isPhone {
                XCTAssertEqual(back.words["drawerState"], "detent=\(detent)", "The drawer came back at another height.")
                XCTAssertEqual(back.frame("drawerHeader").minY, before.frame("drawerHeader").minY, accuracy: 2)
                turn(app, to: .landscapeLeft)
                // From the header's lower edge: on a small iPhone its middle is where Notification Center is pulled from.
                let header = any(app, "drawerHeader").coordinate(withNormalizedOffset: CGVector(dx: 0.08, dy: 0.9))
                header.press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.95)),
                             withVelocity: .fast, thenHoldForDuration: 0)
                XCTAssertTrue(waitForGone(drawerState(in: app), timeout: 5), "The drawer does not close in landscape.")
                checkBar(settled(app), .full, "drawer-\(detent)-4-closed-in-landscape")
            }
            app.terminate()
        }
    }

    func testTheTabOverviewTurns() throws {
        let app = launchLong()
        let tabs = app.buttons["browserTabsButton"]
        if !tabs.exists { openForumsHomeFromSwitcher(in: app) }
        XCTAssertTrue(tabs.waitForExistence(timeout: 5), "No Tabs button.")
        tapBarItem(tabs)
        XCTAssertTrue(any(app, "tabOverview").waitForExistence(timeout: 10))
        note("tabs-1-portrait", settled(app))
        for (index, orientation) in [UIDeviceOrientation.landscapeLeft, .portrait, .landscapeRight].enumerated() {
            let seen = turn(app, to: orientation)
            note("tabs-\(index + 2)-turned", seen)
            for id in ["tabOverview", "tabOverviewCard-t1", "tabOverviewDone", "tabOverviewNewTab"] {
                XCTAssertEqual(seen.count(id), 1, "tabs-\(index + 2): \(id) shows \(seen.count(id)) times.")
            }
            XCTAssertTrue(seen.window.contains(seen.frame("tabOverviewDone")) && seen.window.contains(seen.frame("tabOverviewNewTab")))
        }
        tapBarItem(app.buttons["tabOverviewDone"])
        XCTAssertTrue(waitForGone(any(app, "tabOverview"), timeout: 5))
        let seen = settled(app)
        note("tabs-5-done", seen)
        XCTAssertEqual(seen.count("browserBar"), 1)
        if app.webViews.firstMatch.exists, seen.count("home") == 0 { checkPlace(seen, 0, "tabs-5-done") }
    }

    /// Back and forward stay reachable, whichever bar the turn brings.
    func testBackAndForwardSurviveTurns() throws {
        try requireSharedFileSystem()
        let server = FixtureSpaForumServer()
        try server.start()
        defer { server.stop() }
        let app = launch(["-dc-open", "\(server.baseURL)/crawl/page-01.html", "-dc-bar", "automatic", "-dc-browse-debug"])
        func shows(_ number: Int) -> Bool {
            app.webViews.firstMatch.staticTexts.matching(label(contains: "CRAWL-MARKER-0\(number)")).firstMatch.waitForExistence(timeout: 15)
        }
        XCTAssertTrue(shows(1))
        app.webViews.firstMatch.links["Next page"].firstMatch.tap()
        XCTAssertTrue(shows(2))
        func go(_ way: String) {
            let button = app.buttons[way == "Back" ? "browserBack" : "browserForward"]
            if button.exists { button.tap(); return }
            tapBarItem(app.buttons["forumSwitcher"])
            let item = app.collectionViews.buttons[way].firstMatch
            XCTAssertTrue(item.waitForExistence(timeout: 5) && item.isEnabled, "\(way) is not on the page menu.")
            item.tap()
        }
        turn(app, to: .landscapeLeft)
        XCTAssertTrue(shows(2), "The turn lost the page.")
        go("Back")
        XCTAssertTrue(shows(1), "Back in landscape.")
        turn(app, to: .portrait)
        go("Forward")
        XCTAssertTrue(shows(2), "Forward in portrait.")
        go("Back")
        XCTAssertTrue(shows(1), "Back in portrait.")
        turn(app, to: .landscapeLeft)
        go("Forward")
        XCTAssertTrue(shows(2), "Forward in landscape.")
        note("history-landscape", settled(app))
    }

    /// The split bar's inset is the page's top; a finger may still stop anywhere, also with the page half under the bar.
    func testAFingerScrollsUnderTheSplitBar() throws {
        try skipUnlessPad("Only the split bar stands over the page's top.")
        let app = launchLong(.landscapeLeft)
        let page = app.webViews.firstMatch
        let start = page.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.6))
        start.press(forDuration: 0.06, thenDragTo: start.withOffset(CGVector(dx: 0, dy: -50)), withVelocity: XCUIGestureVelocity(rawValue: 60), thenHoldForDuration: 0.4)
        let little = settled(app) { $0.debugValue("atRest") == 1 }
        note("finger-1-a-little", little)
        XCTAssertTrue((20...58).contains(little.debugValue("offsetY") ?? 0), "The page did not stay where the finger left it: \(little.debug)")
        makePill(app, "finger")
        checkBar(settled(app), .pill, "finger-2-pill")
        for _ in 0..<6 where look(app).debugValue("offsetY") != 0 { page.swipeDown() }
        let top = settled(app) { $0.debugValue("atRest") == 1 }
        checkBar(top, .full, "finger-3-top")
        checkPlace(top, 0, "finger-3-top")
    }

    // MARK: iPad windows

    /// The person drags the window's corner.
    private func drag(_ app: XCUIApplication, cornerTo x: CGFloat, _ y: CGFloat) -> Look {
        let window = app.windows.firstMatch.frame
        let system = XCUIApplication(bundleIdentifier: "com.apple.springboard").coordinate(withNormalizedOffset: .zero)
        system.withOffset(CGVector(dx: window.maxX - 6, dy: window.maxY - 6)).press(
            forDuration: 0.15, thenDragTo: system.withOffset(CGVector(dx: x, dy: y)), withVelocity: .default, thenHoldForDuration: 0.1
        )
        return settled(app) { $0.window != window }
    }

    /// Narrow enough for the iPhone bar, then wide again, with and without a call.
    func testAWindowMadeNarrowSwapsTheBarAndBack() throws {
        try skipUnlessPad("iPad windows")
        for voice in [false, true] {
            let app = launchLong(.landscapeLeft, extra: voice ? ["-dc-voice-fake"] : [])
            if voice {
                tapBarItem(app.buttons.matching(identifier: "voiceButton").firstMatch)
                let mute = app.buttons["drawerVoiceMute"], band = any(app, "voiceBand")
                XCTAssertTrue(wait(timeout: 10) { band.exists && band.label == "listening on" }, "Voice did not start.")
                // A muted call does not end by itself while the window changes.
                mute.tap()
                XCTAssertTrue(wait(timeout: 5) { band.label == "listening muted" }, "Not muted.")
            }
            let screen = settled(app).window
            for (name, share) in [("narrower", 0.75), ("narrowest", 0.55), ("split", 0.92), ("wide", 1)] {
                let seen = drag(app, cornerTo: screen.width * share - 4, share == 1 ? screen.height - 4 : screen.height - 30)
                let place = "window-\(voice ? "voice-" : "")\(name)"
                checkBar(seen, .full, place)
                checkPlace(seen, 0, place)
                XCTAssertEqual(seen.window.width >= 850, share > 0.8, "\(place): \(seen.window)")
                if voice {
                    XCTAssertEqual(seen.count("voiceBand"), 1, "\(place): bands.")
                    XCTAssertEqual(seen.words["voiceBand"], "listening muted", "\(place): the call changed.")
                    if seen.window.width < 850 {
                        XCTAssertEqual(seen.count("wukong"), 1, "\(place): Wukong.")
                        XCTAssertEqual(seen.frame("wukong").maxY, seen.frame("voiceBand").minY, accuracy: 1.5, "\(place): Wukong left the bar.")
                    }
                }
            }
            app.terminate()
        }
    }
}
