import XCTest

/// Learn on ask 8: the "Reads this site" line under a learned reader in This page, in light and dark (screenshots for
/// the artboards' PNGs).
final class LearnOnAskRowsUITests: DCUITestCase {
    private let appearances = [("light", "Light"), ("dark", "Dark")]

    func testThisPageShowsReadsThisSiteUnderALearnedReader() throws {
        for (name, style) in appearances {
            let app = launch([
                "-AppleInterfaceStyle", style, "-dc-browser-agent-demo", "empty", "-dc-scripts-sample", "manager",
                "-dc-reads-site", "-dc-drawer-detent", "large"
            ])
            let chip = app.buttons["pageCapabilitiesSeal"].firstMatch
            XCTAssertTrue(waitOrDump(chip, timeout: 15, in: app), "This page seal did not appear.")
            chip.tap()
            let row = any(app, "pageScriptRow-thread-reader")
            XCTAssertTrue(waitOrDump(row, timeout: 8, in: app), "The learned reader's row did not appear.")
            XCTAssertTrue(app.staticTexts["Reads this site"].firstMatch.exists)
            capture("learn-reads-site-row-\(name)")
            app.terminate()
        }
    }
}
