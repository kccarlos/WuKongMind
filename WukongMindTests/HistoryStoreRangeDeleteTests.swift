import Foundation
import SQLite3
import XCTest
#if canImport(WukongMind)
@testable import WukongMind
#endif

/// `delete(from:to:)`, the one delete pass that retention also uses (design-history-page.md section 6).
final class HistoryStoreRangeDeleteTests: XCTestCase {
    private var directory: URL!
    private var fileURL: URL { directory.appendingPathComponent("history.sqlite") }

    override func setUpWithError() throws {
        try super.setUpWithError()
        directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("HistoryStoreRangeDeleteTests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: directory)
        try super.tearDownWithError()
    }

    private func event(_ url: String, _ title: String = "", at: Double) -> HistoryEvent {
        HistoryEvent(url: url, title: title, at: Date(timeIntervalSince1970: at))
    }

    private func date(_ seconds: Double) -> Date { Date(timeIntervalSince1970: seconds) }

    func testMiddleRangeLeavesBothSidesAndRecomputesPages() async throws {
        let store = HistoryStore(url: fileURL)
        await store.recordBatch([
            event("https://example.com/mixed", "Mixed", at: 100), event("https://example.com/mixed", "Mixed", at: 500),
            event("https://example.com/mixed", "Mixed", at: 900), event("https://example.com/gone", "Gone", at: 600),
            event("https://example.com/before", "Before", at: 50), event("https://example.com/after", "After", at: 1_000),
        ])
        let expected = await store.count(from: date(200), to: date(800))
        XCTAssertEqual(expected, 2)
        let deleted = await store.delete(from: date(200), to: date(800))
        XCTAssertEqual(deleted, expected)
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM visit"), 4)
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM visit WHERE at < 200"), 2)
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM visit WHERE at >= 800"), 2)
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM page WHERE url = 'https://example.com/gone'"), 0)
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM page_fts WHERE page_fts MATCH 'gone'"), 0)
        XCTAssertEqual(try scalar("SELECT visit_count FROM page WHERE url = 'https://example.com/mixed'"), 2)
        XCTAssertEqual(try scalar("SELECT CAST(first_at AS INTEGER) FROM page WHERE url = 'https://example.com/mixed'"), 100)
        XCTAssertEqual(try scalar("SELECT CAST(last_at AS INTEGER) FROM page WHERE url = 'https://example.com/mixed'"), 900)
        let remaining = await store.count(from: date(200), to: date(800))
        XCTAssertEqual(remaining, 0)
    }

    func testFromIsInclusiveAndToIsExclusive() async throws {
        let store = HistoryStore(url: fileURL)
        await store.recordBatch([
            event("https://example.com/a", at: 99), event("https://example.com/b", at: 100),
            event("https://example.com/c", at: 150), event("https://example.com/d", at: 200),
        ])
        let deleted = await store.delete(from: date(100), to: date(200))
        XCTAssertEqual(deleted, 2)
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM page WHERE url IN ('https://example.com/a', 'https://example.com/d')"), 2)
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM visit"), 2)
    }

    func testEmptyOrInvertedRangeDeletesNothing() async throws {
        let store = HistoryStore(url: fileURL)
        await store.recordBatch([event("https://example.com/a", at: 100)])
        let same = await store.delete(from: date(100), to: date(100))
        let inverted = await store.delete(from: date(200), to: date(50))
        XCTAssertEqual(same, 0)
        XCTAssertEqual(inverted, 0)
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM visit"), 1)
    }

    func testRangeLargerThanOneChunkDeletesEveryVisitInIt() async throws {
        let store = HistoryStore(url: fileURL)
        await store.recordBatch((0..<2_500).map { event("https://example.com/p/\($0 % 50)", at: Double($0)) })
        let expected = await store.count(from: date(100), to: date(2_400))
        let deleted = await store.delete(from: date(100), to: date(2_400))
        XCTAssertEqual(expected, 2_300)
        XCTAssertEqual(deleted, expected)
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM visit"), 200)
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM page"), 50)
    }

    private func scalar(_ sql: String) throws -> Int {
        var db: OpaquePointer?
        guard sqlite3_open_v2(fileURL.path, &db, SQLITE_OPEN_READONLY, nil) == SQLITE_OK else { throw NSError(domain: "sqlite", code: 1) }
        defer { sqlite3_close_v2(db) }
        var statement: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &statement, nil) == SQLITE_OK else { throw NSError(domain: "sqlite", code: 2) }
        defer { sqlite3_finalize(statement) }
        guard sqlite3_step(statement) == SQLITE_ROW else { throw NSError(domain: "sqlite", code: 3) }
        return Int(sqlite3_column_int64(statement, 0))
    }
}
