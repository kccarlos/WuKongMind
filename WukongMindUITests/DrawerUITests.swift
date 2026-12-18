import UIKit
import XCTest

/// The iPhone AI drawer on sample data (`-dc-sample`, a topic page): every
/// kind of root presentation shows over it and the drawer comes back at the
/// same height; the swipe rules (down from medium closes it; from large a
/// slow drag stops at medium, a flick closes it); the hint row over the bar.
/// The height comes from the DEBUG `drawerState` element; `-dc-test-present`
/// triggers the presentation.
final class DrawerUITests: DCUITestCase {
    private let sample = ["-dc-sample", "-dc-page-state", "topic"]
    private var animated = false
    override var disablesAnimations: Bool { !animated }

    override func setUpWithError() throws {
        try super.setUpWithError()
        animated = false
    }

    private func captureAuditScreen(_ name: String, in app: XCUIApplication) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    func testFirstRunHintHasAnOpaqueReadingSurface() throws {
        try skipUnlessPhone("Drawer hint surface")
        let server = FixtureWordPressServer()
        server.pageStyle = "background: #00ff00; min-height: 5000px"
        try server.start()
        defer { server.stop() }
        let app = launch(["-dc-sample", "-dc-open", server.postURL, "-dc-drawer-first-run",
                          "-dc-no-summary", "-AppleInterfaceStyle", "Light"])
        XCTAssertTrue(app.webViews.staticTexts["Sample Cards"].waitForExistence(timeout: 20))
        let hint = any(app, "dockHintRow")
        XCTAssertTrue(hint.waitForExistence(timeout: 10))
        let screenshot = app.screenshot()
        captureAuditScreen("base-hint-over-colored-page", in: app)
        let image = try XCTUnwrap(screenshot.image.cgImage)
        let scale = CGFloat(image.width) / app.windows.firstMatch.frame.width
        let frame = hint.frame
        let strip = CGRect(x: frame.minX + frame.width * 0.25, y: frame.minY + 5,
                           width: frame.width * 0.5, height: 3)
        let crop = try XCTUnwrap(image.cropping(to: CGRect(
            x: strip.minX * scale, y: strip.minY * scale,
            width: strip.width * scale, height: strip.height * scale).integral))
        var pixels = [UInt8](repeating: 0, count: crop.width * crop.height * 4)
        pixels.withUnsafeMutableBytes { bytes in
            let context = CGContext(data: bytes.baseAddress, width: crop.width, height: crop.height,
                bitsPerComponent: 8, bytesPerRow: crop.width * 4,
                space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
            context?.draw(crop, in: CGRect(x: 0, y: 0, width: crop.width, height: crop.height))
        }
        let greenLeak = (0..<(crop.width * crop.height)).map {
            max(0, Int(pixels[$0 * 4 + 1]) - Int(pixels[$0 * 4]))
        }.reduce(0, +)
        XCTAssertLessThan(Double(greenLeak) / Double(crop.width * crop.height), 5,
                          "Page colors and text must not bleed into the first-run hint")
    }

    func testFirstRunHintLayout() throws {
        let app = launch(sample + ["-dc-drawer-first-run", "-dc-no-summary"])
        // The hint is the drawer's dock; the split layout (iPad landscape) has none.
        if !usesDrawerLayout(app) { throw XCTSkip("The first-run hint belongs to the drawer layout.") }
        XCTAssertTrue(app.buttons["dockHintText"].waitForExistence(timeout: 20))
        XCTAssertTrue(app.webViews.staticTexts.matching(label(contains: "forum_team")).firstMatch.waitForExistence(timeout: 30))
        captureAuditScreen("base-drawer-nosummary-hint", in: app)
    }

    func testAccessibilityDrawerKeepsTitleAndComposerReadable() throws {
        try skipUnlessPhone("Drawer accessibility layout")
        for detent in ["medium", "large"] {
            let app = launch(sample + ["-dc-drawer-detent", detent,
                "-UIPreferredContentSizeCategoryName", UIContentSizeCategory.accessibilityExtraExtraExtraLarge.rawValue])
            XCTAssertTrue(drawerState(in: app).waitForExistence(timeout: 20))
            XCTAssertTrue(wait(timeout: 5) { drawerState(in: app).label == "detent=\(detent)" })
            let title = any(app, "drawerTitle")
            let field = app.textViews["agentPromptInput"]
            XCTAssertTrue(field.waitForExistence(timeout: 5))
            let shot = XCTAttachment(screenshot: app.screenshot())
            shot.name = "ax5-drawer-summary-\(detent)"
            shot.lifetime = .keepAlways
            add(shot)
            let font = UIFont.preferredFont(forTextStyle: .headline, compatibleWith:
                UITraitCollection(preferredContentSizeCategory: .accessibilityExtraExtraExtraLarge))
            let titleWidth = (title.label as NSString).size(withAttributes: [.font: font]).width
            // The system's floating medium sheet scales its content down slightly.
            let scale: CGFloat = detent == "medium" ? 0.94 : 1
            XCTAssertGreaterThanOrEqual(title.frame.width, titleWidth * scale - 2, "Header title must fit without truncation")
            XCTAssertGreaterThanOrEqual(field.frame.width, 180, "AX5 field must keep room to read and edit a question")
            XCTAssertGreaterThanOrEqual(app.buttons["composerMic"].frame.width, 44 * scale)
            if detent == "large" {
                any(app, "summaryDetails").coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
                let metadata = app.staticTexts.matching(label(contains: "88 posts")).firstMatch
                XCTAssertTrue(metadata.waitForExistence(timeout: 5))
                XCTAssertTrue(metadata.label.contains("Kept"))
                captureAuditScreen("ax5-summary-details", in: app)
                app.buttons["assistantMoreMenu"].tap()
                let model = app.buttons.matching(label(contains: "Model")).firstMatch
                XCTAssertTrue(model.waitForExistence(timeout: 5), "Model submenu stays available in More at accessibility sizes")
                captureAuditScreen("ax5-model-overflow", in: app)
            }
        }
    }

    func testTypingFollowUpKeepsSummaryPosition() throws {
        let app = launch(sample)
        XCTAssertTrue(waitOrDump(any(app, "askBox"), timeout: 20, in: app))
        dragDrawer(in: app, to: 0.08)
        let marker = app.buttons["retrySummary"].firstMatch
        XCTAssertTrue(marker.waitForExistence(timeout: 5))
        let field = app.textViews["agentPromptInput"]
        // Measured from the conversation's own top: the iPad's floating sheet moves with the keyboard.
        let scroll = any(app, "agentScroll")
        func offset() -> CGFloat { marker.frame.minY - scroll.frame.minY }
        focus(field)
        let before = offset()
        field.typeText("Follow-up with more details")
        XCTAssertEqual(offset(), before, accuracy: 2, "Typing must not scroll the summary")
    }

    /// The scroll-to-bottom button floats over the text: the scroll view keeps its full
    /// height and the button sits inside it (no band of its own above the suggestions).
    func testScrollToBottomButtonFloatsOverTheConversation() throws {
        let app = launch(sample)
        XCTAssertTrue(waitOrDump(any(app, "askBox"), timeout: 20, in: app))
        dragDrawer(in: app, to: 0.08)
        let field = app.textViews["agentPromptInput"].firstMatch
        type("Follow up", into: field)
        app.buttons["agentSendButton"].tap()
        XCTAssertTrue(any(app, "agentUserMessage").waitForExistence(timeout: 10))
        let scroll = any(app, "agentScroll")
        XCTAssertTrue(scroll.waitForExistence(timeout: 5))
        let jump = app.buttons["chatScrollToBottom"]
        for _ in 0..<4 where !jump.exists { scroll.swipeDown() }
        XCTAssertTrue(jump.waitForExistence(timeout: 5), "No scroll-to-bottom button after scrolling up")
        XCTAssertLessThan(jump.frame.width, 60, "The button must be only the round control")
        XCTAssertLessThanOrEqual(jump.frame.maxY, scroll.frame.maxY + 1)
        XCTAssertGreaterThan(jump.frame.minY, scroll.frame.maxY - 80, "The button floats at the scroll view's bottom edge")
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = "jump-button"
        shot.lifetime = .keepAlways
        add(shot)
    }

    func testReturnSendsFromTheKeyboard() throws {
        let app = launch(sample)
        XCTAssertTrue(waitOrDump(any(app, "askBox"), timeout: 20, in: app))
        dragDrawer(in: app, to: 0.08)
        let field = app.textViews["agentPromptInput"].firstMatch
        type("Follow up\n", into: field)
        XCTAssertTrue(any(app, "agentUserMessage").waitForExistence(timeout: 10))
    }

    func testALongPromptIsCutAndShowAllOpensIt() throws {
        let app = launch(["-dc-browser-agent-fixture-page", "-dc-browser-agent-demo", "recorded",
                          "-dc-drawer-detent", "large"])
        showAssistant(in: app)
        XCTAssertTrue(any(app, "agentUserMessage").waitForExistence(timeout: 30))
        let field = app.textViews["agentPromptInput"].firstMatch
        XCTAssertTrue(waitForHittable(field))
        type(String(repeating: "word ", count: 420) + "end", into: field)
        app.buttons["agentSendButton"].tap()
        let showAll = app.buttons["agentUserMessageShowAll"]
        XCTAssertTrue(showAll.waitForExistence(timeout: 20))
        for _ in 0..<4 where !showAll.isHittable { any(app, "agentScroll").swipeDown() }
        showAll.tap()
        XCTAssertTrue(app.buttons["Done"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label ENDSWITH 'word end'")).firstMatch.waitForExistence(timeout: 10))
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = "show-all"
        shot.lifetime = .keepAlways
        add(shot)
        app.buttons["Done"].tap()
        XCTAssertTrue(wait(timeout: 10) { !app.buttons["Done"].exists })
    }

    func testNewConversationHeaderButtonClearsConversation() throws {
        let app = launch(["-dc-browser-agent-fixture-page", "-dc-browser-agent-demo", "recorded",
                          "-dc-drawer-detent", "large"])
        showAssistant(in: app)
        let button = app.buttons["agentNewConversationHeader"]
        XCTAssertTrue(button.waitForExistence(timeout: 20))
        XCTAssertTrue(any(app, "agentUserMessage").waitForExistence(timeout: 30))
        XCTAssertTrue(button.isEnabled)
        button.tap()
        XCTAssertTrue(wait(timeout: 10) { !any(app, "agentUserMessage").exists })
        XCTAssertFalse(button.isEnabled)
        XCTAssertTrue(any(app, "agentEmptyState").exists)
    }

    func testJumpToBottomDuringDeceleration() throws {
        let app = launch(["-dc-browser-agent-fixture-page", "-dc-browser-agent-demo", "recorded",
                          "-dc-drawer-detent", "large"])
        showAssistant(in: app)
        let status = any(app, "agentStatusLine")
        let input = app.textViews["agentPromptInput"].firstMatch
        let send = app.buttons["agentSendButton"].firstMatch
        // Fill the conversation until it scrolls.
        for _ in 0..<5 {
            XCTAssertTrue(wait(timeout: 40) { status.exists && status.label.contains("Done ·") })
            XCTAssertTrue(input.waitForExistence(timeout: 10))
            type("Another step please", into: input)
            XCTAssertTrue(send.waitForExistence(timeout: 5))
            send.tap()
        }
        XCTAssertTrue(wait(timeout: 40) { status.exists && status.label.contains("Done ·") })
        let scroll = any(app, "agentScroll")
        let jump = app.buttons["chatScrollToBottom"]
        // A short drag scrolls up a little; a swipe to the top would pull the whole drawer down.
        let from = scroll.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.45))
        let to = scroll.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.65))
        for _ in 0..<6 where !jump.exists {
            from.press(forDuration: 0.05, thenDragTo: to, withVelocity: .fast, thenHoldForDuration: 0)
        }
        XCTAssertTrue(jump.waitForExistence(timeout: 5))
        // The tap lands while the momentum of the last drag may still run.
        jump.tap()
        XCTAssertTrue(wait(timeout: 5) { !jump.exists }, "Tapping while momentum continues must reach the bottom")
        // VoiceOver / accessibility order across the LazyVStack -> eager newest-run seam stays top-to-bottom.
        let orderedYs = app.staticTexts.matching(identifier: "agentUserMessage")
            .allElementsBoundByIndex.filter { $0.frame.height > 0 }.map(\.frame.minY)
        XCTAssertGreaterThanOrEqual(orderedYs.count, 2)
        XCTAssertTrue(zip(orderedYs, orderedYs.dropFirst()).allSatisfy { $0 < $1 }, "Out-of-order prompt Ys: \(orderedYs)")
    }

    /// A Settings page request (Start a Voice Chat without voice set up).
    func testSettingsRequestShowsOverTheDrawer() throws {
        let app = try launchWithDrawer(presenting: "settings", at: "large")
        let page = app.navigationBars["Voice"]
        XCTAssertTrue(waitOrDump(page, timeout: 20, in: app), "Settings › Voice did not show over the drawer.")
        tapNavigationBack(in: app)
        let done = app.navigationBars["Settings"].buttons["Done"]
        XCTAssertTrue(done.waitForExistence(timeout: 10))
        done.tap()
        assertDrawer(at: "large", in: app, after: page)
    }

    /// A full-screen cover (the DEBUG Settings cover stands in for the
    /// walkthrough and the Terms of Use).
    func testFullScreenCoverShowsOverTheDrawer() throws {
        let app = try launchWithDrawer(presenting: "cover", at: "medium")
        let done = app.buttons["debugSettingsDone"]
        XCTAssertTrue(waitOrDump(done, timeout: 20, in: app), "The cover did not show over the drawer.")
        done.tap()
        assertDrawer(at: "medium", in: app, after: done)
    }

    /// `presentedError`: the root alert.
    func testErrorAlertShowsOverTheDrawer() throws {
        let app = try launchWithDrawer(presenting: "error", at: "medium")
        let alert = app.alerts["WukongMind"]
        XCTAssertTrue(waitOrDump(alert, timeout: 20, in: app), "The error alert did not show over the drawer.")
        XCTAssertTrue(alert.staticTexts["Test error"].exists)
        alert.buttons["OK"].tap()
        assertDrawer(at: "medium", in: app, after: alert)
    }

    /// A root sheet closed while the drawer waits to come back (asked for
    /// under the sheet): the drawer comes back, and a root alert still shows
    /// (the drawer never ends up half presented with neither host active).
    func testClosingARootSheetWhileTheDrawerIsPendingBringsItBack() throws {
        let app = try launchWithDrawer(presenting: "pending-drawer", at: "medium")
        let page = app.navigationBars["Voice"]
        XCTAssertTrue(waitOrDump(page, timeout: 20, in: app), "Settings › Voice did not show.")
        tapNavigationBack(in: app)
        let done = app.navigationBars["Settings"].buttons["Done"]
        XCTAssertTrue(done.waitForExistence(timeout: 10))
        done.tap()
        let state = drawerState(in: app)
        XCTAssertTrue(waitOrDump(state, timeout: 15, in: app), "The pending drawer did not come back.")
        let alert = app.alerts["WukongMind"]
        XCTAssertTrue(waitOrDump(alert, timeout: 20, in: app), "The root alert did not show after the drawer came back.")
        alert.buttons["OK"].tap()
        XCTAssertTrue(waitForGone(alert, timeout: 10))
    }

    /// A drawer presentation that never reports its content (as when UIKit
    /// drops it) falls back after the watchdog: the root alert still shows
    /// and the drawer comes up.
    func testADroppedDrawerPresentationDoesNotBlockAlerts() throws {
        try skipUnlessPhone("The AI drawer is an iPhone behavior.")
        let app = launch(sample + ["-dc-drawer-drop-first", "-dc-test-present", "error", "-dc-test-present-after", "8"])
        let alert = app.alerts["WukongMind"]
        XCTAssertTrue(waitOrDump(alert, timeout: 30, in: app), "The root alert was blocked by a dropped drawer.")
        XCTAssertTrue(alert.staticTexts["Test error"].exists)
        alert.buttons["OK"].tap()
        XCTAssertTrue(drawerState(in: app).waitForExistence(timeout: 10), "The drawer did not come up.")
    }

    /// Two heights, no peek: the AI button opens the drawer at medium and a
    /// swipe down from medium closes it; from large a slow drag stops at
    /// medium and a flick closes it.
    func testSwipingDownClosesTheDrawer() throws {
        try skipUnlessPhone("The AI drawer is an iPhone behavior.")
        // Interactive sheet detent settlement (slow drag from large stopping at medium)
        // relies on UIKit's sheet animation physics; `-dc-no-animations` disables it.
        animated = true
        let app = launch(sample)
        let state = drawerState(in: app)
        XCTAssertTrue(waitOrDump(state, timeout: 20, in: app), "The sample did not open the drawer.")
        XCTAssertTrue(wait(timeout: 5) { state.label == "detent=medium" }, "Got \(state.label).")

        dragDrawer(in: app, to: 0.99)
        XCTAssertTrue(waitForGone(state, timeout: 5), "A swipe down from medium must close the drawer.")

        let button = app.buttons["aiButton"]
        XCTAssertTrue(waitForBarItem(button, timeout: 10), "The bar's AI button is missing.")
        tapBarItem(button)
        XCTAssertTrue(state.waitForExistence(timeout: 10))
        XCTAssertTrue(wait(timeout: 5) { state.label == "detent=medium" }, "The AI button opens the drawer at medium.")

        dragDrawer(in: app, to: 0.08)
        XCTAssertTrue(wait(timeout: 5) { state.label == "detent=large" }, "Got \(state.label), wanted large.")
        dragDrawer(in: app, to: 0.55)
        XCTAssertTrue(wait(timeout: 5) { state.exists && state.label == "detent=medium" },
                      "A slow drag down from large must stop at medium; got \(state.exists ? state.label : "closed").")

        dragDrawer(in: app, to: 0.08)
        XCTAssertTrue(wait(timeout: 5) { state.label == "detent=large" }, "Got \(state.label), wanted large.")
        flickDrawer(in: app)
        XCTAssertTrue(waitForGone(state, timeout: 5), "A flick down from large must close the drawer.")
        XCTAssertTrue(waitForBarItem(button, timeout: 10), "The bar did not come back.")
    }

    /// The first topic opened: the drawer stays closed and the hint row
    /// over the bar has the "Summarize this thread?" tip. Its text opens the
    /// drawer at medium (and the tip has done its job); its button opens it
    /// and starts the summary (the DEBUG fake summary).
    func testTheHintRowOpensTheDrawerAndItsButtonSummarizes() throws {
        try skipUnlessPhone("The AI drawer is an iPhone behavior.")
        let args = sample + ["-dc-drawer-first-run", "-dc-no-summary", "-dc-fake-summary"]
        var app = launch(args)
        var state = drawerState(in: app)
        let text = app.buttons["dockHintText"]
        XCTAssertTrue(waitOrDump(text, timeout: 20, in: app), "The first topic shows no hint row.")
        XCTAssertFalse(state.exists, "The first topic must not open the drawer.")
        XCTAssertEqual(text.label, "Summarize this page? · Open assistant")
        XCTAssertTrue(waitForHittable(text))
        text.tap()
        XCTAssertTrue(state.waitForExistence(timeout: 10), "The hint row's text did not open the drawer.")
        XCTAssertTrue(wait(timeout: 5) { state.label == "detent=medium" }, "Got \(state.label).")
        closeDrawer(in: app)
        XCTAssertTrue(waitForBarItem(app.buttons["aiButton"], timeout: 10))
        XCTAssertFalse(text.exists, "The tip shows once: gone after the drawer opened.")
        app.terminate()

        app = launch(args)
        state = drawerState(in: app)
        let button = app.buttons["dockHintAction"]
        XCTAssertTrue(waitOrDump(button, timeout: 20, in: app), "The hint row has no button.")
        XCTAssertEqual(button.label, "Summarize this page")
        XCTAssertTrue(waitForHittable(button))
        button.tap()
        XCTAssertTrue(state.waitForExistence(timeout: 10), "The hint row's button did not open the drawer.")
        XCTAssertTrue(wait(timeout: 5) { state.label == "detent=medium" }, "Got \(state.label).")
        XCTAssertTrue(waitOrDump(any(app, "capabilityThreadSummaryCard"), timeout: 30, in: app),
                      "The summary did not start.")
    }

    /// Pressing the AI button dims and shrinks its ring during the press, fires the
    /// tap haptic before touch-up, and still opens the drawer on lift.
    func testAIButtonPressedStateAndTimeline() throws {
        try skipUnlessPhone("The AI button is an iPhone control.")
        let app = launch([
            "-dc-sample", "-dc-page-state", "topic",
            "-dc-drawer-first-run", "-dc-no-summary",
            "-dc-perf-probe", "-AppleInterfaceStyle", "Light"
        ])
        let button = app.buttons["aiButton"]
        XCTAssertTrue(waitForBarItem(button, timeout: 20), "The AI button is missing.")
        RunLoop.current.run(until: Date().addingTimeInterval(0.5))
        let buttonFrame = button.frame
        let windowFrame = app.windows.firstMatch.frame
        XCTAssertGreaterThan(buttonFrame.midY, windowFrame.height * 0.5, "Unexpected AI button frame: \(buttonFrame)")

        let idleShot = XCUIScreen.main.screenshot()
        let idleAttachment = XCTAttachment(screenshot: idleShot)
        idleAttachment.name = "ai-button-idle"
        idleAttachment.lifetime = .keepAlways
        add(idleAttachment)

        let coord = button.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        var shots: [XCUIScreenshot] = []
        let shotsLock = NSLock()
        var pressEnded = false
        let done = DispatchSemaphore(value: 0)
        DispatchQueue.global(qos: .userInteractive).async {
            for delay in [0.24, 0.08, 0.08, 0.08] {
                Thread.sleep(forTimeInterval: delay)
                shotsLock.lock()
                let isEnded = pressEnded
                shotsLock.unlock()
                if isEnded { break }
                let shot = XCUIScreen.main.screenshot()
                shotsLock.lock()
                shots.append(shot)
                shotsLock.unlock()
            }
            done.signal()
        }
        coord.press(forDuration: 0.3)
        shotsLock.lock()
        pressEnded = true
        shotsLock.unlock()
        XCTAssertEqual(done.wait(timeout: .now() + 5), .success, "The pressed screenshot did not finish.")

        var bestShot = try XCTUnwrap(shots.first, "No pressed screenshot captured.")
        var bestDiff = -1
        for shot in shots {
            let d = try maxPixelDifference(between: idleShot.image, and: shot.image, in: buttonFrame, windowFrame: windowFrame)
            if d > bestDiff {
                bestDiff = d
                bestShot = shot
            }
        }
        let pressedAttachment = XCTAttachment(screenshot: bestShot)
        pressedAttachment.name = "ai-button-pressed"
        pressedAttachment.lifetime = .keepAlways
        add(pressedAttachment)

        // PerfTimeline closes 3 s after touch-up.
        RunLoop.current.run(until: Date().addingTimeInterval(3.5))
        let timelineEl = any(app, "perfTimeline")
        XCTAssertTrue(timelineEl.waitForExistence(timeout: 5), "Missing perfTimeline element.")
        let timeline = timelineEl.label
        print("AI-BUTTON-TIMELINE \(timeline)")

        let state = drawerState(in: app)
        XCTAssertTrue(state.waitForExistence(timeout: 10), "A 0.3 s tap on the AI button must open the drawer. timeline: \(timeline)")

        func markMs(_ name: String) -> Int? {
            let prefix = "m:\(name)="
            for token in timeline.split(separator: " ") where token.hasPrefix(prefix) {
                return Int(token.dropFirst(prefix.count))
            }
            return nil
        }

        let hapticMs = try XCTUnwrap(markMs("haptic.done"), "Expected m:haptic.done in timeline: \(timeline)")
        let upMs = try XCTUnwrap(markMs("up"), "Expected m:up in timeline: \(timeline)")
        XCTAssertLessThan(hapticMs, upMs, "Haptic must fire at touch-down before touch-up; timeline: \(timeline)")

        XCTAssertGreaterThan(bestDiff, 10, "Expected pressed ring visual change during 0.3 s press.")
    }

    private func maxPixelDifference(between first: UIImage, and second: UIImage, in rect: CGRect, windowFrame: CGRect) throws -> Int {
        let cgA = try XCTUnwrap(first.cgImage)
        let cgB = try XCTUnwrap(second.cgImage)
        let scale = CGFloat(cgA.width) / windowFrame.width
        let cropRect = CGRect(
            x: rect.minX * scale, y: rect.minY * scale,
            width: rect.width * scale, height: rect.height * scale
        ).integral
        let cropA = try XCTUnwrap(cgA.cropping(to: cropRect))
        let cropB = try XCTUnwrap(cgB.cropping(to: cropRect))
        func rgba(_ img: CGImage) -> [UInt8] {
            var px = [UInt8](repeating: 0, count: img.width * img.height * 4)
            px.withUnsafeMutableBytes { bytes in
                CGContext(
                    data: bytes.baseAddress, width: img.width, height: img.height,
                    bitsPerComponent: 8, bytesPerRow: img.width * 4,
                    space: CGColorSpaceCreateDeviceRGB(),
                    bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
                )?.draw(img, in: CGRect(x: 0, y: 0, width: img.width, height: img.height))
            }
            return px
        }
        let a = rgba(cropA), b = rgba(cropB)
        var maxDiff = 0
        for i in stride(from: 0, to: min(a.count, b.count), by: 4) {
            let d = max(abs(Int(a[i]) - Int(b[i])), abs(Int(a[i + 1]) - Int(b[i + 1])), abs(Int(a[i + 2]) - Int(b[i + 2])))
            if d > maxDiff { maxDiff = d }
        }
        return maxDiff
    }

    /// §4.6: a topic with the drawer at medium → summarize (the DEBUG fake
    /// summary) → at large, tap `#12` → the page scrolls to post 12 and
    /// marks it, and the drawer steps down to medium. The sample page has
    /// posts 1–30 (SampleContent.topicPageHTML).
    func testCitationJumpScrollsThePageAndLowersTheDrawer() throws {
        try skipUnlessPhone("The AI drawer is an iPhone behavior.")
        let app = launch(sample + ["-dc-no-summary", "-dc-fake-summary", "-dc-browse-debug"])
        let state = drawerState(in: app)
        XCTAssertTrue(waitOrDump(state, timeout: 20, in: app), "The sample did not open the drawer.")
        XCTAssertTrue(wait(timeout: 8) { state.label == "detent=medium" }, "Got \(state.label).")
        let summarize = app.buttons["suggestion-summarize"].firstMatch
        XCTAssertTrue(waitForHittable(summarize), "The summarize suggestion is missing.")
        summarize.tap()

        let citation = app.links["#12"].firstMatch
        XCTAssertTrue(any(app, "capabilityThreadSummaryCard").waitForExistence(timeout: 30),
                      "The summary did not finish.")

        dragDrawer(in: app, to: 0.08)
        XCTAssertTrue(wait(timeout: 5) { state.label == "detent=large" }, "Got \(state.label), wanted large.")
        // The #12 bullet is below the fold: the accessibility tree lists only the rows near
        // the visible part of the drawer's scroll view (the iPhone 13 is shorter than the
        // simulator's phone), so scroll the drawer until the link exists and can be hit.
        let scroll = any(app, "agentScroll")
        for _ in 0..<8 where !(citation.exists && citation.isHittable) {
            scroll.swipeUp()
        }
        XCTAssertTrue(waitOrDump(citation, timeout: 10, in: app), "The summary has no #12 citation.")
        XCTAssertTrue(waitForHittable(citation))
        // The 20 pt link must stop moving (scroll deceleration) before it is tapped.
        var lastFrame = CGRect.null
        XCTAssertTrue(wait(timeout: 5) { defer { lastFrame = citation.frame }; return citation.frame == lastFrame },
                      "The #12 link kept moving.")
        citation.tap()

        XCTAssertTrue(wait(timeout: 5) { state.label == "detent=medium" },
                      "A citation tap at large must lower the drawer to medium; got \(state.label).")
        let browse = any(app, "browseDebugState")
        XCTAssertTrue(browse.waitForExistence(timeout: 10), "The browse state hook is missing.")
        let landed = wait(timeout: 40) {
            // Post 12 at the top (post 11's last pixels may still show under the header).
            (browse.label.hasSuffix("top=12") || browse.label.hasSuffix("top=11"))
                && browse.label.contains("highlighted=12 ")
        }
        attachText(browse.label, named: "browse state")
        XCTAssertTrue(landed, "The page did not scroll to post 12 and mark it: \(browse.label)")
    }

    /// A long press on a cited summary paragraph selects text and offers Copy, as in the Agent
    /// reply (the paragraph is one `Text`, its #N citations are inline links).
    func testLongPressOnACitedSummaryParagraphOffersCopy() throws {
        try skipUnlessPhone("The AI drawer is an iPhone behavior.")
        let app = launch(sample + ["-dc-no-summary", "-dc-fake-summary", "-dc-browse-debug"])
        let state = drawerState(in: app)
        let summarize = app.buttons["suggestion-summarize"].firstMatch
        XCTAssertTrue(waitForHittable(summarize, timeout: 30), "The summarize suggestion is missing.")
        summarize.tap()
        XCTAssertTrue(any(app, "capabilityThreadSummaryCard").waitForExistence(timeout: 30),
                      "The summary did not finish.")
        dragDrawer(in: app, to: 0.08)
        // The run's last step re-renders the card; a press before "Done" can be lost.
        XCTAssertTrue(wait(timeout: 20) { any(app, "agentStatusLine").label.hasPrefix("Done") }, "The run did not finish.")
        XCTAssertTrue(wait(timeout: 5) { state.label == "detent=large" }, "Got \(state.label), wanted large.")
        // One element holds the whole paragraph up to its last citation, so a selection can span it.
        let paragraph = app.staticTexts.matching(
            NSPredicate(format: "label BEGINSWITH 'A staff post collecting' AND label ENDSWITH '#1.'")).firstMatch
        XCTAssertTrue(waitOrDump(paragraph, timeout: 10, in: app), "The cited paragraph is not one text.")
        var lastFrame = CGRect.null
        XCTAssertTrue(wait(timeout: 5) { defer { lastFrame = paragraph.frame }; return paragraph.frame == lastFrame },
                      "The paragraph kept moving.")
        let point = paragraph.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.5))
        // The first touch after the drawer drag is swallowed by the sheet's gesture handoff.
        point.tap()
        point.press(forDuration: 1.2)
        XCTAssertTrue(app.menuItems["Copy"].waitForExistence(timeout: 5),
                      "A long press on a cited paragraph must start a selection with Copy.")
        capture("selection-cited-paragraph")
    }

    /// A summary run that fails shows the error in the drawer with Retry;
    /// Retry writes the summary (`-dc-fake-summary-fails` fails until then).
    func testAFailedSummaryShowsItsErrorAndRetryWritesIt() throws {
        try skipUnlessPhone("The AI drawer is an iPhone behavior.")
        let app = launch(sample + ["-dc-no-summary", "-dc-fake-summary", "-dc-fake-summary-fails", "-dc-browse-debug"])
        let state = drawerState(in: app)
        XCTAssertTrue(waitOrDump(state, timeout: 20, in: app), "The sample did not open the drawer.")
        let summarize = app.buttons["suggestion-summarize"].firstMatch
        XCTAssertTrue(waitForHittable(summarize), "The summarize suggestion is missing.")
        summarize.tap()

        let alert = app.alerts.firstMatch
        if alert.waitForExistence(timeout: 10) { alert.buttons["OK"].tap() }
        let retry = app.buttons["retryFailedSummary"].firstMatch
        XCTAssertTrue(waitOrDump(retry, timeout: 15, in: app), "A failed summary shows no Retry.")
        XCTAssertTrue(any(app, "summaryFailureMessage").exists, "The failure does not say what went wrong.")
        retry.tap()
        XCTAssertTrue(wait(timeout: 30) { app.buttons["retrySummary"].exists },
                      "Retry did not write the summary.")
        XCTAssertFalse(retry.exists, "The failure stays after a successful run.")
    }

    /// One running Summary card carries the percent, a bar and Cancel (no separate "Creating summary" card);
    /// Cancel ends the job. `-dc-fake-summary-slow` holds the run at 7% until then.
    func testRunningSummaryIsOneCardWithPercentBarAndCancel() throws {
        try skipUnlessPhone("The AI drawer is an iPhone behavior.")
        let app = launch(sample + ["-dc-fake-summary", "-dc-fake-summary-slow", "-AppleInterfaceStyle", "Dark"])
        let state = drawerState(in: app)
        XCTAssertTrue(waitOrDump(state, timeout: 20, in: app), "The sample did not open the drawer.")
        let summarize = app.buttons["suggestion-summarize"].firstMatch
        XCTAssertTrue(waitForHittable(summarize), "The summarize suggestion is missing.")
        summarize.tap()
        let cancel = app.buttons["summaryCardCancel"].firstMatch
        XCTAssertTrue(waitOrDump(cancel, timeout: 30, in: app), "The running Summary card has no Cancel.")
        XCTAssertTrue(any(app, "summaryCardProgressBar").exists, "The running Summary card has no bar.")
        XCTAssertTrue(wait(timeout: 10) { app.staticTexts["7%"].exists }, "The running Summary card shows no percent.")
        XCTAssertFalse(any(app, "workProgressCard").exists, "A separate progress card shows under the Summary card.")
        XCTAssertFalse(app.staticTexts["Creating summary"].exists)
        capture("pb1-running-summary")
        // `isHittable` is false for this header button even though it is on screen and tappable (XCUI computes
        // a {-1,-1} hit point), so reachability is its frame inside the window plus the tap below ending the job.
        XCTAssertTrue(app.windows.firstMatch.frame.contains(cancel.frame) && cancel.frame.height >= 40, "Cancel is not inside the screen: \(cancel.frame)")
        cancel.tap()
        XCTAssertTrue(wait(timeout: 15) { !cancel.exists }, "Cancel did not end the summary job.")
        XCTAssertFalse(any(app, "summaryCardProgressBar").exists)
    }

    /// A summary re-run from a finished card (Check for new replies) still shows its progress and a Cancel
    /// that ends the job: the finished card keeps the drawer's progress card.
    func testRerunOnFinishedSummaryCardShowsProgressAndCancel() throws {
        try skipUnlessPhone("The AI drawer is an iPhone behavior.")
        let app = launch(sample + ["-dc-fake-summary", "-dc-fake-summary-slow-rerun", "-AppleInterfaceStyle", "Dark"])
        let state = drawerState(in: app)
        XCTAssertTrue(waitOrDump(state, timeout: 20, in: app), "The sample did not open the drawer.")
        let summarize = app.buttons["suggestion-summarize"].firstMatch
        XCTAssertTrue(waitForHittable(summarize), "The summarize suggestion is missing.")
        summarize.tap()
        XCTAssertTrue(any(app, "capabilityThreadSummaryCard").firstMatch.waitForExistence(timeout: 30), "The first run did not finish a card.")
        let rerun = app.buttons["createSummary"].firstMatch
        let scroll = any(app, "agentScroll")
        for _ in 0..<6 where !rerun.isHittable { scroll.swipeUp() }
        XCTAssertTrue(waitForHittable(rerun), "Check for new replies is missing under the finished card.")
        rerun.tap()
        let progress = any(app, "workProgressCard")
        XCTAssertTrue(waitOrDump(progress, timeout: 30, in: app), "The re-run shows no progress under the finished card.")
        let cancel = progress.buttons["Cancel"].firstMatch
        XCTAssertTrue(waitForHittable(cancel), "The re-run has no reachable Cancel.")
        cancel.tap()
        XCTAssertTrue(wait(timeout: 15) { !progress.exists }, "Cancel did not end the re-run.")
    }

    /// WUKO-134: a thread with a saved summary shows it at the top; the summarize
    /// suggestion then shows exactly one Summary (the conversation card, with
    /// "Check for new replies" under it), and New conversation clears it all.
    func testSummarizeShowsOneSummaryAndNewConversationClearsIt() throws {
        try skipUnlessPhone("The AI drawer is an iPhone behavior.")
        let app = launch(sample + ["-dc-fake-summary", "-AppleInterfaceStyle", "Dark"])
        let state = drawerState(in: app)
        XCTAssertTrue(waitOrDump(state, timeout: 20, in: app), "The sample did not open the drawer.")
        let topSummary = any(app, "summaryContent")
        let card = app.descendants(matching: .any).matching(identifier: "capabilityThreadSummaryCard")
        let checkForReplies = app.buttons["createSummary"].firstMatch
        // An empty conversation on a thread with a saved summary keeps it at the top.
        XCTAssertTrue(waitOrDump(topSummary, timeout: 20, in: app), "The saved summary is not shown.")
        let summarize = app.buttons["suggestion-summarize"].firstMatch
        XCTAssertTrue(waitForHittable(summarize), "The summarize suggestion is missing.")
        XCTAssertTrue(wait(timeout: 8) { state.label == "detent=medium" }, "Got \(state.label).")
        captureIfRequested("wuko134-1-opened")
        let newConversation = app.buttons["agentNewConversationHeader"].firstMatch
        XCTAssertTrue(newConversation.isEnabled, "New conversation must be able to clear a top summary alone.")

        summarize.tap()
        XCTAssertTrue(card.firstMatch.waitForExistence(timeout: 30), "Missing summary card under summarize_topic.")
        captureIfRequested("wuko134-2a-landed")
        // The transcript is lazy: scroll up to the person's message, right under where
        // a top summary would be, so it would load. At large, short slow drags scroll
        // the text (a swipe down at medium would close the drawer).
        let scroll = any(app, "agentScroll")
        let userMessage = any(app, "agentUserMessage")
        dragDrawer(in: app, to: 0.08)
        XCTAssertTrue(wait(timeout: 5) { state.label == "detent=large" }, "Got \(state.label), wanted large.")
        for _ in 0..<12 where state.label == "detent=large" && !userMessage.isHittable {
            scroll.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.4)).press(
                forDuration: 0.05,
                thenDragTo: scroll.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.6)),
                withVelocity: .slow,
                thenHoldForDuration: 0.2
            )
        }
        XCTAssertTrue(userMessage.isHittable, "Did not reach the top of the conversation.")
        XCTAssertFalse(topSummary.exists, "The summary shows twice: at the top and in the conversation.")
        // Each Summary block has one jade "Summary" header (the card's id also tags its children).
        let summaryHeaders = app.staticTexts.matching(NSPredicate(format: "label == %@", "Summary"))
        XCTAssertEqual(summaryHeaders.count, 1, "Expected exactly one Summary block.")
        captureIfRequested("wuko134-2-summarized")
        for _ in 0..<6 where !checkForReplies.isHittable { scroll.swipeUp() }
        XCTAssertTrue(checkForReplies.isHittable, "Check for new replies is not reachable from the summary card.")
        XCTAssertTrue(app.buttons["retrySummary"].firstMatch.isHittable, "Retry is not reachable from the summary card.")
        captureIfRequested("wuko134-2b-card-actions")

        XCTAssertTrue(waitForHittable(newConversation), "New conversation is missing.")
        newConversation.tap()
        XCTAssertTrue(waitForGone(card.firstMatch, timeout: 5), "The conversation did not clear.")
        XCTAssertFalse(topSummary.exists, "New conversation left the top summary.")
        XCTAssertFalse(checkForReplies.exists, "New conversation left Check for new replies.")
        XCTAssertFalse(app.staticTexts["Check for new replies"].exists, "New conversation left Check for new replies.")
        XCTAssertTrue(any(app, "agentEmptyState").waitForExistence(timeout: 5), "The cleared drawer is not empty.")
        captureIfRequested("wuko134-3-new-conversation")

        // Read it uses the cached summary: a listen row, no top summary, no empty-state mascot over it.
        let read = app.buttons["suggestion-readAloud"].firstMatch
        XCTAssertTrue(read.waitForExistence(timeout: 10), "Read it to me is missing.")
        for _ in 0..<4 where !read.isHittable { any(app, "suggestionRow").swipeLeft() }
        XCTAssertTrue(waitForHittable(read), "Read it to me cannot be tapped.")
        read.tap()
        XCTAssertTrue(any(app, "capabilityListenRow").waitForExistence(timeout: 20), "Missing listen row under read_aloud.")
        XCTAssertFalse(topSummary.exists, "Read it after New conversation brought back the top summary.")
        XCTAssertFalse(any(app, "agentEmptyState").exists, "The empty-state mascot shows over a conversation.")
    }

    // MARK: Helpers

    private func launchWithDrawer(presenting kind: String, at detent: String) throws -> XCUIApplication {
        try skipUnlessPhone("The AI drawer is an iPhone behavior.")
        let app = launch(sample + [
            "-dc-drawer-detent", detent,
            "-dc-test-present", kind, "-dc-test-present-after", "8"
        ])
        let state = drawerState(in: app)
        XCTAssertTrue(waitOrDump(state, timeout: 20, in: app), "The sample did not open the drawer.")
        XCTAssertTrue(wait(timeout: 8) { state.label == "detent=\(detent)" }, "Got \(state.label), wanted \(detent).")
        return app
    }

    private func assertDrawer(at detent: String, in app: XCUIApplication, after presented: XCUIElement) {
        XCTAssertTrue(waitForGone(presented, timeout: 10), "The presentation did not close.")
        let state = drawerState(in: app)
        XCTAssertTrue(state.waitForExistence(timeout: 10), "The drawer did not come back.")
        XCTAssertTrue(wait(timeout: 5) { state.label == "detent=\(detent)" },
                      "The drawer came back at \(state.label), not \(detent).")
        // Still the drawer's content, not a copy at the root.
        XCTAssertTrue(any(app, "drawerHeader").exists)
    }

    func testPostsTranslationEmptyStateHasDoneButtonAndWordPressGating() throws {
        try skipUnlessPhone("iPhone forum menu translation check.")

        // 1. Empty-state PostsTranslationSheet shows Done and dismisses cleanly.
        var app = launch(sample + ["-dc-test-present", "translate-posts", "-dc-test-present-after", "1"])
        let navBar = app.navigationBars["Translate text"]
        XCTAssertTrue(waitOrDump(navBar, timeout: 15, in: app))
        let done = app.buttons["translationDone"]
        XCTAssertTrue(done.waitForExistence(timeout: 5))
        done.tap()
        XCTAssertTrue(waitForGone(navBar, timeout: 5))
        app.terminate()

        // 2. WordPress post (pageBridge == nil) omits Translate from the forum menu.
        let server = FixtureWordPressServer()
        try server.start()
        defer { server.stop() }

        app = launch(["-dc-open", server.postURL, "-dc-fixture-model", server.baseURL])
        XCTAssertTrue(waitOrDump(app.buttons["forumSwitcher"].firstMatch, timeout: 25, in: app))
        openForumMenu(in: app)
        XCTAssertTrue(app.buttons["Follow this discussion"].waitForExistence(timeout: 8))
        XCTAssertFalse(app.buttons["menuTranslatePosts"].exists)
    }

    func testRealKeyboardKeepsChatVStackPinnedAtBottom() throws {
        try skipUnlessPhone("Tests iPhone drawer + software keyboard")
        let app = launch(
            ["-dc-sample", "-dc-page-state", "topic", "-dc-assistant-mode", "chat"],
            orientation: .portrait
        )
        let state = drawerState(in: app)
        XCTAssertTrue(waitOrDump(state, timeout: 20, in: app))
        dragDrawer(in: app, to: 0.08)
        XCTAssertTrue(wait(timeout: 5) { state.label == "detent=large" })

        let jumpBtn = app.buttons["chatScrollToBottom"]
        if jumpBtn.waitForExistence(timeout: 1.5) && jumpBtn.isHittable {
            jumpBtn.tap()
        } else {
            let chatScroll = any(app, "agentScroll")
            if chatScroll.exists { chatScroll.swipeUp() }
        }
        XCTAssertTrue(waitForGone(jumpBtn, timeout: 5), "Reader starts at bottom with no scroll-to-bottom button")

        let input = any(app, "agentPromptInput")
        XCTAssertTrue(input.waitForExistence(timeout: 5))
        input.tap()
        if app.keyboards.keys.count == 0 {
            app.typeKey("k", modifierFlags: .command)
        }
        RunLoop.current.run(until: Date().addingTimeInterval(1.0))

        XCTAssertFalse(
            jumpBtn.exists,
            "Raising software keyboard while pinned at bottom in ChatThread must keep latest reply pinned without showing chatScrollToBottom"
        )
    }

    func testUnifiedAgentPanelMatchesAcrossForumAndOrdinaryPageAndRunsAgent() throws {
        let base = ["-AppleLanguages", "(en)", "-AppleLocale", "en_US"]

        // 1. Forum fixture (unsummarized): shows "Agent" header, This page seal, wave mascot, and composer + mic ring.
        var app = launch(base + ["-dc-sample", "-dc-no-summary", "-dc-drawer-detent", "large"], orientation: isPhone ? .portrait : .landscapeLeft)
        showAssistant(in: app)
        let forumTitle = any(app, "drawerTitle")
        XCTAssertTrue(waitOrDump(forumTitle, timeout: 15, in: app))
        XCTAssertEqual(forumTitle.label, "Agent")
        let forumSeal = app.buttons["pageCapabilitiesSeal"].firstMatch
        XCTAssertTrue(forumSeal.waitForExistence(timeout: 5))
        XCTAssertTrue(any(app, "agentEmptyState").waitForExistence(timeout: 10), "Unsummarized forum topic should show the unified wave mascot empty state.")
        XCTAssertFalse(any(app, "agentStatusLine").exists, "Status line must stay hidden while idle.")
        XCTAssertTrue(app.textViews["agentPromptInput"].exists)
        XCTAssertTrue(app.buttons["composerMic"].exists)

        // Open This page popover on a forum thread: shows This topic Following + Block ads here + Site settings.
        forumSeal.tap()
        let popover = any(app, "pageScriptsPopover")
        XCTAssertTrue(waitOrDump(popover, timeout: 8, in: app), "This page popover did not open.")
        XCTAssertTrue(app.switches["pageTopicFollowing"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.switches["pageBlockAdsToggle"].exists)
        XCTAssertTrue(app.buttons["pageSiteSettings"].exists)
        app.terminate()

        // 2. Ordinary web page: identical "Agent" shell, then type a question and run the Agent.
        app = launch(base + ["-dc-browser-agent-fixture-page", "-dc-browser-agent-demo", "empty", "-dc-drawer-detent", "large"], orientation: isPhone ? .portrait : .landscapeLeft)
        showAssistant(in: app)
        let ordinaryTitle = any(app, "drawerTitle")
        XCTAssertTrue(waitOrDump(ordinaryTitle, timeout: 15, in: app))
        XCTAssertEqual(ordinaryTitle.label, "Agent")
        XCTAssertTrue(app.buttons["pageCapabilitiesSeal"].firstMatch.exists)
        XCTAssertTrue(any(app, "agentEmptyState").exists, "Ordinary page should show the identical wave mascot empty state.")
        XCTAssertFalse(any(app, "agentStatusLine").exists)
        XCTAssertTrue(app.buttons["composerMic"].exists)

        let promptInput = app.textViews["agentPromptInput"].firstMatch
        XCTAssertTrue(waitForHittable(promptInput, timeout: 10))
        type("Make this page dark and hide the sidebar", into: promptInput)

        let sendButton = app.buttons["agentSendButton"].firstMatch
        XCTAssertTrue(sendButton.waitForExistence(timeout: 5), "Typing in composer must switch mic ring to Send.")
        if sendButton.isHittable {
            sendButton.tap()
        } else {
            sendButton.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
        }

        XCTAssertTrue(any(app, "agentUserMessage").waitForExistence(timeout: 10))
        let statusLine = any(app, "agentStatusLine")
        XCTAssertTrue(wait(timeout: 20) {
            statusLine.exists && statusLine.label.contains("Done ·")
        }, "Agent status line did not show completion.")
        XCTAssertFalse(statusLine.label.contains("tokens"), "Token count must be hidden when developerMode is off.")
        XCTAssertTrue(any(app, "agentAssistantReply").exists)
    }

    func testCaptureWuko23ProofScreenshots() throws {
        guard ProcessInfo.processInfo.environment["DC_SCREENSHOT_DIR"] != nil else {
            throw XCTSkip("Set TEST_RUNNER_DC_SCREENSHOT_DIR to capture WUKO-23 proof screenshots.")
        }
        let device = isPhone ? "iphone" : "ipad"
        let orient: UIDeviceOrientation = isPhone ? .portrait : .landscapeLeft
        let base = ["-AppleLanguages", "(en)", "-AppleLocale", "en_US"]

        for (suffix, style) in [("light", "Light"), ("dark", "Dark")] {
            let styleArgs = base + ["-AppleInterfaceStyle", style]

            // 1. Forum fixture showing the unified Agent panel (empty wave mascot + This page seal + composer).
            let forumApp = launch(styleArgs + ["-dc-sample", "-dc-no-summary", "-dc-drawer-detent", "medium"], orientation: orient)
            showAssistant(in: forumApp)
            XCTAssertTrue(waitOrDump(any(forumApp, "agentEmptyState"), timeout: 15, in: forumApp))
            RunLoop.current.run(until: Date().addingTimeInterval(0.8))
            capture("\(device)-forum-panel-\(suffix)")

            if suffix == "light" {
                forumApp.buttons["pageCapabilitiesSeal"].firstMatch.tap()
                XCTAssertTrue(waitOrDump(any(forumApp, "pageScriptsPopover"), timeout: 8, in: forumApp))
                RunLoop.current.run(until: Date().addingTimeInterval(0.6))
                capture("\(device)-this-page-popover-light")
            }
            forumApp.terminate()

            // 2. Ordinary non-forum page showing the exact same Agent panel.
            let webApp = launch(styleArgs + ["-dc-browser-agent-fixture-page", "-dc-browser-agent-demo", "empty", "-dc-drawer-detent", "medium"], orientation: orient)
            showAssistant(in: webApp)
            XCTAssertTrue(waitOrDump(any(webApp, "agentEmptyState"), timeout: 15, in: webApp))
            RunLoop.current.run(until: Date().addingTimeInterval(0.8))
            capture("\(device)-ordinary-panel-\(suffix)")

            // 3. Typed question running the Agent through AssistantComposer -> completed turn + Done status line.
            if suffix == "light" || !isPhone {
                let input = webApp.textViews["agentPromptInput"].firstMatch
                XCTAssertTrue(waitForHittable(input, timeout: 10))
                type("Make this page dark and hide the sidebar", into: input)
                let send = webApp.buttons["agentSendButton"].firstMatch
                XCTAssertTrue(send.waitForExistence(timeout: 5))
                if send.isHittable {
                    send.tap()
                } else {
                    send.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
                }
                let statusLine = any(webApp, "agentStatusLine")
                XCTAssertTrue(wait(timeout: 20) { statusLine.exists && statusLine.label.contains("Done ·") })
                RunLoop.current.run(until: Date().addingTimeInterval(0.6))
                capture("\(device)-typed-agent-run-\(suffix)")
            }
            webApp.terminate()
        }
    }
}
