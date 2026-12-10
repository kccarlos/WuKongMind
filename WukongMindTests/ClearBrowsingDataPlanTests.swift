import SQLite3
import XCTest
@testable import WukongMind

/// The Clear browsing data sheet's plan (design-website-data.md section 3): the counts are what is deleted for each
/// box combination, and only "Cookies and site data" removes cookies.
@MainActor
final class ClearBrowsingDataPlanTests: XCTestCase {
    private final class FakeClient: WebsiteDataClient {
        private(set) var calls: [(kinds: Set<WebsiteDataKind>, since: Date)] = []
        func records() async throws -> [WebsiteDataSite] { [] }
        func remove(records: [WebsiteDataSite], kinds: Set<WebsiteDataKind>) async {}
        func remove(kinds: Set<WebsiteDataKind>, since date: Date) async { calls.append((kinds, date)) }
        var removedKinds: Set<WebsiteDataKind> { calls.reduce(into: []) { $0.formUnion($1.kinds) } }
    }

    private let site = "https://forum.example.com"
    /// Yesterday noon: the seeds reach 30 minutes back, so "today" holds them whatever the clock says.
    private let now = Calendar.current.startOfDay(for: Date()).addingTimeInterval(-12 * 3_600)
    private let app_bundle = Bundle(for: AppModel.self)

    private func session(_ id: String, kept: Bool = false, age: TimeInterval = 600) -> TopicSession {
        var value = TopicSession(siteURL: site, topicID: id, url: URL(string: "\(site)/t/\(id)")!, title: "Topic \(id)")
        value.summary = "Summary \(id)"
        value.updatedAt = now.addingTimeInterval(-age)
        value.kept = kept
        return value
    }

    /// Visits: 3 in the last hour, 2 two days old. Sessions: "new" (10 minutes), "kept" (Kept), "w" (followed),
    /// "old" (two days). One running work record.
    private var appDirectory = FileManager.default.temporaryDirectory
    private func makeApp() async throws -> AppModel {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("wukong-clearbd-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        appDirectory = dir
        let store = PersistentStore(fileURL: dir.appendingPathComponent("state.json"), keys: InMemoryProviderKeyStore())
        var running = WorkRecord(type: .summary, siteURL: site, topicID: "run", title: "Running", url: URL(string: "\(site)/t/run")!, provider: .openAI, model: "m")
        running.status = .running
        let watched = WatchedTopic(siteURL: site, topicID: "w", url: URL(string: "\(site)/t/w")!, title: "Watched", knownPostCount: 3)
        try store.save(AppSnapshot(
            sessions: [session("new"), session("kept", kept: true), session("w"), session("old", age: 2 * 86_400)],
            activities: [running], watchedTopics: [watched],
            forums: [Forum(siteURL: site, kind: .wordpress, name: "Example")]))
        let app = AppModel(
            store: store, forumService: WordPressFixtureSite(commentCount: 1).service(), sites: SiteRegistry.standard,
            aiService: StateAIStub(), workspaceDirectory: dir.appendingPathComponent("ws", isDirectory: true))
        let events = [60.0, 120, 1_800].map { HistoryEvent(url: "https://example.com/p\($0)", title: "P", at: now.addingTimeInterval(-$0)) }
            + [2 * 86_400.0, 2 * 86_400 + 60].map { HistoryEvent(url: "https://example.com/q\($0)", title: "Q", at: now.addingTimeInterval(-$0)) }
        await app.historyStore().recordBatch(events)
        return app
    }

    private func plan(_ boxes: ClearBrowsingDataPlan.Boxes, _ range: ClearBrowsingDataPlan.Range, _ app: AppModel) async -> ClearBrowsingDataPlan {
        await ClearBrowsingDataPlan.make(boxes: boxes, range: range, now: now, app: app)
    }

    private func visitCount(_ app: AppModel) async -> Int { await app.historyStore().count(from: .distantPast, to: .distantFuture) }

    func testTheCountedItemsAreTheDeletedItemsForEveryHistoryBox() async throws {
        for (boxes, visits, topics) in [
            (ClearBrowsingDataPlan.Boxes.history, 3, 0), (.ai, 0, 1), ([.history, .ai], 3, 1), (.defaults, 3, 0),
        ] as [(ClearBrowsingDataPlan.Boxes, Int, Int)] {
            let app = try await makeApp()
            let visitsBefore = await visitCount(app), topicsBefore = app.sessions.count
            let counted = await plan(boxes, .lastHour, app)
            XCTAssertEqual(counted.pageVisits, visits, "\(boxes)")
            XCTAssertEqual(counted.aiItems, topics, "\(boxes)")
            let client = FakeClient()
            await counted.execute(app: app, client: client)
            XCTAssertEqual(client.removedKinds, boxes.contains(.cache) ? [.cache] : [], "\(boxes)")
            let visitsAfter = await visitCount(app)
            XCTAssertEqual(visitsBefore - visitsAfter, visits, "\(boxes)")
            XCTAssertEqual(topicsBefore - app.sessions.count, topics, "\(boxes)")
        }
    }

    func testKeptFollowedAndRunningWorkSurviveAllTime() async throws {
        let app = try await makeApp()
        let counted = await plan([.history, .ai], .allTime, app)
        XCTAssertEqual(counted.aiItems, 2, "the new and the old topic")
        await counted.execute(app: app, client: FakeClient())
        XCTAssertEqual(Set(app.sessions.keys), Set(["kept", "w"].map { session($0).topicKey }))
        XCTAssertEqual(app.watchedTopics.count, 1)
        XCTAssertEqual(app.activities.count, 1)
        let visitsAfter = await visitCount(app)
        XCTAssertEqual(visitsAfter, 0)
    }

    func testHistoryOnlyNeverTouchesWebsiteData() async throws {
        let app = try await makeApp()
        let client = FakeClient()
        await plan([.history, .ai], .allTime, app).execute(app: app, client: client)
        XCTAssertTrue(client.calls.isEmpty)
    }

    func testCacheOnlyNeverRemovesCookiesOrStorage() async throws {
        let app = try await makeApp()
        let client = FakeClient()
        let counted = await plan(.cache, .allTime, app)
        await counted.execute(app: app, client: client)
        XCTAssertEqual(client.removedKinds, [.cache])
        XCTAssertEqual(app.sessions.count, 4, "history and AI items stay")
        let visitsAfter = await visitCount(app)
        XCTAssertEqual(visitsAfter, 5)
    }

    func testCookiesAndSiteDataRemovesEveryKindButCacheAndNothingElse() async throws {
        let app = try await makeApp()
        let client = FakeClient()
        let counted = await plan(.siteData, .today, app)
        await counted.execute(app: app, client: client)
        XCTAssertEqual(client.removedKinds, [.cookies, .siteStorage])
        XCTAssertEqual(client.calls.first?.since, Calendar.current.startOfDay(for: now))
        XCTAssertEqual(app.sessions.count, 4)
        let visitsAfter = await visitCount(app)
        XCTAssertEqual(visitsAfter, 5)
    }

    func testOnlyTheCookieBoxSignsThePersonOut() {
        for raw in 0..<16 {
            let boxes = ClearBrowsingDataPlan.Boxes(rawValue: raw)
            XCTAssertEqual(boxes.websiteDataKinds.contains(.cookies), boxes.contains(.siteData), "\(boxes)")
        }
    }

    func testAllTimeAiClearsPodcastsAndNothingElseDoes() async throws {
        let app = try await makeApp()
        let marker = app.podcastDirectory.appendingPathComponent("episode.m4a")
        try FileManager.default.createDirectory(at: app.podcastDirectory, withIntermediateDirectories: true)
        try Data("x".utf8).write(to: marker)
        await plan(.ai, .today, app).execute(app: app, client: FakeClient())
        XCTAssertTrue(FileManager.default.fileExists(atPath: marker.path), "shorter ranges leave podcasts alone")
        await plan(.history, .allTime, app).execute(app: app, client: FakeClient())
        XCTAssertTrue(FileManager.default.fileExists(atPath: marker.path), "history alone leaves podcasts alone")
        await plan(.ai, .allTime, app).execute(app: app, client: FakeClient())
        XCTAssertFalse(FileManager.default.fileExists(atPath: marker.path))
    }

    func testNothingToDeleteShowsTheNotice() async throws {
        let app = try await makeApp()
        let none = await ClearBrowsingDataPlan.make(boxes: .ai, range: .lastHour, now: now.addingTimeInterval(86_400 * 30), app: app)
        XCTAssertTrue(none.isEmpty)
        let cache = await plan(.cache, .lastHour, app)
        XCTAssertFalse(cache.isEmpty, "cache is always something to clear")
        let found = await plan([.history, .ai], .lastHour, app)
        XCTAssertFalse(found.isEmpty)
    }

    func testAlertTexts() async throws {
        let app = try await makeApp()
        let both = await plan([.history, .ai, .siteData], .today, app)
        XCTAssertEqual(both.alertTitle, String(localized: "Delete \(4) items and site data?"))
        XCTAssertEqual(both.alertMessage, [
            String(localized: "This deletes \([String(localized: "\(3) page visits", bundle: app_bundle), String(localized: "\(1) AI items", bundle: app_bundle)].formatted(.list(type: .and))) from today."),
            String(localized: "Kept items stay."),
            String(localized: "It also removes cookies and site data, which signs you out of most sites."),
            String(localized: "It can’t be undone."),
        ].joined(separator: " "))
        XCTAssertEqual(both.confirmTitle, String(localized: "Delete"))
        let siteOnly = await plan(.siteData, .lastHour, app)
        XCTAssertEqual(siteOnly.alertTitle, String(localized: "Clear cookies and site data?"))
        XCTAssertEqual(siteOnly.alertMessage, String(localized: "This removes cookies and site data, which signs you out of most sites.") + " " + String(localized: "It can’t be undone."))
        let cacheOnly = await plan(.cache, .lastHour, app)
        XCTAssertEqual(cacheOnly.alertTitle, String(localized: "Clear cache?"))
        XCTAssertNil(cacheOnly.alertMessage)
        XCTAssertEqual(cacheOnly.confirmTitle, String(localized: "Clear"))
        let history = await plan(.history, .allTime, app)
        XCTAssertEqual(history.alertTitle, String(localized: "Delete \(5) items?"))
        XCTAssertEqual(history.alertMessage, String(localized: "This deletes \(String(localized: "\(5) page visits"))." ) + " " + String(localized: "It can’t be undone."))
    }

    func testAFailedCountFallsBackToTheCountFreeText() {
        let failed = ClearBrowsingDataPlan(boxes: [.history, .ai], range: .today, start: now, end: now, history: nil, runningWork: false)
        XCTAssertTrue(failed.countFailed)
        XCTAssertFalse(failed.isEmpty)
        XCTAssertEqual(failed.alertTitle, String(localized: "Delete items?"))
        XCTAssertEqual(failed.alertMessage, [
            String(localized: "This deletes \(["\(String(localized: "your page visits"))", "\(String(localized: "your AI items"))"].formatted(.list(type: .and))) from today."),
            String(localized: "Kept items stay."), String(localized: "It can’t be undone."),
        ].joined(separator: " "))
    }

    func testAFailedCountIsRetriedWhenConfirmedSoHistoryIsReallyDeleted() async throws {
        let app = try await makeApp()
        let failed = ClearBrowsingDataPlan(boxes: .history, range: .lastHour, start: now.addingTimeInterval(-3_600), end: now, history: nil, runningWork: false)
        let done = await failed.execute(app: app, client: FakeClient())
        XCTAssertTrue(done)
        let visitsAfter = await visitCount(app)
        XCTAssertEqual(visitsAfter, 2, "the three visits of the last hour went")
    }

    func testACountThatFailsAgainDeletesNothingAndDoesNotReportSuccess() async throws {
        let app = try await makeApp(), client = FakeClient()
        var db: OpaquePointer?
        XCTAssertEqual(sqlite3_open(appDirectory.appendingPathComponent("history.sqlite").path, &db), SQLITE_OK)
        XCTAssertEqual(sqlite3_exec(db, "DROP TABLE item", nil, nil, nil), SQLITE_OK) // the count can no longer be read
        defer { sqlite3_close(db) }
        let failed = ClearBrowsingDataPlan(boxes: [.history, .siteData], range: .allTime, start: .distantPast, end: now, history: nil, runningWork: false)
        let done = await failed.execute(app: app, client: client)
        XCTAssertFalse(done)
        var rows: OpaquePointer? // counted directly: the store's own count needs the dropped table
        sqlite3_prepare_v2(db, "SELECT COUNT(*) FROM visit", -1, &rows, nil)
        XCTAssertEqual(sqlite3_step(rows), SQLITE_ROW)
        XCTAssertEqual(sqlite3_column_int(rows, 0), 5)
        sqlite3_finalize(rows)
        XCTAssertTrue(client.calls.isEmpty)
    }

    func testRunningWorkIsMentionedOnlyForAllTimeSiteData() {
        func message(_ range: ClearBrowsingDataPlan.Range, _ boxes: ClearBrowsingDataPlan.Boxes, running: Bool) -> String? {
            ClearBrowsingDataPlan(boxes: boxes, range: range, start: now, end: now, history: nil, runningWork: running).alertMessage
        }
        XCTAssertTrue(message(.allTime, .siteData, running: true)?.contains(String(localized: "Running work may stop.")) == true)
        XCTAssertFalse(message(.allTime, .siteData, running: false)?.contains(String(localized: "Running work may stop.")) == true)
        XCTAssertFalse(message(.today, .siteData, running: true)?.contains(String(localized: "Running work may stop.")) == true)
    }

    func testRangesStartWhereTheSheetSaysAndTheDefaultsAreHistoryAndCache() {
        XCTAssertEqual(ClearBrowsingDataPlan.Range.lastHour.start(now: now), now.addingTimeInterval(-3_600))
        XCTAssertEqual(ClearBrowsingDataPlan.Range.today.start(now: now), Calendar.current.startOfDay(for: now))
        XCTAssertEqual(ClearBrowsingDataPlan.Range.allTime.start(now: now), .distantPast)
        XCTAssertEqual(ClearBrowsingDataPlan.Boxes.defaults, [.history, .cache])
    }
}
