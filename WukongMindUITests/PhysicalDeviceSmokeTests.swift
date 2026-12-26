import UIKit
import XCTest

/// Small checks that also make sense on the real iPhone (`scripts/device-check.sh`): offline, on a local page or
/// seeded records. The live browser-agent check is manual: it needs `TEST_RUNNER_ANTHROPIC_API_KEY` and skips without it.
final class PhysicalDeviceSmokeTests: DCUITestCase {
    /// History's row gestures: from the left Delete, which asks first for a summary; from the right Keep.
    func testManageRowsUseMailStyleSwipeActions() throws {
        try skipUnlessPhone("The iPad panel shows the same History view.")
        let app = launch(["-ui-test-manage-swipe"])
        openForumMenu(in: app)
        app.buttons["History"].firstMatch.tap()
        XCTAssertTrue(waitOrDump(any(app, "historyView"), timeout: 10, in: app))

        let deleteRow = any(app, "savedSummaryRow-999997")
        XCTAssertTrue(reveal(deleteRow, in: app))
        deleteRow.swipeRight()
        let delete = app.buttons["Delete"]
        XCTAssertTrue(delete.waitForExistence(timeout: 5))
        delete.tap()
        let confirm = app.buttons["Delete summary and chat"]
        XCTAssertTrue(confirm.waitForExistence(timeout: 5), "Deleting a summary did not ask.")
        confirm.tap()
        XCTAssertTrue(waitForGone(deleteRow, timeout: 5))

        let keepRow = any(app, "savedSummaryRow-999998")
        XCTAssertTrue(reveal(keepRow, in: app))
        keepRow.swipeLeft()
        let keep = app.buttons["Keep"]
        XCTAssertTrue(keep.waitForExistence(timeout: 5))
        keep.tap()
        XCTAssertTrue(waitForGone(keep, timeout: 5))
        keepRow.swipeLeft()
        XCTAssertTrue(app.buttons["Unkeep"].waitForExistence(timeout: 5), "Keep did not stick.")
    }

    /// Rotating keeps the drawer and what is in it; the bar is where Settings › Browser › Top puts it.
    func testPhoneKeepsTheAIDrawerInLandscape() throws {
        try skipUnlessPhone("The AI drawer is an iPhone behavior.")
        let server = FixtureSpaForumServer()
        try server.start()
        defer { server.stop() }
        let app = launch(["-dc-open", server.plainURL, "-dc-no-provider", "-dc-bar", "top"], orientation: .landscapeRight)
        XCTAssertTrue(waitForHittable(app.webViews.staticTexts["Just a page."].firstMatch, timeout: Self.webKitLimit), "The page did not show.")
        XCTAssertLessThan(app.buttons["browserTitle"].frame.maxY, app.webViews.firstMatch.frame.midY, "Top puts the bar above the page.")
        showAssistant(in: app)
        XCTAssertTrue(drawerState(in: app).waitForExistence(timeout: 10), "The AI button did not open the drawer.")

        XCUIDevice.shared.orientation = .portrait
        let window = app.windows.firstMatch
        XCTAssertTrue(wait(timeout: 10) { window.frame.height > window.frame.width }, "The app did not rotate.")
        XCTAssertTrue(waitForHittable(app.buttons["assistantMoreMenu"]), "The drawer's header is not usable after rotating.")
        XCTAssertTrue(drawerState(in: app).exists, "Rotating closed the drawer.")
    }

    func testLiveBrowserAgentDarkAndHideSidebar() throws {
        let apiKey = (ProcessInfo.processInfo.environment["ANTHROPIC_API_KEY"] ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !apiKey.isEmpty else {
            throw XCTSkip("Set TEST_RUNNER_ANTHROPIC_API_KEY to run the live browser agent check.")
        }

        let beforeApp = launch(["-dc-browser-agent-fixture-page", "-AppleInterfaceStyle", "Light"])
        let beforeWebView = beforeApp.webViews.firstMatch
        XCTAssertTrue(beforeWebView.waitForExistence(timeout: 20), "The fixture web view did not load.")
        XCTAssertTrue(
            beforeWebView.staticTexts["Sponsored Sidebar"].waitForExistence(timeout: 10),
            "The fixture sidebar should be visible before the browser agent runs."
        )
        RunLoop.current.run(until: Date().addingTimeInterval(1.5))
        attachScreenshot(named: "m1-before")
        beforeApp.terminate()

        XCUIDevice.shared.orientation = .portrait
        let app = XCUIApplication()
        app.launchEnvironment["ANTHROPIC_API_KEY"] = apiKey
        app.launchArguments = [
            "-dc-skip-onboarding", "-dc-keep-done-line",
            "-dc-browser-agent-live-prompt", "make this page dark and hide the sidebar",
            "-dc-browser-agent-live-model", "claude-haiku-5-5",
            "-dc-drawer-detent", "medium",
            "-AppleInterfaceStyle", "Light"
        ]
        app.launch()

        let webView = app.webViews.firstMatch
        XCTAssertTrue(webView.waitForExistence(timeout: 20), "The browser web view did not appear.")
        XCTAssertTrue(any(app, "agentPanel").waitForExistence(timeout: 20), "The browser agent panel did not open.")
        XCTAssertTrue(any(app, "pageCapabilitiesSeal").waitForExistence(timeout: 10), "The This page seal is missing.")

        let statusLine = any(app, "agentStatusLine")
        let finished = wait(timeout: 90) {
            guard statusLine.exists else { return false }
            let label = statusLine.label
            return label.contains("Done") || label.contains("Turn failed") || label.contains("Stopped")
        }
        if !finished || !statusLine.label.contains("Done") {
            attachTree(app, named: "Browser agent failure tree")
            attachScreenshot(named: "m1-failure")
            XCTFail("Browser agent did not complete cleanly (status: \(statusLine.exists ? statusLine.label : "missing")).")
            return
        }

        let finalStatus = statusLine.label
        RunLoop.current.run(until: Date().addingTimeInterval(1.5))
        attachScreenshot(named: "m1-after-medium")

        XCTAssertFalse(
            webView.staticTexts["Sponsored Sidebar"].exists,
            "The sidebar should be hidden after the browser agent runs."
        )
        XCTAssertTrue(any(app, "agentAssistantReply").exists, "The assistant reply must appear after tool calls finish.")

        if usesDrawerLayout(app) {
            dragDrawer(in: app, to: 0.08)
        }
        let stepsSummary = any(app, "agentStepsSummary")
        if stepsSummary.waitForExistence(timeout: 5), (stepsSummary.value as? String) == "Collapsed" {
            stepsSummary.tap()
        }
        let toolRows = app.descendants(matching: .any).matching(identifier: "agentToolRow")
        XCTAssertTrue(wait(timeout: 5) { toolRows.count >= 1 }, "Every tool call must appear in the conversation.")

        let rowLabels = (0..<toolRows.count).map { "[\($0 + 1)] \(toolRows.element(boundBy: $0).label)" }
        attachText(
            (["Status: \(finalStatus)"] + rowLabels).joined(separator: "\n"),
            named: "m1-tool-calls"
        )
        RunLoop.current.run(until: Date().addingTimeInterval(1.0))
        attachScreenshot(named: "m1-after-tools")
        app.terminate()
    }

    private func attachScreenshot(named name: String) {
        let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
