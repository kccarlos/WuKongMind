import Foundation
import SQLite3
import XCTest
#if canImport(WukongMind)
@testable import WukongMind
#endif

/// The AI item index in history.sqlite (docs/wukongmind/design-history-page.md sections 4 and 11, HP2): the
/// table follows the in-memory records through `save()`, repairs itself after a kill or a damaged file, and
/// never touches rows whose record has left memory.
final class HistoryIndexTests: XCTestCase {
    private var directory: URL!
    private var fileURL: URL { directory.appendingPathComponent("history.sqlite") }
    private let site = "https://forum.example.com"
    private let t0 = Date(timeIntervalSince1970: 1_800_000_000)

    override func setUpWithError() throws {
        try super.setUpWithError()
        directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("HistoryIndexTests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: directory)
        try super.tearDownWithError()
    }

    // MARK: Records

    private func session(_ id: Int, title: String = "Topic", summary: String = "A summary", at: TimeInterval = 0, chatAt: TimeInterval? = nil, kept: Bool = false) -> TopicSession {
        var session = TopicSession(siteURL: site, topicID: String(id), url: URL(string: "\(site)/t/\(id)")!, title: "\(title) \(id)")
        session.summary = summary
        session.updatedAt = t0.addingTimeInterval(at)
        session.chatUpdatedAt = chatAt.map { t0.addingTimeInterval($0) }
        session.kept = kept
        return session
    }

    private func agentRun(goal: String = "Which card?", answer: String = "The blue one.", result: AgentRunResult? = .completed, at: TimeInterval = 0, site: String? = nil) -> AgentRun {
        var run = AgentRun(siteURL: site ?? self.site, goal: goal, provider: .openAI, model: "m")
        run.answer = answer
        run.result = result
        run.updatedAt = t0.addingTimeInterval(at)
        return run
    }

    private func record(_ status: WorkStatus, type: WorkType = .summary, error: String = "", at: TimeInterval = 0) -> WorkRecord {
        var record = WorkRecord(type: type, siteURL: site, topicID: "9", title: "Failing topic", url: URL(string: "\(site)/t/9")!, provider: .openAI, model: "m")
        record.status = status
        record.error = error
        record.createdAt = t0.addingTimeInterval(at)
        record.updatedAt = t0.addingTimeInterval(at)
        record.completedAt = status.isTerminal ? t0.addingTimeInterval(at + 1) : nil
        return record
    }

    private func items(_ sessions: [TopicSession] = [], _ runs: [AgentRun] = [], _ records: [WorkRecord] = []) -> [HistoryItem] {
        HistoryIndex.items(sessions: sessions, runs: runs, activities: records)
    }

    // MARK: What a record becomes

    func testSummaryRowFollowsTheDesignColumns() {
        let live = session(1, title: "Rust", summary: "Borrowing explained", at: 10, chatAt: 50, kept: true)
        let row = items([live]).first
        XCTAssertEqual(row, HistoryItem(
            key: "s:" + live.topicKey, kind: .summary, at: t0.timeIntervalSince1970 + 50, host: "forum.example.com",
            title: "Rust 1", body: "Borrowing explained", ref: live.topicKey, kept: true))
    }

    func testSummaryDateIsTheLaterOfSummaryAndChat() {
        XCTAssertEqual(items([session(1, at: 80, chatAt: 20)])[0].at, t0.timeIntervalSince1970 + 80)
    }

    func testAnswerAndFailedRowsUseTheirOwnKeysDatesAndRefs() {
        let answer = agentRun(goal: "Compare", answer: "Long answer", at: 5)
        let failed = record(.failed, error: "Timed out", at: 7)
        let rows = items([], [answer], [failed])
        XCTAssertEqual(rows.first { $0.kind == .answer }, HistoryItem(
            key: "a:" + answer.id.uuidString, kind: .answer, at: t0.timeIntervalSince1970 + 5, host: "forum.example.com",
            title: "Compare", body: "Long answer", ref: answer.id.uuidString, kept: false))
        XCTAssertEqual(rows.first { $0.kind == .failed }, HistoryItem(
            key: "f:" + failed.id.uuidString, kind: .failed, at: t0.timeIntervalSince1970 + 8, host: "forum.example.com",
            title: "Failing topic", body: "Timed out", ref: "\(site)/t/9", kept: false))
    }

    func testOnlyWhatHistoryListsBecomesARow() {
        let rows = items(
            [session(1, summary: "  \n"), session(2)],
            [agentRun(result: nil), agentRun()],
            [record(.completed), record(.running), record(.queued), record(.failed, type: .agent), record(.cancelled), record(.failed)]
        )
        // A visited topic without a summary, a live run, completed and live work and an agent record are not rows.
        XCTAssertEqual(rows.map(\.kind).sorted { $0.rawValue < $1.rawValue }, [.summary, .answer, .failed, .failed])
    }

    func testBodyIsCappedAtFourThousandCharacters() {
        let long = String(repeating: "あ", count: 5_000)
        XCTAssertEqual(items([session(1, summary: long)])[0].body.count, 4_000)
    }

    func testHostWithoutAURLIsEmptyNotMissing() {
        XCTAssertEqual(items([], [agentRun(site: "not a url")])[0].host, "")
    }

    // MARK: The index equals memory

    func testCreateUpdateAndDeleteKeepTheIndexEqualToMemory() async throws {
        let store = HistoryStore(url: fileURL)
        var sessions = [session(1, at: 1), session(2, at: 2)]
        var runs = [agentRun(at: 3)]
        var records = [record(.failed, error: "x", at: 4)]
        try await assertEqual(store, sessions, runs, records)

        sessions[0].summary = "Rewritten summary"          // update
        sessions[0].chatUpdatedAt = t0.addingTimeInterval(99)
        sessions[1].kept = true
        runs[0].answer = "A follow-up changed it"
        try await assertEqual(store, sessions, runs, records)

        sessions.append(session(3, at: 5))                  // create
        records.append(record(.cancelled, at: 6))
        try await assertEqual(store, sessions, runs, records)

        sessions.remove(at: 0)                              // delete
        runs.removeAll()
        records.removeAll()
        try await assertEqual(store, sessions, runs, records)
        XCTAssertEqual(try stored().count, 2)
    }

    func testSyncApplyReplacingTheCollectionsKeepsTheIndexEqualToMemory() async throws {
        let store = HistoryStore(url: fileURL)
        try await assertEqual(store, [session(1), session(2)], [agentRun()], [])
        // A merge brings other devices' records, drops one, and changes one.
        try await assertEqual(store, [session(2, summary: "Edited elsewhere"), session(3), session(4)], [agentRun(), agentRun(goal: "Other")], [])
    }

    func testAnUnchangedApplyRewritesNothing() async throws {
        let store = HistoryStore(url: fileURL)
        let rows = items([session(1), session(2)])
        await store.apply(rows)
        // Any write to `item` from here on leaves a mark.
        try exec("""
            CREATE TABLE marks(n);
            CREATE TRIGGER mark_i AFTER INSERT ON item BEGIN INSERT INTO marks VALUES (1); END;
            CREATE TRIGGER mark_u AFTER UPDATE ON item BEGIN INSERT INTO marks VALUES (1); END;
            CREATE TRIGGER mark_d AFTER DELETE ON item BEGIN INSERT INTO marks VALUES (1); END
            """)
        await store.apply(rows.shuffled())
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM marks"), "0")
        await store.apply(items([session(1), session(2, summary: "changed")]))
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM marks"), "1")
    }

    // MARK: Archived rows

    func testTheDiffNeverDeletesAnArchivedRow() async throws {
        let store = HistoryStore(url: fileURL)
        let gone = record(.failed, error: "old", at: 1)
        await store.apply(items([session(1)], [], [gone]))
        await store.archive(items([], [], [gone]))
        await store.apply(items([session(1)]))            // the failed record left memory
        let rows = try storedWithArchive()
        XCTAssertEqual(rows.map(\.item.key).sorted(), ["f:" + gone.id.uuidString, "s:" + session(1).topicKey].sorted())
        XCTAssertEqual(rows.first { $0.item.kind == .failed }?.archived, true)
        XCTAssertEqual(rows.first { $0.item.kind == .summary }?.archived, false)
    }

    func testArchiveCreatesTheRowWhenTheDiffNeverSawIt() async throws {
        let store = HistoryStore(url: fileURL)
        let failed = record(.failed, error: "never saved", at: 1)
        await store.archive(items([], [], [failed]))
        XCTAssertEqual(try storedWithArchive().map(\.archived), [true])
    }

    func testALiveRecordWinsOverAnArchivedRowOfTheSameKey() async throws {
        let store = HistoryStore(url: fileURL)
        let live = session(1, summary: "Fresh")
        await store.archive(items([session(1, summary: "Old")]))
        await store.apply(items([live]))
        let rows = try storedWithArchive()
        XCTAssertEqual(rows.map(\.archived), [false])
        XCTAssertEqual(rows.map(\.item.body), ["Fresh"])
    }

    // MARK: Kill and corruption

    func testAKillBetweenSaveAndIndexRepairsOnTheNextApply() async throws {
        do {
            let store = HistoryStore(url: fileURL)
            await store.apply(items([session(1), session(2)]))
        }
        // The app saved a newer state, was killed before the index write, and starts again with a new store.
        let memory = [session(2, summary: "Written before the kill"), session(3)]
        let relaunched = HistoryStore(url: fileURL)
        await relaunched.apply(items(memory))
        XCTAssertEqual(try stored(), items(memory).sorted { $0.key < $1.key })
        try integrityCheck()
    }

    func testACorruptFileIsRebuiltFromTheLiveRecords() async throws {
        try Data(repeating: 0x41, count: 8192).write(to: fileURL)
        let store = HistoryStore(url: fileURL)
        let memory = [session(1), session(2, kept: true)]
        let answer = agentRun(), failed = record(.failed, error: "e")
        await store.apply(items(memory, [answer], [failed]))
        XCTAssertEqual(try stored(), items(memory, [answer], [failed]).sorted { $0.key < $1.key })
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: directory.path).filter { $0.hasPrefix("history.sqlite.corrupt") }.count, 1)
        try integrityCheck()
    }

    // MARK: Schema and search

    func testTheItemTableIsSchemaVersionTwoAndAV1FileUpgradesKeepingItsPages() async throws {
        try HistorySeedGenerator.build(at: fileURL, seed: 1, pages: 10)
        try exec("DROP TABLE item_fts; DROP TABLE item; PRAGMA user_version = 1")   // a file written before HP2
        XCTAssertEqual(try scalar("PRAGMA user_version"), "1")
        let store = HistoryStore(url: fileURL)
        await store.apply(items([session(1)]))
        XCTAssertEqual(try scalar("PRAGMA user_version"), "2")
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM page"), "10")
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM item"), "1")
    }

    func testTrigramSearchMatchesInsideWordsIgnoringCaseAndMarksAndChinese() async throws {
        XCTAssertGreaterThanOrEqual(sqlite3_libversion_number(), 3_045_000, "trigram remove_diacritics needs SQLite 3.45")
        let store = HistoryStore(url: fileURL)
        await store.apply(items([
            session(1, title: "SwiftUI layout", summary: "Un café très chaud"),
            session(2, title: "苹果手机", summary: "这是一个关于苹果手机电池寿命的讨论"),
        ]))
        func hits(_ query: String) throws -> [String] {
            try rawRows("SELECT i.key FROM item_fts f JOIN item i ON i.id = f.rowid WHERE item_fts MATCH '\"\(query)\"' ORDER BY i.key")
        }
        XCTAssertEqual(try hits("WIFTU").count, 1)           // inside a word, any case
        XCTAssertEqual(try hits("cafe tres").count, 1)       // diacritics folded
        XCTAssertEqual(try hits("苹果手机电").count, 1)       // unspaced Chinese, 3 or more characters
        XCTAssertEqual(try hits("苹果手").count, 1)           // title and body of one row are one hit
        XCTAssertEqual(try hits("nothing").count, 0)
    }

    func testSeededGeneratorBuildsFiveThousandItemsHistoryStoreAcceptsAsIs() async throws {
        try HistorySeedGenerator.build(at: fileURL, seed: 3, pages: 20, items: 5_000)
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM item"), "5000")
        XCTAssertEqual(try scalar("SELECT COUNT(DISTINCT key) FROM item"), "5000")
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM item_fts_docsize"), "5000")
        XCTAssertEqual(try scalar("SELECT COUNT(DISTINCT kind) FROM item"), "3")
        XCTAssertEqual(try scalar("PRAGMA user_version"), "2")
        try integrityCheck()
        let before = try rawRows("SELECT key || at FROM item ORDER BY id")
        await HistoryStore(url: fileURL).apply([])        // opens the file as is; the generated rows are not live rows
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM item"), "0")
        XCTAssertEqual(before.count, 5_000)
    }

    /// The cost the design budgets (section 9: a diff of about 190 rows under 15 ms, off the main thread). The bound is
    /// loose for a busy simulator; the real numbers are in the test log.
    func testDiffOfAFullIndexCost() async throws {
        let body = String(repeating: "A long summary sentence. ", count: 200)
        var sessions = (0..<40).map { session($0 + 1, summary: body, at: Double($0)) }
        let runs = (0..<50).map { _ in agentRun(answer: body) }
        let records = (0..<100).map { record(.failed, error: "boom", at: Double($0)) }
        let store = HistoryStore(url: fileURL)
        let clock = ContinuousClock()
        let build = clock.measure { _ = items(sessions, runs, records) }
        let first = await clock.measure { await store.apply(items(sessions, runs, records)) }
        let unchanged = await clock.measure { await store.apply(items(sessions, runs, records)) }
        sessions[3].summary = "one change"
        let oneChange = await clock.measure { await store.apply(items(sessions, runs, records)) }
        print("HistoryIndex 190 rows: project \(build), first write \(first), unchanged diff \(unchanged), one change \(oneChange)")
        XCTAssertLessThan(unchanged, .milliseconds(250))
        XCTAssertLessThan(oneChange, .milliseconds(250))
    }

    // MARK: AppModel.save() drives the index

    @MainActor func testSaveKeepsTheIndexEqualToTheAppsRecords() async throws {
        let first = session(1, at: 1)
        let answer = agentRun(at: 2)
        let state = directory.appendingPathComponent("state.json")
        let store = PersistentStore(fileURL: state, keys: InMemoryProviderKeyStore())
        try store.save(AppSnapshot(sessions: [first, session(2, at: 2)], activities: [record(.failed, error: "x")], agentRuns: [answer]))
        let app = AppModel(store: store)
        func expectEqual(_ message: String) async throws {
            await app.flushHistoryIndex()
            XCTAssertEqual(try stored(), HistoryIndex.items(sessions: Array(app.sessions.values), runs: app.agentRuns, activities: app.activities).sorted { $0.key < $1.key }, message)
        }
        app.save()
        try await expectEqual("create")
        XCTAssertEqual(try stored().count, 4)
        app.setKept(true, topicKey: first.topicKey)
        try await expectEqual("update")
        app.deleteSession(topicKey: first.topicKey)
        app.deleteAgentRun(id: answer.id)
        try await expectEqual("delete")
        app.replaceSyncedData(sessions: [session(7, at: 7).topicKey: session(7, at: 7)], agentRuns: [agentRun(goal: "Synced")], watchedTopics: [], forums: app.forums)
        try await expectEqual("sync apply")
        XCTAssertEqual(try stored().count, 3)
    }

    @MainActor func testAFailedRecordPushedOutOfActivitiesStaysAsAnArchivedRow() async throws {
        let all = (0..<101).map { record(.failed, error: "e\($0)", at: Double($0)) }
        let store = PersistentStore(fileURL: directory.appendingPathComponent("state.json"), keys: InMemoryProviderKeyStore())
        try store.save(AppSnapshot(activities: all))
        let app = AppModel(store: store)
        app.save()
        app.capActivities()                       // the oldest record leaves `activities`
        app.save()
        await app.flushHistoryIndex()
        XCTAssertEqual(app.activities.count, 100)
        let rows = try storedWithArchive()
        XCTAssertEqual(rows.count, 101)
        XCTAssertEqual(rows.filter(\.archived).map(\.item.key), ["f:" + all[0].id.uuidString])
    }

    // MARK: Helpers

    private func assertEqual(_ store: HistoryStore, _ sessions: [TopicSession], _ runs: [AgentRun], _ records: [WorkRecord], line: UInt = #line) async throws {
        let expected = items(sessions, runs, records).sorted { $0.key < $1.key }
        await store.apply(expected.shuffled())
        XCTAssertEqual(try stored(), expected, line: line)
        try integrityCheck(line: line)
    }

    private func stored() throws -> [HistoryItem] { try storedWithArchive().filter { !$0.archived }.map(\.item) }

    private func storedWithArchive() throws -> [(item: HistoryItem, archived: Bool)] {
        try withDB { db in
            var statement: OpaquePointer?
            XCTAssertEqual(sqlite3_prepare_v2(db, "SELECT key, kind, at, host, title, body, ref, kept, archived FROM item ORDER BY key", -1, &statement, nil), SQLITE_OK, String(cString: sqlite3_errmsg(db)))
            defer { sqlite3_finalize(statement) }
            func text(_ column: Int32) -> String { String(cString: sqlite3_column_text(statement, column)) }
            var rows: [(HistoryItem, Bool)] = []
            while sqlite3_step(statement) == SQLITE_ROW {
                rows.append((HistoryItem(
                    key: text(0), kind: HistoryItem.Kind(rawValue: Int(sqlite3_column_int64(statement, 1)))!, at: sqlite3_column_double(statement, 2),
                    host: text(3), title: text(4), body: text(5), ref: text(6), kept: sqlite3_column_int64(statement, 7) != 0), sqlite3_column_int64(statement, 8) != 0))
            }
            return rows.map { (item: $0.0, archived: $0.1) }
        }
    }

    /// FTS5's own check of the external-content index against `item`.
    private func integrityCheck(line: UInt = #line) throws {
        XCTAssertNoThrow(try exec("INSERT INTO item_fts(item_fts, rank) VALUES('integrity-check', 1)"), line: line)
    }

    private func withDB<T>(_ body: (OpaquePointer) throws -> T) throws -> T {
        var db: OpaquePointer?
        guard sqlite3_open_v2(fileURL.path, &db, SQLITE_OPEN_READWRITE, nil) == SQLITE_OK, let db else {
            sqlite3_close(db)
            throw HistorySeedGenerator.SQLiteError(message: "open failed")
        }
        defer { sqlite3_close(db) }
        return try body(db)
    }

    private func exec(_ sql: String) throws {
        try withDB { db in
            guard sqlite3_exec(db, sql, nil, nil, nil) == SQLITE_OK else { throw HistorySeedGenerator.SQLiteError(message: String(cString: sqlite3_errmsg(db))) }
        }
    }

    private func rawRows(_ sql: String) throws -> [String] {
        try withDB { db in
            var statement: OpaquePointer?
            guard sqlite3_prepare_v2(db, sql, -1, &statement, nil) == SQLITE_OK else { throw HistorySeedGenerator.SQLiteError(message: String(cString: sqlite3_errmsg(db))) }
            defer { sqlite3_finalize(statement) }
            var rows: [String] = []
            while sqlite3_step(statement) == SQLITE_ROW { rows.append(sqlite3_column_text(statement, 0).map { String(cString: $0) } ?? "") }
            return rows
        }
    }

    private func scalar(_ sql: String) throws -> String { try rawRows(sql).first ?? "" }
}
