import Foundation
import SQLite3
import XCTest
#if canImport(WukongMind)
@testable import WukongMind
#endif

/// HistoryStore on a temporary file: upsert counts, title keep-if-empty, FTS triggers, keyset paging
/// (stable, equal cost at 100k pages), migrations and corruption recovery.
final class HistoryStoreTests: XCTestCase {
    private var directory: URL!
    private var fileURL: URL { directory.appendingPathComponent("history.sqlite") }

    override func setUpWithError() throws {
        try super.setUpWithError()
        directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("HistoryStoreTests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: directory)
        try super.tearDownWithError()
    }

    private func event(_ url: String, _ title: String = "", at: Double) -> HistoryEvent {
        HistoryEvent(url: url, title: title, at: Date(timeIntervalSince1970: at))
    }

    // MARK: Lazy open

    /// The checkpoint runs beside the store (never inside a COMMIT): it must still run, and Compact must still get
    /// the log truncated while one is under way, so no deleted text stays.
    func testTheLogIsCheckpointedBesideTheStoreAndCompactStillLeavesNoDeletedText() async throws {
        let store = HistoryStore(url: fileURL)
        let marker = "wukong-checkpoint-marker"
        let filler = String(repeating: marker + " ", count: 40)
        func record(_ round: Int) async {
            await store.recordBatch((0..<3_000).map {
                HistoryEvent(url: "https://example.com/\(round)/\($0)", title: filler, at: Date())
            })
        }
        func bytes(_ suffix: String) -> Data { (try? Data(contentsOf: URL(fileURLWithPath: fileURL.path + suffix))) ?? Data() }
        await record(0)
        for _ in 0..<400 where bytes("").count < 4_000_000 { try await Task.sleep(for: .milliseconds(25)) }
        XCTAssertGreaterThan(bytes("").count, 4_000_000, "the log reached the database file")
        await record(1)
        await store.deleteAll()
        await store.compact()
        for suffix in ["", "-wal"] {
            XCTAssertNil(bytes(suffix).range(of: Data(marker.utf8)), "deleted text left in history.sqlite\(suffix)")
        }
    }

    func testInitDoesNotTouchTheDisk() async throws {
        _ = HistoryStore(url: fileURL)
        XCTAssertFalse(FileManager.default.fileExists(atPath: fileURL.path))
    }

    func testFirstUseCreatesParentFolderAndFile() async throws {
        let nested = directory.appendingPathComponent("a/b/history.sqlite")
        let store = HistoryStore(url: nested)
        let page = await store.visits(after: nil, limit: 10)
        XCTAssertTrue(page.rows.isEmpty)
        XCTAssertNil(page.next)
        XCTAssertTrue(FileManager.default.fileExists(atPath: nested.path))
    }

    // MARK: Upsert

    func testUpsertCountsVisitsAndKeepsOnePagePerURL() async throws {
        let store = HistoryStore(url: fileURL)
        await store.recordBatch([
            event("https://example.com/a", "A", at: 100),
            event("https://example.com/a", "A", at: 300),
            event("https://example.com/b", "B", at: 200),
        ])
        await store.recordBatch([event("https://example.com/a", "A", at: 400)])
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM page"), 2)
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM visit"), 4)
        XCTAssertEqual(try scalar("SELECT visit_count FROM page WHERE url = 'https://example.com/a'"), 3)
        XCTAssertEqual(try scalar("SELECT visit_count FROM page WHERE url = 'https://example.com/b'"), 1)
        XCTAssertEqual(try scalar("SELECT CAST(first_at AS INTEGER) FROM page WHERE url = 'https://example.com/a'"), 100)
        XCTAssertEqual(try scalar("SELECT CAST(last_at AS INTEGER) FROM page WHERE url = 'https://example.com/a'"), 400)
    }

    func testOutOfOrderEventsKeepFirstAndLastAtBounds() async throws {
        let store = HistoryStore(url: fileURL)
        await store.recordBatch([event("https://example.com/a", at: 500), event("https://example.com/a", at: 100)])
        XCTAssertEqual(try scalar("SELECT CAST(first_at AS INTEGER) FROM page"), 100)
        XCTAssertEqual(try scalar("SELECT CAST(last_at AS INTEGER) FROM page"), 500)
    }

    func testEmptyBatchDoesNotOpenTheFile() async throws {
        let store = HistoryStore(url: fileURL)
        await store.recordBatch([])
        XCTAssertFalse(FileManager.default.fileExists(atPath: fileURL.path))
    }

    func testHostIsLowercasedWithoutWwwOnPageAndVisit() async throws {
        let store = HistoryStore(url: fileURL)
        await store.recordBatch([event("https://WWW.Example.com/Path", at: 1)])
        XCTAssertEqual(try text("SELECT host FROM page"), "example.com")
        XCTAssertEqual(try text("SELECT host FROM visit"), "example.com")
        XCTAssertEqual(HistoryHost.of("https://www.Example.com"), HistoryHost.of("https://example.com/a"))
    }

    func testEventWithoutHostIsDropped() async throws {
        let store = HistoryStore(url: fileURL)
        await store.recordBatch([event("not a url", at: 1), event("about:blank", at: 2), event("https://example.com/", at: 3)])
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM page"), 1)
    }

    // MARK: Title

    func testEmptyTitleKeepsTheStoredTitle() async throws {
        let store = HistoryStore(url: fileURL)
        await store.recordBatch([event("https://example.com/a", "First", at: 1)])
        await store.recordBatch([event("https://example.com/a", "", at: 2)])
        XCTAssertEqual(try text("SELECT title FROM page"), "First")
        XCTAssertEqual(try scalar("SELECT visit_count FROM page"), 2)
    }

    func testNonEmptyTitleReplacesAndEmptyFirstTitleIsFilledLater() async throws {
        let store = HistoryStore(url: fileURL)
        await store.recordBatch([event("https://example.com/a", "", at: 1)])
        XCTAssertEqual(try text("SELECT title FROM page"), "")
        await store.recordBatch([event("https://example.com/a", "Second", at: 2)])
        XCTAssertEqual(try text("SELECT title FROM page"), "Second")
        await store.recordBatch([event("https://example.com/a", "Third", at: 3)])
        XCTAssertEqual(try text("SELECT title FROM page"), "Third")
    }

    // MARK: Full-text index follows page (triggers)

    func testFTSFollowsInsertAndTitleChange() async throws {
        let store = HistoryStore(url: fileURL)
        await store.recordBatch([event("https://example.com/a", "Alpha rocket", at: 1)])
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM page_fts WHERE page_fts MATCH 'alp*'"), 1)
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM page_fts WHERE page_fts MATCH 'example'"), 1)
        await store.recordBatch([event("https://example.com/a", "Beta engine", at: 2)])
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM page_fts WHERE page_fts MATCH 'alpha'"), 0)
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM page_fts WHERE page_fts MATCH 'beta'"), 1)
        try exec("DELETE FROM page")
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM page_fts WHERE page_fts MATCH 'beta'"), 0)
    }

    func testUnchangedTitleDoesNotTouchTheIndex() async throws {
        let store = HistoryStore(url: fileURL)
        await store.recordBatch([event("https://example.com/a", "Same", at: 1)])
        await store.recordBatch([event("https://example.com/a", "Same", at: 2)])
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM page_fts WHERE page_fts MATCH 'same'"), 1)
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM page_fts_docsize"), 1)
    }

    // MARK: Paging

    func testVisitsAreNewestFirstWithPageAndTitle() async throws {
        let store = HistoryStore(url: fileURL)
        await store.recordBatch([event("https://a.example/1", "One", at: 10), event("https://b.example/2", "Two", at: 30), event("https://a.example/1", "One", at: 20)])
        let page = await store.visits(after: nil, limit: 10)
        XCTAssertEqual(page.rows.map(\.url), ["https://b.example/2", "https://a.example/1", "https://a.example/1"])
        XCTAssertEqual(page.rows.map(\.title), ["Two", "One", "One"])
        XCTAssertEqual(page.rows.map(\.host), ["b.example", "a.example", "a.example"])
        XCTAssertEqual(page.rows.map { $0.at.timeIntervalSince1970 }, [30, 20, 10])
        XCTAssertNil(page.next)
    }

    func testCursorWalkWithTiesReturnsEveryVisitOnceInOrder() async throws {
        let store = HistoryStore(url: fileURL)
        // 25 visits over 5 distinct times: many share the same `at`, so the id must break ties.
        await store.recordBatch((0..<25).map { event("https://example.com/\($0)", at: Double(1_000 + $0 % 5)) })
        var seen: [Int64] = []
        var cursor: HistoryCursor?
        var pages = 0
        repeat {
            let page = await store.visits(after: cursor, limit: 4)
            seen += page.rows.map(\.id)
            cursor = page.next
            pages += 1
        } while cursor != nil
        XCTAssertEqual(seen.count, 25)
        XCTAssertEqual(Set(seen).count, 25)
        XCTAssertEqual(pages, 7)
        let expected = try ids("SELECT id FROM visit ORDER BY at DESC, id DESC")
        XCTAssertEqual(seen, expected)
    }

    func testExactMultipleOfLimitEndsWithoutAnEmptyExtraPage() async throws {
        let store = HistoryStore(url: fileURL)
        await store.recordBatch((0..<4).map { event("https://example.com/\($0)", at: Double($0)) })
        let first = await store.visits(after: nil, limit: 2)
        XCTAssertNotNil(first.next)
        let second = await store.visits(after: first.next, limit: 2)
        XCTAssertEqual(second.rows.count, 2)
        XCTAssertNil(second.next)
    }

    func testPagesStayStableWhenNewVisitsArriveBetweenPages() async throws {
        let store = HistoryStore(url: fileURL)
        await store.recordBatch((0..<6).map { event("https://example.com/\($0)", at: Double(100 + $0)) })
        let first = await store.visits(after: nil, limit: 3)
        await store.recordBatch([event("https://example.com/new", at: 9_999)])
        let second = await store.visits(after: first.next, limit: 3)
        XCTAssertEqual(first.rows.map(\.url), ["https://example.com/5", "https://example.com/4", "https://example.com/3"])
        XCTAssertEqual(second.rows.map(\.url), ["https://example.com/2", "https://example.com/1", "https://example.com/0"])
    }

    func testPageOneAndPageFortyOfAHundredThousandCostTheSameAndNeverSort() async throws {
        try HistorySeedGenerator.build(at: fileURL, seed: 42, pages: 100_000)
        let store = HistoryStore(url: fileURL)
        let limit = 50
        var cursor: HistoryCursor?
        var last = Set<Int64>()
        var pageOne: TimeInterval = 0
        var pageForty: TimeInterval = 0
        var previousAt = Double.infinity
        for number in 1...40 {
            let start = Date()
            let page = await store.visits(after: cursor, limit: limit)
            let elapsed = Date().timeIntervalSince(start)
            if number == 1 { pageOne = elapsed }
            if number == 40 { pageForty = elapsed }
            XCTAssertEqual(page.rows.count, limit)
            for row in page.rows {
                XCTAssertTrue(last.insert(row.id).inserted, "visit \(row.id) listed twice")
                XCTAssertLessThanOrEqual(row.at.timeIntervalSince1970, previousAt)
                previousAt = row.at.timeIntervalSince1970
            }
            cursor = page.next
        }
        print("HistoryStore paging at 100k pages: page 1 \(Int(pageOne * 1000)) ms, page 40 \(Int(pageForty * 1000)) ms")
        // Equal cost is a property of the plan: an index range scan in sort order, no sorter, one probe per row.
        let plan = try planDetails(HistoryStore.visitsSQL(after: true))
        XCTAssertTrue(plan.contains { $0.contains("USING INDEX visit_at") }, "\(plan)")
        XCTAssertFalse(plan.contains { $0.contains("TEMP B-TREE") }, "\(plan)")
    }

    func testSeededFileOpensAsTheCurrentSchemaAndIsNotMovedAside() async throws {
        try HistorySeedGenerator.build(at: fileURL, seed: 1, pages: 50)
        let store = HistoryStore(url: fileURL)
        let page = await store.visits(after: nil, limit: 5)
        XCTAssertEqual(page.rows.count, 5)
        await store.recordBatch([event("https://example.com/fresh", "Fresh", at: 9e9)])
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM page"), 51)
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM page_fts WHERE page_fts MATCH 'fresh'"), 1)
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM page_fts WHERE page_fts MATCH 'forum'"), try scalar("SELECT COUNT(*) FROM page WHERE title LIKE '%forum%'"))
        XCTAssertEqual(try contents(of: directory).filter { $0.contains("corrupt") || $0.contains("newer") }, [])
    }

    // MARK: Migrations and recovery

    func testReopenKeepsDataAndSchemaVersion() async throws {
        let first = HistoryStore(url: fileURL)
        await first.recordBatch([event("https://example.com/a", "A", at: 1)])
        let second = HistoryStore(url: fileURL)
        let page = await second.visits(after: nil, limit: 10)
        XCTAssertEqual(page.rows.count, 1)
        XCTAssertEqual(try scalar("PRAGMA user_version"), 3)
    }

    func testDatabaseIsInWALMode() async throws {
        let store = HistoryStore(url: fileURL)
        await store.recordBatch([event("https://example.com/a", at: 1)])
        XCTAssertEqual(try text("PRAGMA journal_mode"), "wal")
    }

    func testCorruptFileIsMovedAsideAndStoreStartsEmpty() async throws {
        try Data(repeating: 0x41, count: 8192).write(to: fileURL)
        let store = HistoryStore(url: fileURL)
        let empty = await store.visits(after: nil, limit: 10)
        XCTAssertTrue(empty.rows.isEmpty)
        await store.recordBatch([event("https://example.com/a", "A", at: 1)])
        let page = await store.visits(after: nil, limit: 10)
        XCTAssertEqual(page.rows.count, 1)
        XCTAssertEqual(try contents(of: directory).filter { $0.hasPrefix("history.sqlite.corrupt") }.count, 1)
    }

    func testDamagedPagesAreRecoveredOnTheNextUse() async throws {
        do {
            let seed = HistoryStore(url: fileURL)
            await seed.recordBatch((0..<300).map { event("https://example.com/\($0)", "Title \($0)", at: Double($0)) })
        }  // the store is released here, which closes (and checkpoints) its connection
        var bytes = try Data(contentsOf: fileURL)
        for index in 4096..<bytes.count { bytes[index] = 0xFF }
        try bytes.write(to: fileURL)
        for suffix in ["-wal", "-shm"] { try? FileManager.default.removeItem(atPath: fileURL.path + suffix) }
        let store = HistoryStore(url: fileURL)
        _ = await store.visits(after: nil, limit: 10)
        await store.recordBatch([event("https://example.com/after", "After", at: 5)])
        let page = await store.visits(after: nil, limit: 10)
        XCTAssertEqual(page.rows.map(\.url), ["https://example.com/after"])
    }

    func testNewerSchemaFileIsMovedAside() async throws {
        var db: OpaquePointer?
        XCTAssertEqual(sqlite3_open(fileURL.path, &db), SQLITE_OK)
        XCTAssertEqual(sqlite3_exec(db, "CREATE TABLE future(x); PRAGMA user_version = 99;", nil, nil, nil), SQLITE_OK)
        sqlite3_close(db)
        let store = HistoryStore(url: fileURL)
        await store.recordBatch([event("https://example.com/a", "A", at: 1)])
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM page"), 1)
        XCTAssertEqual(try scalar("PRAGMA user_version"), 3)
        XCTAssertEqual(try contents(of: directory).filter { $0.hasPrefix("history.sqlite.corrupt") }.count, 1)
    }

    func testStoreThatCannotBeCreatedDropsEventsAndKeepsWorking() async throws {
        // The parent path is a file, so no database can exist there.
        let blocker = directory.appendingPathComponent("blocker")
        try Data().write(to: blocker)
        let store = HistoryStore(url: blocker.appendingPathComponent("history.sqlite"))
        await store.recordBatch([event("https://example.com/a", at: 1)])
        let page = await store.visits(after: nil, limit: 10)
        XCTAssertTrue(page.rows.isEmpty)
    }

    // MARK: Helpers (a separate raw connection, as a reviewer's sqlite3 would)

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

    private func rows<T>(_ sql: String, _ read: (OpaquePointer) -> T) throws -> [T] {
        try withDB { db in
            var statement: OpaquePointer?
            guard sqlite3_prepare_v2(db, sql, -1, &statement, nil) == SQLITE_OK, let statement else {
                throw HistorySeedGenerator.SQLiteError(message: String(cString: sqlite3_errmsg(db)))
            }
            defer { sqlite3_finalize(statement) }
            var result: [T] = []
            while sqlite3_step(statement) == SQLITE_ROW { result.append(read(statement)) }
            return result
        }
    }

    private func scalar(_ sql: String) throws -> Int { try rows(sql) { Int(sqlite3_column_int64($0, 0)) }[0] }
    private func text(_ sql: String) throws -> String { try rows(sql) { String(cString: sqlite3_column_text($0, 0)) }[0] }
    private func ids(_ sql: String) throws -> [Int64] { try rows(sql) { sqlite3_column_int64($0, 0) } }
    private func planDetails(_ sql: String) throws -> [String] {
        try rows("EXPLAIN QUERY PLAN " + sql.replacingOccurrences(of: "?", with: "1")) { String(cString: sqlite3_column_text($0, 3)) }
    }
    private func contents(of folder: URL) throws -> [String] { try FileManager.default.contentsOfDirectory(atPath: folder.path) }
}
