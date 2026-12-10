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
        XCTAssertEqual(tabs.loadConversation(id: id), conversation("49"))
    }

    func testAPendingConversationIsLoadedWithoutWaitingForTheDisk() {
        let (tabs, release) = heldTabStore()
        let id = UUID(), value = conversation("pending")
        tabs.saveConversation(value, id: id)
        let waited = ContinuousClock().measure { XCTAssertEqual(tabs.loadConversation(id: id), value) }
        XCTAssertLessThan(waited, .seconds(1))
        release()
    }

    func testADeleteCancelsThePendingWrite() {
        let closed = UUID(), emptied = UUID()
        let (tabs, release) = heldTabStore(onDisk: [closed, emptied])
        tabs.saveConversation(conversation("closed tab"), id: closed)
        tabs.removeConversation(id: closed)
        tabs.saveConversation(conversation("new conversation"), id: emptied)
        tabs.saveConversation(SavedAgentConversation(messages: [], runs: [], tokenUsage: .zero, history: []), id: emptied)
        let waited = ContinuousClock().measure {
            XCTAssertNil(tabs.loadConversation(id: closed))
            XCTAssertNil(tabs.loadConversation(id: emptied))
        }
        XCTAssertLessThan(waited, .seconds(1))
        release()
        tabs.flush()
        XCTAssertEqual(tabs.conversationWriteCount, 2, "only the two files written before")
        XCTAssertNil(tabs.loadConversation(id: closed))
        XCTAssertNil(tabs.loadConversation(id: emptied))
    }

    func testASaveAfterADeleteIsKept() {
        let (tabs, release) = heldTabStore()
        let id = UUID()
        tabs.saveConversation(conversation("old"), id: id)
        tabs.removeConversation(id: id)
        tabs.saveConversation(conversation("new"), id: id)
        release()
        tabs.flush()
        XCTAssertEqual(tabs.loadConversation(id: id), conversation("new"))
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
