import XCTest
@testable import WukongMind

/// Which single layer sits at the bottom for each state (spec §8.1) and the
/// Dock's text.
final class DockTests: XCTestCase {
    private func layer(
        drawer: Bool = false,
        voice: Bool = false,
        needsYou: Bool = false,
        answer: Bool = false,
        tip: Bool = false,
        hint: DrawerHint.Row? = nil
    ) -> BottomLayer {
        BottomLayer.resolve(drawerOpen: drawer, voiceShowing: voice, needsYou: needsYou, answerReady: answer, ringTip: tip, hint: hint)
    }

    private let newReplies = DrawerHint.Row(action: .checkNew(12), isTip: false)

    func testBrowsingShowsTheBarAlone() {
        XCTAssertEqual(layer(), .bar)
    }

    func testVoiceStandsAboveTheBar() {
        XCTAssertEqual(layer(voice: true), .barWithVoice)
        XCTAssertEqual(layer(voice: true, answer: true), .barWithVoice)
    }

    func testAnOpenDrawerHidesEverythingElse() {
        XCTAssertEqual(layer(drawer: true, voice: true, answer: true), .drawer)
    }

    /// The ring talks while the Agent waits or has answered, so a row above the bar opens the chat.
    func testTheAgentsRowsStandAboveTheBar() {
        XCTAssertEqual(layer(needsYou: true), .barWithNeedsYou)
        XCTAssertEqual(layer(needsYou: true, answer: true, tip: true, hint: newReplies), .barWithNeedsYou)
        XCTAssertEqual(layer(answer: true, tip: true), .barWithAnswerReady)
        XCTAssertEqual(layer(tip: true, hint: newReplies), .barWithRingTip)
        XCTAssertEqual(layer(voice: true, needsYou: true, tip: true), .barWithVoice)
        XCTAssertEqual(layer(drawer: true, needsYou: true, tip: true), .drawer)
    }

    /// voice > Answer ready > hint > bar; the drawer above all.
    func testTheHintRowComesLast() {
        XCTAssertEqual(layer(hint: newReplies), .barWithHint(newReplies))
        XCTAssertEqual(layer(answer: true, hint: newReplies), .barWithAnswerReady)
        XCTAssertEqual(layer(voice: true, hint: newReplies), .barWithVoice)
        XCTAssertEqual(layer(drawer: true, hint: newReplies), .drawer)
    }

    /// The AI button's dot: new replies whose hint row another row outranks.
    func testTheNewRepliesDotOnlyWhenTheHintRowIsOutranked() {
        XCTAssertFalse(layer(hint: newReplies).showsNewRepliesDot(hint: newReplies), "The row says it.")
        XCTAssertTrue(layer(answer: true, hint: newReplies).showsNewRepliesDot(hint: newReplies))
        XCTAssertFalse(layer(drawer: true, hint: newReplies).showsNewRepliesDot(hint: newReplies), "No bar under the drawer.")
        XCTAssertTrue(layer(voice: true, hint: newReplies).showsNewRepliesDot(hint: newReplies), "The words have the row's place.")
        let setUp = DrawerHint.Row(action: .setUpAI, isTip: false)
        XCTAssertFalse(layer(answer: true, hint: setUp).showsNewRepliesDot(hint: setUp))
        XCTAssertFalse(layer(answer: true).showsNewRepliesDot(hint: nil))
    }

    /// The cards' chip in the drawer's status row.
    func testTheCardsChipInTheDrawer() {
        var cursor = BrowseCursor()
        XCTAssertFalse(cursor.showsInDrawer)
        let items = (1...4).map { BrowseItem(kind: .source, siteURL: "https://forum.example", topicID: "7", postNumber: $0, title: "T") }
        cursor.replace(with: items, origin: .sources, current: 1)
        XCTAssertTrue(cursor.showsInDrawer)
        XCTAssertEqual(cursor.chipLabel, "4 sources · 2/4")
        cursor.cards = .collapsed
        XCTAssertTrue(cursor.showsInDrawer, "Collapsed over the page, still a chip in the drawer.")
        cursor.cards = .hidden
        XCTAssertFalse(cursor.showsInDrawer, "Dismissed: gone.")
        cursor.replace(with: items, origin: .search("x"))
        XCTAssertEqual(cursor.chipLabel, "4 results", "No card open yet: no position.")
    }

    func testClock() {
        XCTAssertEqual(DockText.clock(252), "4:12")
        XCTAssertEqual(DockText.clock(9.9), "0:09")
        XCTAssertEqual(DockText.clock(-3), "0:00")
    }

    func testTheVoicesLevelIsTheOneHeardNow() {
        // Two seconds of voice arrive at once: a loud one, then a soft one.
        var queue = PlaybackQueue(sampleRate: 1_000)
        let chunks = queue.push([Int16](repeating: 16_384, count: 1_000) + [Int16](repeating: 3_277, count: 1_000), now: 100)
        let levels = VoiceLevels()
        levels.addOutput(queue.loudness(of: chunks), at: 100)
        XCTAssertEqual(levels.output(at: 100.5), 0.5, accuracy: 0.001)
        XCTAssertEqual(levels.output(at: 101.5), 0.1, accuracy: 0.001)
        XCTAssertEqual(levels.output(at: 102.1), 0, "nothing plays any more")
        levels.clearOutput()
        XCTAssertEqual(levels.output(at: 100.5), 0, "it was cut off")
    }

    @MainActor
    func testVoiceDrawerFailureVisibilityDoubleTapAndPodcastChapterLine() throws {
        // 1. Voice failure / ended state while AI drawer is open shows in DrawerStatusRow, and clears when closing the drawer.
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: directory) }
        let store = PersistentStore(fileURL: directory.appendingPathComponent("state.json"), keys: InMemoryProviderKeyStore())
        let app = AppModel(store: store)
        app.allowAllAIProviders()
        app.browser.onPageContextChanged = nil
        addTeardownBlock { @MainActor in app.browser.webView.stopLoading() }
        app.browser.load(URL(string: "https://forum.example/t/topic/1")!)
        app.router.splitLayout = false
        XCTAssertTrue(app.showAIView())
        app.router.presentDrawer()
        app.router.drawerAppeared()
        XCTAssertTrue(app.isAIViewShown)

        app.voice.start()
        XCTAssertEqual(app.voice.startFailure, .noKey)
        let statusRow = DrawerStatusRow(app: app, podcast: app.podcast, router: app.router, voice: app.voice)
        XCTAssertEqual(statusRow.voiceStatusText, VoiceSession.Failure.noKey.message)

        app.toggleAIView()
        app.router.drawerDismissed()
        app.aiViewVisibilityChanged()
        XCTAssertFalse(app.voice.showsLine, "Stale voice failure must not ambush the browser bar after closing the drawer.")
        XCTAssertEqual(app.bottomLayer, .bar)

        // 2. Fast double-tap on `VoiceBarButton` (`voice.toggle()`) is idempotent instead of killing the new session.
        var gemini = app.settings.configuration(for: .gemini)
        gemini.apiKey = "test-gemini-key"
        app.settings.setConfiguration(gemini, for: .gemini)
        app.voice.useScriptedSession = true

        app.voice.toggle()
        app.voice.toggle()
        XCTAssertTrue(app.voice.isActive, "Second rapid tap on microphone must not abort the starting session.")
        app.voice.end()
        XCTAssertFalse(app.voice.isActive)
        app.voice.dismiss()
    }
}

/// The chat's keyboard and the voice session (`composerFocusChanged`, `aiViewVisibilityChanged`).
@MainActor
final class VoiceWhileTypingTests: XCTestCase {
    func testTheKeyboardPausesVoiceUntilTheDrawerCloses() throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: directory) }
        let app = AppModel(store: PersistentStore(fileURL: directory.appendingPathComponent("state.json"), keys: InMemoryProviderKeyStore()))
        var gemini = app.settings.configuration(for: .gemini)
        gemini.apiKey = "test-gemini-key"
        app.settings.setConfiguration(gemini, for: .gemini)
        app.settings.voiceConsent[VoiceConsent.key(.aiStudio)] = Date()
        app.voice.useScriptedSession = true
        app.voice.start()
        let session = try XCTUnwrap(app.voice.session)
        defer { app.voice.end() }

        app.router.splitLayout = false
        app.router.openDrawer()
        app.router.presentDrawer()
        app.router.drawerAppeared()
        app.composerFocusChanged(true)
        XCTAssertTrue(session.isPausedForTyping, "At once, with the keyboard")
        app.composerFocusChanged(false)
        app.aiViewVisibilityChanged()
        XCTAssertTrue(session.isPausedForTyping, "Sent, but still in the chat")
        app.router.closeDrawer()
        app.router.drawerDismissed()
        app.aiViewVisibilityChanged()
        XCTAssertFalse(session.isMuted, "Back at the page it hears again")

        // The split panel stays beside the page: the end of typing is enough.
        app.router.splitLayout = true
        app.composerFocusChanged(true)
        XCTAssertTrue(session.isPausedForTyping)
        app.composerFocusChanged(false)
        XCTAssertFalse(session.isPausedForTyping)
    }
}

/// One layout-aware "show the AI view" for every entry point, and Answer
/// ready on the finished record's run (audit A1, A2).
@MainActor
final class AIViewIntentTests: XCTestCase {
    private let site = "https://a.example.org"

    private func model(runs: [AgentRun] = [], records: [WorkRecord] = []) throws -> AppModel {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: directory) }
        let store = PersistentStore(fileURL: directory.appendingPathComponent("state.json"), keys: InMemoryProviderKeyStore())
        // A run's forum is in the directory (its adapter picks the home to open).
        let forums = runs.isEmpty ? [] : [Forum(siteURL: site, kind: .discourse, name: "Example")]
        try store.save(AppSnapshot(activities: records, agentRuns: runs, forums: forums))
        let app = AppModel(store: store)
        app.allowAllAIProviders()
        app.browser.onPageContextChanged = nil
        addTeardownBlock { @MainActor in app.browser.webView.stopLoading() }
        return app
    }

    private func onPage(_ app: AppModel) {
        app.browser.load(URL(string: "\(site)/t/topic/1")!)
        XCTAssertFalse(app.browser.showsForumsHome)
    }

    private func finished(_ run: AgentRun) -> WorkRecord {
        var record = WorkRecord(type: .agent, siteURL: run.siteURL, topicID: "agent:" + run.id.uuidString, title: run.goal,
                                url: URL(string: run.siteURL)!, provider: .ollama, model: "m")
        record.status = .completed
        record.completedAt = Date()
        return record
    }

    func testOnHomeNothingIsArmed() throws {
        let app = try model()
        XCTAssertTrue(app.browser.showsForumsHome)
        for split in [false, true] {
            app.router.splitLayout = split
            XCTAssertFalse(app.showAIView())
            XCTAssertFalse(app.router.wantsDrawer, "no drawer request left for later")
            XCTAssertEqual(app.router.splitPanelMode, .auto)
        }
    }

    func testSplitPanelToggleDisabledOnHomeWhenNoPageLoaded() throws {
        let app = try model()
        app.router.splitLayout = true
        XCTAssertTrue(app.browser.showsForumsHome)
        XCTAssertNil(app.browser.currentURL)
        XCTAssertNil(app.currentTopic)

        app.toggleAIView()
        XCTAssertEqual(app.router.splitPanelMode, .auto, "toggleAIView on Home with no loaded page must not open an endless loading panel.")
        XCTAssertFalse(app.isAIViewShown)

        // Once a topic has been opened and the reader returns to Home, the split panel toggles over Home.
        let url = URL(string: "\(site)/t/topic/1")!
        let topic = ForumTopic(siteURL: site, topicID: "1", url: url, title: "Topic")
        let context = PageContext(url: url, site: .discourse, siteURL: site, forumName: "Example", topic: topic, state: .topic)
        app.browser.load(url)
        app.browser.setPageContext(context)
        app.select(topic: topic)
        app.showForumsHome()
        XCTAssertTrue(app.browser.showsForumsHome)

        app.toggleAIView()
        XCTAssertEqual(app.router.splitPanelMode, .shown)
        XCTAssertTrue(app.isAIViewShown)
    }

    func testDrawerLayoutOpensTheDrawerSplitLayoutShowsThePanel() throws {
        let app = try model()
        onPage(app)
        app.router.splitLayout = false
        XCTAssertTrue(app.showAIView())
        XCTAssertTrue(app.router.wantsDrawer)
        XCTAssertEqual(app.router.drawerDetent, .medium)
        app.toggleAIView()
        XCTAssertFalse(app.router.wantsDrawer, "the toggle closes it")

        app.router.splitLayout = true
        app.router.splitPanelMode = .hidden
        XCTAssertTrue(app.showAIView())
        XCTAssertEqual(app.router.splitPanelMode, .shown)
        XCTAssertFalse(app.router.wantsDrawer, "no drawer in the split layout")
        app.toggleAIView()
        XCTAssertEqual(app.router.splitPanelMode, .hidden)
    }

    func testAnswerReadyOpensTheFinishedRunsSavedAnswerAndMarksItSeen() throws {
        var other = AgentRun(siteURL: site, goal: "Other", provider: .ollama, model: "m")
        other.result = .completed
        var voiceRun = AgentRun(siteURL: site, goal: "Asked by voice", provider: .ollama, model: "m", origin: .voice)
        voiceRun.result = .completed
        let record = finished(voiceRun)
        let app = try model(runs: [other, voiceRun], records: [record])
        app.router.answersSeenAt = Date().addingTimeInterval(-60)
        onPage(app)
        XCTAssertEqual(app.readyAnswer?.id, record.id)

        app.showAnswer(for: record)
        XCTAssertEqual(app.savedAnswerRunID, voiceRun.id, "the run that finished, read-only")
        XCTAssertNil(app.readyAnswer, "seen once shown")
    }

    func testAnswerReadyWithoutAPageToShowItOnChangesNothing() throws {
        // A record whose run is gone, over Home: no forum to open.
        let orphan = finished(AgentRun(siteURL: site, goal: "Gone", provider: .ollama, model: "m"))
        let app = try model(records: [orphan])
        app.router.answersSeenAt = Date().addingTimeInterval(-60)
        app.router.splitLayout = false
        app.showAnswer(for: orphan)
        XCTAssertFalse(app.router.wantsDrawer)
        XCTAssertNil(app.savedAnswerRunID)
        XCTAssertEqual(app.readyAnswer?.id, orphan.id, "not seen: it never showed")
    }
}

/// History and Settings go where the layout puts them, and the AI view
/// reopens on the topic (audit A3).
@MainActor
final class PanelRouteTests: XCTestCase {
    private func model() throws -> AppModel {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: directory) }
        let store = PersistentStore(fileURL: directory.appendingPathComponent("state.json"), keys: InMemoryProviderKeyStore())
        let app = AppModel(store: store)
        app.allowAllAIProviders()
        app.browser.onPageContextChanged = nil
        addTeardownBlock { @MainActor in app.browser.webView.stopLoading() }
        return app
    }

    func testSettingsAndHistoryAreSheetsOnHomeAndInTheDrawerLayout() throws {
        let app = try model()
        app.router.splitLayout = true
        app.openPanelRoute(.settings)
        XCTAssertEqual(app.router.item, .expanded(.settings), "on Home: a sheet")
        XCTAssertEqual(app.panelRoute, .topic)
        app.router.item = nil

        app.browser.load(URL(string: "https://a.example.org/t/x/1")!)
        app.router.splitLayout = false
        app.openPanelRoute(.history)
        XCTAssertEqual(app.router.item, .expanded(.history), "drawer layout: a sheet")
    }

    /// ⌘, with a sheet up: the route goes through the one router item, so Settings takes the sheet's place.
    func testSettingsReplacesTheSheetThatIsUp() throws {
        let app = try model()
        app.router.splitLayout = true
        for sheet in [RootPresentation.addForum, .instructions] {
            app.router.item = sheet
            app.openPanelRoute(.settings)
            XCTAssertEqual(app.router.item, .expanded(.settings), "with \(sheet.id) up")
        }
    }

    func testInTheSplitPanelAndBackToTheTopicOnceHidden() throws {
        let app = try model()
        app.browser.load(URL(string: "https://a.example.org/t/x/1")!)
        app.router.splitLayout = true
        app.router.splitPanelMode = .hidden
        app.openPanelRoute(.settings)
        XCTAssertEqual(app.router.item, .expanded(.settings), "Settings: a sheet in every layout")
        app.router.item = nil
        app.openPanelRoute(.history)
        XCTAssertNil(app.router.item)
        XCTAssertEqual(app.panelRoute, .history)
        XCTAssertTrue(app.isAIViewShown)

        app.toggleAIView()
        app.aiViewVisibilityChanged()
        XCTAssertEqual(app.panelRoute, .topic)
    }

    func testADrawerStillWantedKeepsItsRoute() throws {
        let app = try model()
        app.browser.load(URL(string: "https://a.example.org/t/x/1")!)
        app.router.splitLayout = false
        app.router.openDrawer()
        app.panelRoute = .history
        // Closed for a moment while a dropped presentation is tried again.
        app.aiViewVisibilityChanged()
        XCTAssertEqual(app.panelRoute, .history)
        app.router.closeDrawer()
        app.aiViewVisibilityChanged()
        XCTAssertEqual(app.panelRoute, .topic)
    }
}
