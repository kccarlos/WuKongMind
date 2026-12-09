import Foundation
import SQLite3
import XCTest
#if canImport(WukongMind)
@testable import WukongMind
#endif

/// Forgetting a site and clearing all saved data reach the page history (docs/wukongmind/design-page-history.md
/// section 8, design-history-page.md section 11): no page, visit, FTS or item row is left for what went.
@MainActor
final class HistoryForgetTests: XCTestCase {
    private var directory: URL!
    private var fileURL: URL { directory.appendingPathComponent("history.sqlite") }

    override func setUpWithError() throws {
        try super.setUpWithError()
        directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("HistoryForgetTests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: directory)
        try super.tearDownWithError()
    }

    private func makeApp() -> AppModel {
        AppModel(store: PersistentStore(fileURL: directory.appendingPathComponent("state.json"), keys: InMemoryProviderKeyStore()))
    }

    private func seed(_ events: [(String, String)]) async {
        let store = HistoryStore(url: fileURL)
        await store.recordBatch(events.enumerated().map { HistoryEvent(url: $1.0, title: $1.1, at: Date(timeIntervalSince1970: Double($0 + 1))) })
        await store.apply([item("s:1", host: "example.com", title: "Alpha summary"), item("s:2", host: "other.com", title: "Gamma summary")])
        await store.archive([item("f:1", host: "example.com", title: "Alpha failure")])
    }

    private func item(_ key: String, host: String, title: String) -> HistoryItem {
        HistoryItem(key: key, kind: .summary, at: 1, host: host, title: title, body: title, ref: key, kept: false)
    }

    func testForgetSiteLeavesNoRowForItsHostAndKeepsOthers() async throws {
        await seed([("https://www.Example.com/a", "Alpha"), ("https://example.com/b", "Alpha two"), ("https://other.com/a", "Gamma")])
        let app = makeApp()
        app.siteVisits.noteVisit(siteURL: "https://www.Example.com", name: "Example", isForum: false)
        app.forgetSite(siteURL: "https://www.Example.com")
        await app.flushHistoryIndex()
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM page WHERE host = 'example.com'"), 0)
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM visit WHERE host = 'example.com'"), 0)
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM page_fts WHERE page_fts MATCH 'alpha'"), 0)
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM item WHERE host = 'example.com'"), 0, "live and archived items go")
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM item_fts WHERE item_fts MATCH 'alpha'"), 0)
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM page"), 1)
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM item"), 1)
        XCTAssertNil(app.siteVisits.visit(for: "https://www.Example.com"))
    }

    func testHostDerivationAgreesWithTheWritePath() async throws {
        // A page is recorded under HistoryHost.of(url); forgetting by any spelling of the site reaches it.
        for spelling in ["https://www.Example.com", "https://example.com/a", "HTTP://EXAMPLE.COM:8080"] {
            await seed([("https://example.com/p", "Alpha")])
            let app = makeApp()
            app.forgetSite(siteURL: spelling)
            await app.flushHistoryIndex()
            XCTAssertEqual(try scalar("SELECT COUNT(*) FROM page WHERE host = 'example.com'"), spelling == "https://example.com/a" ? 1 : 0, spelling)
            try? FileManager.default.removeItem(at: fileURL)
        }
    }

    func testForgetSiteWithABasePathKeepsOtherPagesOnTheHost() async throws {
        await seed([("https://example.com/forum/t/1", "Alpha"), ("https://example.com/forums/x", "Beta"), ("https://example.com/", "Home")])
        let app = makeApp()
        app.forgetSite(siteURL: "https://example.com/forum")
        await app.flushHistoryIndex()
        XCTAssertEqual(try texts("SELECT url FROM page ORDER BY url"), ["https://example.com/", "https://example.com/forums/x"])
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM page_fts WHERE page_fts MATCH 'alpha'"), 0)
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM item WHERE host = 'example.com'"), 2, "items record only a host: a path-scoped forget keeps them")
    }

    func testForgetSiteWithoutAHostChangesNoHistory() async throws {
        await seed([("https://example.com/a", "Alpha")])
        let app = makeApp()
        app.forgetSite(siteURL: "about:blank")
        await app.flushHistoryIndex()
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM page"), 1)
    }

    func testRemovingAForumForgetsItsHistory() async throws {
        await seed([("https://example.com/a", "Alpha"), ("https://other.com/a", "Gamma")])
        let app = makeApp()
        let forum = Forum(siteURL: "https://example.com", kind: .web, name: "Example")
        app.pin(forum)
        app.removeForum(forum, deleteData: false)
        await app.flushHistoryIndex()
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM page WHERE host = 'example.com'"), 0)
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM page WHERE host = 'other.com'"), 1)
    }

    func testClearAllSavedDataLeavesNoPageVisitFTSOrItemRow() async throws {
        await seed([("https://example.com/a", "Alpha"), ("https://other.com/a", "Gamma")])
        let app = makeApp()
        app.clearAllSavedData()
        await app.flushHistoryIndex()
        for table in ["page", "visit", "item"] { XCTAssertEqual(try scalar("SELECT COUNT(*) FROM \(table)"), 0, table) }
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM page_fts WHERE page_fts MATCH 'alpha'"), 0)
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM item_fts WHERE item_fts MATCH 'alpha'"), 0)
    }

    // MARK: SQLite

    private func texts(_ sql: String) throws -> [String] {
        var db: OpaquePointer?
        guard sqlite3_open_v2(fileURL.path, &db, SQLITE_OPEN_READONLY, nil) == SQLITE_OK else { throw NSError(domain: "sqlite", code: 1) }
        defer { sqlite3_close(db) }
        var statement: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &statement, nil) == SQLITE_OK else { throw NSError(domain: "sqlite", code: 2) }
        defer { sqlite3_finalize(statement) }
        var rows: [String] = []
        while sqlite3_step(statement) == SQLITE_ROW { rows.append(sqlite3_column_text(statement, 0).map { String(cString: $0) } ?? "") }
        return rows
    }

    private func scalar(_ sql: String) throws -> Int { Int(try texts(sql).first ?? "") ?? -1 }
}
