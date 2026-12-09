import Foundation
import SQLite3
import XCTest
#if canImport(WukongMind)
@testable import WukongMind
#endif

/// Proves the seeded history fixture: the same seed and size give the same file content, a
/// different seed gives different content, and the 100k-page file keeps the section 3 invariants.
final class HistorySeedGeneratorTests: XCTestCase {
    private var directory: URL!

    override func setUpWithError() throws {
        try super.setUpWithError()
        directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("HistorySeedGeneratorTests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: directory)
        try super.tearDownWithError()
    }

    func testSameSeedAndSizeGiveSameRows() throws {
        let a = try build(seed: 7, pages: 500, name: "a")
        let b = try build(seed: 7, pages: 500, name: "b")
        XCTAssertEqual(try dump(a), try dump(b))
    }

    func testDifferentSeedGivesDifferentRows() throws {
        let a = try build(seed: 7, pages: 500, name: "a")
        let b = try build(seed: 8, pages: 500, name: "b")
        XCTAssertNotEqual(try dump(a), try dump(b))
    }

    func testBuildReplacesAnExistingFile() throws {
        _ = try build(seed: 7, pages: 500, name: "a")
        let again = try build(seed: 7, pages: 20, name: "a")
        XCTAssertEqual(try scalar(again, "SELECT COUNT(*) FROM page"), 20)
    }

    func testZeroPagesBuildsEmptyTables() throws {
        let empty = try build(seed: 1, pages: 0, name: "empty")
        XCTAssertEqual(try scalar(empty, "SELECT COUNT(*) FROM page"), 0)
        XCTAssertEqual(try scalar(empty, "SELECT COUNT(*) FROM visit"), 0)
    }

    func testHundredThousandPagesKeepInvariants() throws {
        let url = try build(seed: 42, pages: 100_000, name: "big")
        XCTAssertEqual(try scalar(url, "SELECT COUNT(*) FROM page"), 100_000)
        XCTAssertEqual(try scalar(url, "SELECT COUNT(DISTINCT url) FROM page"), 100_000)
        XCTAssertGreaterThanOrEqual(try scalar(url, "SELECT COUNT(*) FROM visit"), 100_000)
        // visit_count equals the page's visit rows; first_at and last_at bound them.
        XCTAssertEqual(try scalar(url, """
            SELECT COUNT(*) FROM page p
            JOIN (SELECT page_id, COUNT(*) n, MIN(at) lo, MAX(at) hi FROM visit GROUP BY page_id) v ON v.page_id = p.id
            WHERE p.visit_count != v.n OR p.first_at != v.lo OR p.last_at != v.hi
            """), 0)
        XCTAssertEqual(try scalar(url, "SELECT COUNT(*) FROM page WHERE id NOT IN (SELECT page_id FROM visit)"), 0)
        // visit.host is the page's host (design-history-page.md section 11).
        XCTAssertEqual(try scalar(url, "SELECT COUNT(*) FROM visit v JOIN page p ON p.id = v.page_id WHERE v.host != p.host"), 0)
        XCTAssertEqual(try scalar(url, "SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name IN ('page_last','page_host','visit_at','visit_host_at')"), 4)
        XCTAssertEqual(try scalar(url, "SELECT COUNT(*) FROM page_fts_docsize"), 100_000)
        XCTAssertEqual(try scalar(url, "PRAGMA user_version"), 3)
    }

    // MARK: - Helpers

    private func build(seed: UInt64, pages: Int, name: String) throws -> URL {
        let url = directory.appendingPathComponent("\(name).sqlite")
        try HistorySeedGenerator.build(at: url, seed: seed, pages: pages)
        return url
    }

    private func scalar(_ url: URL, _ sql: String) throws -> Int {
        try query(url, sql) { Int(sqlite3_column_int64($0, 0)) }.first ?? 0
    }

    private func dump(_ url: URL) throws -> [String] {
        let pages = try query(url, "SELECT id, url, host, title, visit_count, first_at, last_at FROM page ORDER BY id") { s in
            (0..<7).map { String(cString: sqlite3_column_text(s, Int32($0))) }.joined(separator: "|")
        }
        let visits = try query(url, "SELECT id, page_id, at, host FROM visit ORDER BY id") { s in
            (0..<4).map { String(cString: sqlite3_column_text(s, Int32($0))) }.joined(separator: "|")
        }
        return pages + visits
    }

    private func query<T>(_ url: URL, _ sql: String, _ row: (OpaquePointer) -> T) throws -> [T] {
        var db: OpaquePointer?
        XCTAssertEqual(sqlite3_open_v2(url.path, &db, SQLITE_OPEN_READONLY, nil), SQLITE_OK)
        defer { sqlite3_close(db) }
        var statement: OpaquePointer?
        XCTAssertEqual(sqlite3_prepare_v2(db, sql, -1, &statement, nil), SQLITE_OK, String(cString: sqlite3_errmsg(db)))
        defer { sqlite3_finalize(statement) }
        var rows: [T] = []
        while let statement, sqlite3_step(statement) == SQLITE_ROW { rows.append(row(statement)) }
        return rows
    }
}
