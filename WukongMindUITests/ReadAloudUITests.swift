import XCTest

/// Reading aloud, with the silent engine (`-dc-podcast-fake`).
final class ReadAloudUITests: DCUITestCase {
    /// The row under a summary that is read: forward, back, speed and sleep timer.
    func testTheSummaryBeingReadHasItsControls() throws {
        let app = launch(["-dc-sample", "-dc-page-state", "topic", "-dc-podcast-fake", "-dc-drawer-detent", "large"])
        showAssistant(in: app)
        let listen = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'readAloud-summary-'")).firstMatch
        XCTAssertTrue(waitForHittable(listen, timeout: 20), "The summary has no Listen button.")
        let forward = app.buttons["readAloudForward"]
        XCTAssertFalse(forward.exists, "Nothing is read yet.")
        // Hittable is not enough: a tap on a button that the panel still moves can miss it.
        XCTAssertTrue(waitUntilStill(listen), "The Listen button did not stop moving.")
        listen.tap()

        XCTAssertTrue(wait(timeout: 20) { forward.exists && forward.isHittable && forward.isEnabled }, "No controls for the reading.")
        let time = app.staticTexts["readAloudTime"]
        func seconds() -> Int {
            let clock = time.label.split(separator: " ").first?.split(separator: ":").compactMap { Int($0) } ?? []
            return clock.count == 2 ? clock[0] * 60 + clock[1] : -1
        }
        forward.tap()
        forward.tap()
        XCTAssertTrue(wait(timeout: 10) { seconds() >= 30 }, "Two taps forward show \(time.label).")
        let before = seconds()
        app.buttons["readAloudBack"].tap()
        XCTAssertTrue(wait(timeout: 10) { (0..<before).contains(seconds()) }, "Back shows \(time.label), it was \(before) s.")

        let options = app.buttons["readAloudOptions"]
        options.tap()
        XCTAssertTrue(waitOrDump(app.buttons["1.5×"], timeout: 5, in: app), "No speeds in the menu.")
        app.buttons["1.5×"].tap()
        XCTAssertTrue(wait(timeout: 5) { options.value as? String == "1.5×" }, "The speed reads \(String(describing: options.value)).")
        options.tap()
        let sleep = app.buttons["Sleep timer"]
        XCTAssertTrue(waitOrDump(sleep, timeout: 5, in: app), "No sleep timer in the menu.")
        sleep.tap()
        let quarter = app.buttons["15 min"]
        XCTAssertTrue(waitOrDump(quarter, timeout: 5, in: app), "No 15 minutes in the sleep timer.")
        quarter.tap()
        XCTAssertTrue(wait(timeout: 5) { options.value as? String == "1.5×, Sleep timer 15 min" }, "The menu reads \(String(describing: options.value)).")
    }
}
