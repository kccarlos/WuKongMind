import XCTest
@testable import WukongMind

/// What stays in the snapshot (SessionRetention.swift) and how it is
/// written (PersistentStore's background writer).
@MainActor
final class SessionRetentionTests: XCTestCase {
    private let site = "https://forum.example.com"
    private let now = Date(timeIntervalSince1970: 2_000_000_000)

    // MARK: The plan

    func testOnlyUnprotectedSessionsOverTheirLimitsOrUncitedAgentReadsGo() {
        var sessions: [TopicSession] = []
        // 42 summaries: the two oldest go.
        for index in 0..<42 {
            var value = session("s\(index)", minutesAgo: Double(index))
            value.summary = "Summary"
            sessions.append(value)
        }
        // 62 visits without a summary: the two least recently opened go.
        for index in 0..<62 {
            var value = session("v\(index)", minutesAgo: 1)
            value.openedByUserAt = now.addingTimeInterval(-Double(index) * 60)
            sessions.append(value)
        }
        // Agent reads: uncited goes; cited and old loses its pages; cited and fresh stays whole.
        var uncited = session("a-uncited", minutesAgo: 5)
        uncited.rawPages = [RawForumPage(page: 1, content: "raw")]
        var citedOld = session("a-old", minutesAgo: 60 * 25)
        citedOld.rawPages = [RawForumPage(page: 1, content: "raw")]
        citedOld.source = "text"
        var citedFresh = session("a-fresh", minutesAgo: 60)
        citedFresh.rawPages = [RawForumPage(page: 1, content: "raw")]
        // Never: kept, protected (open, watched, working).
        var kept = session("kept", minutesAgo: 9_999)
        kept.kept = true
        let open = session("open", minutesAgo: 9_999)
        sessions += [uncited, citedOld, citedFresh, kept, open]

        let plan = SessionRetention.plan(
            sessions: Dictionary(uniqueKeysWithValues: sessions.map { ($0.topicKey, $0) }),
            protected: [key("open")],
            citedByRuns: [key("a-old"), key("a-fresh")],
            now: now
        )
        XCTAssertEqual(plan.remove, [key("a-uncited"), key("v60"), key("v61")].sorted())
        XCTAssertEqual(plan.archive, [key("s40"), key("s41")].sorted())
        XCTAssertEqual(plan.dropPages, [key("a-old")])
    }

    /// A chat or per-topic instructions no longer exempt a summary from the cap: it is archived with them.
    func testSummariesWithChatsAndInstructionsAreArchivedPastTheCap() {
        var sessions: [TopicSession] = []
        for index in 0..<41 {
            var value = session("s\(index)", minutesAgo: Double(index))
            value.summary = "Summary"
            value.history = [ChatMessage(role: .user, content: "Q")]
            value.instructions = "Be brief"
            sessions.append(value)
        }
        let plan = SessionRetention.plan(
            sessions: Dictionary(uniqueKeysWithValues: sessions.map { ($0.topicKey, $0) }),
            protected: [], citedByRuns: [], now: now)
        XCTAssertEqual(plan.archive, [key("s40")])
        XCTAssertEqual(plan.remove, [])
    }

    func testAgentRunsCiteTheTopicsTheyReadAndTheirSteps() {
        var run = AgentRun(siteURL: site, goal: "Q", provider: .ollama, model: "m")
        run.topicIDs = ["1"]
        var step = AgentStep(tool: "read_topic")
        step.topicKey = key("2")
        run.steps = [step]
        XCTAssertEqual(SessionRetention.topicKeys(citedBy: [run]), [key("1"), key("2")])
    }

    /// Launch prunes what an earlier version left (agent reads that no run
    /// cites), and nothing else.
    func testLaunchPrunesLeftoverAgentReads() throws {
        var visited = session("1", minutesAgo: 10)
        visited.openedByUserAt = now
        let agentRead = session("2", minutesAgo: 10)
        let watched = session("3", minutesAgo: 10)
        let store = makeStore()
        try store.save(AppSnapshot(
            sessions: [visited, agentRead, watched],
            watchedTopics: [WatchedTopic(siteURL: site, topicID: "3", url: watched.url, title: "3", knownPostCount: 1)]
        ))
        let app = AppModel(store: store)
        app.browser.onPageContextChanged = nil
        XCTAssertEqual(Set(app.sessions.keys), [key("1"), key("3")])
    }

    // MARK: The writer

    /// Saves made faster than the disk keeps up land in order, the newest
    /// last; a relaunch (a new store on the same file) reads it.
    func testBackgroundWritesCoalesceAndTheNewestLands() throws {
        let store = makeStore()
        for index in 0..<200 {
            store.scheduleSave(AppSnapshot(sessions: [session("\(index)", minutesAgo: 0)])) { error in
                XCTFail("\(error)")
            }
        }
        XCTAssertEqual(store.saveCount, 200)
        store.flush()
        let relaunched = PersistentStore(fileURL: store.directoryURL.appendingPathComponent("state.json"))
        XCTAssertEqual(relaunched.load().sessions.map(\.topicID), ["199"])
    }

    /// The app's saves are on disk once it leaves the foreground.
    func testLeavingTheForegroundFlushesTheSnapshot() async throws {
        let store = makeStore()
        let app = AppModel(store: store)
        let grace = FakeBackgroundGrace()
        app.saveGrace = grace
        app.browser.onPageContextChanged = nil
        app.select(topic: ForumTopic(siteURL: site, topicID: "5", url: URL(string: "\(site)/t/five/5")!, title: "Five"))
        app.handleScenePhase(.background)
        // Written off the main thread; the app's background task ends once it is on disk.
        for _ in 0..<500 where grace.ended == 0 { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertEqual(grace.ended, 1)
        let relaunched = PersistentStore(fileURL: store.directoryURL.appendingPathComponent("state.json"))
        XCTAssertEqual(relaunched.load().sessions.map(\.topicID), ["5"])
    }

    // MARK: Tab conversations

    func testFiftyQuickConversationSavesCauseAtMostTwoWritesAndTheLastIsComplete() {
        let (tabs, release) = heldTabStore()
        let id = UUID()
        for index in 0..<50 { tabs.saveConversation(conversation("\(index)"), id: id) }
        release()
        tabs.flush()
        XCTAssertLessThanOrEqual(tabs.conversationWriteCount, 2)
        XCTAssertEqual(try tabs.loadConversation(id: id), conversation("49"))
    }

    func testAPendingConversationIsLoadedWithoutWaitingForTheDisk() throws {
        let (tabs, release) = heldTabStore()
        let id = UUID(), value = conversation("pending")
        tabs.saveConversation(value, id: id)
        let waited = try ContinuousClock().measure { XCTAssertEqual(try tabs.loadConversation(id: id), value) }
        XCTAssertLessThan(waited, .seconds(1))
        release()
    }

    /// A file nothing wrote this launch has no write in flight: first showing its tab doesn't wait behind another's.
    func testAnUnwrittenConversationIsReadWithoutWaitingForTheDisk() throws {
        let queue = DispatchQueue(label: "held-reader"), gate = DispatchSemaphore(value: 0)
        let directory = makeStore().directoryURL, id = UUID()
        let writer = TabStateStore(baseDirectory: directory)
        writer.saveConversation(conversation("on disk"), id: id)
        writer.flush()
        let tabs = TabStateStore(baseDirectory: directory, writeQueue: queue)
        queue.async { _ = gate.wait(timeout: .now() + 3) }
        let waited = try ContinuousClock().measure { XCTAssertEqual(try tabs.loadConversation(id: id), conversation("on disk")) }
        XCTAssertLessThan(waited, .seconds(1))
        gate.signal()
    }

    func testADeleteCancelsThePendingWrite() throws {
        let closed = UUID(), emptied = UUID()
        let (tabs, release) = heldTabStore(onDisk: [closed, emptied])
        tabs.saveConversation(conversation("closed tab"), id: closed)
        tabs.removeConversation(id: closed)
        tabs.saveConversation(conversation("new conversation"), id: emptied)
        tabs.saveConversation(SavedAgentConversation(messages: [], runs: [], tokenUsage: .zero, history: []), id: emptied)
        let waited = try ContinuousClock().measure {
            XCTAssertNil(try tabs.loadConversation(id: closed))
            XCTAssertNil(try tabs.loadConversation(id: emptied))
        }
        XCTAssertLessThan(waited, .seconds(1))
        release()
        tabs.flush()
        XCTAssertEqual(tabs.conversationWriteCount, 2, "only the two files written before")
        XCTAssertNil(try tabs.loadConversation(id: closed))
        XCTAssertNil(try tabs.loadConversation(id: emptied))
    }

    func testASaveAfterADeleteIsKept() {
        let (tabs, release) = heldTabStore()
        let id = UUID()
        tabs.saveConversation(conversation("old"), id: id)
        tabs.removeConversation(id: id)
        tabs.saveConversation(conversation("new"), id: id)
        release()
        tabs.flush()
        XCTAssertEqual(try tabs.loadConversation(id: id), conversation("new"))
    }

    // MARK: Helpers

    /// A tab store whose writer is busy until the returned closure runs (at most 3 s).
    private func heldTabStore(onDisk ids: [UUID] = []) -> (TabStateStore, () -> Void) {
        let queue = DispatchQueue(label: "held-tab-writer"), gate = DispatchSemaphore(value: 0)
        let tabs = TabStateStore(baseDirectory: makeStore().directoryURL, writeQueue: queue)
        for id in ids { tabs.saveConversation(conversation("on disk"), id: id) }
        tabs.flush()
        queue.async { _ = gate.wait(timeout: .now() + 3) }
        return (tabs, { gate.signal() })
    }

    private func conversation(_ text: String) -> SavedAgentConversation {
        SavedAgentConversation(
            messages: [BrowserAgentMessage(id: Self.messageID, role: .user, text: text, createdAt: now)],
            runs: [], tokenUsage: .zero, history: [])
    }

    private static let messageID = UUID()

    private func key(_ id: String) -> String { TopicIdentity.key(siteURL: site, topicID: id) }

    private func session(_ id: String, minutesAgo: Double) -> TopicSession {
        var value = TopicSession(siteURL: site, topicID: id, url: URL(string: "\(site)/t/\(id)")!, title: id)
        value.updatedAt = now.addingTimeInterval(-minutesAgo * 60)
        return value
    }

    private func makeStore() -> PersistentStore {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: directory) }
        return PersistentStore(fileURL: directory.appendingPathComponent("state.json"), keys: InMemoryProviderKeyStore())
    }
}

/// Launch reads only the front tab's conversation; every other one is read on
/// its tab's first use, and a file that wasn't read is never written over.
@MainActor
final class LazyConversationTests: XCTestCase {
    private var directory = URL(fileURLWithPath: "/")
    private var app: AppModel!

    override func setUp() {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
    }

    override func tearDown() {
        app?.tabs.tabs.forEach { $0.agentSession.stop() }
        app?.unloadWebViewsForTeardown()
        app = nil
        try? FileManager.default.removeItem(at: directory)
    }

    func testLaunchWithThirtyHeavyTabsReadsOneConversationAndWritesNone() throws {
        let heavy = try encoded(conversation(prompt: String(repeating: "word ", count: 500_000)))
        let ids = try seed((0..<30).map { _ in heavy })
        let before = try ids.map(stamp)

        let elapsed = ContinuousClock().measure { launch() }
        app.flushPendingSaves()
        print("LAUNCH 30 x \(heavy.count) bytes: \(elapsed), reads \(app.tabStateStore.conversationReadCount), writes \(app.tabStateStore.conversationWriteCount)")

        XCTAssertEqual(app.tabStateStore.conversationReadCount, 1)
        XCTAssertEqual(app.tabStateStore.conversationWriteCount, 0)
        XCTAssertEqual(try ids.map(stamp), before)

        let firstShow = ContinuousClock().measure { app.tabs.switchToTab(id: "t2") }
        print("FIRST SHOW of a \(heavy.count) byte conversation: \(firstShow)")
        XCTAssertEqual(app.browserAgent.runs.count, 1)
    }

    func testShowingATabReadsItsConversationOnce() throws {
        try seedThree()
        launch()
        app.tabs.switchToTab(id: "t2")
        XCTAssertEqual(app.browserAgent.runs.first?.prompt, "tab 2")
        app.tabs.switchToTab(id: "t1")
        app.tabs.switchToTab(id: "t2")
        XCTAssertEqual(app.tabStateStore.conversationReadCount, 2)
    }

    func testClosingTheFrontTabReadsTheConversationOfTheTabItLandsOn() throws {
        try seedThree()
        launch()
        app.tabs.closeTab(id: "t1")
        XCTAssertEqual(app.browserAgent.runs.first?.prompt, "tab 2")
    }

    func testStartingARunInAnUnshownTabKeepsItsEarlierTurns() async throws {
        let ids = try seedThree()
        launch()
        let tab = try XCTUnwrap(app.tabs.tab(id: "t2"))
        let client = RecordedModelClient([.success(AgentModelTurnResponse(text: "Reply."))])
        tab.agentSession.configureDebugModelClient(client)
        await tab.agentSession.sendAndWait("next question")
        app.flushPendingSaves()
        XCTAssertEqual(client.recordedRequests.first?.messages.first, .user("tab 2"))
        XCTAssertEqual(try saved(ids[1]).runs.map(\.prompt), ["tab 2", "next question"])
    }

    func testAnAgentDrivingAnUnshownTabReadsItFirst() throws {
        try seedThree()
        launch()
        app.tabs.beginAgentBackgroundAttachment(tabID: "t2")
        XCTAssertEqual(app.tabs.tab(id: "t2")?.agentSession.runs.first?.prompt, "tab 2")
        app.tabs.endAgentBackgroundAttachment(tabID: "t2")
    }

    func testClosingAnUnshownTabArchivesItAndUndoBringsItBack() throws {
        let ids = try seedThree()
        launch()
        XCTAssertTrue(app.closeTabWithUndo(id: "t2"))
        XCTAssertEqual(app.agentRuns.map(\.goal), ["tab 2"])
        let restored = try XCTUnwrap(app.undoCloseTab())
        app.flushPendingSaves()
        XCTAssertEqual(restored.agentSession.runs.first?.prompt, "tab 2")
        XCTAssertEqual(try saved(ids[1]).runs.first?.prompt, "tab 2")
    }

    func testExportingAnUnshownTabReadsItFirst() throws {
        try seedThree()
        launch()
        let session = try XCTUnwrap(app.tabs.tab(id: "t3")).agentSession
        XCTAssertEqual(session.exportConversation().runs.first?.prompt, "tab 3")
    }

    func testLeavingTheAppAndRelaunchingLeavesUnshownFilesAlone() throws {
        let ids = try seedThree()
        launch()
        let before = try ids.map(stamp)
        app.tabs.moveTab(id: "t3", to: 0)
        app.handleScenePhase(.inactive)
        app.handleScenePhase(.background)
        app.flushPendingSaves()
        launch()
        app.flushPendingSaves()
        XCTAssertEqual(try ids.map(stamp), before)
    }

    func testClearingAllDataDeletesUnshownConversationsWithoutReadingThem() throws {
        let ids = try seedThree()
        launch()
        let readAtLaunch = app.tabStateStore.conversationReadCount
        app.clearAllSavedData()
        app.flushPendingSaves()
        XCTAssertEqual(app.tabStateStore.conversationReadCount, readAtLaunch)
        XCTAssertEqual(ids.filter { FileManager.default.fileExists(atPath: file($0).path) }, [])
        XCTAssertFalse(FileManager.default.fileExists(atPath: aside.path))
    }

    func testAnInterruptedBackgroundRunIsMarkedStoppedAndSavedOnFirstUse() throws {
        let ids = try seed([
            encoded(conversation(prompt: "tab 1")),
            encoded(conversation(prompt: "tab 2", state: .running(step: 1, maxSteps: 30))),
        ])
        let before = try stamp(ids[1])
        launch()
        app.flushPendingSaves()
        XCTAssertEqual(try stamp(ids[1]), before, "not touched at launch")
        app.tabs.switchToTab(id: "t2")
        app.flushPendingSaves()
        XCTAssertEqual(app.browserAgent.runState, .stopped(step: 1))
        XCTAssertEqual(try saved(ids[1]).runs.first?.state, .stopped(step: 1))
    }

    func testAnInterruptedFrontRunIsMarkedStoppedAndSavedAtLaunch() throws {
        let ids = try seed([encoded(conversation(prompt: "tab 1", state: .running(step: 1, maxSteps: 30)))])
        launch()
        app.flushPendingSaves()
        XCTAssertEqual(try saved(ids[0]).runs.first?.state, .stopped(step: 1))
    }

    func testAnUnreadableFileShowsAnEmptyChatAndAnErrorAndStaysUntilThePersonSends() async throws {
        let bad = Data("not json".utf8)
        let ids = try seed([encoded(conversation(prompt: "tab 1")), bad])
        launch()
        app.tabs.switchToTab(id: "t2")
        XCTAssertFalse(app.browserAgent.hasConversation)
        XCTAssertFalse(app.errorQueue.isEmpty)
        app.browserAgent.appendVoiceTurn(.voiceReply, text: "not the person")
        app.handleScenePhase(.background)
        app.flushPendingSaves()
        XCTAssertEqual(try Data(contentsOf: file(ids[1])), bad)

        app.browserAgent.configureDebugModelClient(RecordedModelClient([.success(AgentModelTurnResponse(text: "Reply."))]))
        await app.browserAgent.sendAndWait("start again")
        app.flushPendingSaves()
        XCTAssertEqual(try copiesAside(), [bad])
        XCTAssertEqual(try saved(ids[1]).runs.map(\.prompt), ["start again"])
    }

    func testClosingATabWithAnUnreadableFileKeepsACopy() throws {
        let bad = Data("not json".utf8)
        let ids = try seed([encoded(conversation(prompt: "tab 1")), bad, bad])
        launch()
        XCTAssertTrue(app.closeTabWithUndo(id: "t2"))
        app.tabs.closeTab(id: "t3")
        app.flushPendingSaves()
        XCTAssertEqual(try copiesAside(), [bad, bad])
        XCTAssertFalse(FileManager.default.fileExists(atPath: file(ids[1]).path))
    }

    // MARK: Helpers

    private var aside: URL { directory.appendingPathComponent("TabConversationsUnreadable", isDirectory: true) }

    private func file(_ id: UUID) -> URL { directory.appendingPathComponent("TabConversations/\(id.uuidString).json") }

    private func copiesAside() throws -> [Data] {
        try FileManager.default.contentsOfDirectory(at: aside, includingPropertiesForKeys: nil).map { try Data(contentsOf: $0) }
    }

    /// Bytes' size and write time: a rewrite changes the time even when the content is the same.
    private func stamp(_ id: UUID) throws -> String {
        let values = try FileManager.default.attributesOfItem(atPath: file(id).path)
        return "\(values[.size] ?? 0) \((values[.modificationDate] as? Date)?.timeIntervalSinceReferenceDate ?? 0)"
    }

    private func saved(_ id: UUID) throws -> SavedAgentConversation {
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        return try decoder.decode(SavedAgentConversation.self, from: Data(contentsOf: file(id)))
    }

    private func encoded(_ conversation: SavedAgentConversation) throws -> Data {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        return try encoder.encode(conversation)
    }

    private func conversation(prompt: String, state: BrowserAgentRunState = .completed(steps: 0, duration: 0)) -> SavedAgentConversation {
        let run = BrowserAgentRun(
            id: UUID(), prompt: prompt, toolCalls: [], assistantText: "answer",
            state: state, tokenUsage: .zero, startedAt: Date(), duration: 0)
        return SavedAgentConversation(messages: [], runs: [run], tokenUsage: .zero, history: [.user(prompt)])
    }

    @discardableResult
    private func seedThree() throws -> [UUID] {
        try seed((1...3).map { try encoded(conversation(prompt: "tab \($0)")) })
    }

    /// Home tabs `t1`, `t2`, … with these conversation files; `t1` is in front.
    private func seed(_ files: [Data]) throws -> [UUID] {
        let ids = files.map { _ in UUID() }
        try FileManager.default.createDirectory(
            at: directory.appendingPathComponent("TabConversations"), withIntermediateDirectories: true)
        for (id, data) in zip(ids, files) { try data.write(to: file(id)) }
        let tabs = ids.enumerated().map { index, id in
            SavedBrowserTab(id: "t\(index + 1)", url: nil, title: "", scrollPosition: .zero, conversationID: id)
        }
        let store = makeStore()
        store.scheduleSave(AppSnapshot(browserTabs: SavedBrowserTabsState(
            tabs: tabs, currentTabID: "t1", nextTabNumber: files.count + 1))) { XCTFail("\($0)") }
        store.flush()
        return ids
    }

    private func makeStore() -> PersistentStore {
        PersistentStore(fileURL: directory.appendingPathComponent("state.json"), keys: InMemoryProviderKeyStore([.anthropic: "test-key"]))
    }

    private func launch() {
        app = AppModel(
            store: makeStore(),
            cloudSync: CloudSyncController(transport: nil, files: nil, defaults: nil, schedulesAutomatically: false),
            podcastDirectory: directory.appendingPathComponent("Podcasts", isDirectory: true),
            workspaceDirectory: directory.appendingPathComponent("Workspace", isDirectory: true),
            spotlightIndex: FakeSpotlightIndex(),
            topicActivityDonor: FakeTopicActivityDonor(),
            backgroundGrace: FakeBackgroundGrace()
        )
        app.allowAllAIProviders()
        app.settings.setModel(ModelSelection(provider: .anthropic, model: "claude-haiku-5-5"), for: .browserAgent)
    }
}
