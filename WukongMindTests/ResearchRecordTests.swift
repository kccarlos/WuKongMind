import XCTest
@testable import WukongMind

/// A research's notes on disk: written after each page, and gone in every way its chat goes.
@MainActor
final class ResearchRecordTests: XCTestCase {
    private var directory = FileManager.default.temporaryDirectory

    override func tearDown() {
        UserDefaults.standard.removeObject(forKey: HistoryRetention.defaultsKey)
        super.tearDown()
    }

    private func makeApp() throws -> AppModel {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent("wukong-research-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        addTeardownBlock { [directory] in try? FileManager.default.removeItem(at: directory) }
        let store = PersistentStore(fileURL: directory.appendingPathComponent("state.json"), keys: InMemoryProviderKeyStore())
        return AppModel(store: store, aiService: StateAIStub(), workspaceDirectory: directory.appendingPathComponent("ws", isDirectory: true))
    }

    private func record(_ id: String, at date: Date, page: String = "https://shop.example.org/tablets", earlier: [String] = []) -> ResearchRecord {
        var record = ResearchRecord(
            id: id, earlier: earlier, question: "Which tablet?", createdAt: date, updatedAt: date.addingTimeInterval(60),
            pageURL: "https://start.example.com/", searches: ["e-ink tablets"], given: [page],
            summary: ResearchSummary(tokens: 1_200, pageLimit: 20, tokenLimit: 500_000)
        )
        record.summary.pages = [ResearchPage(asked: page, url: page + "?ref=1", title: "Tablets", outcome: .read)]
        record.notes[page] = ResearchNotes(points: ["The first one is light."], quotes: ["It weighs 300 g."])
        return record
    }

    /// Waits for the delete, which runs off the main actor.
    private func assertLeft(_ expected: Set<String>, _ app: AppModel, _ message: String, line: UInt = #line) async throws {
        let start = ContinuousClock.now
        var ids = await Set(app.researchStore.all().map(\.id))
        while ids != expected, ContinuousClock.now - start < .seconds(10) {
            try await Task.sleep(for: .milliseconds(20))
            ids = await Set(app.researchStore.all().map(\.id))
        }
        XCTAssertEqual(ids, expected, message, line: line)
    }

    private enum Way: CaseIterable { case answer, archived, otherDevice, conversations, site, retention, everything }

    /// The run's task record is long gone in all of them: only the 50 newest are kept.
    func testTheNotesGoInEveryWayTheirAnswerGoes() async throws {
        for way in Way.allCases {
            let app = try makeApp()
            let asked = way == .retention ? Date().addingTimeInterval(-40 * 86_400) : Date().addingTimeInterval(-600)
            var answer = AgentRun(siteURL: "https://start.example.com", goal: "Which tablet?", provider: .ollama, model: "m")
            answer.loop = .agent
            answer.result = .completed
            answer.answer = "The first one."
            answer.createdAt = asked
            answer.completedAt = asked.addingTimeInterval(60)
            let other = way == .everything || way == .conversations ? [] : ["other"]
            let saved = await app.researchStore.save(record(answer.id.uuidString, at: asked))
            XCTAssertTrue(saved)
            for id in other { await app.researchStore.save(record(id, at: Date(), page: "https://elsewhere.example.net/")) }
            if way != .archived { app.applyRemote(SyncChanges(runs: [.init(id: answer.id.uuidString, expected: nil, value: answer)])) }

            switch way {
            case .answer: app.deleteAgentRun(id: answer.id)
            case .archived:
                let archive = HistoryArchive(directory: directory.appendingPathComponent("HistoryArchive", isDirectory: true))
                XCTAssertTrue(try archive.write(XCTUnwrap(HistoryArchive.Entry(answer))))
                app.deleteArchived(key: "a:" + answer.id.uuidString)
            case .otherDevice: app.applyRemote(SyncChanges(runs: [.init(id: answer.id.uuidString, expected: answer, value: nil)]))
            case .conversations:
                let plan = await ClearBrowsingDataPlan.make(boxes: .ai, range: .allTime, app: app)
                await plan.execute(app: app, client: LiveWebsiteDataClient(store: .nonPersistent()))
            case .site: app.deleteTaskRecords(ofSite: "https://shop.example.org")
            case .retention:
                await app.setHistoryRetention(.days30, deleting: true)
            case .everything: app.clearAllSavedData()
            }
            try await assertLeft(Set(other), app, "\(way)")
        }
    }

    private func makeStore() -> ResearchStore {
        let store = ResearchStore(directory: FileManager.default.temporaryDirectory.appendingPathComponent("wukong-research-\(UUID().uuidString)"))
        addTeardownBlock { try? FileManager.default.removeItem(at: store.directory) }
        return store
    }

    /// A late page of a stopped run, a restart and Continue: none of them brings a deleted research back.
    func testADeletedResearchStaysDeleted() async throws {
        let store = makeStore(), gone = record("gone", at: Date())
        await store.save(gone)
        await store.remove(["gone"])
        let late = await store.save(gone)
        XCTAssertFalse(late)
        for opened in [store, ResearchStore(directory: store.directory)] {
            let loaded = await opened.load("gone"), moved = await opened.move("gone", to: "next", earlier: [])
            XCTAssertNil(loaded)
            XCTAssertNil(moved)
            let left = await opened.all()
            XCTAssertEqual(left, [])
        }
    }

    /// Continue takes the notes to the new run, so that deleting any answer of the chat still reaches them.
    func testContinueMovesTheRecordToTheNewRun() async throws {
        let store = makeStore()
        var first = record("first", at: Date(), earlier: ["before"])
        await store.save(first)
        let moved = await store.move("first", to: "second", earlier: ["before", "first"])
        XCTAssertEqual(moved?.earlier, ["before", "first"])
        let onDisk = await ResearchStore(directory: store.directory).all()
        first.id = "second"
        first.earlier = ["before", "first"]
        XCTAssertEqual(onDisk, [first], "the same pages and notes, once")
        XCTAssertEqual(TaskRecordMatch.host("shop.example.org").ids(in: onDisk.map(\.head)), ["second"])

        first.isAnswered = true
        await store.save(first)
        let again = await store.move("second", to: "third", earlier: [])
        XCTAssertNil(again, "a finished research does not go on")
    }

    func testOnlyAnUnfinishedResearchGoesByAge() async throws {
        let store = makeStore()
        let now = Date(timeIntervalSince1970: 2_000_000_000), old = now.addingTimeInterval(-8 * 86_400)
        var finished = record("finished", at: old)
        finished.isAnswered = true
        for item in [finished, record("stopped", at: old), record("new", at: now)] { await store.save(item) }
        await store.prune(now: now)
        let left = await Set(store.all().map(\.id))
        XCTAssertEqual(left, ["finished", "new"])
    }

    /// An answer written by a later version, which knows more outcomes, still opens.
    func testAnAnswerKeepsItsResearchAndOpensWithoutOneItCannotRead() throws {
        var run = AgentRun(siteURL: "https://start.example.com", goal: "Which tablet?", provider: .ollama, model: "m")
        run.research = record("r", at: Date()).summary
        let data = try JSONEncoder().encode(run)
        XCTAssertEqual(try JSONDecoder().decode(AgentRun.self, from: data).research, run.research)
        let later = String(decoding: data, as: UTF8.self).replacingOccurrences(of: #""outcome":"read""#, with: #""outcome":"skimmed""#)
        let opened = try JSONDecoder().decode(AgentRun.self, from: Data(later.utf8))
        XCTAssertEqual(opened.goal, "Which tablet?")
        XCTAssertNil(opened.research)
    }
}
