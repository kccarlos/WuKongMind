import Foundation
import SQLite3
import XCTest
#if canImport(WukongMind)
@testable import WukongMind
#endif

/// The planner Clear and the retention pass share (design-history-page.md sections 6 and 7): the number it
/// counts is the number it deletes, and Kept, protected and out-of-range items survive.
final class HistoryClearPlanTests: XCTestCase {
    private var directory: URL!
    private var fileURL: URL { directory.appendingPathComponent("history.sqlite") }
    private var archive: HistoryArchive { HistoryArchive(directory: directory.appendingPathComponent("archive", isDirectory: true)) }
    private let site = "https://forum.example.com"
    private let now = 1_000_000.0
    private let hour = 3_600.0
    /// The key of the archived summary seeded by `seed()`.
    private var archivedKey = ""

    override func setUpWithError() throws {
        try super.setUpWithError()
        directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("HistoryClearPlanTests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: directory)
        try super.tearDownWithError()
    }

    private func date(_ seconds: Double) -> Date { Date(timeIntervalSince1970: seconds) }

    private func item(_ key: String, _ kind: HistoryItem.Kind, at: Double, kept: Bool = false) -> HistoryItem {
        HistoryItem(key: key, kind: kind, at: at, host: "forum.example.com", title: key, body: "", ref: key, kept: kept)
    }

    /// Visits: 5 in the last hour, 3 earlier today, 4 a week old. Items (live unless noted): in the last hour a
    /// summary, an answer, a failed record, a Kept summary, a watched summary and an archived summary (with its
    /// file); earlier today an answer; a week old a summary and a Kept answer.
    private func seed() async throws -> HistoryStore {
        let store = HistoryStore(url: fileURL, archive: archive)
        let visits = [now - 60, now - 120, now - 1_800, now - 3_000, now - 3_599,
                      now - 2 * hour, now - 3 * hour, now - 5 * hour,
                      now - 7 * 86_400, now - 7 * 86_400 - 60, now - 7 * 86_400 - 120, now - 7 * 86_400 - 180]
        await store.recordBatch(visits.enumerated().map { HistoryEvent(url: "https://example.com/p\($0.offset % 4)", title: "P", at: date($0.element)) })
        var archivedSession = TopicSession(siteURL: site, topicID: "9", url: URL(string: "\(site)/t/9")!, title: "Archived")
        archivedSession.summary = "Old words"
        let entry = try XCTUnwrap(HistoryArchive.Entry(archivedSession))
        archivedKey = entry.item.key
        XCTAssertTrue(archive.write(entry))
        await store.apply([
            item("s:a", .summary, at: now - 600), item("a:x", .answer, at: now - 900), item("f:y", .failed, at: now - 1_200),
            item("s:kept", .summary, at: now - 300, kept: true), item("s:watched", .summary, at: now - 400),
            item("a:today", .answer, at: now - 4 * hour),
            item("s:old", .summary, at: now - 7 * 86_400), item("a:keptold", .answer, at: now - 7 * 86_400, kept: true),
        ])
        await store.archive([HistoryItem(key: entry.item.key, kind: .summary, at: now - 500, host: entry.item.host, title: "Archived", body: "", ref: entry.item.ref, kept: false)])
        return store
    }

    private func made(from: Date, to: Date, protected: Set<String>, store: HistoryStore) async throws -> HistoryClearPlan {
        let plan = await HistoryClearPlan.make(from: from, to: to, protected: protected, store: store)
        return try XCTUnwrap(plan)
    }

    private func count(_ sql: String) throws -> Int {
        var db: OpaquePointer?
        guard sqlite3_open_v2(fileURL.path, &db, SQLITE_OPEN_READONLY, nil) == SQLITE_OK else { throw NSError(domain: "sqlite", code: 1) }
        defer { sqlite3_close_v2(db) }
        var statement: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &statement, nil) == SQLITE_OK else { throw NSError(domain: "sqlite", code: 2) }
        defer { sqlite3_finalize(statement) }
        guard sqlite3_step(statement) == SQLITE_ROW else { throw NSError(domain: "sqlite", code: 3) }
        return Int(sqlite3_column_int64(statement, 0))
    }

    private func keys() throws -> Set<String> {
        var db: OpaquePointer?
        guard sqlite3_open_v2(fileURL.path, &db, SQLITE_OPEN_READONLY, nil) == SQLITE_OK else { throw NSError(domain: "sqlite", code: 1) }
        defer { sqlite3_close_v2(db) }
        var statement: OpaquePointer?
        guard sqlite3_prepare_v2(db, "SELECT key FROM item", -1, &statement, nil) == SQLITE_OK else { throw NSError(domain: "sqlite", code: 2) }
        defer { sqlite3_finalize(statement) }
        var result = Set<String>()
        while sqlite3_step(statement) == SQLITE_ROW { result.insert(String(cString: sqlite3_column_text(statement, 0))) }
        return result
    }

    func testTheLastHourCountsVisitsAndItemsExceptKeptAndProtectedOnes() async throws {
        let store = try await seed()
        let plan = try await made(from: date(now - hour), to: date(now), protected: ["s:watched"], store: store)
        XCTAssertEqual(plan.visits, 5)
        XCTAssertEqual(plan.itemKeys.sorted(), ["a:x", "f:y", "s:a", archivedKey].sorted())
        XCTAssertEqual(plan.count, plan.visits + plan.itemKeys.count)
        XCTAssertFalse(plan.itemKeys.contains("s:kept"))
        XCTAssertFalse(plan.itemKeys.contains("s:watched"))
        XCTAssertFalse(plan.itemKeys.contains("a:today"), "earlier today is outside the last hour")
    }

    func testTheNumberCountedIsTheNumberDeletedForEveryRange() async throws {
        for (from, to) in [(now - hour, now), (now - 6 * hour, now), (0, now), (0, now - 86_400)] {
            let store = try await seed()
            let visitsBefore = try count("SELECT COUNT(*) FROM visit")
            let itemsBefore = try count("SELECT COUNT(*) FROM item")
            let plan = try await made(from: date(from), to: date(to), protected: ["s:watched"], store: store)
            let deleted = await plan.execute(on: store)
            XCTAssertEqual(deleted, plan.count, "range \(from)...\(to)")
            XCTAssertEqual(visitsBefore - (try count("SELECT COUNT(*) FROM visit")), plan.visits)
            XCTAssertEqual(itemsBefore - (try count("SELECT COUNT(*) FROM item")), plan.itemKeys.count)
            try? FileManager.default.removeItem(at: fileURL)
            try? FileManager.default.removeItem(at: archive.directory)
        }
    }

    /// `AppModel.protectedItemKeys` puts the key of an unfinished run ("a:" + id) in `protected`: the run's item is
    /// no history yet, so it is neither counted nor deleted, whatever row an earlier index write left.
    func testAnUnfinishedRunsItemIsNeverCountedOrDeleted() async throws {
        let store = try await seed()
        let plan = try await made(from: .distantPast, to: date(now), protected: ["s:watched", "a:x"], store: store)
        XCTAssertFalse(plan.itemKeys.contains("a:x"))
        XCTAssertEqual(plan.count, plan.visits + plan.itemKeys.count)
        let deleted = await plan.execute(on: store)
        XCTAssertEqual(deleted, plan.count)
        XCTAssertTrue(try keys().contains("a:x"), "its row survives the pass")
    }

    func testKeptProtectedAndOutOfRangeItemsSurviveClearAll() async throws {
        let store = try await seed()
        let plan = try await made(from: .distantPast, to: date(now), protected: ["s:watched"], store: store)
        XCTAssertEqual(plan.visits, 12)
        _ = await plan.execute(on: store)
        XCTAssertEqual(try keys(), ["s:kept", "s:watched", "a:keptold"])
        XCTAssertFalse(FileManager.default.fileExists(atPath: archive.fileURL(key: archivedKey).path))
        XCTAssertEqual(try count("SELECT COUNT(*) FROM visit"), 0)
    }

    func testAnArchivedItemLosesItsFileAndItsRow() async throws {
        let store = try await seed()
        let key = archivedKey
        let file = archive.fileURL(key: key)
        XCTAssertTrue(FileManager.default.fileExists(atPath: file.path))
        let plan = try await made(from: date(now - hour), to: date(now), protected: [], store: store)
        XCTAssertTrue(plan.itemKeys.contains(key))
        _ = await plan.execute(on: store)
        XCTAssertFalse(FileManager.default.fileExists(atPath: file.path))
        XCTAssertFalse(try keys().contains(key))
    }

    func testAnUnreadableStoreGivesNoPlanSoTheAlertCanFallBackToTheCountFreeText() async throws {
        let store = HistoryStore(url: URL(fileURLWithPath: "/dev/null/history.sqlite"))
        let plan = await HistoryClearPlan.make(from: .distantPast, to: date(now), protected: [], store: store)
        XCTAssertNil(plan)
    }

    func testAnEmptyRangeCountsZero() async throws {
        let store = try await seed()
        let plan = try await made(from: date(now + 10), to: date(now + 20), protected: [], store: store)
        XCTAssertEqual(plan.count, 0)
    }

}

/// The live half: Clear and the retention pass remove the records in memory, once, and leave Following,
/// Kept topics and running work alone.
@MainActor
final class HistoryClearAppTests: XCTestCase {
    private let site = "https://forum.example.com"

    private func session(_ id: String, kept: Bool = false) -> TopicSession {
        var value = TopicSession(siteURL: site, topicID: id, url: URL(string: "\(site)/t/\(id)")!, title: "Topic \(id)")
        value.summary = "Summary \(id)"
        value.updatedAt = Date(timeIntervalSince1970: 1_000)
        value.kept = kept
        return value
    }

    private var directory: URL!

    private func makeApp(_ snapshot: AppSnapshot) throws -> AppModel {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("wukong-clear-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        directory = dir
        let store = PersistentStore(fileURL: dir.appendingPathComponent("state.json"), keys: InMemoryProviderKeyStore())
        try store.save(snapshot)
        return AppModel(
            store: store,
            forumService: WordPressFixtureSite(commentCount: 1).service(), sites: SiteRegistry.standard, aiService: StateAIStub(),
            workspaceDirectory: dir.appendingPathComponent("ws", isDirectory: true)
        )
    }

    func testAnEmptyPlanWritesNothing() async throws {
        let app = try makeApp(AppSnapshot(sessions: [session("kept", kept: true)], forums: [Forum(siteURL: site, kind: .wordpress, name: "Example")]))
        let stateFile = directory.appendingPathComponent("state.json")
        let counted = await app.historyClearPlan(from: .distantPast, to: Date())
        let plan = try XCTUnwrap(counted)
        XCTAssertEqual(plan.count, 0)
        app.flushPendingSaves()
        let before = try FileManager.default.attributesOfItem(atPath: stateFile.path)[.modificationDate] as? Date
        try await Task.sleep(for: .milliseconds(50))
        await app.clearHistory(plan, pruning: true)
        app.flushPendingSaves()
        let after = try FileManager.default.attributesOfItem(atPath: stateFile.path)[.modificationDate] as? Date
        XCTAssertEqual(before, after, "an empty plan does not save")
    }

    func testWhatIsProtectedAfterCountingIsLeftAloneAndTheRestIsDeleted() async throws {
        let app = try makeApp(AppSnapshot(
            sessions: [session("late"), session("old")], forums: [Forum(siteURL: site, kind: .wordpress, name: "Example")]))
        let counted = await app.historyClearPlan(from: .distantPast, to: Date())
        let plan = try XCTUnwrap(counted)
        XCTAssertEqual(plan.itemKeys.count, 2)
        app.setKept(true, topicKey: session("late").topicKey)
        await app.clearHistory(plan)
        XCTAssertEqual(Set(app.sessions.keys), [session("late").topicKey])
        let rest = await app.historyClearPlan(from: .distantPast, to: Date())
        XCTAssertEqual(rest?.itemKeys, [], "the topic kept after counting is left alone, the other was deleted")
    }

    func testClearAllRemovesExactlyTheCountedRecordsAndLeavesKeptFollowingAndRunningAlone() async throws {
        var run = AgentRun(siteURL: site, goal: "Old answer", provider: .openAI, model: "m")
        run.answer = "Yes"
        run.result = .completed
        run.updatedAt = Date(timeIntervalSince1970: 1_000)
        var failed = WorkRecord(type: .summary, siteURL: site, topicID: "f", title: "Failed", url: URL(string: "\(site)/t/f")!, provider: .openAI, model: "m")
        failed.status = .failed
        failed.completedAt = Date(timeIntervalSince1970: 1_000)
        var running = WorkRecord(type: .summary, siteURL: site, topicID: "run", title: "Running", url: URL(string: "\(site)/t/run")!, provider: .openAI, model: "m")
        running.status = .running
        let watched = WatchedTopic(siteURL: site, topicID: "w", url: URL(string: "\(site)/t/w")!, title: "Watched", knownPostCount: 3)
        let sessions = [session("old"), session("kept", kept: true), session("w"), session("run")]
        let app = try makeApp(AppSnapshot(
            sessions: sessions, activities: [failed, running], agentRuns: [run], watchedTopics: [watched],
            forums: [Forum(siteURL: site, kind: .wordpress, name: "Example")]
        ))
        let counted = await app.historyClearPlan(from: .distantPast, to: Date())
        let plan = try XCTUnwrap(counted)
        XCTAssertEqual(Set(plan.itemKeys), ["s:" + session("old").topicKey, "a:" + run.id.uuidString, "f:" + failed.id.uuidString])
        await app.clearHistory(plan)
        XCTAssertEqual(Set(app.sessions.keys), Set(["kept", "w", "run"].map { session($0).topicKey }))
        XCTAssertTrue(app.agentRuns.isEmpty)
        XCTAssertEqual(app.activities.map(\.id), [running.id])
        // Equality would compare `addedAt` after a JSON round trip; the followed topic itself is what must be untouched.
        XCTAssertEqual(app.watchedTopics.map(\.topicKey), [watched.topicKey])
        XCTAssertEqual(app.watchedTopics.map(\.knownPostCount), [3])
        let rest = await app.historyClearPlan(from: .distantPast, to: Date())
        let again = try XCTUnwrap(rest)
        XCTAssertEqual(again.itemKeys, [], "what was counted is gone")
    }
}

/// The retention pass itself, through the trigger `recordHistory` calls: at 30 days it deletes the old and keeps
/// the rest; at Forever it deletes nothing.
@MainActor
final class HistoryRetentionPassTests: XCTestCase {
    private let site = "https://forum.example.com"
    private let day = 86_400.0

    private func session(_ id: String, daysAgo: Double, kept: Bool = false) -> TopicSession {
        var value = TopicSession(siteURL: site, topicID: id, url: URL(string: "\(site)/t/\(id)")!, title: "Topic \(id)")
        value.summary = "Summary \(id)"
        value.updatedAt = Date().addingTimeInterval(-daysAgo * day)
        value.kept = kept
        return value
    }

    private func makeApp(days: Int) async throws -> (AppModel, HistoryStore) {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("wukong-pass-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        let url = dir.appendingPathComponent("history.sqlite")
        let seed = HistoryStore(url: url)
        let now = Date().timeIntervalSince1970
        await seed.recordBatch([
            HistoryEvent(url: "https://example.com/old", title: "Old", at: Date(timeIntervalSince1970: now - 90 * day)),
            HistoryEvent(url: "https://example.com/new", title: "New", at: Date(timeIntervalSince1970: now - 1 * day)),
        ])
        var running = WorkRecord(type: .summary, siteURL: site, topicID: "run", title: "Running", url: URL(string: "\(site)/t/run")!, provider: .openAI, model: "m")
        running.status = .running
        let watched = WatchedTopic(siteURL: site, topicID: "w", url: URL(string: "\(site)/t/w")!, title: "Watched", knownPostCount: 1)
        let store = PersistentStore(fileURL: dir.appendingPathComponent("state.json"), keys: InMemoryProviderKeyStore())
        try store.save(AppSnapshot(
            sessions: [session("old", daysAgo: 90), session("new", daysAgo: 1), session("kept", daysAgo: 90, kept: true),
                       session("w", daysAgo: 90), session("run", daysAgo: 90)],
            activities: [running], watchedTopics: [watched], forums: [Forum(siteURL: site, kind: .wordpress, name: "Example")]))
        let app = AppModel(
            store: store, forumService: WordPressFixtureSite(commentCount: 1).service(), sites: SiteRegistry.standard,
            aiService: StateAIStub(), workspaceDirectory: dir.appendingPathComponent("ws", isDirectory: true))
        UserDefaults.standard.set(days, forKey: HistoryRetention.defaultsKey)
        addTeardownBlock { UserDefaults.standard.removeObject(forKey: HistoryRetention.defaultsKey) }
        return (app, HistoryStore(url: url))
    }

    func testAt30DaysThePassDeletesTheOldAndKeepsKeptFollowedRunningAndRecent() async throws {
        let (app, probe) = try await makeApp(days: 30)
        app.runHistoryRetentionIfDue()
        let cutoff = Date().addingTimeInterval(-30 * day)
        for _ in 0..<200 {
            let rest = await app.historyClearPlan(from: .distantPast, to: cutoff)
            if rest?.count == 0 { break }
            try await Task.sleep(for: .milliseconds(25))
        }
        let visits = await probe.contents(from: .distantPast, to: .distantFuture)?.visits
        XCTAssertEqual(visits, 1, "only the recent visit is left")
        let ids = ["new", "kept", "w", "run"].map { TopicIdentity.key(siteURL: site, topicID: $0) }
        XCTAssertEqual(Set(app.sessions.keys), Set(ids))
        XCTAssertEqual(app.watchedTopics.count, 1)
        XCTAssertEqual(app.activities.count, 1)
    }

    /// A Keep history alert whose count had failed has no plan: Delete now counts again and really deletes.
    func testDeleteNowAfterAFailedCountCountsAgainAndDeletes() async throws {
        let (app, probe) = try await makeApp(days: 0)
        await app.setHistoryRetention(.days30, deleting: true, counted: nil)
        XCTAssertEqual(HistoryRetention.current(), .days30)
        let visits = await probe.contents(from: .distantPast, to: .distantFuture)?.visits
        XCTAssertEqual(visits, 1, "only the recent visit is left")
        XCTAssertEqual(Set(app.sessions.keys), Set(["new", "kept", "w", "run"].map { TopicIdentity.key(siteURL: site, topicID: $0) }))
        XCTAssertNil(app.presentedError)
    }

    func testAChangeNobodyConfirmedStoresTheLimitAndDeletesNothing() async throws {
        let (app, probe) = try await makeApp(days: 0)
        await app.setHistoryRetention(.days30)
        XCTAssertEqual(HistoryRetention.current(), .days30)
        let visits = await probe.contents(from: .distantPast, to: .distantFuture)?.visits
        XCTAssertEqual(visits, 2)
        XCTAssertEqual(app.sessions.count, 5)
    }

    func testDeleteNowWithNothingOlderSaysSoAndStoresTheLimit() async throws {
        let (app, _) = try await makeApp(days: 0)
        await app.setHistoryRetention(.days30, deleting: true, counted: nil)
        XCTAssertNil(app.presentedError)
        await app.setHistoryRetention(.days7, deleting: true, counted: nil)
        XCTAssertEqual(HistoryRetention.current(), .days7)
        XCTAssertNotNil(app.presentedError, "an empty count says so")
        XCTAssertEqual(app.sessions.count, 4, "nothing else goes")
    }

    func testForeverDeletesNothing() async throws {
        let (app, probe) = try await makeApp(days: 0)
        app.runHistoryRetentionIfDue()
        try await Task.sleep(for: .milliseconds(300))
        let visits = await probe.contents(from: .distantPast, to: .distantFuture)?.visits
        XCTAssertEqual(visits, 2)
        XCTAssertEqual(app.sessions.count, 5)
    }
}

/// The cost of the retention pass, measured on the main actor and on the
/// one store the recorder and the address bar share. The pass deletes every seeded visit, so it is sized at 20k pages to
/// keep a full run short (the cost is the deletes themselves,
/// the page rows' full-text entries and four indexes).
@MainActor
final class HistoryRetentionTriggerPerfTests: XCTestCase {
    /// A 2 ms main-actor loop. `wall` is its longest gap between two ticks (minus the 2 ms it sleeps): it sees the main
    /// thread computing and blocked (a lock, SQLite busy, the disk), but also a busy machine holding any thread back.
    /// `cpu` is the longest CPU time the main thread used between two ticks: it sees only computing, never the machine.
    private final class StallMeter {
        private(set) var wall = Duration.zero, cpu = Duration.zero
        private var task: Task<Void, Never>?
        func reset() { wall = .zero; cpu = .zero }
        @MainActor func start() {
            task = Task { @MainActor in
                var lastWall = ContinuousClock.now, lastCPU = clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID)
                while !Task.isCancelled {
                    try? await Task.sleep(for: .milliseconds(2))
                    let nowWall = ContinuousClock.now, nowCPU = clock_gettime_nsec_np(CLOCK_THREAD_CPUTIME_ID)
                    wall = max(wall, nowWall - lastWall - .milliseconds(2))
                    cpu = max(cpu, .nanoseconds(Int64(nowCPU - lastCPU)))
                    lastWall = nowWall
                    lastCPU = nowCPU
                }
            }
        }
        func stop() { task?.cancel() }
    }

    private func sqlite(_ path: String, _ sql: String) throws {
        var db: OpaquePointer?
        XCTAssertEqual(sqlite3_open(path, &db), SQLITE_OK)
        defer { sqlite3_close(db) }
        XCTAssertEqual(sqlite3_exec(db, sql, nil, nil, nil), SQLITE_OK)
    }

    /// An app over a generated history file.
    private func makeApp(pages: Int, items: Int) throws -> AppModel {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("wukong-retention-perf-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        let file = dir.appendingPathComponent("history.sqlite")
        try HistorySeedGenerator.build(at: file, seed: 7, pages: pages, items: items)
        // Seeded items count as archived, so the app's first index catch-up (which has no live records) keeps them.
        try sqlite(file.path, "UPDATE item SET archived = 1")
        let store = PersistentStore(fileURL: dir.appendingPathComponent("state.json"), keys: InMemoryProviderKeyStore())
        try store.save(AppSnapshot(forums: []))
        UserDefaults.standard.set(30, forKey: HistoryRetention.defaultsKey)
        addTeardownBlock { UserDefaults.standard.removeObject(forKey: HistoryRetention.defaultsKey) }
        return AppModel(
            store: store, forumService: WordPressFixtureSite(commentCount: 1).service(), sites: SiteRegistry.standard,
            aiService: StateAIStub(), workspaceDirectory: dir.appendingPathComponent("ws", isDirectory: true))
    }

    /// The same steps with and without the pass, on one app: what the meter sees with no pass running (the control: the
    /// machine, the app's own work) and with it. Returns what the pass adds to the longest wall gap, and its CPU stall.
    private func round() async throws -> (added: Duration, cpu: Duration) {
        let app = try makeApp(pages: 20_000, items: 1_000)
        let history = app.historyStore()
        let meter = StallMeter()
        meter.start()
        defer { meter.stop() }
        // The app's start-up work settles first: 500 ms in a row with no gap over 10 ms, or 10 s on a busy machine.
        let settleStart = ContinuousClock.now
        var quietSince = settleStart
        meter.reset()
        while ContinuousClock.now - quietSince < .milliseconds(500), ContinuousClock.now - settleStart < .seconds(10) {
            try await Task.sleep(for: .milliseconds(10))
            if meter.wall > .milliseconds(10) { quietSince = .now; meter.reset() }
        }
        meter.reset()
        let start = ContinuousClock.now
        app.runHistoryRetentionIfDue()
        let first = ContinuousClock.now - start
        // Opening History during the pass: how long until its first rows.
        let list = app.makeHistoryListModel()
        let listStart = ContinuousClock.now
        await list.start()
        while list.rowCount == 0, ContinuousClock.now - listStart < .seconds(30) { try await Task.sleep(for: .milliseconds(5)) }
        let listWait = ContinuousClock.now - listStart
        let cutoff = Date().addingTimeInterval(-30 * 86_400)
        var longestRecord = Duration.zero, longestLookup = Duration.zero, finished = false
        var recorded = 0
        while ContinuousClock.now - start < .seconds(60) {
            let beforeRecord = ContinuousClock.now
            await history.recordBatch([HistoryEvent(url: "https://perf.example.com/\(recorded)", title: "Perf \(recorded)", at: Date())])
            longestRecord = max(longestRecord, ContinuousClock.now - beforeRecord)
            recorded += 1
            let beforeLookup = ContinuousClock.now
            _ = await history.suggestions(prefix: "a", limit: 5)
            longestLookup = max(longestLookup, ContinuousClock.now - beforeLookup)
            if await history.count(from: .distantPast, to: cutoff) == 0 { finished = true; break }
            try await Task.sleep(for: .milliseconds(20))
        }
        let took = ContinuousClock.now - start
        let passGap = meter.wall, passCPU = meter.cpu
        // The control: the same steps, opening History included, for as long as the pass took, with no pass (a gap
        // grows with time on a busy machine).
        meter.reset()
        let controlStart = ContinuousClock.now
        let controlList = app.makeHistoryListModel()
        await controlList.start()
        while controlList.rowCount == 0, ContinuousClock.now - controlStart < .seconds(30) { try await Task.sleep(for: .milliseconds(5)) }
        var control = 0
        while ContinuousClock.now - controlStart < took {
            await history.recordBatch([HistoryEvent(url: "https://control.example.com/\(control)", title: "Control \(control)", at: Date())])
            _ = await history.suggestions(prefix: "a", limit: 5)
            _ = await history.count(from: .distantPast, to: cutoff)
            control += 1
            try await Task.sleep(for: .milliseconds(20))
        }
        let controlGap = meter.wall
        print("HP6-PERF pass on 20k pages: first trigger call on the main thread \(first); took \(took); longest main-actor gap \(passGap) (\(controlGap) in the same time with no pass running), main-thread CPU in one gap \(passCPU); longest wait of a recorded visit \(longestRecord) and of an address-bar lookup \(longestLookup) (\(recorded) visits recorded meanwhile); History's first rows after \(listWait)")
        XCTAssertTrue(finished, "the pass deleted every visit older than 30 days")
        XCTAssertLessThan(first, .milliseconds(5))
        XCTAssertLessThan(longestRecord, .milliseconds(500))
        XCTAssertLessThan(longestLookup, .milliseconds(500))
        XCTAssertLessThan(listWait, .seconds(1))
        return (passGap - controlGap, passCPU)
    }

    /// The pass leaves the main actor free: it adds under 50 ms to the longest gap (blocked or computing, against the
    /// control on the same machine) and no gap holds 50 ms of main-thread CPU work. Both are the median of three rounds,
    /// so one hiccup does not decide.
    func testThePassEndsAndLeavesTheMainActorTheRecorderAndTheAddressBarFree() async throws {
        var rounds: [(added: Duration, cpu: Duration)] = []
        for _ in 0..<3 { rounds.append(try await round()) }
        XCTAssertLessThan(rounds.map(\.added).sorted()[1], .milliseconds(50), "the pass added to the longest main-actor gap")
        XCTAssertLessThan(rounds.map(\.cpu).sorted()[1], .milliseconds(50), "the pass held the main thread computing")
    }
}
