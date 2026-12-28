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

    /// Voice hears "Order the toffee" and hands it off; the Agent reads the page and answers.
    private func launchVoice(developer: Bool, extra: [String] = []) throws -> XCUIApplication {
        let server = FixtureWordPressServer()
        try server.start()
        addTeardownBlock { server.stop() }
        server.toolChatHandler = { messages in
            if messages.contains(where: { $0["role"] as? String == "tool" }) {
                return ["message": ["role": "assistant", "content": "The toffee is ordered."], "done": true, "done_reason": "stop"]
            }
            let call: [String: Any] = ["id": "call_read", "function": ["name": "read_page", "arguments": [String: Any]()]]
            return ["message": ["role": "assistant", "content": "", "tool_calls": [call]], "done": true, "done_reason": "stop"]
        }
        let app = launch([
            "-AppleLanguages", "(en)", "-AppleLocale", "en_US", "-dc-open", server.postURL, "-dc-fixture-model", server.baseURL,
            "-dc-browse-debug", "-dc-voice-fake", "-dc-voice-fake-hears", "Order the toffee"
        ] + (developer ? ["-dc-developer-mode"] : []) + extra, orientation: isPhone ? .portrait : .landscapeLeft)
        let mic = app.buttons["voiceButton"].firstMatch
        tapBarItem(waitForBarItem(mic, timeout: 5) ? mic : app.buttons["aiButton"])
        XCTAssertTrue(waitOrDump(any(app, "voiceBand"), timeout: 10, in: app) || mic.exists, "Voice did not start.")
        showAssistant(in: app)
        XCTAssertTrue(waitOrDump(any(app, "agentAssistantReply"), timeout: 30, in: app), "The spoken request did not run.")
        // The page's own summary stands above the conversation and moves the rows while it comes.
        XCTAssertTrue(any(app, "summaryContent").waitForExistence(timeout: Self.webKitLimit), "The page was not summarized.")
        if usesDrawerLayout(app) {
            dragDrawer(in: app, to: 0.08, settle: 0)
            XCTAssertTrue(wait(timeout: 5) { drawerState(in: app).label == "detent=large" }, "The drawer did not go up.")
        }
        return app
    }

    func testDeveloperModeShowsWhatTheVoiceModelDid() throws {
        let app = try launchVoice(developer: true)
        let knows = any(app, "voiceDevKnows"), call = any(app, "voiceDevCall"), step = any(app, "agentToolRow")
        XCTAssertTrue(waitForHittable(call, timeout: 10), "No row for the voice model's tool call.")
        XCTAssertTrue(wait(timeout: 5) { call.label == "Voice model called hand_off_to_agent, request: Order the toffee · started" }, call.label)
        XCTAssertTrue(step.label.hasPrefix("Agent called read_page"), step.label)
        // The words, what voice made of them, and the run it started.
        let order = [knows, any(app, "agentVoiceUser"), call, step].map(\.frame.minY)
        XCTAssertEqual(order, order.sorted())
        captureIfRequested("dev-rows")

        call.tap()
        let arguments = any(app, "voiceDevArguments")
        XCTAssertTrue(arguments.waitForExistence(timeout: 5), "The row did not open.")
        XCTAssertEqual(arguments.label, "request: Order the toffee")
        XCTAssertTrue(any(app, "voiceDevResult").label.hasPrefix("status: started"), any(app, "voiceDevResult").label)
        XCTAssertTrue(any(app, "voiceDevNotes").label.hasPrefix("Result sent to the model at"), any(app, "voiceDevNotes").label)
        captureIfRequested("dev-call-open")
        let run = app.buttons["voiceDevShowRun"]
        XCTAssertTrue(reveal(run, in: app))
        run.tap()
        XCTAssertTrue(wait(timeout: 5) { any(app, "agentScroll").frame.contains(step.frame) }, "The Agent's run is not in view.")

        let openLog = app.buttons["voiceDevOpenLog"]
        XCTAssertTrue(reveal(openLog, in: app))
        openLog.tap()
        let log = any(app, "voiceDevLog"), entry = any(app, "voiceDevEntry-toolCall")
        let opened = waitForHittable(entry, timeout: 10)
        captureIfRequested("dev-log-at-call")
        if !opened { print(app.debugDescription) }
        XCTAssertTrue(opened, "The log did not open at the call.")
        XCTAssertTrue(entry.label.contains("request: Order the toffee"), entry.label)
        app.buttons["voiceDevDone"].tap()
        XCTAssertTrue(waitForGone(log, timeout: 5))

        for _ in 0..<8 where !knows.isHittable { any(app, "agentScroll").swipeDown() }
        XCTAssertTrue(knows.isHittable, "The way to the set-up is not at the start of the conversation.")
        knows.tap()
        XCTAssertTrue(waitForHittable(any(app, "voiceDevSetUp-model"), timeout: 10), "The set-up is not at the top.")
        XCTAssertTrue(any(app, "voiceDevSetUp-instructions").exists)
        captureIfRequested("dev-set-up")
        let heard = any(app, "voiceDevEntry-heard")
        for _ in 0..<8 where !heard.isHittable { log.swipeUp() }
        XCTAssertTrue(heard.label.contains("Order the toffee"), heard.label)
        captureIfRequested("dev-log")
    }

    /// The voice model hears him and does nothing: the app hands his words over, and the log says so.
    func testTheLogSaysWhenTheAppHandedOverForTheVoiceModel() throws {
        let app = try launchVoice(developer: true, extra: ["-dc-voice-fake-silent"])
        let knows = any(app, "voiceDevKnows"), said = any(app, "agentVoiceUser"), step = any(app, "agentToolRow")
        XCTAssertTrue(step.waitForExistence(timeout: 5))
        XCTAssertTrue(said.exists && said.frame.minY < step.frame.minY, "The words do not stand above their run.")
        XCTAssertFalse(any(app, "voiceDevCall").exists, "The voice model called nothing.")
        capture("fallback-chat")
        for _ in 0..<8 where !knows.isHittable { any(app, "agentScroll").swipeDown() }
        knows.tap()
        let log = any(app, "voiceDevLog"), entry = any(app, "voiceDevEntry-handedOver")
        XCTAssertTrue(log.waitForExistence(timeout: 10))
        for _ in 0..<8 where !entry.isHittable { log.swipeUp() }
        XCTAssertTrue(entry.isHittable, "The log does not say that the app handed over.")
        XCTAssertTrue(entry.label.contains("request: Order the toffee") && entry.label.contains("waited: 4"), entry.label)
        capture("fallback-log")
    }

    /// A tap under the spoken words keeps the turn, also after voice has ended; Settings › Voice lists it, and it gets
    /// a cause.
    func testAVoiceTurnThatWentWrongIsKeptAndGetsACause() throws {
        let app = try launchVoice(developer: true)
        let wrong = app.buttons["agentVoiceWrong"], kept = any(app, "agentVoiceKept"), undo = app.buttons["agentVoiceUnkeep"]
        // While voice runs, the fake server's next greeting may come during the tap, move the chat and cancel it.
        let end = app.buttons["drawerVoiceEnd"]
        XCTAssertTrue(waitForHittable(end, timeout: 5))
        end.tap()
        XCTAssertTrue(waitForGone(end, timeout: 5))
        XCTAssertTrue(waitForHittable(wrong, timeout: 10), "No button under the spoken words.")
        XCTAssertTrue(waitUntilStill(wrong), "The chat keeps moving.")
        XCTAssertGreaterThanOrEqual(wrong.frame.height, 44)
        captureIfRequested("mark-button")
        wrong.tap()
        XCTAssertTrue(kept.waitForExistence(timeout: 5), "The tap kept nothing.")
        undo.tap()
        XCTAssertTrue(waitForHittable(wrong, timeout: 5), "Undo did not take it back.")
        wrong.tap()
        XCTAssertTrue(kept.waitForExistence(timeout: 5))
        captureIfRequested("mark-kept")

        openSettings(in: app)
        let voice = app.buttons["settingsRow-voice"], list = app.buttons["settingsRow-voiceMisses"]
        XCTAssertTrue(reveal(voice, in: app))
        voice.tap()
        XCTAssertTrue(app.navigationBars["Voice"].waitForExistence(timeout: 10))
        XCTAssertTrue(reveal(list, in: app), "Settings › Voice has no row for the kept turns.")
        XCTAssertTrue(list.label.contains("1"), list.label)
        captureIfRequested("mark-settings")
        list.tap()
        let turn = app.buttons["voiceMiss"]
        XCTAssertTrue(waitForHittable(turn, timeout: 10), "The kept turn is not in the list.")
        XCTAssertTrue(turn.label.contains("Order the toffee"), turn.label)
        let sound = app.switches["voiceMissesSound"]
        XCTAssertEqual(sound.value as? String, "0", "Sound is kept only when the user switches it on.")
        captureIfRequested("mark-list")
        turn.tap()

        let cause = app.buttons["voiceMissCause"], slow = app.buttons["Too slow"]
        XCTAssertTrue(waitForHittable(cause, timeout: 10), "The turn did not open.")
        cause.tap()
        XCTAssertTrue(waitForHittable(slow, timeout: 5), "No causes to choose from.")
        slow.tap()
        XCTAssertTrue(wait(timeout: 5) { cause.exists && (cause.label + "\(cause.value ?? "")").contains("Too slow") }, cause.debugDescription)
        captureIfRequested("mark-detail")
        let steps = any(app, "voiceMissSteps")
        XCTAssertTrue(reveal(steps, in: app))
        XCTAssertTrue(steps.label.contains("read_page · done"), steps.label)
        captureIfRequested("mark-detail-end")
        app.navigationBars.buttons.element(boundBy: 0).tap()
        XCTAssertTrue(waitForHittable(turn, timeout: 10))
        XCTAssertTrue(wait(timeout: 5) { turn.label.contains("Too slow") }, turn.label)
    }

    func testWithoutDeveloperModeNothingOfTheVoiceModelShows() throws {
        let app = try launchVoice(developer: false)
        let step = any(app, "agentToolRow")
        XCTAssertTrue(step.waitForExistence(timeout: 5))
        XCTAssertFalse(step.label.contains("Agent called"), step.label)
        XCTAssertFalse(any(app, "voiceDevCall").exists)
        XCTAssertFalse(any(app, "voiceDevKnows").exists)
        XCTAssertTrue(any(app, "agentVoiceUser").exists)
        XCTAssertFalse(app.buttons["agentVoiceWrong"].exists)
    }

    /// Trial: the switch asks once, and the log shows the picture that went out when the user began to speak.
    func testTheTrialAsksBeforeItShowsVoiceThePage() throws {
        let app = launch([
            "-AppleLanguages", "(en)", "-AppleLocale", "en_US", "-dc-sample", "-dc-voice-fake", "-dc-show-settings", "voice"
        ], orientation: isPhone ? .portrait : .landscapeLeft)
        let toggle = app.switches["voiceShowsPage"].firstMatch
        XCTAssertTrue(reveal(toggle, in: app), "The trial switch is missing.")
        XCTAssertEqual(toggle.value as? String, "0", "It is off by default.")
        let question = app.alerts["Show voice the page?"]
        func flip() { toggle.coordinate(withNormalizedOffset: CGVector(dx: 0.93, dy: 0.5)).tap() }
        captureIfRequested("picture-switch-off")
        flip()
        XCTAssertTrue(question.waitForExistence(timeout: 5), "It did not ask.")
        captureIfRequested("picture-question")
        question.buttons["Cancel"].tap()
        XCTAssertTrue(waitForGone(question, timeout: 5))
        XCTAssertEqual(toggle.value as? String, "0", "Without a yes it stays off.")
        flip()
        XCTAssertTrue(question.waitForExistence(timeout: 5))
        question.buttons["Allow pictures"].tap()
        XCTAssertTrue(wait(timeout: 5) { toggle.value as? String == "1" })
        captureIfRequested("picture-switch-on")
    }

    func testTheVoiceModelsLogShowsThePictureOfThePage() throws {
        let app = try launchVoice(developer: true, extra: ["-dc-voice-fake-speaks", "-dc-voice-shows-page"])
        let knows = any(app, "voiceDevKnows")
        for _ in 0..<8 where !knows.isHittable { any(app, "agentScroll").swipeDown() }
        XCTAssertTrue(waitForHittable(knows, timeout: 5))
        knows.tap()
        let log = any(app, "voiceDevLog"), picture = any(app, "voiceDevEntry-picture")
        XCTAssertTrue(log.waitForExistence(timeout: 10))
        let heldBack = any(app, "voiceDevEntry-pictureHeldBack")
        var reason = "no row of either kind"
        for _ in 0..<8 where !picture.isHittable {
            if heldBack.exists { reason = heldBack.label }
            log.swipeUp()
        }
        XCTAssertTrue(picture.isHittable, "No picture in the log: \(reason)")
        XCTAssertTrue(picture.label.contains("Picture of the page"), picture.label)
        log.swipeUp()
        XCTAssertTrue(waitForHittable(picture, timeout: 5))
        captureIfRequested("picture-log")
        let height = picture.frame.height
        picture.tap()
        XCTAssertTrue(wait(timeout: 5) { picture.frame.height > height * 1.5 }, "A tap did not open it large.")
        captureIfRequested("picture-log-open")
    }
}
