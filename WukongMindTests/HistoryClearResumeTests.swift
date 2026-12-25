import Foundation
import SQLite3
import XCTest
#if canImport(WukongMind)
@testable import WukongMind
#endif

/// A long delete in history.sqlite: a Clear the app did not live to finish is finished at the next start, and
/// removing a big site lets lookups in between its transactions.
@MainActor
final class HistoryClearResumeTests: XCTestCase {
    private var directory: URL!
    private var fileURL: URL { directory.appendingPathComponent("history.sqlite") }
    private var archive: HistoryArchive { HistoryArchive(directory: directory.appendingPathComponent("HistoryArchive", isDirectory: true)) }

    override func setUpWithError() throws {
        try super.setUpWithError()
        directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("HistoryClearResumeTests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: directory)
        try super.tearDownWithError()
    }

    private func makeStore() -> PersistentStore {
        PersistentStore(fileURL: directory.appendingPathComponent("state.json"), keys: InMemoryProviderKeyStore())
    }

    private func makeApp(grace: BackgroundGracing? = nil, store: PersistentStore? = nil) -> AppModel {
        AppModel(store: store ?? makeStore(), backgroundGrace: grace)
    }

    private func seed(visitsAt range: Range<Int>) async {
        await HistoryStore(url: fileURL).recordBatch(range.map {
            HistoryEvent(url: "https://example.com/p\($0)", title: "P", at: Date(timeIntervalSince1970: Double($0)))
        })
    }

    /// The app is killed after the first chunk: the clearing task stops there and the model is dropped.
    private func clearAndKill(from: Date, to: Date, grace: BackgroundGracing? = nil) async throws {
        let store = makeStore()
        let app = makeApp(grace: grace, store: store)
        let counted = await app.historyClearPlan(from: from, to: to)
        let plan = try XCTUnwrap(counted)
        let clearing = Task { await app.clearHistory(plan, compacting: from == .distantPast) }
        clearing.cancel()
        await clearing.value
        // A killed app writes nothing more: its last save must not land over what the test saves next.
        await store.flushed()
    }

    private func wait(forVisits expected: Int) async throws {
        let start = ContinuousClock.now
        while try scalar("SELECT COUNT(*) FROM visit") != expected, ContinuousClock.now - start < .seconds(20) {
            try await Task.sleep(for: .milliseconds(20))
        }
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM visit"), expected)
    }

    func testAKilledClearAllIsFinishedAtTheNextStart() async throws {
        await seed(visitsAt: 0..<1_000)
        let item = { (key: String, kept: Bool) in
            HistoryItem(key: key, kind: .summary, at: 1, host: "example.com", title: key, body: "", ref: key, kept: kept)
        }
        await HistoryStore(url: fileURL, archive: archive).archive([item("s:gone", false), item("s:kept", true)])
        let cutoff = Date()
        try await clearAndKill(from: .distantPast, to: cutoff)
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM visit"), 800, "the kill came after one chunk")

        let relaunched = makeApp()
        await relaunched.historyStore().recordBatch(
            [HistoryEvent(url: "https://example.com/new", title: "N", at: cutoff.addingTimeInterval(1))])
        try await wait(forVisits: 1)
        await relaunched.flushHistoryIndex()
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM item WHERE key = 's:kept'"), 1)
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM item"), 1)
    }

    func testAKilledRangeClearFinishesOnlyItsRange() async throws {
        await seed(visitsAt: 0..<1_000)
        try await clearAndKill(from: Date(timeIntervalSince1970: 300), to: Date(timeIntervalSince1970: 900))
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM visit"), 800)
        let relaunched = makeApp()
        _ = relaunched.historyStore()
        try await wait(forVisits: 400)
        // The clear stops when its model goes away.
        withExtendedLifetime(relaunched) {}
    }

    func testAFinishedClearIsNotRunAgain() async throws {
        await seed(visitsAt: 0..<500)
        let app = makeApp()
        let counted = await app.historyClearPlan(from: .distantPast, to: Date())
        await app.clearHistory(try XCTUnwrap(counted), compacting: true)
        // Written after the clear but dated inside it: a clear still on record would take it.
        await app.historyStore().recordBatch([HistoryEvent(url: "https://example.com/late", title: "L", at: Date(timeIntervalSince1970: 5))])
        let relaunched = makeApp()
        _ = relaunched.historyStore()
        try await Task.sleep(for: .milliseconds(500))
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM visit"), 1)
        withExtendedLifetime(relaunched) {}
    }

    func testAClearHoldsABackgroundTask() async throws {
        await seed(visitsAt: 0..<500)
        let grace = FakeBackgroundGrace()
        let app = makeApp(grace: grace)
        let counted = await app.historyClearPlan(from: .distantPast, to: Date())
        await app.clearHistory(try XCTUnwrap(counted))
        XCTAssertEqual(grace.begun, 1)
        XCTAssertEqual(grace.ended, 1)
    }

    /// The records are listed in the background, which on a busy machine is after this clear has written its own.
    func testAClearThatIsTheFirstUseOfTheStoreIsRunOnce() async throws {
        for round in 0..<20 {
            await seed(visitsAt: 0..<2_000)
            let grace = FakeBackgroundGrace()
            let app = makeApp(grace: grace)
            await app.clearHistory(HistoryClearPlan(from: .distantPast, to: Date(), kinds: .all, visits: 2_000, itemKeys: []))
            try await Task.sleep(for: .milliseconds(50))
            XCTAssertEqual(grace.begun, 1, "round \(round)")
            XCTAssertEqual(grace.ended, 1, "round \(round)")
        }
    }

    private func session(_ id: String, at: Date, title: String? = nil) -> TopicSession {
        var value = TopicSession(siteURL: "https://forum.example.com", topicID: id,
                                 url: URL(string: "https://forum.example.com/t/\(id)")!, title: title ?? "Topic \(id)")
        value.summary = "Summary \(id)"
        value.updatedAt = at
        return value
    }

    private func save(_ sessions: [TopicSession]) throws {
        try makeStore()
            .save(AppSnapshot(sessions: sessions))
    }

    private func file(_ session: TopicSession) async throws {
        let entry = try XCTUnwrap(HistoryArchive.Entry(session))
        XCTAssertTrue(archive.write(entry))
        await HistoryStore(url: fileURL, archive: archive).archive([entry.item])
    }

    /// A Clear that stopped short is still on record when the same topics are summarized again.
    func testAResumedClearSparesWhatWasMadeAfterIt() async throws {
        await seed(visitsAt: 0..<1_000)
        let old = Date(timeIntervalSince1970: 1)
        let (again, evicted, unsaved, filed) = (session("again", at: old), session("evicted", at: old),
                                                session("unsaved", at: old), session("filed", at: old))
        try save([again, evicted, unsaved])
        try await file(filed)
        let to = Date()
        try await clearAndKill(from: .distantPast, to: to)
        XCTAssertEqual(PendingHistoryClear.all(beside: fileURL).first?.clear.plan.itemKeys.count, 4)

        // As if the first pass was killed before it reached the archived one.
        try await file(filed)

        // Summarized again: one still live, one already moved to the archive. `unsaved` is as it was, as when
        // state.json did not get the removal.
        let later = to.addingTimeInterval(1)
        try save([session("again", at: later), unsaved])
        try await file(session("evicted", at: later))

        let relaunched = makeApp()
        _ = relaunched.historyStore()
        let start = ContinuousClock.now
        while !PendingHistoryClear.all(beside: fileURL).isEmpty, ContinuousClock.now - start < .seconds(20) {
            try await Task.sleep(for: .milliseconds(20))
        }
        XCTAssertTrue(PendingHistoryClear.all(beside: fileURL).isEmpty)
        await relaunched.flushHistoryIndex()

        XCTAssertEqual(Array(relaunched.sessions.keys), [again.topicKey])
        let rows = await relaunched.historyStore().contents(from: .distantPast, to: .distantFuture)
        XCTAssertEqual(rows?.itemKeys, ["s:" + again.topicKey, "s:" + evicted.topicKey].sorted())
        XCTAssertEqual(rows?.visits, 0)
        XCTAssertNotNil(archive.read(key: "s:" + evicted.topicKey))
        XCTAssertNil(archive.read(key: "s:" + filed.topicKey))
    }

    /// A kill right after the record is gone must not bring back what it cleared.
    func testTheRecordOutlivesTheSavedCopyOfWhatItCleared() async throws {
        let old = Date(timeIntervalSince1970: 1)
        var big = session("big", at: old)
        big.kept = true
        // Large enough that writing state.json takes longer than the index work.
        big.seedSource(String(repeating: "A reply in a very long topic.\n", count: 1_000_000))
        try save([big, session("gone", at: old, title: "Cleared topic")])
        let app = makeApp()
        let counted = await app.historyClearPlan(from: .distantPast, to: Date())
        await app.clearHistory(try XCTUnwrap(counted))
        XCTAssertTrue(PendingHistoryClear.all(beside: fileURL).isEmpty)
        let saved = try Data(contentsOf: directory.appendingPathComponent("state.json"))
        XCTAssertNil(saved.range(of: Data("Cleared topic".utf8)), "state.json still held the cleared topic")
    }

    func testAWriteInProgressIsNotARecord() throws {
        let plan = HistoryClearPlan(from: .distantPast, to: Date(), kinds: .all, visits: 1, itemKeys: [])
        let file = try XCTUnwrap(PendingHistoryClear(plan: plan, compacting: false).write(beside: fileURL))
        try FileManager.default.copyItem(at: file, to: file.appendingPathExtension("sb-0000-abc"))
        XCTAssertEqual(PendingHistoryClear.all(beside: fileURL).map(\.file.lastPathComponent), [file.lastPathComponent])
    }

    // MARK: Removing a big site

    private func seedBigSite() async -> HistoryStore {
        let store = HistoryStore(url: fileURL)
        await store.recordBatch((0..<20_000).map {
            HistoryEvent(url: "https://big.example.com/\($0 % 2 == 0 ? "forum" : "other")/\($0)", title: "Big \($0)",
                         at: Date(timeIntervalSince1970: Double($0)))
        } + [HistoryEvent(url: "https://needle.example.org/", title: "Needle", at: Date())])
        return store
    }

    func testLookupsAreAnsweredBetweenTheChunksOfABigSiteDelete() async throws {
        let store = await seedBigSite()
        let deletion = Task.detached(priority: .utility) { await store.delete(host: "big.example.com") }
        var between = 0
        let start = ContinuousClock.now
        var left = 20_000
        while left > 0, ContinuousClock.now - start < .seconds(60) {
            let found = await store.suggestions(prefix: "needle", limit: 5)
            XCTAssertEqual(found.count, 1)
            left = try scalar("SELECT COUNT(*) FROM page WHERE host = 'big.example.com'")
            if left > 0, left < 20_000 { between += 1 }
            try await Task.sleep(for: .milliseconds(5))
        }
        await deletion.value
        XCTAssertEqual(left, 0)
        XCTAssertGreaterThanOrEqual(between, 3)
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM page"), 1)
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM visit"), 1)
    }

    func testAPathDeleteAcrossChunksTakesOnlyThatPath() async throws {
        let store = await seedBigSite()
        await store.delete(host: "big.example.com", pathPrefix: "/forum")
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM page WHERE url LIKE '%/forum/%'"), 0)
        XCTAssertEqual(try scalar("SELECT COUNT(*) FROM page"), 10_001)
    }

    private func scalar(_ sql: String) throws -> Int {
        var db: OpaquePointer?
        guard sqlite3_open_v2(fileURL.path, &db, SQLITE_OPEN_READONLY, nil) == SQLITE_OK else { throw NSError(domain: "sqlite", code: 1) }
        defer { sqlite3_close_v2(db) }
        sqlite3_busy_timeout(db, 5_000)
        var statement: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &statement, nil) == SQLITE_OK else { throw NSError(domain: "sqlite", code: 2) }
        defer { sqlite3_finalize(statement) }
        guard sqlite3_step(statement) == SQLITE_ROW else { throw NSError(domain: "sqlite", code: 3) }
        return Int(sqlite3_column_int64(statement, 0))
    }
}

/// The 50 ms limit itself: wall-clock, so it runs by name on a quiet machine (UNIT_MANUAL in scripts/ci/run-tests.sh).
/// The big site sits in a history of 100,000 other pages on 2,000 hosts, and a small one is forgotten first.
final class HistoryForgetPerfTests: XCTestCase {
    func testSuggestionsAnswerWithin50msDuringA20000PageDelete() async throws {
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("HistoryForgetPerfTests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let file = directory.appendingPathComponent("history.sqlite")
        try HistorySeedGenerator.build(at: file, seed: 7, pages: 100_000)
        let store = HistoryStore(url: file)
        let event = { (url: String, at: Int) in HistoryEvent(url: url, title: "T \(at)", at: Date(timeIntervalSince1970: Double(at))) }
        await store.recordBatch((0..<20_000).map { event("https://big.example.com/\($0)", $0) }
            + (0..<3).map { event("https://small.example.net/\($0)", $0) } + [event("https://needle.example.org/", 1)])
        _ = await store.suggestions(prefix: "needle", limit: 5)
        for (host, floor) in [("small.example.net", 0), ("big.example.com", 5)] {
            let deletion = Task.detached(priority: .utility) {
                await store.delete(host: host)
                return ContinuousClock.now
            }
            var waits: [(end: ContinuousClock.Instant, wait: Duration)] = []
            let start = ContinuousClock.now
            // Long enough to cover the delete on any machine that can pass; checked below.
            while ContinuousClock.now - start < .seconds(host.hasPrefix("big") ? 8 : 1) {
                let before = ContinuousClock.now
                _ = await store.suggestions(prefix: "needle", limit: 5)
                waits.append((ContinuousClock.now, ContinuousClock.now - before))
                try await Task.sleep(for: .milliseconds(5))
            }
            let finished = await deletion.value
            let during = waits.filter { $0.end <= finished }.count
            let longest = waits.map(\.wait).max() ?? .zero
            print("HD1-PERF delete of \(host) took \(finished - start); \(during) lookups during it, longest wait \(longest)")
            XCTAssertLessThan(finished - start, .seconds(8))
            XCTAssertGreaterThanOrEqual(during, floor)
            XCTAssertLessThan(longest, .milliseconds(50))
        }
    }
}
