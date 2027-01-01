import Foundation
import Network
import UIKit
import XCTest

/// Tabs (design-browser-bar-tabs-models.md): real taps that open tabs from a page, the overview's gestures, the
/// Agent's "Show" row and the run limit at the composer. Tab state, limits, History, Undo, Recently Closed and
/// VoiceOver actions are BrowserTabsTests and TabsToolTests.
final class BrowserTabsUITests: DCUITestCase {
    /// The refused fourth run keeps the draft in the composer, under it the notice.
    func testFourthConcurrentRunShowsNoticeAndKeepsTheDraft() throws {
        let app = launch(
            ["-dc-browser-agent-demo", "run-limit", "-dc-drawer-detent", "medium"],
            orientation: isPhone ? .portrait : .landscapeLeft
        )
        showAssistant(in: app)

        let input = app.textViews["agentPromptInput"].firstMatch
        XCTAssertTrue(waitOrDump(input, timeout: 20, in: app), "Agent composer input missing.")
        type("Summarize the main points", into: input)

        let sendButton = app.buttons["agentSendButton"].firstMatch
        XCTAssertTrue(waitForHittable(sendButton, timeout: 10), "Send button not hittable.")
        sendButton.tap()

        let notice = any(app, "agentRunLimitNotice")
        XCTAssertTrue(waitOrDump(notice, timeout: 10, in: app), "4th-run refusal notice did not appear under the composer.")
        XCTAssertEqual(notice.label, "3 runs are going. Wait for one or stop it")
        XCTAssertGreaterThanOrEqual(notice.frame.minY, input.frame.maxY - 6, "Refusal notice must sit below the composer input box.")
        let draftValue = (input.value as? String) ?? ""
        XCTAssertTrue(draftValue.contains("Summarize the main points"), "Refusing a 4th run must keep the draft: \(draftValue)")
        XCTAssertFalse(app.buttons["agentStopButton"].exists, "4th run must not have started.")
    }

    /// The Agent's "Opened a new tab" row: Show switches the front tab and, on iPhone, lowers the large drawer.
    func testTabsToolShowButtonSwitchesToTheOpenedTab() throws {
        let server = LocalTabsUIFixture()
        try server.start()
        defer { server.stop() }

        let app = launch(
            ["-dc-open", server.guideURL, "-dc-browser-agent-demo", "tabs-open", "-dc-drawer-detent", "large"],
            orientation: isPhone ? .portrait : .landscapeLeft
        )
        showAssistant(in: app)

        let reply = any(app, "agentAssistantReply")
        XCTAssertTrue(waitOrDump(reply, timeout: 30, in: app), "Recorded reply did not appear.")
        let showButton = app.buttons["agentToolShowTab"].firstMatch
        XCTAssertTrue(waitOrDump(showButton, timeout: 10, in: app), "Show button did not appear on the opened-tab row.")
        if !usesDrawerLayout(app) {
            XCTAssertTrue(app.webViews.staticTexts["Harbor Ferry Field Guide"].firstMatch.exists, "The front tab moved before Show.")
        }
        showButton.tap()

        let companionHeading = app.webViews.staticTexts["Companion Ferry Schedule"].firstMatch
        XCTAssertTrue(waitOrDump(companionHeading, timeout: Self.webKitLimit, in: app), "Show did not switch the front tab.")
        if usesDrawerLayout(app) {
            let state = drawerState(in: app)
            XCTAssertTrue(wait(timeout: 10) { state.label.contains("detent=medium") }, "Show did not lower the drawer: \(state.label)")
        }
        XCTAssertTrue(waitForGone(any(app, "agentAssistantReply"), timeout: 5), "The opened tab must start with its own conversation.")
    }

    private func tapTabsButton(in app: XCUIApplication) {
        let button = app.buttons["browserTabsButton"].firstMatch
        XCTAssertTrue(waitOrDump(button, timeout: 10, in: app), "Tabs button missing in browser bar.")
        button.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
    }

    private func tapCardClose(on card: XCUIElement) {
        card.coordinate(withNormalizedOffset: CGVector(dx: 1, dy: 0))
            .withOffset(CGVector(dx: -22, dy: 22))
            .tap()
    }

    func testTabOverviewOpenAddCloseByButtonAndSwipeAndDragReorder() throws {
        let server = LocalTabsUIFixture()
        try server.start()
        defer { server.stop() }
        // A seeded launch restores no tabs from earlier runs; no sample drawer opens over the page.
        let app = launch(
            ["-AppleLanguages", "(en)", "-AppleLocale", "en_US", "-dc-open", server.guideURL,
             "-dc-seed-open-tabs", "1", "-dc-drawer-first-run"],
            orientation: isPhone ? .portrait : .landscapeLeft
        )

        let guideHeading = app.webViews.staticTexts["Harbor Ferry Field Guide"].firstMatch
        XCTAssertTrue(waitOrDump(guideHeading, timeout: Self.webKitLimit, in: app), "Initial guide page did not load.")
        // A window.open without a user gesture stays blocked.
        XCTAssertFalse(app.webViews.staticTexts["Auto Blocked Window"].exists, "Non-gesture window.open should be blocked.")

        let blankLink = app.webViews.links["Open Companion Schedule in New Tab"].firstMatch
        XCTAssertTrue(waitForHittable(blankLink, timeout: 20), "The new-tab link cannot be tapped.")
        blankLink.tap()
        let companionHeading = app.webViews.staticTexts["Companion Ferry Schedule"].firstMatch
        XCTAssertTrue(waitOrDump(companionHeading, timeout: Self.webKitLimit, in: app), "The link opened no new tab.")

        let popupButton = app.webViews
            .descendants(matching: .any)
            .matching(label(contains: "Open Tariff Reference Window"))
            .firstMatch
        XCTAssertTrue(waitOrDump(popupButton, timeout: 20, in: app), "The page has no popup button.")
        popupButton.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
        let popupHeading = app.webViews.staticTexts["Summer Tariff Reference"].firstMatch
        XCTAssertTrue(waitOrDump(popupHeading, timeout: Self.webKitLimit, in: app), "The tapped window.open opened no tab.")

        if !usesDrawerLayout(app) {
            XCTAssertTrue(any(app, "aiPanel").exists, "iPad split layout should show Agent panel on a web page.")
        }

        // Open the tab overview from the bar's Tabs button.
        tapTabsButton(in: app)
        let overview = any(app, "tabOverview")
        XCTAssertTrue(waitOrDump(overview, timeout: 20, in: app), "Tab overview did not open.")

        if !usesDrawerLayout(app) {
            XCTAssertFalse(any(app, "aiPanel").exists, "iPad Agent panel must hide while the tab overview shows.")
        }

        let countLabel = any(app, "tabOverviewCount")
        XCTAssertTrue(waitOrDump(countLabel, timeout: 20, in: app), "The overview has no tab count.")
        XCTAssertTrue(wait(timeout: 20) { countLabel.label == "3 tabs" }, "Got \(countLabel.label)")

        // One tap on a non-current card (t2) from a fresh overview shows that tab and leaves the overview.
        any(app, "tabOverviewCard-t2").coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
        XCTAssertTrue(waitForGone(overview, timeout: 20), "One tap on a card must leave the overview.")
        XCTAssertTrue(waitOrDump(companionHeading, timeout: Self.webKitLimit, in: app), "The chosen card's page does not show.")
        tapTabsButton(in: app)
        XCTAssertTrue(waitOrDump(overview, timeout: 20, in: app), "Tab overview did not reopen.")

        // Tap `+` (New tab): opens Tab 4 on Home and closes the overview.
        let newTabButton = app.buttons["tabOverviewNewTab"].firstMatch
        XCTAssertTrue(waitOrDump(newTabButton, timeout: 20, in: app), "The overview has no New tab button.")
        newTabButton.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
        XCTAssertTrue(waitForGone(overview, timeout: 20), "Opening a new tab should zoom into Home.")

        // Reopen the overview: 4 tabs are open (Guide, Companion, Tariff, Home).
        tapTabsButton(in: app)
        XCTAssertTrue(waitOrDump(overview, timeout: 20, in: app), "Tab overview did not open over Home.")
        XCTAssertTrue(wait(timeout: 20) { countLabel.label == "4 tabs" }, "Got \(countLabel.label)")

        let card1 = any(app, "tabOverviewCard-t1")
        let card2 = any(app, "tabOverviewCard-t2")
        let card3 = any(app, "tabOverviewCard-t3")
        let card4 = any(app, "tabOverviewCard-t4")
        XCTAssertTrue(wait(timeout: 20) { card1.exists && card2.exists && card3.exists && card4.exists }, "Not all four cards show.")
        XCTAssertTrue(card1.label.contains("Harbor Ferry Field Guide"), "Got \(card1.label)")
        XCTAssertTrue(card4.label.contains("Home") && card4.label.contains("current tab"), "Got \(card4.label)")

        if isPhone {
            // 2-column grid on iPhone: card1 and card2 sit on row 1, card3 and card4 on row 2.
            XCTAssertLessThan(card1.frame.minX, card2.frame.minX)
            XCTAssertEqual(card1.frame.minY, card2.frame.minY, accuracy: 8)
            XCTAssertGreaterThan(card3.frame.minY, card1.frame.maxY - 8)
        } else {
            // 4-column grid on iPad: all 4 cards sit side by side on row 1.
            XCTAssertLessThan(card1.frame.minX, card2.frame.minX)
            XCTAssertLessThan(card2.frame.minX, card3.frame.minX)
            XCTAssertLessThan(card3.frame.minX, card4.frame.minX)
            XCTAssertEqual(card1.frame.minY, card4.frame.minY, accuracy: 8)
        }

        // Long-press and drag card1 onto card2 to reorder (`t2` moves before `t1`).
        let startDrag = card1.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        let endDrag = card2.coordinate(withNormalizedOffset: CGVector(dx: 0.65, dy: 0.5))
        // The card must lift before the finger moves, and the other card must see the finger before it lets go.
        startDrag.press(forDuration: 1.5, thenDragTo: endDrag, withVelocity: .slow, thenHoldForDuration: 1)
        // A card can be out of the tree for a moment while it drops: reading `frame` then ends the test at once.
        XCTAssertTrue(
            wait(timeout: 20) {
                guard let first = try? card1.snapshot().frame, let second = try? card2.snapshot().frame else { return false }
                return second.minX < first.minX
            },
            "Long-press drag should leave both cards, card2 before card1."
        )

        // Close card3 via the top-trailing × button.
        tapCardClose(on: card3)
        // First, because it goes after 5 s.
        XCTAssertTrue(any(app, "tabClosedToast").waitForExistence(timeout: 20), "No toast after closing a tab.")
        XCTAssertTrue(waitForGone(card3, timeout: 20), "Closing card3 with × button should remove it.")
        XCTAssertTrue(wait(timeout: 20) { countLabel.label == "3 tabs" }, "Got \(countLabel.label)")

        // Recently Closed: the row brings card3 back.
        let recentlyClosed = app.buttons["tabOverviewRecentlyClosed"].firstMatch
        XCTAssertTrue(waitOrDump(recentlyClosed, timeout: 20, in: app), "No Recently Closed button after a close.")
        recentlyClosed.tap()
        let row = any(app, "recentlyClosedRow-t3")
        XCTAssertTrue(waitOrDump(row, timeout: 20, in: app), "Recently Closed does not list the tab.")
        row.tap()
        XCTAssertTrue(wait(timeout: 20) { card3.exists && countLabel.label == "4 tabs" }, "The row did not reopen the tab.")
        tapCardClose(on: card3)
        XCTAssertTrue(waitForGone(card3, timeout: 20), "The reopened tab did not close.")

        // Close card4 (Home) by swiping sideways.
        card4.swipeLeft()
        XCTAssertTrue(waitForGone(card4, timeout: 20), "Swiping card4 sideways should close it.")
        XCTAssertTrue(wait(timeout: 20) { countLabel.label == "2 tabs" }, "Got \(countLabel.label)")

        // Tap card2 (Companion Ferry Schedule) to zoom into it; on iPad the Agent panel returns.
        card2.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap()
        XCTAssertTrue(waitForGone(overview, timeout: 20), "A tap on card2 must leave the overview.")
        XCTAssertTrue(waitOrDump(companionHeading, timeout: Self.webKitLimit, in: app), "The chosen card's page does not show.")
        if !usesDrawerLayout(app) {
            XCTAssertTrue(waitOrDump(any(app, "aiPanel"), timeout: 20, in: app), "iPad Agent panel must return on the chosen tab.")
        }

        // Long-press on the bar's Tabs button: the menu lists the open tabs and switches.
        let tabsButton = app.buttons["browserTabsButton"].firstMatch
        XCTAssertTrue(waitOrDump(tabsButton, timeout: 20, in: app), "The bar has no Tabs button.")
        tabsButton.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).press(forDuration: 1.0)
        let guideMenuAction = app.buttons.matching(label(contains: "Harbor Ferry Field Guide")).firstMatch
        XCTAssertTrue(waitOrDump(guideMenuAction, timeout: 20, in: app), "The long-press menu lists no open tab.")
        guideMenuAction.tap()
        XCTAssertTrue(waitOrDump(guideHeading, timeout: 20, in: app), "Choosing a tab from the menu must switch to it.")
    }

    /// Search in the overview: only matching cards, a clear "nothing found", a closed tab comes back from it; then the
    /// address bar offers the other open tab.
    func testSearchFindsOpenAndClosedTabsAndTheAddressBarSwitchesToATab() throws {
        let server = LocalTabsUIFixture()
        try server.start()
        defer { server.stop() }
        let app = launch(
            ["-AppleLanguages", "(en)", "-AppleLocale", "en_US", "-dc-open", server.guideURL,
             "-dc-seed-open-tabs", "1", "-dc-drawer-first-run"],
            orientation: isPhone ? .portrait : .landscapeLeft
        )
        let blankLink = app.webViews.links["Open Companion Schedule in New Tab"].firstMatch
        XCTAssertTrue(waitForHittable(blankLink, timeout: Self.webKitLimit), "The new-tab link cannot be tapped.")
        blankLink.tap()
        let companionHeading = app.webViews.staticTexts["Companion Ferry Schedule"].firstMatch
        XCTAssertTrue(waitOrDump(companionHeading, timeout: Self.webKitLimit, in: app), "The link opened no new tab.")

        tapTabsButton(in: app)
        let guide = any(app, "tabOverviewCard-t1")
        let companion = any(app, "tabOverviewCard-t2")
        let search = app.buttons["tabOverviewSearch"].firstMatch
        XCTAssertTrue(waitOrDump(search, timeout: 20, in: app), "The overview has no search button.")
        XCTAssertTrue(waitForBarItem(search, timeout: 20), "The search button cannot be tapped.")
        tapBarItem(search)
        let field = app.textFields["tabSearchField"].firstMatch
        XCTAssertTrue(waitOrDump(field, timeout: 20, in: app), "No search field.")
        type("companion", into: field)
        XCTAssertTrue(waitForGone(guide, timeout: 20), "A tab that does not match still shows.")
        XCTAssertTrue(companion.exists, "The matching tab does not show.")
        XCTAssertLessThanOrEqual(field.frame.maxY, app.keyboards.firstMatch.exists ? app.keyboards.firstMatch.frame.minY : app.frame.maxY,
                                 "The keyboard covers the field.")
        field.typeText("zzz")
        XCTAssertTrue(waitOrDump(app.staticTexts["No tabs found"].firstMatch, timeout: 20, in: app), "Nothing says that no tab matches.")

        // Close the tab, then find it among the closed ones.
        tapBarItem(app.buttons["tabSearchCancel"].firstMatch)
        XCTAssertTrue(waitOrDump(companion, timeout: 20, in: app), "Cancel does not bring all tabs back.")
        XCTAssertTrue(waitUntilStill(companion, timeout: 20), "The card does not come to rest after Cancel.")
        tapCardClose(on: companion)
        XCTAssertTrue(waitForGone(companion, timeout: 20), "The tab did not close.")
        XCTAssertTrue(waitForBarItem(search, timeout: 20), "The search button cannot be tapped after a tab was closed.")
        tapBarItem(search)
        type("companion", into: field)
        let closedRow = any(app, "tabSearchClosedRow-t2")
        XCTAssertTrue(waitOrDump(closedRow, timeout: 20, in: app), "The search does not find the closed tab.")
        closedRow.tap()
        XCTAssertTrue(waitForGone(any(app, "tabOverview"), timeout: 20), "The reopened tab is not shown.")
        XCTAssertTrue(waitOrDump(companionHeading, timeout: Self.webKitLimit, in: app), "The reopened tab has no page.")

        let title = app.buttons["browserTitle"]
        XCTAssertTrue(waitForBarItem(title, timeout: 20), "No address bar.")
        tapBarItem(title)
        let address = app.textFields["addressField"]
        XCTAssertTrue(waitOrDump(address, timeout: 20, in: app), "The address bar did not open.")
        address.typeText("harbor")
        let row = app.buttons["addressSuggestion-tab-t1"].firstMatch
        XCTAssertTrue(waitOrDump(row, timeout: 20, in: app), "The address bar does not offer the open tab.")
        row.tap()
        XCTAssertTrue(waitOrDump(app.webViews.staticTexts["Harbor Ferry Field Guide"].firstMatch, timeout: 20, in: app), "The row did not switch to the tab.")
    }

}

private final class LocalTabsUIFixture: @unchecked Sendable {
    private let queue = DispatchQueue(label: "BrowserTabsUITests.Fixture")
    private var listener: NWListener?
    private(set) var port: UInt16 = 0

    var baseURL: String { "http://127.0.0.1:\(port)" }
    var guideURL: String { "\(baseURL)/guide" }

    func start() throws {
        let params = NWParameters.tcp
        params.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        let listener = try NWListener(using: params)
        let ready = DispatchSemaphore(value: 0)
        listener.stateUpdateHandler = { state in
            if case .ready = state { ready.signal() }
            if case .failed = state { ready.signal() }
        }
        listener.newConnectionHandler = { [weak self] conn in self?.handle(conn) }
        listener.start(queue: queue)
        _ = ready.wait(timeout: .now() + 5)
        guard let port = listener.port?.rawValue else {
            listener.cancel()
            throw URLError(.cannotConnectToHost)
        }
        self.listener = listener
        self.port = port
    }

    func stop() {
        listener?.cancel()
        listener = nil
    }

    private func handle(_ conn: NWConnection) {
        conn.start(queue: queue)
        conn.receive(minimumIncompleteLength: 1, maximumLength: 16_384) { data, _, _, _ in
            guard let data, let req = String(data: data, encoding: .utf8) else {
                conn.cancel()
                return
            }
            let firstLine = req.components(separatedBy: "\r\n").first ?? ""
            let parts = firstLine.split(separator: " ")
            let rawPath = parts.count >= 2 ? String(parts[1]) : "/"
            let path = rawPath.components(separatedBy: "?").first ?? "/"

            let body: String
            switch path {
            case "/guide":
                body = """
                <!doctype html>
                <html>
                <head>
                  <meta charset="utf-8">
                  <meta name="viewport" content="width=device-width, initial-scale=1">
                  <title>Harbor Ferry Field Guide</title>
                  <style>
                    :root { color-scheme: light dark; }
                    body { font-family: -apple-system, sans-serif; margin: 24px; line-height: 1.5; background: #faf8f5; color: #1c1917; }
                    .badge { display: inline-block; padding: 4px 10px; border-radius: 6px; background: #e7e5e4; font-size: 13px; font-weight: 600; }
                    .card { margin-top: 18px; padding: 18px; border-radius: 12px; background: #ffffff; border: 1px solid #d6d3d1; }
                    a.cta { display: inline-block; margin-top: 14px; padding: 12px 16px; border-radius: 10px; background: #1c1917; color: #fafaf9; text-decoration: none; font-weight: 600; }
                    .sidebar { margin-top: 18px; padding: 12px; border-radius: 8px; background: #f5f5f4; color: #57534e; font-size: 14px; }
                    @media (prefers-color-scheme: dark) {
                      body { background: #161514; color: #f5f5f4; }
                      .badge { background: #292524; color: #e7e5e4; }
                      .card { background: #211f1d; border-color: #3f3b37; }
                      a.cta { background: #f5f5f4; color: #1c1917; }
                      .sidebar { background: #24211f; color: #a8a29e; }
                    }
                  </style>
                </head>
                <body>
                  <span class="badge">Route NF-04 · Tab 1</span>
                  <h1>Harbor Ferry Field Guide</h1>
                  <p>Morning crossings depart Pier 7 every 20 minutes with priority boarding for foot passengers.</p>
                  <div class="card">
                    <strong>Connected timetable</strong>
                    <p>Open the companion schedule in a separate tab while keeping this guide and its Agent conversation open.</p>
                    <a id="companion-blank" class="cta" href="/companion" target="_blank" rel="noopener">Open Companion Schedule in New Tab</a>
                  </div>
                  <aside class="sidebar">Terminal bulletin: Bay wind 11 kt NW.</aside>
                  <script>
                    window.blockedOnLoad = window.open('/auto-blocked');
                  </script>
                </body>
                </html>
                """
            case "/companion":
                body = """
                <!doctype html>
                <html>
                <head>
                  <meta charset="utf-8">
                  <meta name="viewport" content="width=device-width, initial-scale=1">
                  <title>Companion Ferry Schedule</title>
                  <style>
                    :root { color-scheme: light dark; }
                    body { font-family: -apple-system, sans-serif; margin: 24px; line-height: 1.5; background: #f4f7fb; color: #0f172a; }
                    .badge { display: inline-block; padding: 4px 10px; border-radius: 6px; background: #dbeafe; color: #1e3a8a; font-size: 13px; font-weight: 600; }
                    .card { margin-top: 18px; padding: 18px; border-radius: 12px; background: #ffffff; border: 1px solid #cbd5e1; }
                    button.cta { margin-top: 14px; padding: 12px 16px; border-radius: 10px; border: none; background: #1e3a8a; color: #ffffff; font-size: 16px; font-weight: 600; }
                    @media (prefers-color-scheme: dark) {
                      body { background: #131822; color: #f1f5f9; }
                      .badge { background: #1e293b; color: #93c5fd; }
                      .card { background: #1c2432; border-color: #334155; }
                      button.cta { background: #60a5fa; color: #0f172a; }
                    }
                  </style>
                </head>
                <body>
                  <span class="badge">Opened via target=_blank · Front Tab</span>
                  <h1>Companion Ferry Schedule</h1>
                  <p>First boat 06:10 · Last boat 22:50 · Peak headway 15 minutes.</p>
                  <div class="card">
                    <strong>Fare classes</strong>
                    <p>Check seasonal foot-passenger and bicycle fare rules in a reference window.</p>
                    <button id="popup-btn" type="button" aria-label="Open Tariff Reference Window" class="cta" onclick="window.open('/popup-tariff');">Open Tariff Reference Window</button>
                  </div>
                </body>
                </html>
                """
            case "/popup-tariff":
                body = """
                <!doctype html>
                <html>
                <head>
                  <meta charset="utf-8">
                  <meta name="viewport" content="width=device-width, initial-scale=1">
                  <title>Summer Tariff Reference</title>
                  <style>
                    body { font-family: -apple-system, sans-serif; margin: 24px; line-height: 1.5; background: #f7fee7; color: #1a2e05; }
                    .badge { display: inline-block; padding: 4px 10px; border-radius: 6px; background: #d9f99d; font-size: 13px; font-weight: 600; }
                  </style>
                </head>
                <body>
                  <span class="badge">Opened via window.open · Front Tab</span>
                  <h1>Summer Tariff Reference</h1>
                  <p>Adult single crossing $6.50 · Bicycle supplement $1.00.</p>
                </body>
                </html>
                """
            default:
                body = """
                <!doctype html>
                <html>
                <head><meta charset="utf-8"><title>Auto Blocked Window</title></head>
                <body><h1>Auto Blocked Window</h1></body>
                </html>
                """
            }

            let bytes = Data(body.utf8)
            let header = "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: \(bytes.count)\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n"
            let closeQueue = self.queue
            conn.send(content: Data(header.utf8) + bytes, isComplete: true, completion: .contentProcessed { _ in
                closeQueue.asyncAfter(deadline: .now() + .milliseconds(200)) {
                    conn.cancel()
                }
            })
        }
    }
}
