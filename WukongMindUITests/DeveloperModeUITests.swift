import XCTest

/// What the Agent's menus open over the drawer: Report a problem (every build), and with developer mode on a step's raw
/// request, the site inspector and Export task. What they write and hide: `FeedbackReportsTests`, `TaskExportTests`,
/// `SiteInspectorTests`.
final class DeveloperModeUITests: DCUITestCase {
    private func launchDemo(developer: Bool, extra: [String] = []) -> XCUIApplication {
        let args = ["-AppleLanguages", "(en)", "-AppleLocale", "en_US", "-dc-browser-agent-fixture-page",
                    "-dc-browser-agent-demo", "recorded", "-dc-drawer-detent", "large"] + extra
        let app = launch(args + (developer ? ["-dc-developer-mode"] : []), orientation: isPhone ? .portrait : .landscapeLeft)
        showAssistant(in: app)
        let status = any(app, "agentStatusLine")
        XCTAssertTrue(wait(timeout: 40) { status.exists && status.label.contains("Done ·") }, "The demo task did not finish.")
        return app
    }

    private func openMenu(_ app: XCUIApplication) {
        let menu = app.buttons["assistantMoreMenu"].firstMatch
        XCTAssertTrue(menu.waitForExistence(timeout: 10))
        menu.tap()
    }

    /// ⋯ › Report a problem (every build): the alert, then a toast. The simulator has no iCloud, so the report stays on
    /// the device and the toast says so. With developer mode off, none of its entries show.
    func testReportAProblemSavesTheTaskAndShowsAToast() throws {
        let app = launchDemo(developer: false)
        XCTAssertFalse(any(app, "agentDevDetails").exists)
        openMenu(app)
        let report = app.buttons["Report a problem"].firstMatch
        XCTAssertTrue(report.waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["Export task"].exists, "Export task is a developer-mode entry.")
        report.tap()
        let alert = app.alerts["Save this task for feedback?"]
        XCTAssertTrue(alert.waitForExistence(timeout: 5))
        alert.buttons["Save"].tap()
        let toast = any(app, "feedbackSavedToast")
        XCTAssertTrue(toast.waitForExistence(timeout: 10), "No toast after Report a problem.")
        XCTAssertTrue(toast.label.contains("iCloud isn't available"), "Toast was: \(toast.label)")
    }

    func testDeveloperModeOpensAStepsRequestTheInspectorAndTheExport() throws {
        let app = launchDemo(developer: true, extra: ["-dc-site-inspector-seed"])
        XCTAssertTrue(any(app, "agentDevDetails").waitForExistence(timeout: 10), "The final reply needs a Details button.")

        let fold = any(app, "agentStepsSummary")
        if fold.exists { fold.tap() }
        let row = any(app, "agentToolRow")
        XCTAssertTrue(row.waitForExistence(timeout: 5))
        row.tap()
        let request = app.buttons["agentDevRequest"].firstMatch
        XCTAssertTrue(request.waitForExistence(timeout: 5))
        request.tap()
        let body = any(app, "agentDevBodyText")
        XCTAssertTrue(body.waitForExistence(timeout: 5), "The request's text did not open.")
        app.buttons["Done"].firstMatch.tap()
        XCTAssertTrue(waitForGone(body, timeout: 5))

        app.buttons["pageCapabilitiesSeal"].firstMatch.tap()
        let inspectorRow = any(app, "thisPageSiteInspector")
        XCTAssertTrue(inspectorRow.waitForExistence(timeout: 8))
        inspectorRow.tap()
        XCTAssertTrue(any(app, "siteInspectorTool-site.search_posts").waitForExistence(timeout: 10), "The site inspector did not open on the seeded tools.")
        app.buttons["Done"].firstMatch.tap()
        // This page is under the inspector and comes back; a tap outside it closes it.
        XCTAssertTrue(waitForHittable(inspectorRow, timeout: 5), "Closing the inspector did not return to This page.")
        app.buttons["pageCapabilitiesSeal"].firstMatch.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
        XCTAssertTrue(waitForGone(inspectorRow, timeout: 5), "This page did not close.")

        openMenu(app)
        let export = app.buttons["Export task"].firstMatch
        XCTAssertTrue(export.waitForExistence(timeout: 5))
        export.tap()
        let alert = app.alerts["Export this task?"]
        XCTAssertTrue(alert.waitForExistence(timeout: 5))
        alert.buttons["Export"].tap()
        XCTAssertTrue(app.buttons["exportTaskShareLink"].firstMatch.waitForExistence(timeout: 10))
    }
}
