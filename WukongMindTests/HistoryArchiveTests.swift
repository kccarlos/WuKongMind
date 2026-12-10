import Foundation
import SQLite3
import XCTest
#if canImport(WukongMind)
@testable import WukongMind
#endif

/// Evicted items (docs/wukongmind/design-history-page.md section 5, HP2b): written to a file before the record
/// leaves memory, indexed with the archived flag, readable, deletable, back to live when a live record returns,
/// and rebuilt into the index from the folder.
final class HistoryArchiveTests: XCTestCase {
    private var directory: URL!
    private var archive: HistoryArchive { HistoryArchive(directory: directory.appendingPathComponent("HistoryArchive", isDirectory: true)) }
    private var fileURL: URL { directory.appendingPathComponent("history.sqlite") }
    private let site = "https://forum.example.com"
    private let t0 = Date(timeIntervalSince1970: 1_800_000_000)

    override func setUpWithError() throws {
        try super.setUpWithError()
        directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("HistoryArchiveTests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: directory)
        try super.tearDownWithError()
    }

    // MARK: Records

    private func session(_ id: Int, at: TimeInterval = 0, chat: Bool = true) -> TopicSession {
        var session = TopicSession(siteURL: site, topicID: String(id), url: URL(string: "\(site)/t/\(id)")!, title: "Topic \(id)")
        session.summary = "Summary \(id) " + String(repeating: "long ", count: 1_200)
        session.updatedAt = t0.addingTimeInterval(at)
        if chat {
            session.history = [ChatMessage(role: .user, content: "Question \(id)"), ChatMessage(role: .assistant, content: "Reply \(id)")]
            session.instructions = "Be brief"
        }
        return session
    }

    private func run(_ goal: String, at: TimeInterval = 0) -> AgentRun {
        var run = AgentRun(siteURL: site, goal: goal, provider: .openAI, model: "m")
        run.answer = "Answer to " + goal
        run.result = .completed
        run.followUps = [ChatMessage(role: .user, content: "And then?")]
        run.sources = [SavedSource(number: 1, title: "Source", url: "\(site)/t/1")]
        run.updatedAt = t0.addingTimeInterval(at)
        return run
    }

    @MainActor private func makeApp(_ snapshot: AppSnapshot) throws -> AppModel {
        let store = PersistentStore(fileURL: directory.appendingPathComponent("state.json"), keys: InMemoryProviderKeyStore())
        try store.save(snapshot)
        return AppModel(store: store)
    }

    // MARK: The files

    func testASummaryAndAnAnswerRoundTripWithTheirWholeContent() throws {
        let s = session(1)
        let r = run("Which card?")
        let summary = try XCTUnwrap(HistoryArchive.Entry(s))
        let answer = try XCTUnwrap(HistoryArchive.Entry(r))
        XCTAssertTrue(archive.write(summary))
        XCTAssertTrue(archive.write(answer))
        XCTAssertEqual(archive.read(key: "s:" + s.topicKey), summary)
        XCTAssertEqual(archive.read(key: "s:" + s.topicKey)?.text, s.summary, "the file keeps the whole summary, not the 4,000 character excerpt")
        XCTAssertEqual(archive.read(key: "s:" + s.topicKey)?.thread, s.history)
        XCTAssertEqual(archive.read(key: "s:" + s.topicKey)?.instructions, "Be brief")
        XCTAssertEqual(archive.read(key: "a:" + r.id.uuidString)?.sources, r.sources)
        XCTAssertEqual(archive.read(key: "a:" + r.id.uuidString)?.thread, r.followUps)
        XCTAssertEqual(Set(archive.entries().map(\.item.key)), ["s:" + s.topicKey, "a:" + r.id.uuidString])
    }

    func testAKeyWithSlashesStaysInsideTheFolderAndAnUnreadableFileIsSkipped() throws {
        let entry = try XCTUnwrap(HistoryArchive.Entry(session(1)))
        XCTAssertTrue(archive.write(entry))
        XCTAssertEqual(archive.fileURL(key: entry.item.key).deletingLastPathComponent().standardizedFileURL, archive.directory.standardizedFileURL)
        try Data("not json".utf8).write(to: archive.directory.appendingPathComponent("junk.json"))
        XCTAssertEqual(archive.entries().map(\.item.key), [entry.item.key])
        XCTAssertNil(archive.read(key: "s:missing"))
    }

    func testAnUnfinishedRunAndATopicWithoutASummaryAreNotHistory() {
        var open = run("Running")
        open.result = nil
        XCTAssertNil(HistoryArchive.Entry(open))
        var bare = session(1)
        bare.summary = ""
        XCTAssertNil(HistoryArchive.Entry(bare))
    }

    func testDeleteRemovesOneFileAndDeleteAllTheFolder() throws {
        let a = try XCTUnwrap(HistoryArchive.Entry(session(1)))
        let b = try XCTUnwrap(HistoryArchive.Entry(session(2)))
        XCTAssertTrue(archive.write(a) && archive.write(b))
        archive.delete(key: a.item.key)
        XCTAssertNil(archive.read(key: a.item.key))
        XCTAssertNotNil(archive.read(key: b.item.key))
        archive.deleteAll()
        XCTAssertEqual(archive.entries(), [])
    }

    func testAWriteThatFailsReportsIt() throws {
        try Data().write(to: archive.directory)   // a file where the folder should be
        XCTAssertFalse(archive.write(try XCTUnwrap(HistoryArchive.Entry(session(1)))))
    }

    // MARK: Eviction

    @MainActor func testTheFortyFirstSummaryWithAChatIsArchivedNotDeleted() async throws {
        let all = (0..<41).map { session($0, at: Double($0)) }
        let app = try makeApp(AppSnapshot(sessions: all))
        XCTAssertEqual(app.sessions.count, 41, "launch writes no archive files")
        XCTAssertEqual(archive.entries(), [])
        app.pruneSessions()   // the first prune after a job
        XCTAssertEqual(app.sessions.count, 40)
        let oldest = all[0]
        XCTAssertNil(app.sessions[oldest.topicKey])
        await app.flushHistoryIndex()
        let entry = try XCTUnwrap(archive.read(key: "s:" + oldest.topicKey))
        XCTAssertEqual(entry.text, oldest.summary)
        XCTAssertEqual(entry.thread.map(\.content), oldest.history.map(\.content))   // state.json rounds dates
        XCTAssertEqual(entry.instructions, "Be brief")
        XCTAssertEqual(try rows().filter(\.archived).map(\.key), ["s:" + oldest.topicKey])
        // A save afterwards (the diff) leaves the archived row alone.
        app.save()
        await app.flushHistoryIndex()
        XCTAssertEqual(try rows().filter(\.archived).map(\.key), ["s:" + oldest.topicKey])
    }

    @MainActor func testAFiftyFirstAnswerIsArchivedAndAFailedWriteKeepsTheRecord() async throws {
        let runs = (0..<50).map { run("Q\($0)", at: Double($0)) }
        let oldest = try XCTUnwrap(runs.first)
        let app = try makeApp(AppSnapshot(agentRuns: runs.reversed()))
        XCTAssertNotNil(app.saveAgentAnswer(newAnswer("New")))
        XCTAssertEqual(app.agentRuns.count, AppModel.agentRunLimit)
        XCTAssertFalse(app.agentRuns.contains { $0.id == oldest.id })
        await app.flushHistoryIndex()
        let entry = try XCTUnwrap(archive.read(key: "a:" + oldest.id.uuidString))
        XCTAssertEqual(entry.text, oldest.answer)
        XCTAssertEqual(entry.thread.map(\.content), oldest.followUps.map(\.content))
        XCTAssertEqual(try rows().filter(\.archived).map(\.key), ["a:" + oldest.id.uuidString])

        // The next one cannot be written: the oldest record stays in memory.
        archive.deleteAll()
        try Data().write(to: archive.directory)
        let second = try XCTUnwrap(app.saveAgentAnswer(newAnswer("Newer")))
        XCTAssertEqual(app.agentRuns.count, AppModel.agentRunLimit + 1)
        XCTAssertEqual(app.agentRuns.first?.id, second.id)
    }

    @MainActor private func newAnswer(_ question: String) -> BrowserAgentAnswer {
        BrowserAgentAnswer(
            question: question, text: String(repeating: "A long answer sentence. ", count: 10), shapes: [],
            provider: .ollama, model: "m", origin: .typed, pageURL: "https://news.example.org/story/42", startedAt: Date())
    }

    // MARK: A kill during archiving

    /// The file is on disk, the row never got `archived = 1`, and state.json was saved without the record.
    func testAKillBeforeTheArchiveRowLandsKeepsTheItem() async throws {
        let item = try XCTUnwrap(HistoryIndex.item(session(1)))
        do { await HistoryStore(url: fileURL, archive: archive).apply([item]) }
        XCTAssertTrue(archive.write(try XCTUnwrap(HistoryArchive.Entry(session(1)))))
        await HistoryStore(url: fileURL, archive: archive).apply([])
        XCTAssertEqual(try rows().map(\.key), [item.key])
        XCTAssertEqual(try rows().map(\.archived), [true])
    }

    /// A kill between the file and state.json leaves a live record with a file: deleting it must delete both.
    @MainActor func testDeletingARecordWithALeftoverArchiveFileDeletesBoth() async throws {
        let gone = session(1)
        var forumSession = session(2)
        forumSession.siteURL = "https://other.example.org/forum"
        let answer = run("Q")
        let app = try makeApp(AppSnapshot(
            sessions: [gone, forumSession], agentRuns: [answer],
            forums: [Forum(siteURL: forumSession.siteURL, kind: .discourse, name: "Other")]))
        app.save()
        await app.flushHistoryIndex()
        XCTAssertEqual(try rows().count, 3)
        // After the rows: a database made with the files already there would restore them as archived.
        for entry in [HistoryArchive.Entry(gone), HistoryArchive.Entry(forumSession), HistoryArchive.Entry(answer)] {
            XCTAssertTrue(archive.write(try XCTUnwrap(entry)))
        }

        app.deleteSession(topicKey: gone.topicKey)
        app.deleteAgentRun(id: answer.id)
        app.removeForum(try XCTUnwrap(app.forums.first), deleteData: true)
        await app.flushHistoryIndex()

        XCTAssertEqual(try rows().map(\.key), [])
        XCTAssertEqual(archive.entries().map(\.item.key), [])
    }

    // MARK: Return to live, delete, rebuild

    func testALiveRecordOfAnArchivedKeyTakesItsRowBackAndDeletesTheFile() async throws {
        let s = session(1)
        let entry = try XCTUnwrap(HistoryArchive.Entry(s))
        XCTAssertTrue(archive.write(entry))
        let store = HistoryStore(url: fileURL, archive: archive)
        await store.archive([entry.item])
        XCTAssertEqual(try rows().map(\.archived), [true])
        await store.apply([entry.item])
        XCTAssertEqual(try rows().map(\.archived), [false])
        XCTAssertNil(archive.read(key: entry.item.key))
    }

    func testForgettingAHostAndClearingEverythingDeleteArchiveFiles() async throws {
        let a = try XCTUnwrap(HistoryArchive.Entry(session(1)))
        var other = session(2)
        other.siteURL = "https://other.example.org"
        other.url = URL(string: "https://other.example.org/t/2")!
        let b = try XCTUnwrap(HistoryArchive.Entry(other))
        XCTAssertTrue(archive.write(a) && archive.write(b))
        let store = HistoryStore(url: fileURL, archive: archive)
        await store.archive([a.item, b.item])
        await store.delete(host: "forum.example.com")
        XCTAssertNil(archive.read(key: a.item.key))
        XCTAssertNotNil(archive.read(key: b.item.key))
        XCTAssertEqual(try rows().map(\.key), [b.item.key])
        await store.deleteAll()
        XCTAssertEqual(archive.entries(), [])
        XCTAssertEqual(try rows(), [])
    }

    func testANewIndexIsRebuiltFromTheFolderAndALiveRowIsNotTouched() async throws {
        let entries = try [session(1), session(2, at: 5)].map { try XCTUnwrap(HistoryArchive.Entry($0)) }
        let answer = try XCTUnwrap(HistoryArchive.Entry(run("Which card?")))
        for entry in entries + [answer] { XCTAssertTrue(archive.write(entry)) }
        let store = HistoryStore(url: fileURL, archive: archive)
        await store.apply([])   // first use: the file is created and restored from the folder
        let restored = try rows()
        XCTAssertEqual(restored.map(\.key), (entries + [answer]).map(\.item.key).sorted())
        XCTAssertEqual(restored.map(\.item), (entries + [answer]).map(\.item).sorted { $0.key < $1.key })
        XCTAssertTrue(restored.allSatisfy(\.archived))
        XCTAssertNoThrow(try exec("INSERT INTO item_fts(item_fts, rank) VALUES('integrity-check', 1)"))
    }

    func testADamagedIndexComesBackFromTheFolder() async throws {
        let entry = try XCTUnwrap(HistoryArchive.Entry(session(1)))
        XCTAssertTrue(archive.write(entry))
        try Data("this is not a database".utf8).write(to: fileURL)
        let store = HistoryStore(url: fileURL, archive: archive)
        await store.apply([])
        XCTAssertEqual(try rows().map(\.key), [entry.item.key])
        XCTAssertEqual(try rows().map(\.archived), [true])
        XCTAssertTrue(FileManager.default.fileExists(atPath: fileURL.path + ".corrupt"))
    }

    // MARK: Helpers

    private struct Row: Equatable { let key: String; let item: HistoryItem; let archived: Bool }

    private func rows() throws -> [Row] {
        var db: OpaquePointer?
        guard sqlite3_open_v2(fileURL.path, &db, SQLITE_OPEN_READONLY, nil) == SQLITE_OK, let db else {
            sqlite3_close(db)
            throw HistorySeedGenerator.SQLiteError(message: "open failed")
        }
        defer { sqlite3_close(db) }
        var statement: OpaquePointer?
        XCTAssertEqual(sqlite3_prepare_v2(db, "SELECT key, kind, at, host, title, body, ref, kept, archived FROM item ORDER BY key", -1, &statement, nil), SQLITE_OK)
        defer { sqlite3_finalize(statement) }
        func text(_ column: Int32) -> String { String(cString: sqlite3_column_text(statement, column)) }
        var rows: [Row] = []
        while sqlite3_step(statement) == SQLITE_ROW {
            let item = HistoryItem(
                key: text(0), kind: HistoryItem.Kind(rawValue: Int(sqlite3_column_int64(statement, 1)))!, at: sqlite3_column_double(statement, 2),
                host: text(3), title: text(4), body: text(5), ref: text(6), kept: sqlite3_column_int64(statement, 7) != 0)
            rows.append(Row(key: item.key, item: item, archived: sqlite3_column_int64(statement, 8) != 0))
        }
        return rows
    }

    private func exec(_ sql: String) throws {
        var db: OpaquePointer?
        guard sqlite3_open_v2(fileURL.path, &db, SQLITE_OPEN_READWRITE, nil) == SQLITE_OK, let db else {
            sqlite3_close(db)
            throw HistorySeedGenerator.SQLiteError(message: "open failed")
        }
        defer { sqlite3_close(db) }
        guard sqlite3_exec(db, sql, nil, nil, nil) == SQLITE_OK else { throw HistorySeedGenerator.SQLiteError(message: String(cString: sqlite3_errmsg(db))) }
    }
}
