import XCTest

/// App Review 1.2: "Report this answer" / "Report this summary" on AI output. And the launch logo,
/// which must not take touches. The Terms gate is part of the first-run journey (OnboardingUITests).
final class TermsAndReportUITests: DCUITestCase {
    /// An Agent answer's menu has "Report this answer" and opens the report sheet,
    /// and a Summary's menu has "Report this summary".
    func testAnswerMenuHasReportThisAnswerAndSummaryHasReport() throws {
        let app = launch([
            "-dc-browser-agent-fixture-page",
            "-dc-browser-agent-demo", "recorded",
            "-dc-drawer-detent", "medium"
        ])
        if app.buttons["aiConsentAllow"].waitForExistence(timeout: 5) {
            app.buttons["aiConsentAllow"].tap()
        }
        showAssistant(in: app)

        let reply = any(app, "agentAssistantReply")
        XCTAssertTrue(waitOrDump(reply, timeout: 30, in: app), "Recorded Agent reply did not appear.")

        let answerMenu = app.buttons["agentAnswerMenu"].firstMatch
        XCTAssertTrue(reveal(answerMenu, in: app), "Agent answer menu button is missing.")
        answerMenu.tap()

        let reportAnswer = app.buttons["Report this answer"].firstMatch
        XCTAssertTrue(waitOrDump(reportAnswer, timeout: 5, in: app), "Report this answer is missing from the answer menu.")
        reportAnswer.tap()

        let reportForm = any(app, "aiOutputReportForm")
        XCTAssertTrue(waitOrDump(reportForm, timeout: 10, in: app), "Report form did not open from Report this answer.")
        app.buttons["reportNext"].tap()

        let fallbackDone = app.buttons["reportFallbackDone"]
        XCTAssertTrue(waitOrDump(fallbackDone, timeout: 10, in: app), "Report fallback/composer did not open.")
        fallbackDone.tap()
        XCTAssertTrue(waitForGone(fallbackDone, timeout: 5))

        // Summary menu also offers Report this summary.
        let sampleApp = launch(["-dc-sample", "-dc-page-state", "topic"])
        if isPhone {
            XCTAssertTrue(waitOrDump(drawerState(in: sampleApp), timeout: 20, in: sampleApp), "Drawer did not open.")
        } else {
            showAssistant(in: sampleApp)
        }
        let summaryMenu = sampleApp.buttons["summaryMoreMenu"].firstMatch
        XCTAssertTrue(waitForHittable(summaryMenu, timeout: 15), "Summary more menu is missing.")
        summaryMenu.tap()
        let reportSummary = sampleApp.buttons["Report this summary"].firstMatch
        XCTAssertTrue(waitOrDump(reportSummary, timeout: 5, in: sampleApp), "Report this summary is missing from the summary menu.")
    }

    func testTapDuringTheLaunchLogoReachesTheBar() throws {
        // The logo takes no touches: the first tap while it plays reaches the bar under it.
        let logoApp = XCUIApplication()
        logoApp.launchArguments = ["-dc-skip-onboarding", "-dc-forums-home", "-dc-hold-launch-logo"]
        logoApp.launch()
        let logo = any(logoApp, "launchLogoOverlay")
        XCTAssertTrue(logo.waitForExistence(timeout: 10), "Cold-start overlay did not play with the setting on.")
        let title = logoApp.buttons["browserTitle"]
        XCTAssertTrue(title.waitForExistence(timeout: 15), "Browser bar title missing.")
        title.tap()
        XCTAssertTrue(logoApp.textFields["addressField"].waitForExistence(timeout: 10), "The first tap during the logo did not reach the bar under it.")
        XCTAssertTrue(waitForGone(logo, timeout: 5), "The tap did not end the logo.")
        logoApp.terminate()
    }
}
