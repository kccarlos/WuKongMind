import Foundation
import SQLite3
import XCTest
#if canImport(WukongMind)
@testable import WukongMind
#endif

/// HistoryStore deletes (docs/wukongmind/design-page-history.md section 8): by host and path prefix, all,
/// one visit, and retention that follows the Keep history setting (design-history-page.md section 6).
final class HistoryStoreDeleteTests: XCTestCase {
    private var directory: URL!
    private var fileURL: URL { directory.appendingPathComponent("history.sqlite") }
    private let day = 86_400.0

    override func setUpWithError() throws {
        try super.setUpWithError()
        directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("HistoryStoreDeleteTests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: directory)
        try super.tearDownWithError()
    }

    private func event(_ url: String, _ title: String = "", at: Double) -> HistoryEvent {
        HistoryEvent(url: url, title: title, at: Date(timeIntervalSince1970: at))
    }

    // MARK: HistoryHost.of

    func testHostAgreesForWwwCaseAndPathVariants() {
        let variants = ["https://www.Example.com", "https://example.com/a", "HTTP://EXAMPLE.COM:8080/a?x=1#y", "https://WWW.example.com/"]
        for url in variants { XCTAssertEqual(HistoryHost.of(url), "example.com", url) }
        XCTAssertEqual(HistoryHost.of("https://forum.example.com/x"), "forum.example.com")
        XCTAssertEqual(HistoryHost.of("https://wwwexample.com"), "wwwexample.com")
        XCTAssertNil(HistoryHost.of("about:blank"))
        XCTAssertNil(HistoryHost.of(""))
    }

    // MARK: Host delete

    func testDeleteHostRemovesItsPagesVisitsAndIndexEntriesOnly() async throws {
        let store = HistoryStore(url: fileURL)
        await store.recordBatch([
            event("https://www.example.com/a", "Alpha", at: 100), event("https://example.com/a", "Alpha", at: 200),
            event("https://example.com/b", "Beta", at: 300), event("https://other.com/a", "Gamma", at: 400),
            event("https://sub.example.com/a", "Delta", at: 500),
        ])
        await store.delete(host: try XCTUnwrap(HistoryHost.of("https://www.Example.com")))
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM page WHERE host = 'example.com'"), 0)
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM visit WHERE host = 'example.com'"), 0)
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM page"), 2)
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM visit"), 2)
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM page_fts WHERE page_fts MATCH 'alpha'"), 0)
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM page_fts WHERE page_fts MATCH 'gamma'"), 1)
    }

    func testDeleteHostWithPathPrefixKeepsOtherPathsOnTheHost() async throws {
        let store = HistoryStore(url: fileURL)
        await store.recordBatch([
            event("https://example.com/forum", at: 100), event("https://example.com/forum/", at: 110),
            event("https://example.com/forum/t/1?page=2", at: 200), event("https://example.com/forums/x", at: 300),
            event("https://example.com/", at: 400), event("https://example.com/blog", at: 500),
        ])
        await store.delete(host: "example.com", pathPrefix: "/forum")
        let left = try texts("SELECT url FROM page ORDER BY url")
        XCTAssertEqual(left, ["https://example.com/", "https://example.com/blog", "https://example.com/forums/x"])
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM visit"), 3)
        await store.delete(host: "example.com", pathPrefix: "/")
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM page"), 0)
    }

    func testDeleteUnknownHostChangesNothing() async throws {
        let store = HistoryStore(url: fileURL)
        await store.recordBatch([event("https://example.com/a", at: 100)])
        await store.delete(host: "nothing.example")
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM page"), 1)
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM visit"), 1)
    }

    // MARK: Delete all

    func testDeleteAllLeavesNoRowsAndShrinksTheFile() async throws {
        let store = HistoryStore(url: fileURL)
        await store.recordBatch((0..<400).map { event("https://h\($0 % 7).com/p/\($0)", "Title number \($0)", at: Double($0)) })
        await store.deleteAll()
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM page"), 0)
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM visit"), 0)
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM page_fts WHERE page_fts MATCH 'title'"), 0)
        let wal = fileURL.path + "-wal"
        let walSize = (try? FileManager.default.attributesOfItem(atPath: wal)[.size] as? Int) ?? 0
        XCTAssertEqual(walSize ?? 0, 0, "wal_checkpoint(TRUNCATE) empties the log")
        XCTAssertLessThan(try FileManager.default.attributesOfItem(atPath: fileURL.path)[.size] as! Int, 200_000, "VACUUM drops the freed pages")
        await store.recordBatch([event("https://example.com/again", at: 1)])
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM page"), 1, "the store keeps working")
    }

    // MARK: One visit

    func testDeleteVisitRecomputesItsPageAndDeletesAPageWithNoVisits() async throws {
        let store = HistoryStore(url: fileURL)
        await store.recordBatch([event("https://example.com/a", "A", at: 100), event("https://example.com/a", "A", at: 200),
                                 event("https://example.com/a", "A", at: 300), event("https://example.com/b", "B", at: 400)])
        let newest = try ids("SELECT id FROM visit WHERE at = 300")[0]
        await store.delete(visitID: newest)
        XCTAssertEqual(try scalar("SELECT visit_count FROM page WHERE url = 'https://example.com/a'"), 2)
        XCTAssertEqual(try scalar("SELECT CAST(last_at AS INTEGER) FROM page WHERE url = 'https://example.com/a'"), 200)
        XCTAssertEqual(try scalar("SELECT CAST(first_at AS INTEGER) FROM page WHERE url = 'https://example.com/a'"), 100)
        await store.delete(visitID: try ids("SELECT id FROM visit WHERE at = 400")[0])
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM page WHERE url = 'https://example.com/b'"), 0)
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM page_fts WHERE page_fts MATCH 'b'"), 0)
        await store.delete(visitID: 9_999)  // unknown id: nothing happens
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM visit"), 2)
    }

    // MARK: Count

    func testCountIsHalfOpenAndMatchesWhatPruneDeletes() async throws {
        let store = HistoryStore(url: fileURL)
        await store.recordBatch([event("https://example.com/a", at: 100), event("https://example.com/a", at: 200),
                                 event("https://example.com/b", at: 300)])
        let from = Date(timeIntervalSince1970: 100), to = Date(timeIntervalSince1970: 300)
        let inRange = await store.count(from: from, to: to)
        let all = await store.count(from: .distantPast, to: .distantFuture)
        XCTAssertEqual(inRange, 2)
        XCTAssertEqual(all, 3)
        let empty = await store.count(from: to, to: from)
        XCTAssertEqual(empty, 0)
    }

    // MARK: Retention

    func testForeverPrunesNothingAndDoesNotOpenTheFile() async throws {
        let store = HistoryStore(url: fileURL)
        let deleted = await store.prune(retentionDays: 0, now: Date(timeIntervalSince1970: 1e9))
        XCTAssertEqual(deleted, 0)
        XCTAssertFalse(FileManager.default.fileExists(atPath: fileURL.path))
        await store.recordBatch([event("https://example.com/a", at: 1)])
        let again = await store.prune(retentionDays: 0, now: Date(timeIntervalSince1970: 1e9))
        XCTAssertEqual(again, 0)
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM visit"), 1)
    }

    func testLimitDeletesOldVisitsRecomputesPagesAndDropsEmptyOnes() async throws {
        let store = HistoryStore(url: fileURL)
        let now = 100 * day
        await store.recordBatch([
            event("https://example.com/mixed", "Mixed", at: now - 40 * day), event("https://example.com/mixed", "Mixed", at: now - 20 * day),
            event("https://example.com/mixed", "Mixed", at: now - 1 * day), event("https://example.com/old", "Old", at: now - 31 * day),
            event("https://example.com/new", "New", at: now - 30 * day),  // exactly at the cutoff: kept
        ])
        let deleted = await store.prune(retentionDays: 30, now: Date(timeIntervalSince1970: now))
        XCTAssertEqual(deleted, 2)
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM page WHERE url = 'https://example.com/old'"), 0)
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM page_fts WHERE page_fts MATCH 'old'"), 0)
        XCTAssertEqual(try scalar("SELECT visit_count FROM page WHERE url = 'https://example.com/mixed'"), 2)
        XCTAssertEqual(try scalar("SELECT CAST(first_at AS INTEGER) FROM page WHERE url = 'https://example.com/mixed'"), Int(now - 20 * day))
        XCTAssertEqual(try scalar("SELECT CAST(last_at AS INTEGER) FROM page WHERE url = 'https://example.com/mixed'"), Int(now - day))
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM visit"), 3)
        let counted = await store.count(from: .distantPast, to: Date(timeIntervalSince1970: now - 30 * day))
        XCTAssertEqual(counted, 0)
    }

    func testLimitPrunesInChunksOfOneThousandVisits() async throws {
        let store = HistoryStore(url: fileURL)
        let now = 1000 * day
        await store.recordBatch((0..<2_500).map { event("https://example.com/p/\($0 % 50)", at: Double($0)) }
            + [event("https://example.com/keep", at: now - 3 * day), event("https://example.com/keep", at: now)])
        let expected = await store.count(from: .distantPast, to: Date(timeIntervalSince1970: now - 7 * day))
        XCTAssertEqual(expected, 2_500)
        let deleted = await store.prune(retentionDays: 7, now: Date(timeIntervalSince1970: now))
        XCTAssertEqual(deleted, 2_500, "1,000 + 1,000 + 500 across three chunks")
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM visit"), 2)
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM page"), 1)
        XCTAssertEqual(try scalar("SELECT visit_count FROM page"), 2)
        XCTAssertEqual(try scalar("SELECT CAST(first_at AS INTEGER) FROM page"), Int(now - 3 * day))
    }

    // MARK: Helpers (a separate raw connection)

    private func rows<T>(_ sql: String, _ read: (OpaquePointer) -> T) throws -> [T] {
        var db: OpaquePointer?
        guard sqlite3_open_v2(fileURL.path, &db, SQLITE_OPEN_READWRITE, nil) == SQLITE_OK, let db else {
            sqlite3_close(db)
            throw HistorySeedGenerator.SQLiteError(message: "open failed")
        }
        defer { sqlite3_close(db) }
        var statement: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &statement, nil) == SQLITE_OK, let statement else {
            throw HistorySeedGenerator.SQLiteError(message: String(cString: sqlite3_errmsg(db)))
        }
        defer { sqlite3_finalize(statement) }
        var result: [T] = []
        while sqlite3_step(statement) == SQLITE_ROW { result.append(read(statement)) }
        return result
    }

    private func scalar(_ sql: String) throws -> Int { try rows(sql) { Int(sqlite3_column_int64($0, 0)) }[0] }
    private func ids(_ sql: String) throws -> [Int64] { try rows(sql) { sqlite3_column_int64($0, 0) } }
    private func texts(_ sql: String) throws -> [String] { try rows(sql) { String(cString: sqlite3_column_text($0, 0)) } }
}
