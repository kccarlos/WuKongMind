import SQLite3
import XCTest
#if canImport(WukongMind)
@testable import WukongMind
#endif

/// The History list's model: 50 rows at a time from the store, restarted by every filter or search change.
@MainActor
final class HistoryListModelTests: XCTestCase {
    private var directory: URL!
    private var store: HistoryStore!

    override func setUp() async throws {
        try await super.setUp()
        directory = FileManager.default.temporaryDirectory.appendingPathComponent("HistoryListModelTests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        store = HistoryStore(url: directory.appendingPathComponent("history.sqlite"))
    }

    override func tearDown() async throws {
        store = nil
        try? FileManager.default.removeItem(at: directory)
        try await super.tearDown()
    }

    private func visits(_ count: Int, host: String = "a.example", title: String = "Page", from start: Int = 0) -> [HistoryEvent] {
        (0..<count).map {
            HistoryEvent(url: "https://\(host)/\(start + $0)", title: "\(title) \(start + $0)", at: Date(timeIntervalSince1970: 1_000_000 + Double(start + $0)))
        }
    }

    private func model(prepare: @escaping () async -> Void = {}) -> HistoryListModel {
        HistoryListModel(store: store, prepare: prepare, debounce: .milliseconds(10))
    }

    /// Waits until `condition` holds (the model reads off the main actor).
    private func settle(_ condition: @autoclosure () -> Bool, _ message: String = "", file: StaticString = #filePath, line: UInt = #line) async {
        for _ in 0..<400 where !condition() { try? await Task.sleep(for: .milliseconds(10)) }
        XCTAssertTrue(condition(), message, file: file, line: line)
    }

    func testThePageHoldsFiftyRowsAndTheNextFiftyLoadWithinTenOfTheEnd() async {
        await store.recordBatch(visits(120))
        let model = model()
        await model.start()
        await settle(model.rowCount == 50)
        let rows = model.groups.flatMap(\.rows)
        XCTAssertEqual(rows.first?.title, "Page 119", "newest first")

        model.loadMoreIfNeeded(at: rows[10])
        try? await Task.sleep(for: .milliseconds(100))
        XCTAssertEqual(model.rowCount, 50, "a row far from the end loads nothing")

        model.loadMoreIfNeeded(at: rows[40])
        await settle(model.rowCount == 100)
        model.loadMoreIfNeeded(at: model.groups.flatMap(\.rows)[90])
        await settle(model.rowCount == 120)
        model.loadMoreIfNeeded(at: model.groups.flatMap(\.rows)[119])
        try? await Task.sleep(for: .milliseconds(100))
        XCTAssertEqual(model.rowCount, 120, "nothing after the last page")
        XCTAssertEqual(Set(model.groups.flatMap(\.rows).map(\.id)).count, 120, "no row twice")
    }

    func testTheTypeAndSiteFiltersRestartFromTheTop() async {
        await store.recordBatch(visits(60, host: "a.example") + visits(5, host: "b.example", from: 100))
        await store.apply([HistoryItem(key: "s:x", kind: .summary, at: 2_000_000, host: "a.example", title: "A summary", body: "", ref: "x", kept: false)])
        let model = model()
        await model.start()
        await settle(model.rowCount == 50)

        model.type = .ai
        await settle(model.rowCount == 1)
        model.type = .pages
        await settle(model.rowCount == 50)
        model.host = "b.example"
        await settle(model.rowCount == 5)
        model.type = .all
        model.host = nil
        await settle(model.rowCount == 50)
    }

    func testSearchReadsFromTheStoreAndTheLastTextWins() async {
        await store.recordBatch(visits(3, title: "Router notes") + visits(3, title: "Garden", from: 10))
        let model = model()
        await model.start()
        await settle(model.rowCount == 6)

        model.query = "gar"
        model.query = "router"
        await settle(model.rowCount == 3)
        XCTAssertTrue(model.groups.flatMap(\.rows).allSatisfy { $0.title.hasPrefix("Router") })
        model.query = "  "
        await settle(model.rowCount == 6, "blank text is no search")
        model.query = "zzzz"
        await settle(model.rowCount == 0 && model.isLoaded)
    }

    func testRunningWorkAndFollowingShowOnlyOnTheUnfilteredList() async {
        let model = model()
        XCTAssertTrue(model.showsLiveWork)
        model.type = .ai
        XCTAssertTrue(model.showsLiveWork)
        model.type = .pages
        XCTAssertFalse(model.showsLiveWork)
        model.type = .all
        model.host = "a.example"
        XCTAssertFalse(model.showsLiveWork)
        model.host = nil
        model.query = "a"
        XCTAssertFalse(model.showsLiveWork)
        model.query = "   "
        XCTAssertTrue(model.showsLiveWork, "blank text is no search")
    }

    func testStartWaitsForThePrepareStepAndRemovalsAndKeepUpdateTheGroups() async throws {
        await store.recordBatch(visits(2))
        var prepared = false
        let model = model { prepared = true }
        await model.start()
        XCTAssertTrue(prepared)
        await settle(model.rowCount == 2)
        let row = model.groups[0].rows[0]
        model.setKept(true, for: row)
        XCTAssertEqual(model.groups[0].rows[0].kept, true)
        try exec("CREATE TRIGGER refuse BEFORE DELETE ON visit BEGIN SELECT RAISE(ABORT, 'no'); END")
        let refused = model.deleteVisit(row)
        XCTAssertEqual(model.rowCount, 1, "gone at once")
        let kept = await refused.value
        XCTAssertFalse(kept)
        XCTAssertEqual(model.groups.flatMap(\.rows).map(\.id).first, row.id, "and back where it was")
        XCTAssertEqual(model.rowCount, 2)

        try exec("DROP TRIGGER refuse")
        let deletion = model.deleteVisit(row)
        XCTAssertEqual(model.rowCount, 1)
        let deleted = await deletion.value
        XCTAssertTrue(deleted)
        let remaining = await store.timeline(type: .all, host: nil, after: nil)
        XCTAssertEqual(remaining.rows.count, 1, "the visit is gone from the store too")
    }

    /// A second connection to the store's file.
    private func exec(_ sql: String) throws {
        var db: OpaquePointer?
        defer { sqlite3_close(db) }
        XCTAssertEqual(sqlite3_open(directory.appendingPathComponent("history.sqlite").path, &db), SQLITE_OK)
        XCTAssertEqual(sqlite3_exec(db, sql, nil, nil, nil), SQLITE_OK, sql)
    }
}
