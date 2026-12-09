import Foundation
import SQLite3
import XCTest
#if canImport(WukongMind)
@testable import WukongMind
#endif

/// Keep on saved answers and the reader of archived items (docs/wukongmind/design-history-page.md sections 5 and 8, HP5).
final class AgentRunKeepTests: XCTestCase {
    private var directory: URL!
    private var archive: HistoryArchive { HistoryArchive(directory: directory.appendingPathComponent("HistoryArchive", isDirectory: true)) }
    private let site = "https://forum.example.com"
    private let t0 = Date(timeIntervalSince1970: 1_800_000_000)

    override func setUpWithError() throws {
        try super.setUpWithError()
        directory = FileManager.default.temporaryDirectory.appendingPathComponent("AgentRunKeepTests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: directory)
        try super.tearDownWithError()
    }

    private func run(_ goal: String, at: TimeInterval = 0, kept: Bool = false) -> AgentRun {
        var run = AgentRun(siteURL: site, goal: goal, provider: .openAI, model: "m")
        run.answer = "Answer to " + goal
        run.initialAnswer = run.answer
        run.result = .completed
        run.followUps = [ChatMessage(role: .user, content: "And then?")]
        run.sources = [SavedSource(number: 1, title: "Source", url: "\(site)/t/1")]
        run.createdAt = t0.addingTimeInterval(at)
        run.updatedAt = t0.addingTimeInterval(at)
        run.kept = kept
        return run
    }

    @MainActor private func makeApp(_ snapshot: AppSnapshot) throws -> AppModel {
        let store = PersistentStore(fileURL: directory.appendingPathComponent("state.json"), keys: InMemoryProviderKeyStore())
        try store.save(snapshot)
        return AppModel(store: store)
    }

    @MainActor private func newAnswer(_ question: String) -> BrowserAgentAnswer {
        BrowserAgentAnswer(
            question: question, text: String(repeating: "A long answer sentence. ", count: 10), shapes: [],
            provider: .ollama, model: "m", origin: .typed, pageURL: "https://news.example.org/story/42", startedAt: Date())
    }

    private func itemRows(_ file: URL) throws -> [(key: String, kept: Bool, archived: Bool)] {
        var db: OpaquePointer?
        guard sqlite3_open_v2(file.path, &db, SQLITE_OPEN_READONLY, nil) == SQLITE_OK, let db else {
            sqlite3_close(db)
            throw HistorySeedGenerator.SQLiteError(message: "open failed")
        }
        defer { sqlite3_close(db) }
        var statement: OpaquePointer?
        XCTAssertEqual(sqlite3_prepare_v2(db, "SELECT key, kept, archived FROM item ORDER BY key", -1, &statement, nil), SQLITE_OK)
        defer { sqlite3_finalize(statement) }
        var rows: [(key: String, kept: Bool, archived: Bool)] = []
        while sqlite3_step(statement) == SQLITE_ROW {
            rows.append((String(cString: sqlite3_column_text(statement, 0)), sqlite3_column_int64(statement, 1) != 0, sqlite3_column_int64(statement, 2) != 0))
        }
        return rows
    }

    // MARK: The field

    func testKeptDefaultsToFalseWhenAnOlderRecordHasNoKey() throws {
        let data = try JSONEncoder().encode(run("Q"))
        var object = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        XCTAssertEqual(object["kept"] as? Bool, false)
        object.removeValue(forKey: "kept")
        let old = try JSONDecoder().decode(AgentRun.self, from: JSONSerialization.data(withJSONObject: object))
        XCTAssertFalse(old.kept)
        XCTAssertTrue(try JSONDecoder().decode(AgentRun.self, from: JSONEncoder().encode(run("Q", kept: true))).kept)
    }

    func testTheIndexRowMirrorsKept() {
        XCTAssertEqual(HistoryIndex.item(run("Q", kept: true))?.kept, true)
        XCTAssertEqual(HistoryIndex.item(run("Q"))?.kept, false)
        var finished = run("Q", at: 5)
        finished.completedAt = t0.addingTimeInterval(5)
        finished.updatedAt = t0.addingTimeInterval(500)   // a later Keep moves the sync time, not the History date
        XCTAssertEqual(HistoryIndex.item(finished)?.at, t0.addingTimeInterval(5).timeIntervalSince1970)
    }

    func testKeptTravelsThroughTheRunSyncRecord() throws {
        let units = try XCTUnwrap(SyncSchema.runUnits(run("Q", kept: true)))
        let back = try SyncCoding.decode(AgentRun.self, from: .object(SyncSchema.object(kind: .run, units: units)))
        XCTAssertTrue(back.kept)
    }

    // MARK: The cap

    @MainActor func testAKeptAnswerSurvivesTheCapAndDoesNotCountTowardIt() async throws {
        var runs = (1...50).map { run("Q\($0)", at: Double($0)) }
        let old = run("Old kept", at: -100, kept: true)
        runs.append(old)
        let app = try makeApp(AppSnapshot(agentRuns: runs.reversed()))
        XCTAssertNotNil(app.saveAgentAnswer(newAnswer("New")))
        XCTAssertEqual(app.agentRuns.count, 51 + 0, "50 unkept (49 old + new) plus the kept one")
        XCTAssertTrue(app.agentRuns.contains { $0.id == old.id && $0.kept })
        XCTAssertFalse(app.agentRuns.contains { $0.goal == "Q1" }, "the oldest unkept answer was archived")
        await app.flushHistoryIndex()
        XCTAssertNotNil(archive.read(key: "a:" + runs[0].id.uuidString))
        XCTAssertNil(archive.read(key: "a:" + old.id.uuidString))
    }

    @MainActor func testSetKeptTogglesARunAndSaves() async throws {
        let r = run("Q")
        let app = try makeApp(AppSnapshot(agentRuns: [r]))
        app.setKept(true, runID: r.id)
        XCTAssertEqual(app.agentRuns.first?.kept, true)
        app.setKept(false, runID: r.id)
        XCTAssertEqual(app.agentRuns.first?.kept, false)
        app.setKept(true, runID: UUID())   // no such run: nothing happens
        XCTAssertEqual(app.agentRuns.count, 1)
    }

    // MARK: The reader

    @MainActor func testAnArchivedAnswerOpensFromItsFileAndKeepingItBringsItBackLive() async throws {
        let r = run("Archived question", at: 5)
        let entry = try XCTUnwrap(HistoryArchive.Entry(r))
        XCTAssertTrue(archive.write(entry))
        let app = try makeApp(AppSnapshot())
        let read = try XCTUnwrap(app.archivedEntry(key: entry.item.key))
        XCTAssertEqual(read.text, r.answer)
        XCTAssertNil(app.archivedEntry(key: "a:missing"))

        let shown = AgentRun(archived: read)
        XCTAssertEqual(shown.goal, "Archived question")
        XCTAssertEqual(shown.answer, r.answer)
        XCTAssertEqual(shown.followUps.map(\.content), ["And then?"])
        XCTAssertEqual(shown.sources, r.sources)
        XCTAssertEqual(shown.id, r.id)
        XCTAssertTrue(shown.isFinished)

        app.keepArchived(read)
        XCTAssertEqual(app.agentRuns.map(\.id), [r.id])
        XCTAssertEqual(app.agentRuns.first?.kept, true)
        await app.flushHistoryIndex()
        XCTAssertNil(archive.read(key: entry.item.key), "the live record wins: its file goes")
    }

    /// A stopped or failed answer (empty text, an error) and a Research answer with follow-ups come back as they were.
    @MainActor func testTheReaderAndKeepRestoreTheWholeRecord() async throws {
        var failed = run("Failed", at: 7)
        failed.answer = ""
        failed.initialAnswer = ""
        failed.result = .failed
        failed.error = "Provider unavailable"
        failed.topicIDs = ["42"]
        var research = run("Research", at: 8)
        research.loop = .research
        research.initialAnswer = "First answer"
        research.answer = "Latest follow-up answer"
        research.createdAt = t0
        research.updatedAt = t0.addingTimeInterval(9)
        research.provider = .ollama
        research.model = "llama"
        let app = try makeApp(AppSnapshot())
        for original in [failed, research] {
            let entry = try XCTUnwrap(HistoryArchive.Entry(original))
            XCTAssertTrue(archive.write(entry))
            let shown = AgentRun(archived: try XCTUnwrap(app.archivedEntry(key: entry.item.key)))
            XCTAssertEqual(shown.result, original.result)
            XCTAssertEqual(shown.error, original.error)
            XCTAssertEqual(shown.initialAnswer, original.initialAnswer)
            XCTAssertEqual(shown.loop, original.loop)
            XCTAssertEqual(shown.topicIDs, original.topicIDs)
            XCTAssertEqual(shown.createdAt.timeIntervalSince1970, original.createdAt.timeIntervalSince1970, accuracy: 1)
            XCTAssertEqual(shown.model, original.model)
            app.keepArchived(entry)
        }
        XCTAssertEqual(app.agentRuns.count, 2)
        XCTAssertTrue(app.agentRuns.allSatisfy(\.kept))
        XCTAssertEqual(app.agentRuns.first { $0.goal == "Failed" }?.error, "Provider unavailable")
    }

    @MainActor func testDeletingAnArchivedItemRemovesItsFileAndRow() async throws {
        let r = run("Gone", at: 5)
        let entry = try XCTUnwrap(HistoryArchive.Entry(r))
        XCTAssertTrue(archive.write(entry))
        let app = try makeApp(AppSnapshot())
        let file = directory.appendingPathComponent("history.sqlite")
        await HistoryStore(url: file, archive: archive).archive([entry.item])
        XCTAssertEqual(try itemRows(file).map(\.key), [entry.item.key])
        app.deleteArchived(key: entry.item.key)
        await app.flushHistoryIndex()
        XCTAssertEqual(try itemRows(file).count, 0)
        XCTAssertNil(archive.read(key: entry.item.key))
    }
}
