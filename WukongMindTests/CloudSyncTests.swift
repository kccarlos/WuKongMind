import Combine
import XCTest
@testable import WukongMind

/// Simulated devices on one `FakeCloudServer`, shared by the sync test classes.
@MainActor
class CloudSyncTestCase: XCTestCase {
    struct Device {
        let app: AppModel
        let sync: CloudSyncController
        let transport: FakeCloudTransport
        let providerKeys: InMemoryProviderKeyStore
        let directory: URL
    }

    var server: FakeCloudServer!

    override func setUp() async throws {
        server = FakeCloudServer()
    }

    // MARK: Helpers

    func makeDevice(
        _ snapshot: AppSnapshot = AppSnapshot(),
        apiKeys: [AIProvider: String] = [:],
        user: String? = "user-1",
        defaults: UserDefaults? = nil
    ) throws -> Device {
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("cloudsync-\(UUID().uuidString)", isDirectory: true)
        let providerKeys = InMemoryProviderKeyStore(apiKeys)
        let store = PersistentStore(fileURL: directory.appendingPathComponent("state.json"), keys: providerKeys)
        var snapshot = snapshot
        snapshot.settings.hasCompletedOnboarding = true
        try store.save(snapshot)
        addTeardownBlock { try? FileManager.default.removeItem(at: directory) }
        return launch(directory: directory, providerKeys: providerKeys, user: user, defaults: defaults)
    }

    /// The app (re)launched from what is on disk in `directory`.
    func launch(
        directory: URL,
        providerKeys: InMemoryProviderKeyStore,
        user: String? = "user-1",
        defaults: UserDefaults? = nil
    ) -> Device {
        let store = PersistentStore(fileURL: directory.appendingPathComponent("state.json"), keys: providerKeys)
        let transport = FakeCloudTransport(server: server, user: user)
        let sync = CloudSyncController(
            transport: transport,
            files: CloudSyncFiles(directory: directory),
            defaults: defaults,
            schedulesAutomatically: false
        )
        let app = AppModel(store: store, cloudSync: sync)
        app.browser.onPageContextChanged = nil
        return Device(app: app, sync: sync, transport: transport, providerKeys: providerKeys, directory: directory)
    }

    /// After leaving the foreground (the snapshot is on disk).
    func relaunch(_ device: Device) -> Device {
        device.app.flushPendingSaves()
        return launch(directory: device.directory, providerKeys: device.providerKeys, user: device.transport.user)
    }

    func sync(_ devices: Device...) async {
        for device in devices { await device.sync.performSync() }
    }

    /// Server writes (saves + deletes) while `body` runs.
    func writes(during body: () async -> Void) async -> Int {
        let before = server.writes
        await body()
        return server.writes - before
    }

    /// The decrypted payload of every record on the server.
    func serverPlaintexts(_ user: String = "user-1") throws -> [String: String] {
        try server.records(user).mapValues {
            String(decoding: try SyncPayload.canonical(from: $0.payload), as: UTF8.self)
        }
    }
}

/// Sync between simulated devices through `FakeCloudServer` (no CloudKit):
/// each device has its own app state, controller, merge engine and fake
/// `CKSyncEngine`. `sync(a, b)` runs fetch → merge → send on each in turn.
@MainActor
final class CloudSyncTests: CloudSyncTestCase {
    private let site = "https://forum.example.com"
    private let other = "https://other.example.org"

    private func topic(_ id: String, site: String? = nil) -> ForumTopic {
        let siteURL = site ?? self.site
        return ForumTopic(siteURL: siteURL, topicID: id, url: URL(string: "\(siteURL)/t/topic-\(id)/\(id)")!, title: "Topic \(id)")
    }

    private func session(_ id: String, summary: String = "", chat: [String] = [], minutesAgo: Double = 10) -> TopicSession {
        let t = topic(id)
        var session = TopicSession(siteURL: t.siteURL, topicID: t.topicID, url: t.url, title: t.title)
        let date = Date(timeIntervalSinceNow: -minutesAgo * 60)
        session.summary = summary
        session.summaryUpdatedAt = summary.isEmpty ? nil : date
        session.source = "LOCAL SOURCE \(id)"
        session.rawPages = [RawForumPage(page: 1, content: "raw \(id)")]
        session.history = chat.enumerated().map { ChatMessage(role: $0.offset % 2 == 0 ? .user : .assistant, content: $0.element, createdAt: date) }
        session.chatUpdatedAt = chat.isEmpty ? nil : date
        session.totalPosts = 10
        session.createdAt = date
        session.updatedAt = date
        session.openedByUserAt = date
        return session
    }

    private func run(goal: String, minutesAgo: Double = 30, steps: Int = 3) -> AgentRun {
        var run = AgentRun(siteURL: site, goal: goal, provider: .anthropic, model: "claude")
        let date = Date(timeIntervalSince1970: floor(Date().timeIntervalSince1970 - minutesAgo * 60))
        run.result = .completed
        run.createdAt = date
        run.updatedAt = date
        run.completedAt = date
        run.answer = "Answer to \(goal)"
        run.initialAnswer = run.answer
        run.steps = (0..<steps).map {
            AgentStep(tool: "search_forum", arguments: ["query": "q\($0)"], outcome: "found \($0)", startedAt: date, finishedAt: date)
        }
        run.transcript = [ChatMessage(role: .user, content: goal, createdAt: date)]
        return run
    }

    private func watched(_ id: String, posts: Int) -> WatchedTopic {
        let t = topic(id)
        return WatchedTopic(siteURL: t.siteURL, topicID: t.topicID, url: t.url, title: t.title, knownPostCount: posts)
    }

    private func canonical<T: Encodable>(_ value: T) throws -> Data {
        try SyncCoding.data(value)
    }

    private func name(_ kind: SyncKind, _ id: String) -> String {
        SyncRecord.recordName(kind: kind, id: id)
    }

    // MARK: Damaged and half-saved state (docs/wukongmind/sync-states.md)

    private func syncFiles(_ directory: URL) -> [String: Data] {
        var files: [String: Data] = [:]
        let enumerator = FileManager.default.enumerator(atPath: directory.path)
        while let name = enumerator?.nextObject() as? String {
            guard name.hasPrefix("cloudsync") else { continue }
            files[name] = try? Data(contentsOf: directory.appendingPathComponent(name))
        }
        return files
    }

    private func permissions(_ mode: Int, _ url: URL) throws {
        try FileManager.default.setAttributes([.posixPermissions: mode], ofItemAtPath: url.path)
    }

    /// No record changed, no tombstone, nothing sent since `writes`.
    private func assertCloudUntouched(
        _ plaintexts: [String: String], writes: Int, _ row: String, line: UInt = #line
    ) throws {
        XCTAssertEqual(server.writes, writes, "\(row): server writes", line: line)
        XCTAssertEqual(try serverPlaintexts(), plaintexts, "\(row): server records", line: line)
    }

    func testALaunchThatCannotLoadTheStateNeverDeletesFromICloud() async throws {
        enum Row: String, CaseIterable { case unreadable, undecodableWithoutCopy, undecodableWithCopy }
        for row in Row.allCases {
            server = FakeCloudServer()
            let a = try makeDevice(AppSnapshot(
                sessions: [session("1", summary: "S1")],
                forums: [Forum(siteURL: site, kind: .discourse, name: "Example")]
            ))
            a.app.settings.systemPrompt = "Be brief."
            a.app.flushPendingSaves()
            let b = try makeDevice()
            await sync(a, b)
            let plaintexts = try serverPlaintexts()
            let writes = server.writes
            let state = a.directory.appendingPathComponent("state.json")
            let good = try Data(contentsOf: state)
            let sidecar = a.directory.appendingPathComponent("TabConversations/\(UUID().uuidString).json")
            try FileManager.default.createDirectory(at: sidecar.deletingLastPathComponent(), withIntermediateDirectories: true)
            try Data("{}".utf8).write(to: sidecar)
            let files = syncFiles(a.directory)

            switch row {
            case .unreadable: try permissions(0o000, state)
            case .undecodableWithoutCopy, .undecodableWithCopy:
                try Data(#"{"sessions":[{"topicID":1}]}"#.utf8).write(to: state)
                if row == .undecodableWithoutCopy { try permissions(0o500, a.directory) }
            }
            let damaged = launch(directory: a.directory, providerKeys: a.providerKeys)
            try permissions(0o700, a.directory)
            await sync(damaged)
            damaged.app.flushPendingSaves()

            try assertCloudUntouched(plaintexts, writes: writes, row.rawValue)
            switch row {
            case .unreadable, .undecodableWithoutCopy:
                XCTAssertEqual(damaged.transport.fetches, 0, "\(row): sync must not start")
                XCTAssertEqual(syncFiles(a.directory), files, "\(row): sync files")
                // Readable again: the old baseline still holds.
                try permissions(0o600, state)
                try good.write(to: state)
                let healed = launch(directory: a.directory, providerKeys: a.providerKeys)
                await sync(healed)
                try assertCloudUntouched(plaintexts, writes: writes, "\(row) healed")
                XCTAssertEqual(healed.app.sessions.count, 1, "\(row)")
            case .undecodableWithCopy:
                XCTAssertEqual(damaged.app.sessions.values.map(\.summary), ["S1"], "the server's copy wins")
                XCTAssertEqual(damaged.app.settings.systemPrompt, "Be brief.", "settings included")
                // The next launch restores tabs; the files the kept copy refers to stay.
                damaged.app.save()
                damaged.app.flushPendingSaves()
                let next = relaunch(damaged)
                next.app.flushPendingSaves()
                XCTAssertTrue(FileManager.default.fileExists(atPath: sidecar.path), "orphan prune while a copy exists")
            }
        }
    }

    func testAKillOrFailedWriteWhileEvictingOrReceivingNeverDeletes() async throws {
        enum Row: String, CaseIterable {
            case killedBeforeStateWrite, killedBeforeBaseline, baselineWriteFailed, prunedKeyWriteFailed
            case runCapKilledBeforeBaseline, runCapPrunedKeyWriteFailed
            case receivedStateWriteFailed, receivedKilledBeforeBaseline
        }
        let key = topic("1").topicKey
        let recordKey = SyncRecord.recordKey(kind: .session, id: key)
        for row in Row.allCases {
            server = FakeCloudServer()
            // Oldest first: the first visit and the first answer are the next ones over their caps.
            let visits = (1...SessionRetention.visitLimit).map { session("\($0)", minutesAgo: Double(1000 - $0)) }
            let runs = (1...AppModel.agentRunLimit).map { run(goal: "Goal \($0)", minutesAgo: Double(1000 - $0), steps: 0) }
            let capped = row == .runCapKilledBeforeBaseline || row == .runCapPrunedKeyWriteFailed
            let a = try makeDevice(capped ? AppSnapshot(agentRuns: runs) : AppSnapshot(sessions: visits))
            await sync(a)
            let state = a.directory.appendingPathComponent("state.json")
            let baseline = a.directory.appendingPathComponent("cloudsync.json")
            let pruned = a.directory.appendingPathComponent("cloudsync-pruned.json")
            var snapshot = PersistentStore(fileURL: state, keys: a.providerKeys).load()
            var plaintexts = try serverPlaintexts()
            var writes = server.writes
            func save(_ snapshot: AppSnapshot) throws {
                try PersistentStore(fileURL: state, keys: a.providerKeys).save(snapshot)
            }
            func evictFirst() throws {
                try SyncCoding.data([recordKey: Date()]).write(to: pruned)
                snapshot.sessions.removeAll { $0.topicKey == key }
                try save(snapshot)
            }
            let next: Device
            switch row {
            case .killedBeforeStateWrite:
                try SyncCoding.data([recordKey: Date()]).write(to: pruned)
                next = launch(directory: a.directory, providerKeys: a.providerKeys)
            case .killedBeforeBaseline:
                try evictFirst()
                next = launch(directory: a.directory, providerKeys: a.providerKeys)
            case .baselineWriteFailed:
                let old = try Data(contentsOf: baseline)
                try evictFirst()
                let failing = launch(directory: a.directory, providerKeys: a.providerKeys)
                _ = await failing.sync.engine.baseline // Read first: only its writes fail.
                try FileManager.default.removeItem(at: baseline)
                try FileManager.default.createDirectory(at: baseline, withIntermediateDirectories: false)
                await sync(failing)
                try FileManager.default.removeItem(at: baseline)
                try old.write(to: baseline)
                next = launch(directory: a.directory, providerKeys: a.providerKeys)
            case .prunedKeyWriteFailed:
                // One visit more than the cap, so this launch evicts the oldest.
                try FileManager.default.createDirectory(at: pruned, withIntermediateDirectories: false)
                snapshot.sessions.append(session("new", minutesAgo: 1))
                try save(snapshot)
                next = launch(directory: a.directory, providerKeys: a.providerKeys)
                XCTAssertNotNil(next.app.sessions[key], "\(row): kept until the eviction can be recorded")
            case .runCapKilledBeforeBaseline, .runCapPrunedKeyWriteFailed:
                let failed = row == .runCapPrunedKeyWriteFailed
                if failed { try FileManager.default.createDirectory(at: pruned, withIntermediateDirectories: false) }
                let live = launch(directory: a.directory, providerKeys: a.providerKeys)
                XCTAssertNotNil(live.app.saveAgentAnswer(BrowserAgentAnswer(
                    question: "New", text: String(repeating: "A long answer sentence. ", count: 10), shapes: [],
                    provider: .ollama, model: "m", origin: .typed, pageURL: "https://news.example.org/1", startedAt: Date()
                )))
                XCTAssertEqual(live.app.agentRuns.count, AppModel.agentRunLimit + (failed ? 1 : 0), "\(row)")
                next = relaunch(live)
            case .receivedStateWriteFailed, .receivedKilledBeforeBaseline:
                let b = try makeDevice()
                await sync(b)
                let c = launch(directory: a.directory, providerKeys: a.providerKeys)
                c.app.pin(Forum(siteURL: other, kind: .discourse, name: "Other"))
                c.app.flushPendingSaves()
                await sync(c)
                plaintexts = try serverPlaintexts()
                writes = server.writes
                let bState = b.directory.appendingPathComponent("state.json")
                let oldState = try Data(contentsOf: bState)
                let bBaseline = b.directory.appendingPathComponent("cloudsync.json")
                let oldBaseline = try Data(contentsOf: bBaseline)
                if row == .receivedStateWriteFailed {
                    try FileManager.default.removeItem(at: bState)
                    try FileManager.default.createDirectory(at: bState, withIntermediateDirectories: false)
                }
                await sync(b)
                XCTAssertNotNil(b.app.forum(for: other), "\(row): received")
                b.app.flushPendingSaves()
                if row == .receivedStateWriteFailed {
                    try FileManager.default.removeItem(at: bState)
                    try oldState.write(to: bState)
                } else {
                    try oldBaseline.write(to: bBaseline)
                }
                next = launch(directory: b.directory, providerKeys: b.providerKeys)
            }

            await sync(next)
            next.app.flushPendingSaves()
            await sync(next)

            // A new answer or visit may be sent; what iCloud already had is as it was, and nothing is a tombstone.
            let records = try serverPlaintexts()
            for (name, plaintext) in plaintexts { XCTAssertEqual(records[name], plaintext, "\(row): server record") }
            XCTAssertTrue(server.records().values.allSatisfy { $0.deletedAt == nil }, "\(row): tombstones")
            if !capped, row != .prunedKeyWriteFailed { XCTAssertEqual(server.writes, writes, "\(row): server writes") }
            switch row {
            case .killedBeforeStateWrite: XCTAssertNotNil(next.app.sessions[key], "\(row): still live")
            case .killedBeforeBaseline, .baselineWriteFailed: XCTAssertNil(next.app.sessions[key], "\(row): stays evicted")
            case .runCapKilledBeforeBaseline: XCTAssertEqual(next.app.agentRuns.count, AppModel.agentRunLimit, "\(row)")
            default: break
            }
        }
    }

    func testALargeEvictionRunsInWholeBatchesThatADeleteOrKeepCanComeBetween() async throws {
        let over = 2 * AppModel.evictionBatch + 10
        for kind in [SyncKind.session, .run] {
            server = FakeCloudServer()
            // Oldest first, so the first `over` are past the cap. The new answer is the last one past the run cap.
            let sessions = (0..<(kind == .session ? SessionRetention.summaryLimit + over : 0)).map {
                session("\($0)", summary: "S\($0)", minutesAgo: Double(1000 - $0))
            }
            let runs = (0..<(kind == .run ? AppModel.agentRunLimit + over - 1 : 0)).map {
                run(goal: "Goal \($0)", minutesAgo: Double(1000 - $0), steps: 0)
            }
            let ids = sessions.map(\.topicKey) + runs.map(\.id.uuidString)
            let a = try makeDevice(AppSnapshot(sessions: sessions, agentRuns: runs))
            await sync(a)

            func gone() -> [String] {
                let live = Set(a.app.sessions.keys).union(a.app.agentRuns.map(\.id.uuidString))
                return ids.filter { !live.contains($0) }
            }
            func isArchived(_ id: String) -> Bool { a.app.archivedEntry(key: (kind == .session ? "s:" : "a:") + id) != nil }
            func logged(_ file: String) throws -> Set<String> {
                let data = try Data(contentsOf: a.directory.appendingPathComponent(file))
                return Set(try SyncCoding.makeDecoder().decode([String: Date].self, from: data).keys)
            }
            func recordKeys(_ ids: [String]) -> Set<String> { Set(ids.map { SyncRecord.recordKey(kind: kind, id: $0) }) }

            if kind == .session {
                a.app.pruneSessions()
            } else {
                XCTAssertNotNil(a.app.saveAgentAnswer(BrowserAgentAnswer(
                    question: "New", text: String(repeating: "A long answer sentence. ", count: 10), shapes: [],
                    provider: .ollama, model: "m", origin: .typed, pageURL: "https://news.example.org/1", startedAt: Date()
                )))
            }
            // The caller's turn: one batch, whole.
            let first = gone()
            XCTAssertEqual(first.count, AppModel.evictionBatch, "\(kind): first batch")
            XCTAssertTrue(first.allSatisfy(isArchived), "\(kind): archived")
            XCTAssertEqual(try logged("cloudsync-pruned.json"), recordKeys(first), "\(kind): pruned keys")

            // Between batches, the user keeps one item still waiting and deletes another.
            let waiting = ids.prefix(over).filter { !first.contains($0) }
            let (kept, deleted) = (waiting[0], waiting[1])
            if kind == .session {
                a.app.setKept(true, topicKey: kept)
                a.app.deleteSession(topicKey: deleted)
            } else {
                a.app.setKept(true, runID: try XCTUnwrap(UUID(uuidString: kept)))
                a.app.deleteAgentRun(id: try XCTUnwrap(UUID(uuidString: deleted)))
            }
            // Each batch is counted as the app publishes it. Awaiting the task is no measure of one batch: the next
            // one can be done before the test is resumed. A block queued on the main queue at one batch has run by
            // the next only if that one had a turn of its own.
            let count: AnyPublisher<Int, Never> = kind == .session
                ? a.app.$sessions.map(\.count).eraseToAnyPublisher()
                : a.app.$agentRuns.map(\.count).eraseToAnyPublisher()
            var batches: [Int] = []
            var last: Int?
            var otherWorkRan = true
            let watch = count.sink { now in
                defer { last = now }
                guard let before = last, now < before else { return }
                XCTAssertTrue(otherWorkRan, "\(kind): a turn of its own for each batch")
                batches.append(before - now)
                otherWorkRan = false
                DispatchQueue.main.async { MainActor.assumeIsolated { otherWorkRan = true } }
            }
            while let task = a.app.evictionTask { await task.value }
            watch.cancel()
            // 60 over, less the first batch, the kept item and the deleted one.
            XCTAssertEqual(batches, [AppModel.evictionBatch, 8], "\(kind): later batches")

            let evicted = gone().filter { $0 != deleted }
            XCTAssertEqual(evicted.count, over - 2, "\(kind): all that is over the cap")
            XCTAssertFalse(evicted.contains(kept), "\(kind): kept stays")
            XCTAssertTrue(gone().contains(deleted), "\(kind): deleted stays deleted")
            XCTAssertFalse(isArchived(deleted), "\(kind): deleted is not archived")
            XCTAssertTrue(evicted.allSatisfy(isArchived), "\(kind): archived")
            XCTAssertEqual(try logged("cloudsync-pruned.json"), recordKeys(evicted), "\(kind): pruned keys")
            XCTAssertEqual(try logged("cloudsync-deletions.json"), recordKeys([deleted]), "\(kind): deletion key")
            _ = await a.app.stateIsSaved()
            let saved = PersistentStore(fileURL: a.directory.appendingPathComponent("state.json"), keys: a.providerKeys).load()
            XCTAssertTrue(
                Set(saved.sessions.map(\.topicKey) + saved.agentRuns.map(\.id.uuidString)).isDisjoint(with: gone()),
                "\(kind): state.json")

            await sync(a)
            let tombstones = server.records().filter { $0.value.deletedAt != nil }.map(\.key)
            XCTAssertEqual(tombstones, [name(kind, deleted)], "\(kind): only the delete reaches iCloud")
        }
    }

    // MARK: Deleting what the caps archived (docs/wukongmind/sync-states.md)

    func testDeletingAnArchivedItemReachesICloudAndEvictionDoesNot() async throws {
        enum Row: String, CaseIterable { case clearHistory, deleteArchived, retention }
        let topicKey = topic("1").topicKey
        for row in Row.allCases {
            server = FakeCloudServer()
            let summaries = (1...SessionRetention.summaryLimit).map {
                session("\($0)", summary: "S\($0)", minutesAgo: Double(1000 - $0))
            }
            let runs = (1...AppModel.agentRunLimit).map { run(goal: "Goal \($0)", minutesAgo: Double(1000 - $0), steps: 0) }
            let first = try makeDevice(AppSnapshot(sessions: summaries, agentRuns: runs))
            let second = try makeDevice()
            await sync(first, second, first)
            // A late index diff of the app that goes away still lists the oldest as live and would delete its archive file.
            for device in [first, second] { await device.app.flushHistoryIndex() }
            // One summary and one answer more on each device: both archive the oldest of each.
            let evicted = try [first, second].map { device -> Device in
                device.app.flushPendingSaves()
                let store = PersistentStore(
                    fileURL: device.directory.appendingPathComponent("state.json"), keys: device.providerKeys)
                var snapshot = store.load()
                snapshot.sessions.append(session("new", summary: "New", minutesAgo: 1))
                try store.save(snapshot)
                let next = launch(directory: device.directory, providerKeys: device.providerKeys)
                next.app.pruneSessions()
                XCTAssertNotNil(next.app.saveAgentAnswer(BrowserAgentAnswer(
                    question: "New", text: String(repeating: "A long answer sentence. ", count: 10), shapes: [],
                    provider: .ollama, model: "m", origin: .typed, pageURL: "https://news.example.org/1", startedAt: Date()
                )))
                return next
            }
            let (a, b) = (evicted[0], evicted[1])
            let keys = ["s:" + topicKey, "a:" + runs[0].id.uuidString]
            await sync(a, b, a)
            for key in keys {
                XCTAssertNotNil(a.app.archivedEntry(key: key), "\(row): archived on A \(key)")
                XCTAssertNotNil(b.app.archivedEntry(key: key), "\(row): archived on B \(key)")
            }
            XCTAssertTrue(server.records().values.allSatisfy { $0.deletedAt == nil }, "\(row): eviction")

            if row == .deleteArchived {
                for key in keys { a.app.deleteArchived(key: key) }
            } else {
                let counted = await a.app.historyClearPlan(from: .distantPast, to: Date())
                await a.app.clearHistory(try XCTUnwrap(counted), pruning: row == .retention)
            }
            await sync(a, b)

            let deleted = row != .retention
            for (kind, id) in [(SyncKind.session, topicKey), (.run, runs[0].id.uuidString)] {
                let record = server.records()[name(kind, id)]
                XCTAssertNotNil(record, "\(row): \(kind) record")
                XCTAssertEqual(record?.deletedAt != nil, deleted, "\(row): \(kind) tombstone")
            }
            for key in keys {
                XCTAssertNil(a.app.archivedEntry(key: key), "\(row): gone on A")
                XCTAssertEqual(b.app.archivedEntry(key: key) == nil, deleted, "\(row): B's archive")
            }
        }
    }

    // MARK: Convergence

    func testTwoDevicesConvergeAndThenSendNothing() async throws {
        let a = try makeDevice(AppSnapshot(
            sessions: [session("1", summary: "Summary one", chat: ["Q", "A"]), session("2", summary: "Summary two")],
            agentRuns: [run(goal: "Goal A")],
            watchedTopics: [watched("1", posts: 12)],
            forums: [Forum(siteURL: site, kind: .discourse, name: "Example", isPinned: true, pinOrder: 0)]
        ))
        a.app.settings.systemPrompt = "Be brief."
        a.app.flushPendingSaves()
        let b = try makeDevice(AppSnapshot(
            sessions: [session("3", summary: "Summary three")],
            agentRuns: [run(goal: "Goal B", minutesAgo: 5)],
            forums: [Forum(siteURL: other, kind: .discourse, name: "Other")]
        ))

        await sync(a, b, a, b)

        for device in [a, b] {
            XCTAssertEqual(Set(device.app.sessions.keys), Set(["1", "2", "3"].map { topic($0).topicKey }))
            XCTAssertEqual(Set(device.app.agentRuns.map(\.goal)), ["Goal A", "Goal B"])
            XCTAssertEqual(device.app.watchedTopics.map(\.knownPostCount), [12])
            XCTAssertEqual(Set(device.app.forums.map(\.siteURL)), [site, other])
            XCTAssertEqual(device.app.settings.systemPrompt, "Be brief.")
            XCTAssertEqual(device.sync.status, .upToDate)
            XCTAssertNotNil(device.sync.lastSyncedAt)
        }
        XCTAssertEqual(b.app.sessions[topic("1").topicKey]?.summary, "Summary one")
        XCTAssertEqual(b.app.sessions[topic("1").topicKey]?.history.map(\.content), ["Q", "A"])
        // The fetched topic text never leaves the device.
        XCTAssertEqual(b.app.sessions[topic("1").topicKey]?.source, "")
        XCTAssertEqual(a.app.sessions[topic("1").topicKey]?.source, "LOCAL SOURCE 1")
        XCTAssertEqual(b.app.forums.first { $0.siteURL == site }?.isPinned, true)
        // settings + 3 sessions + 2 runs + 1 watched + 2 forums
        XCTAssertEqual(server.records().count, 9)

        // Converged: fetches keep coming back with nothing to send.
        let sent = await writes { await sync(a, b, a, b) }
        XCTAssertEqual(sent, 0)
        XCTAssertEqual(a.sync.lastPassQueued + b.sync.lastPassQueued, 0)

        // A relaunch (state, baseline, mirror and engine state from disk;
        // dates truncated) is still converged.
        let relaunched = relaunch(a)
        let afterRelaunch = await writes { await sync(relaunched) }
        XCTAssertEqual(afterRelaunch, 0)
        XCTAssertEqual(relaunched.sync.status, .upToDate)
        XCTAssertEqual(relaunched.app.sessions.count, 3)
    }

    func testFetchWithoutPushPicksUpChanges() async throws {
        let key = topic("1").topicKey
        let a = try makeDevice(AppSnapshot(sessions: [session("1", summary: "S")]))
        let b = try makeDevice()
        await sync(a, b)
        a.app.setInstructions("New instructions", topicKey: key)
        await sync(a)
        // No push reaches B; its next fetch (foreground, Sync now) does.
        XCTAssertEqual(b.app.sessions[key]?.instructions, "")
        try await b.transport.fetchChanges()
        XCTAssertEqual(b.app.sessions[key]?.instructions, "New instructions")
    }

    func testWatchCheckTimesStayOnTheDeviceAndSendNothing() async throws {
        let a = try makeDevice(AppSnapshot(
            sessions: [session("1", summary: "Summary one")],
            watchedTopics: [watched("1", posts: 12)]
        ))
        let b = try makeDevice()
        await sync(a, b, a, b)

        // A watch check on A only moves its local "last checked" times.
        let checkedAt = Date(timeIntervalSince1970: 1_800_000_000)
        var sessions = a.app.sessions
        sessions[topic("1").topicKey]?.lastCheckedAt = checkedAt
        var watchedTopics = a.app.watchedTopics
        watchedTopics[0].lastCheckedAt = checkedAt
        a.app.replaceSyncedData(
            sessions: sessions, agentRuns: a.app.agentRuns,
            watchedTopics: watchedTopics, forums: a.app.forums
        )
        let sent = await writes { await sync(a, b, a, b) }

        XCTAssertEqual(sent, 0)
        XCTAssertEqual(a.app.watchedTopics.first?.lastCheckedAt, checkedAt)
        XCTAssertNotEqual(b.app.watchedTopics.first?.lastCheckedAt, checkedAt)
        XCTAssertNotEqual(b.app.sessions[topic("1").topicKey]?.lastCheckedAt, checkedAt)
    }

    func testEditsOnBothDevicesMergePerField() async throws {
        let key = topic("1").topicKey
        let a = try makeDevice(AppSnapshot(sessions: [session("1", summary: "S")]))
        let b = try makeDevice()
        await sync(a, b)

        a.app.setKept(true, topicKey: key)
        b.app.setInstructions("Focus on data points", topicKey: key)
        await sync(a, b, a)

        for device in [a, b] {
            XCTAssertEqual(device.app.sessions[key]?.kept, true)
            XCTAssertEqual(device.app.sessions[key]?.instructions, "Focus on data points")
            XCTAssertEqual(device.app.sessions[key]?.summary, "S")
        }
    }

    /// Both devices edit the same record before either fetches: the second
    /// save is rejected (`serverRecordChanged`), merged with the server's
    /// copy, and saved again.
    func testConcurrentEditConflictIsMergedAndResent() async throws {
        let key = topic("1").topicKey
        let a = try makeDevice(AppSnapshot(sessions: [session("1", summary: "S")]))
        let b = try makeDevice()
        await sync(a, b)

        a.app.setKept(true, topicKey: key)
        b.app.setInstructions("From B", topicKey: key)
        await a.sync.performPass()
        await b.sync.performPass()
        try await a.transport.sendChanges()
        try await b.transport.sendChanges()
        XCTAssertEqual(b.transport.conflicts, 1)

        await sync(a, b)
        for device in [a, b] {
            XCTAssertEqual(device.app.sessions[key]?.kept, true)
            XCTAssertEqual(device.app.sessions[key]?.instructions, "From B")
        }
        let sent = await writes { await sync(a, b, a) }
        XCTAssertEqual(sent, 0)
        XCTAssertEqual(server.records().count, 2) // settings, one session
    }

    // MARK: Settings

    func testSettingsMergePerFieldAndDeviceLocalSettingsStayPut() async throws {
        let a = try makeDevice()
        let b = try makeDevice()
        b.app.settings.browserBarPosition = .bottom
        b.app.settings.syncAPIKeys = false
        b.app.flushPendingSaves()
        await sync(a, b, a)

        a.app.settings.systemPrompt = "From A"
        a.app.settings.browserBarPosition = .top
        a.app.flushPendingSaves()
        b.app.settings.forumContextLimit = 45_000
        b.app.settings.blockTrackers = true
        b.app.settings.forumRequestPace = .fast
        b.app.flushPendingSaves()
        a.sync.clock = { Date().addingTimeInterval(2) }
        b.sync.clock = { Date().addingTimeInterval(3) }
        await sync(a, b, a, b)

        for device in [a, b] {
            XCTAssertEqual(device.app.settings.systemPrompt, "From A")
            XCTAssertEqual(device.app.settings.forumContextLimit, 45_000)
            XCTAssertTrue(device.app.settings.blockTrackers)
            XCTAssertEqual(device.app.settings.forumRequestPace, .fast)
        }
        XCTAssertEqual(b.app.settings.browserBarPosition, .bottom)
        XCTAssertFalse(b.app.settings.syncAPIKeys)
        XCTAssertTrue(a.app.settings.syncAPIKeys)
        let units = try SyncSchema.settingsUnits(a.app.settings)
        for key in SyncSettings.deviceLocalKeys { XCTAssertNil(units[key]) }
        let settingsRecord = try XCTUnwrap(serverPlaintexts()["settings"])
        for key in SyncSettings.deviceLocalKeys { XCTAssertFalse(settingsRecord.contains("\"\(key)\""), key) }
    }

    func testJoiningDeviceAdoptsTheCloudSettings() async throws {
        let a = try makeDevice()
        a.app.settings.systemPrompt = "Customized"
        a.app.settings.agentMaxTopicReads = 12
        a.app.flushPendingSaves()
        await sync(a)
        let b = try makeDevice()
        await sync(b, a)
        XCTAssertEqual(b.app.settings.systemPrompt, "Customized")
        XCTAssertEqual(b.app.settings.agentMaxTopicReads, 12)
        XCTAssertEqual(a.app.settings.systemPrompt, "Customized")
    }

    // MARK: Model roles

    /// The two model roles are separate settings units: one device changes
    /// the Summaries model, the other the Agent model, and
    /// both changes survive on both devices.
    func testTwoDevicesEditingDifferentModelRolesKeepBoth() async throws {
        let a = try makeDevice()
        let b = try makeDevice()
        await sync(a, b, a)

        let cheap = ModelSelection(provider: .gemini, model: "gemini-3.1-flash-lite")
        let agentic = ModelSelection(provider: .deepSeek, model: "deepseek-v4-flash")
        a.app.selectModel(cheap, for: .role(.assistant))
        a.app.flushPendingSaves()
        b.app.selectModel(agentic, for: .role(.browserAgent))
        b.app.flushPendingSaves()
        a.sync.clock = { Date().addingTimeInterval(2) }
        b.sync.clock = { Date().addingTimeInterval(3) }
        await sync(a, b, a, b)

        for device in [a, b] {
            XCTAssertEqual(device.app.settings.assistantModel, cheap)
            XCTAssertEqual(device.app.settings.browserAgentModel, agentic)
        }
        let units = try SyncSchema.settingsUnits(a.app.settings)
        XCTAssertNotNil(units["assistantModel"])
        XCTAssertNotNil(units["browserAgentModel"])
        XCTAssertNil(units["agentModel"], "the Ask the forum model is gone")
        XCTAssertNil(units["selectedProvider"])
        let writes = await writes { await sync(a, b) }
        XCTAssertEqual(writes, 0, "the devices agree and stop sending")
    }

    /// A role that arrives pointing at a provider this device has no key
    /// for: that role isn't ready here, the other one is unaffected.
    func testSyncedRoleForAProviderWithoutAKeyHereOnlyAffectsThatRole() async throws {
        let a = try makeDevice(apiKeys: [.deepSeek: "sk-a"])
        let b = try makeDevice()
        a.app.selectModel(ModelSelection(provider: .ollama, model: "llama3.2"), for: .role(.assistant))
        a.app.flushPendingSaves()
        await sync(a, b)
        XCTAssertTrue(b.app.isProviderReady(for: .assistant))

        a.app.selectModel(ModelSelection(provider: .deepSeek, model: "deepseek-v4-flash"), for: .role(.browserAgent))
        a.app.flushPendingSaves()
        await sync(a, b)
        XCTAssertEqual(b.app.settings.browserAgentModel?.provider, .deepSeek)
        XCTAssertFalse(b.app.isProviderReady(for: .browserAgent))
        XCTAssertTrue(b.app.isProviderReady(for: .assistant))
        XCTAssertTrue(a.app.isProviderReady(for: .browserAgent))
        XCTAssertEqual(b.app.settings.configuration(for: .deepSeek).apiKey, "")
    }

    /// One pass the way CKSyncEngine runs in the app: a fetch triggers a pass
    /// (`didFetch`) and the engine sends what it queued right away
    /// (`automaticallySync`), before any later pass.
    private func fetchAndSend(_ device: Device, at time: Date) async {
        device.sync.clock = { time }
        try? await device.transport.fetchChanges()
        try? await device.transport.sendChanges()
    }

    /// The server's settings units, as plain JSON values.
    private func serverSettingsUnits() throws -> [String: JSONValue] {
        let record = try XCTUnwrap(server.records()["settings"])
        let decoded = try SyncPayload.decode(record.payload).record
        return try XCTUnwrap(decoded.fields)
    }

    /// Both devices run the same summaries & chat model and match the server.
    private func assertModelRolesConverged(
        _ a: Device, _ b: Device, file: StaticString = #filePath, line: UInt = #line
    ) throws {
        for device in [a, b] {
            let settings = device.app.settings
            XCTAssertEqual(try SyncSchema.settingsUnits(settings), try serverSettingsUnits(), file: file, line: line)
        }
        XCTAssertEqual(a.app.settings.assistantModel, b.app.settings.assistantModel, file: file, line: line)
    }

    /// One device changes the summaries & chat model; the other, not synced
    /// yet, edits the same provider's address, so its configuration unit
    /// (newer) carries the old model. Each device used to settle the mixed
    /// record against its own previous state, in opposite directions, and
    /// with CKSyncEngine sending after every fetch-triggered pass the model
    /// flipped between the devices forever. Now the merge settles it once.
    func testMixedModelUnitsFromTwoDevicesSettleOnceAndStopSending() async throws {
        let a = try makeDevice()
        let b = try makeDevice()
        var now = SyncCoding.stamp(Date())
        func next() -> Date {
            now = now.addingTimeInterval(5)
            return now
        }
        a.sync.clock = { now }
        b.sync.clock = { now }
        a.app.selectModel(ModelSelection(provider: .gemini, model: "gemini-old"), for: .role(.assistant))
        a.app.selectModel(ModelSelection(provider: .gemini, model: "gemini-old"), for: .role(.browserAgent))
        a.app.flushPendingSaves()
        await sync(a, b, a)
        XCTAssertEqual(b.app.settings.assistantModel.model, "gemini-old")

        a.app.selectModel(ModelSelection(provider: .gemini, model: "gemini-new"), for: .role(.assistant))
        a.app.flushPendingSaves()
        await fetchAndSend(a, at: next())

        var configuration = b.app.settings.configuration(for: .gemini)
        configuration.baseURL = "https://proxy.example.com/v1beta"
        b.app.settings.setConfiguration(configuration, for: .gemini)
        b.app.flushPendingSaves()
        await fetchAndSend(b, at: next())
        await fetchAndSend(a, at: next())

        try assertModelRolesConverged(a, b)
        for device in [a, b] {
            XCTAssertEqual(device.app.settings.configuration(for: .gemini).baseURL, "https://proxy.example.com/v1beta")
            XCTAssertEqual(device.app.settings.browserAgentModel, ModelSelection(provider: .gemini, model: "gemini-old"))
        }
        let sent = await writes {
            for device in [b, a, b, a] { await fetchAndSend(device, at: next()) }
            await sync(a, b)
        }
        XCTAssertEqual(sent, 0, "settled devices stop sending")
        try assertModelRolesConverged(a, b)
    }

    /// Two devices pick different summaries & chat models on the same
    /// provider in the same second: the tie is broken per unit, so the merged
    /// record can pair one device's `assistantModel` with the other's
    /// configuration. The merge settles it the same way on both devices.
    func testSameSecondAssistantModelTieOnOneProviderSettlesOnce() async throws {
        let a = try makeDevice()
        let b = try makeDevice()
        let base = SyncCoding.stamp(Date())
        a.sync.clock = { base }
        b.sync.clock = { base }
        await sync(a, b, a)

        let tie = base.addingTimeInterval(10)
        a.app.selectModel(ModelSelection(provider: .gemini, model: "gemini-a"), for: .role(.assistant))
        a.app.flushPendingSaves()
        b.app.selectModel(ModelSelection(provider: .gemini, model: "gemini-z"), for: .role(.assistant))
        b.app.flushPendingSaves()
        await fetchAndSend(a, at: tie)
        await fetchAndSend(b, at: tie)
        await fetchAndSend(a, at: base.addingTimeInterval(20))

        try assertModelRolesConverged(a, b)
        XCTAssertEqual(a.app.settings.assistantModel.provider, .gemini)
        var later = base.addingTimeInterval(20)
        let sent = await writes {
            for device in [b, a, b, a] {
                later = later.addingTimeInterval(5)
                await fetchAndSend(device, at: later)
            }
        }
        XCTAssertEqual(sent, 0, "settled devices stop sending")
    }

    /// The roles live inside the encrypted payload: the CloudKit record keeps
    /// its plain fields (kind, format, tombstone time) and nothing else.
    func testModelRolesAddNoPlainRecordFields() async throws {
        let a = try makeDevice()
        a.app.selectModel(ModelSelection(provider: .gemini, model: "gemini-3.1-flash-lite"), for: .role(.assistant))
        a.app.selectModel(ModelSelection(provider: .deepSeek, model: "deepseek-v4-flash"), for: .role(.browserAgent))
        a.app.flushPendingSaves()
        await sync(a)

        let record = try XCTUnwrap(server.records()["settings"])
        XCTAssertEqual(record.kind, "settings")
        XCTAssertEqual(record.formatVersion, CloudRecord.formatVersion)
        XCTAssertEqual(CloudRecord.formatVersion, 1)
        let plain = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(record)) as? [String: Any])
        XCTAssertTrue(Set(plain.keys).isSubset(of: ["recordName", "kind", "formatVersion", "deletedAt", "payload", "systemFields"]), "\(plain.keys)")
        let payload = try XCTUnwrap(serverPlaintexts()["settings"])
        XCTAssertTrue(payload.contains("\"assistantModel\""))
        XCTAssertTrue(payload.contains("deepseek-v4-flash"))
        XCTAssertFalse(payload.contains("apiKey"))
    }

    // MARK: API keys

    func testAPIKeysNeverReachAnyRecordAndPulledSettingsKeepLocalKeys() async throws {
        let secret = "sk-SECRET-\(UUID().uuidString)"
        let a = try makeDevice(apiKeys: [.openAI: secret])
        var configuration = a.app.settings.configuration(for: .openAI)
        configuration.model = "gpt-5-mini"
        a.app.setConfiguration(configuration, for: .openAI)
        a.app.settings.assistantModel = ModelSelection(provider: .openAI, model: (.openAI as AIProvider).defaultModel)
        a.app.flushPendingSaves()
        XCTAssertEqual(a.app.settings.configuration(for: .openAI).apiKey, secret)
        let bSecret = "sk-B-\(UUID().uuidString)"
        let b = try makeDevice(apiKeys: [.openAI: bSecret])
        await sync(a, b, a)

        XCTAssertFalse(server.records().isEmpty)
        for (name, plaintext) in try serverPlaintexts() {
            XCTAssertFalse(plaintext.contains(secret), name)
            XCTAssertFalse(plaintext.contains(bSecret), name)
            XCTAssertFalse(plaintext.contains("apiKey"), name)
        }
        for record in server.records().values {
            let plain = try String(decoding: JSONEncoder().encode(record), as: UTF8.self)
            XCTAssertFalse(plain.contains(secret))
        }
        // B got the model and provider, and kept its own key.
        XCTAssertEqual(b.app.settings.assistantModel.provider, .openAI)
        XCTAssertEqual(b.app.settings.configuration(for: .openAI).apiKey, bSecret)
        XCTAssertEqual(b.providerKeys.value(for: .openAI), bSecret)
        XCTAssertEqual(a.app.settings.configuration(for: .openAI).apiKey, secret)
    }

    func testKeysArrivingInTheKeyStoreAreAdoptedByTheNextPass() async throws {
        let a = try makeDevice()
        await sync(a)
        try a.providerKeys.set("sk-arrived", for: .anthropic)
        await sync(a)
        XCTAssertEqual(a.app.settings.configuration(for: .anthropic).apiKey, "sk-arrived")
    }

    /// Keys changed on another device (iCloud Keychain) show up when the app
    /// returns to the foreground, with or without iCloud sync.
    func testKeysArrivingInTheKeyStoreAreAdoptedOnForeground() throws {
        let a = try makeDevice(user: nil)
        try a.providerKeys.set("sk-arrived", for: .anthropic)
        a.app.handleScenePhase(.active)
        XCTAssertEqual(a.app.settings.configuration(for: .anthropic).apiKey, "sk-arrived")
    }

    // MARK: Deletes, prunes, clears

    func testDeleteRacesAgainstEditByTime() async throws {
        let one = topic("1").topicKey, two = topic("2").topicKey
        let a = try makeDevice(AppSnapshot(sessions: [session("1", summary: "S1"), session("2", summary: "S2")]))
        let b = try makeDevice()
        await sync(a, b)

        // Topic 1: A's delete is newer than B's edit → deleted everywhere.
        // (A delete is stamped with the time it happens.)
        b.app.setKept(true, topicKey: one)
        await sync(b)
        a.sync.clock = { Date().addingTimeInterval(300) }
        a.app.deleteSession(topicKey: one)
        await sync(a, b, a)
        XCTAssertNil(a.app.sessions[one])
        XCTAssertNil(b.app.sessions[one])
        XCTAssertNotNil(server.records()[name(.session, one)]?.deletedAt, "a tombstone record")

        // Topic 2: A deletes (stamped in the past), B edited afterwards → it comes back.
        a.sync.clock = { Date().addingTimeInterval(-600) }
        a.app.deleteSession(topicKey: two)
        b.app.setKept(true, topicKey: two)
        await sync(b, a, b, a)
        XCTAssertEqual(a.app.sessions[two]?.kept, true)
        XCTAssertEqual(b.app.sessions[two]?.kept, true)
        XCTAssertEqual(a.app.sessions[two]?.summary, "S2")
    }

    /// Keep on a saved answer is an edit with its own time: made after another device's delete, it brings the answer back.
    func testKeepOnAnAnswerBeatsAnOlderDeleteOnAnotherDevice() async throws {
        let answer = run(goal: "Which card?")
        let a = try makeDevice(AppSnapshot(agentRuns: [answer]))
        let b = try makeDevice()
        await sync(a, b)
        XCTAssertEqual(b.app.agentRuns.map(\.id), [answer.id])
        a.sync.clock = { Date().addingTimeInterval(-600) }
        a.app.deleteAgentRun(id: answer.id)
        b.app.setKept(true, runID: answer.id)
        await sync(b, a, b, a)
        for device in [a, b] {
            XCTAssertEqual(device.app.agentRuns.first?.kept, true)
            XCTAssertEqual(device.app.agentRuns.first?.answer, "Answer to Which card?")
        }
    }

    func testLocalEditMadeDuringAPassIsNotClobbered() async throws {
        let key = topic("1").topicKey
        let a = try makeDevice(AppSnapshot(sessions: [session("1", summary: "S")]))
        let b = try makeDevice()
        await sync(a, b)
        a.app.setInstructions("Remote instructions", topicKey: key)
        await sync(a)

        // B fetches and computes the merge, then the user edits before it is applied.
        let modified = Array(server.records().values)
        await b.sync.engine.ingest(modified: modified, deleted: [])
        let plan = await b.sync.engine.plan(local: b.app.syncLocalState(), now: Date())
        XCTAssertEqual(plan.changes.sessions.count, 1)
        b.app.setKept(true, topicKey: key)
        let skipped = b.app.applyRemote(plan.changes)
        XCTAssertEqual(skipped, [SyncRecord.recordKey(kind: .session, id: key)])
        XCTAssertEqual(b.app.sessions[key]?.kept, true)
        XCTAssertEqual(b.app.sessions[key]?.instructions, "")

        // The next pass merges both edits.
        await sync(b, a)
        for device in [a, b] {
            XCTAssertEqual(device.app.sessions[key]?.kept, true)
            XCTAssertEqual(device.app.sessions[key]?.instructions, "Remote instructions")
        }
    }

    /// The mirror folder grows without limit, so `AppModel.init` must not read
    /// it: files taken away right after a launch were never seen.
    func testLaunchReadsNoMirrorFile() async throws {
        let a = try makeDevice(AppSnapshot(sessions: [session("1", summary: "S1"), session("2", summary: "S2")]))
        await sync(a)
        let read = await relaunch(a).sync.engine.mirror.count
        XCTAssertEqual(read, server.records().count, "the seeded mirror is readable")

        let relaunched = relaunch(a)
        // No suspension since the launch: nothing ran on the engine yet.
        try FileManager.default.removeItem(at: CloudSyncFiles(directory: a.directory).mirror)
        let atLaunch = await relaunched.sync.engine.mirror.count
        XCTAssertEqual(atLaunch, 0)
    }

    /// A device joining receives every answer at once: each costs one lookup,
    /// so a record's id is read once, not once per incoming answer.
    func testReceivingManyAnswersReadsEachLocalIDOnce() {
        final class Reads { var count = 0 }
        struct Record: Equatable {
            let name: String
            let reads: Reads
            var id: String { reads.count += 1; return name }
            static func == (a: Record, b: Record) -> Bool { a.name == b.name }
        }
        let reads = Reads()
        let local = (0..<100).map { Record(name: "local-\($0)", reads: reads) }
        let changes = (0..<5_000).map {
            SyncRecordChange(id: "new-\($0)", expected: nil, value: Record(name: "new-\($0)", reads: reads))
        }
        var skipped: Set<String> = []
        let applied = AppModel.applying(changes, to: local, kind: .run, id: \.id, skipped: &skipped)
        XCTAssertEqual(applied.count, 5_100)
        XCTAssertTrue(skipped.isEmpty)
        XCTAssertEqual(reads.count, local.count)
    }

    /// A delete made just before the app is killed keeps its real time: an
    /// edit made elsewhere after it wins, however late the next pass runs.
    func testDeletionLogSurvivesARelaunch() async throws {
        let base = SyncCoding.stamp(Date())
        let a = try makeDevice(AppSnapshot(forums: [Forum(siteURL: site, kind: .discourse, name: "Example"), Forum(siteURL: other, kind: .discourse, name: "Other")]))
        let b = try makeDevice()
        a.sync.clock = { base }
        b.sync.clock = { base }
        await sync(a, b)

        a.sync.clock = { base.addingTimeInterval(100) }
        a.app.removeForum(a.app.forum(for: site)!, deleteData: false)
        a.app.removeForum(a.app.forum(for: other)!, deleteData: false)
        XCTAssertEqual(Set(a.sync.deletionLog.keys), [
            SyncRecord.recordKey(kind: .forum, id: site), SyncRecord.recordKey(kind: .forum, id: other)
        ])
        // Killed before any pass. Meanwhile B pins one of them.
        b.sync.clock = { base.addingTimeInterval(200) }
        b.app.pin(b.app.forum(for: site)!)
        await sync(b)

        let relaunched = relaunch(a)
        XCTAssertEqual(relaunched.sync.deletionLog.count, 2)
        relaunched.sync.clock = { base.addingTimeInterval(24 * 60 * 60) }
        await sync(relaunched, b, relaunched)
        // The pin (t+200) is newer than the delete (t+100): it stays everywhere.
        XCTAssertEqual(relaunched.app.forum(for: site)?.isPinned, true)
        XCTAssertEqual(b.app.forum(for: site)?.isPinned, true)
        // The untouched one is deleted everywhere.
        XCTAssertNil(relaunched.app.forum(for: other))
        XCTAssertNil(b.app.forum(for: other))
        XCTAssertTrue(relaunched.sync.deletionLog.isEmpty)
        let sent = await writes { await sync(relaunched, b) }
        XCTAssertEqual(sent, 0)
    }

    func testPrunedSessionIsNotDeletedRemotelyOrReimportedUntilItChanges() async throws {
        let key = topic("1").topicKey
        let a = try makeDevice(AppSnapshot(sessions: [session("1", summary: "S1")]))
        let b = try makeDevice()
        await sync(a, b)

        // A prunes (no tombstone): B keeps it, A does not get it back.
        a.app.deleteSession(topicKey: key)
        XCTAssertTrue(a.sync.notePruned(kind: .session, ids: [key]))
        XCTAssertTrue(a.sync.deletionLog.isEmpty)
        await sync(a, b, a, b, a)
        XCTAssertNil(a.app.sessions[key])
        XCTAssertNotNil(b.app.sessions[key])
        XCTAssertNil(server.records()[name(.session, key)]?.deletedAt)
        XCTAssertEqual(a.sync.lastPassQueued, 0)

        // B changes it: now it is news for A.
        b.app.setKept(true, topicKey: key)
        await sync(b, a)
        XCTAssertEqual(a.app.sessions[key]?.kept, true)
    }

    func testRemovedForumDeletedRunAndUnwatchedTopicDisappearElsewhere() async throws {
        let goal = run(goal: "Goal")
        let a = try makeDevice(AppSnapshot(
            agentRuns: [goal],
            watchedTopics: [watched("1", posts: 3)],
            forums: [Forum(siteURL: site, kind: .discourse, name: "Example"), Forum(siteURL: other, kind: .discourse, name: "Other")]
        ))
        let b = try makeDevice()
        await sync(a, b)
        XCTAssertEqual(b.app.forums.count, 2)
        XCTAssertEqual(b.app.agentRuns.count, 1)

        a.sync.clock = { Date().addingTimeInterval(5) }
        a.app.removeForum(a.app.forum(for: other)!, deleteData: false)
        a.app.deleteAgentRun(id: goal.id)
        a.app.unwatch(topicKey: topic("1").topicKey)
        await sync(a, b)
        XCTAssertEqual(b.app.forums.map(\.siteURL), [site])
        XCTAssertTrue(b.app.agentRuns.isEmpty)
        XCTAssertTrue(b.app.watchedTopics.isEmpty)
    }

    /// A tab closed, reopened and closed again files its answer, takes it back and files it again, with the same id.
    func testAnAnswerFiledAgainAfterItsDeleteComesBackElsewhere() async throws {
        let first = run(goal: "Goal")
        let a = try makeDevice(AppSnapshot(agentRuns: [first]))
        let b = try makeDevice()
        await sync(a, b)
        a.app.deleteAgentRun(id: first.id)
        await sync(a, b)
        XCTAssertTrue(b.app.agentRuns.isEmpty)

        XCTAssertNotNil(a.app.saveAgentAnswer(BrowserAgentAnswer(
            question: "Goal", text: String(repeating: "A long answer sentence. ", count: 10), shapes: [], provider: .ollama,
            model: "m", origin: .typed, pageURL: "https://news.example.org/1", startedAt: first.createdAt, runID: first.id
        )))
        await sync(a, b, a)
        XCTAssertEqual(a.app.agentRuns.map(\.id), [first.id])
        XCTAssertEqual(b.app.agentRuns.map(\.id), [first.id])
    }

    func testRunningRunStaysOnItsDevice() async throws {
        var running = run(goal: "Still running")
        running.result = nil
        let a = try makeDevice(AppSnapshot(agentRuns: [run(goal: "Done")]))
        await sync(a)
        // Not restorable (no activity record): init marks it cancelled — so
        // check the rule with a pure plan instead.
        let state = SyncLocalState(settings: AppSettings(), sessions: [:], runs: [running], watched: [], forums: [])
        let plan = await a.sync.engine.plan(local: state, remote: .init(), now: Date())
        XCTAssertNil(plan.operations[SyncRecord.recordKey(kind: .run, id: running.id.uuidString)])
        XCTAssertNil(server.records()[name(.run, running.id.uuidString)])

        // Nor does a remote delete take it away while it runs here.
        a.app.replaceSyncedData(sessions: [:], agentRuns: [running], watchedTopics: [], forums: [])
        let skipped = a.app.applyRemote(SyncChanges(runs: [.init(id: running.id.uuidString, expected: running, value: nil)]))
        XCTAssertEqual(skipped, [SyncRecord.recordKey(kind: .run, id: running.id.uuidString)])
        XCTAssertEqual(a.app.agentRuns, [running])
    }

    func testTombstonesAreDeletedFromTheServerAfterSixtyDays() async throws {
        let a = try makeDevice(AppSnapshot(forums: [Forum(siteURL: site, kind: .discourse, name: "Example")]))
        await sync(a)
        a.app.removeForum(a.app.forums[0], deleteData: false)
        await sync(a)
        XCTAssertNotNil(server.records()[name(.forum, site)]?.deletedAt)
        a.sync.clock = { Date().addingTimeInterval(61 * 24 * 60 * 60) }
        // Back after 61 days: re-list first, then collect the tombstone.
        await sync(a, a)
        XCTAssertNil(server.records()[name(.forum, site)])
        let sent = await writes { await sync(a) }
        XCTAssertEqual(sent, 0)
    }

    /// A device away for longer than tombstones live doesn't bring back
    /// what was deleted meanwhile — unless it changed it itself.
    func testDeviceAwayLongerThanTombstonesLiveDoesNotResurrectDeletes() async throws {
        let third = "https://third.example.net"
        let a = try makeDevice(AppSnapshot(forums: [
            Forum(siteURL: site, kind: .discourse, name: "Example"), Forum(siteURL: other, kind: .discourse, name: "Other"), Forum(siteURL: third, kind: .discourse, name: "Third")
        ]))
        let b = try makeDevice()
        await sync(a, b)
        XCTAssertEqual(b.app.forums.count, 3)

        // A deletes two forums; B is away (no syncs) and pins one of them.
        a.sync.clock = { Date().addingTimeInterval(5) }
        a.app.removeForum(a.app.forum(for: site)!, deleteData: false)
        a.app.removeForum(a.app.forum(for: other)!, deleteData: false)
        await sync(a)
        b.app.pin(b.app.forum(for: other)!)
        // 61 days later the tombstones are gone.
        a.sync.clock = { Date().addingTimeInterval(61 * 24 * 60 * 60) }
        await sync(a, a)
        XCTAssertNil(server.records()[name(.forum, site)])
        XCTAssertNil(server.records()[name(.forum, other)])

        // B's change token expired meanwhile: it only sees what is there now.
        b.transport.start(state: nil)
        b.sync.clock = { Date().addingTimeInterval(61 * 24 * 60 * 60 + 60) }
        await sync(b, b, a)
        XCTAssertNil(b.app.forum(for: site), "unchanged on B: deleted, not re-uploaded")
        XCTAssertNil(server.records()[name(.forum, site)])
        XCTAssertEqual(b.app.forum(for: other)?.isPinned, true, "changed on B: kept")
        XCTAssertEqual(a.app.forum(for: other)?.isPinned, true)
        XCTAssertNotNil(b.app.forum(for: third))
        let sent = await writes { await sync(b, a) }
        XCTAssertEqual(sent, 0)
    }

    /// A record missing from the server on a recently synced device isn't a
    /// delete (its tombstone would still be there): it is uploaded again.
    func testMissingRecordOnARecentDeviceIsUploadedAgain() async throws {
        let a = try makeDevice(AppSnapshot(forums: [Forum(siteURL: site, kind: .discourse, name: "Example")]))
        await sync(a)
        server.removeRecord(name(.forum, site))
        await sync(a)
        XCTAssertNotNil(a.app.forum(for: site))
        XCTAssertNotNil(server.records()[name(.forum, site)])
    }

    /// A record whose save failed is never taken as deleted elsewhere later.
    func testFailedSaveIsRetriedAndNeverTakenAsADelete() async throws {
        let a = try makeDevice(AppSnapshot(forums: [Forum(siteURL: site, kind: .discourse, name: "Example")]))
        await sync(a)
        a.app.recordVisit(siteURL: other, kind: .discourse, name: "Other", iconURL: nil)
        server.failsSaves = true
        await sync(a)
        guard case .error = a.sync.status else { return XCTFail("status \(a.sync.status)") }
        XCTAssertNil(server.records()[name(.forum, other)])

        // Much later (the last pass is old), saves work again.
        server.failsSaves = false
        a.sync.clock = { Date().addingTimeInterval(61 * 24 * 60 * 60) }
        await sync(a, a)
        XCTAssertNotNil(a.app.forum(for: other))
        XCTAssertNotNil(server.records()[name(.forum, other)])
        XCTAssertEqual(a.sync.status, .upToDate)
    }

    /// Joining a zone that has an old tombstone for a record this device
    /// used after the delete keeps it; one it hasn't touched since is deleted.
    func testJoiningKeepsRecordsUsedAfterAnOldDelete() async throws {
        let base = SyncCoding.stamp(Date()).addingTimeInterval(-3 * 24 * 60 * 60)
        let a = try makeDevice(AppSnapshot(forums: [
            Forum(siteURL: site, kind: .discourse, name: "Example", addedAt: base.addingTimeInterval(-9000)),
            Forum(siteURL: other, kind: .discourse, name: "Other", addedAt: base.addingTimeInterval(-9000))
        ]))
        a.sync.clock = { base }
        await sync(a)
        a.app.removeForum(a.app.forum(for: site)!, deleteData: false)
        a.app.removeForum(a.app.forum(for: other)!, deleteData: false)
        await sync(a)

        let b = try makeDevice(AppSnapshot(forums: [
            Forum(siteURL: site, kind: .discourse, name: "Example", addedAt: base.addingTimeInterval(-7200), lastVisitedAt: base.addingTimeInterval(3600)),
            Forum(siteURL: other, kind: .discourse, name: "Other", addedAt: base.addingTimeInterval(-7200), lastVisitedAt: base.addingTimeInterval(-3600))
        ]))
        await sync(b, a)
        XCTAssertNotNil(b.app.forum(for: site), "visited after the delete: kept")
        XCTAssertNotNil(a.app.forum(for: site))
        XCTAssertNil(b.app.forum(for: other), "not used since the delete: deleted")
        XCTAssertNil(a.app.forum(for: other))
        let sent = await writes { await sync(b, a) }
        XCTAssertEqual(sent, 0)
    }

    /// A device whose clock runs a day ahead doesn't keep winning: an edit
    /// made after seeing its change beats it.
    func testClockAheadDoesNotBeatLaterEdits() async throws {
        let a = try makeDevice(AppSnapshot(forums: [Forum(siteURL: site, kind: .discourse, name: "Example")]))
        let b = try makeDevice()
        await sync(a, b)
        a.sync.clock = { Date().addingTimeInterval(24 * 60 * 60) }
        a.app.pin(a.app.forum(for: site)!)
        await sync(a, b)
        XCTAssertEqual(b.app.forum(for: site)?.isPinned, true)
        b.app.unpin(b.app.forum(for: site)!)
        await sync(b, a)
        XCTAssertEqual(a.app.forum(for: site)?.isPinned, false)
        XCTAssertEqual(b.app.forum(for: site)?.isPinned, false)
        let sent = await writes { await sync(a, b) }
        XCTAssertEqual(sent, 0)
    }

    /// A new device offline at first launch: the failed fetch doesn't look
    /// like an empty zone, so nothing is sent, and once online it adopts the
    /// cloud's settings instead of overwriting them with its defaults.
    func testOfflineJoinSendsNothingAndDoesNotClobberTheCloud() async throws {
        let a = try makeDevice(AppSnapshot(forums: [Forum(siteURL: site, kind: .discourse, name: "Example")]))
        a.app.settings.systemPrompt = "Customized"
        a.app.flushPendingSaves()
        await sync(a)

        let b = try makeDevice(AppSnapshot(forums: [Forum(siteURL: other, kind: .discourse, name: "Other")]))
        b.transport.failsFetches = true
        let offline = await writes { await sync(b, b) }
        XCTAssertEqual(offline, 0)
        XCTAssertEqual(b.sync.status, .syncing)
        XCTAssertNil(b.app.forum(for: site))

        b.transport.failsFetches = false
        await sync(b, a)
        for device in [a, b] {
            XCTAssertEqual(device.app.settings.systemPrompt, "Customized")
            XCTAssertEqual(Set(device.app.forums.map(\.siteURL)), [site, other])
        }
    }

    /// A long-absent device whose re-listing fetch fails deletes nothing.
    func testFailedRelistingDeletesNothing() async throws {
        let third = "https://third.example.net"
        let a = try makeDevice(AppSnapshot(forums: [
            Forum(siteURL: site, kind: .discourse, name: "Example"), Forum(siteURL: other, kind: .discourse, name: "Other"), Forum(siteURL: third, kind: .discourse, name: "Third")
        ]))
        let b = try makeDevice()
        await sync(a, b)
        a.sync.clock = { Date().addingTimeInterval(5) }
        a.app.removeForum(a.app.forum(for: site)!, deleteData: false)
        await sync(a)
        a.sync.clock = { Date().addingTimeInterval(61 * 24 * 60 * 60) }
        await sync(a, a)
        XCTAssertNil(server.records()[name(.forum, site)])

        b.transport.start(state: nil) // change token expired
        b.sync.clock = { Date().addingTimeInterval(61 * 24 * 60 * 60 + 60) }
        await sync(b) // notices the long absence, starts re-listing
        b.transport.failsFetches = true
        await sync(b, b)
        XCTAssertEqual(b.app.forums.count, 3, "an incomplete listing deletes nothing")
        let before = server.writes
        b.transport.failsFetches = false
        await sync(b)
        XCTAssertNil(b.app.forum(for: site))
        XCTAssertNotNil(b.app.forum(for: other))
        XCTAssertNotNil(b.app.forum(for: third))
        XCTAssertEqual(server.writes, before)
        XCTAssertNil(server.records()[name(.forum, site)])
    }

    // MARK: Zone and account events

    func testPurgedZoneIsRecreatedAndReuploadedWithoutDuplicates() async throws {
        let a = try makeDevice(AppSnapshot(
            sessions: [session("1", summary: "S")],
            forums: [Forum(siteURL: site, kind: .discourse, name: "Example")]
        ))
        let b = try makeDevice(AppSnapshot(forums: [Forum(siteURL: other, kind: .discourse, name: "Other")]))
        await sync(a, b, a)
        let count = server.records().count
        XCTAssertEqual(count, 4) // settings, session, two forums

        // The user deletes the app's iCloud data in Settings.
        server.deleteZone(reason: .purged)
        await sync(a)
        XCTAssertTrue(server.zone("user-1").exists)
        XCTAssertEqual(server.records().count, count)
        await sync(b, a)
        XCTAssertEqual(server.records().count, count)
        for device in [a, b] {
            XCTAssertEqual(device.app.sessions.count, 1)
            XCTAssertEqual(Set(device.app.forums.map(\.siteURL)), [site, other])
            XCTAssertTrue(device.sync.isEnabled)
        }
        let sent = await writes { await sync(a, b) }
        XCTAssertEqual(sent, 0)
    }

    func testEncryptedDataResetReuploads() async throws {
        let a = try makeDevice(AppSnapshot(forums: [Forum(siteURL: site, kind: .discourse, name: "Example")]))
        await sync(a)
        server.deleteZone(reason: .encryptedDataReset)
        await sync(a)
        XCTAssertNotNil(server.records()[name(.forum, site)])
        XCTAssertEqual(a.sync.status, .upToDate)
    }

    func testDeleteCloudDataRemovesTheZoneKeepsLocalDataAndStopsOtherDevices() async throws {
        let a = try makeDevice(AppSnapshot(sessions: [session("1", summary: "S")]))
        let b = try makeDevice(AppSnapshot(forums: [Forum(siteURL: other, kind: .discourse, name: "Other")]))
        await sync(a, b, a)

        try await a.sync.deleteCloudData()
        XCTAssertFalse(server.zone("user-1").exists)
        XCTAssertTrue(server.records().isEmpty)
        XCTAssertFalse(a.sync.isEnabled)
        XCTAssertEqual(a.sync.status, .off)
        XCTAssertEqual(a.app.sessions.count, 1)
        XCTAssertEqual(a.app.forums.count, 1)

        // B learns about it on its next fetch: it stops too (not re-uploading
        // what the user just deleted) and keeps its data.
        await sync(b)
        XCTAssertFalse(b.sync.isEnabled)
        XCTAssertEqual(b.sync.status, .off)
        XCTAssertTrue(server.records().isEmpty)
        XCTAssertEqual(b.app.sessions.count, 1)

        // Turning it back on uploads this device's data again.
        b.sync.setEnabled(true)
        await sync(b)
        XCTAssertEqual(b.sync.status, .upToDate)
        XCTAssertEqual(server.records().count, 3) // settings, session, forum
    }

    func testSignOutKeepsLocalDataAndSendsNothingUntilSignIn() async throws {
        let key = topic("1").topicKey
        let a = try makeDevice(AppSnapshot(sessions: [session("1", summary: "S")]))
        await sync(a)
        await a.transport.signOut()
        XCTAssertEqual(a.sync.status, .noAccount)
        XCTAssertFalse(a.transport.isRunning)
        XCTAssertEqual(a.app.sessions.count, 1)

        a.app.setKept(true, topicKey: key)
        let sent = await writes { await sync(a) }
        XCTAssertEqual(sent, 0)
        XCTAssertEqual(a.sync.status, .noAccount)

        // Signing in again (CKAccountChanged) joins and uploads the edit.
        a.transport.user = "user-1"
        a.transport.onAccountChanged?()
        await sync(a)
        XCTAssertEqual(a.sync.status, .upToDate)
        XCTAssertEqual(server.records().count, 2)
        let record = try XCTUnwrap(serverPlaintexts()[name(.session, key)])
        XCTAssertTrue(record.contains("\"kept\":true"))
    }

    func testAccountSwitchUploadsToTheNewAccountWithoutDuplicates() async throws {
        let a = try makeDevice(AppSnapshot(
            sessions: [session("1", summary: "S")],
            forums: [Forum(siteURL: site, kind: .discourse, name: "Example")]
        ))
        await sync(a)
        let firstAccount = server.records("user-1")
        XCTAssertEqual(firstAccount.count, 3)

        await a.transport.switchAccount(to: "user-2")
        await sync(a, a)
        XCTAssertEqual(server.records("user-2").count, 3)
        XCTAssertEqual(server.records("user-1"), firstAccount, "the old account is untouched")
        XCTAssertEqual(a.app.sessions.count, 1)
        XCTAssertEqual(a.sync.status, .upToDate)

        // And back: the first account's records are merged, not duplicated.
        await a.transport.switchAccount(to: "user-1")
        await sync(a, a)
        XCTAssertEqual(server.records("user-1").count, 3)
        XCTAssertEqual(a.app.sessions.count, 1)
        let sent = await writes { await sync(a) }
        XCTAssertEqual(sent, 0)
    }

    func testNoAccountThenSignInStartsSyncing() async throws {
        let a = try makeDevice(AppSnapshot(forums: [Forum(siteURL: site, kind: .discourse, name: "Example")]), user: nil)
        await sync(a)
        XCTAssertEqual(a.sync.status, .noAccount)
        XCTAssertTrue(server.records().isEmpty)
        a.transport.user = "user-1"
        a.transport.onAccountChanged?()
        await sync(a)
        XCTAssertEqual(a.sync.status, .upToDate)
        XCTAssertNotNil(server.records()[name(.forum, site)])
    }

    func testRestrictedAccountReportsRestricted() async throws {
        let a = try makeDevice()
        a.transport.statusOverride = .restricted
        await a.sync.start()
        XCTAssertEqual(a.sync.status, .restricted)
        a.transport.statusOverride = .temporarilyUnavailable
        await a.sync.start()
        guard case .unavailable = a.sync.status else { return XCTFail("status \(a.sync.status)") }
    }

    // MARK: On / off

    func testSetEnabledFalseStopsSendingAndTrueJoinsAgain() async throws {
        let suite = "cloud-sync-tests-\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        addTeardownBlock { UserDefaults().removePersistentDomain(forName: suite) }
        let key = topic("1").topicKey
        let a = try makeDevice(AppSnapshot(sessions: [session("1", summary: "S")]), defaults: defaults)
        XCTAssertTrue(a.sync.isEnabled, "on by default")
        await sync(a)

        a.sync.setEnabled(false)
        XCTAssertEqual(a.sync.status, .off)
        XCTAssertEqual(defaults.object(forKey: CloudSyncController.enabledKey) as? Bool, false)
        a.app.setKept(true, topicKey: key)
        let sent = await writes { await sync(a) }
        XCTAssertEqual(sent, 0)
        XCTAssertEqual(a.app.sessions[key]?.kept, true)

        // The flag is per device and survives a relaunch.
        a.app.flushPendingSaves()
        let relaunched = launch(directory: a.directory, providerKeys: a.providerKeys, defaults: defaults)
        XCTAssertFalse(relaunched.sync.isEnabled)
        XCTAssertEqual(relaunched.sync.status, .off)

        relaunched.sync.setEnabled(true)
        await sync(relaunched)
        XCTAssertEqual(relaunched.sync.status, .upToDate)
        let record = try XCTUnwrap(serverPlaintexts()[name(.session, key)])
        XCTAssertTrue(record.contains("\"kept\":true"))
    }

    func testWithoutATransportSyncIsUnavailable() {
        let sync = CloudSyncController(transport: nil, files: nil, defaults: nil, schedulesAutomatically: false)
        XCTAssertEqual(sync.status, .unavailable(CloudSyncController.unsignedBuildReason))
        XCTAssertEqual(CloudSyncController.unsignedBuildReason, "This build doesn't include iCloud")
        sync.setEnabled(false)
        XCTAssertEqual(sync.status, .off)
        sync.setEnabled(true)
        XCTAssertEqual(sync.status, .unavailable(CloudSyncController.unsignedBuildReason))
    }

    /// The Settings switch shows off and disabled without a transport, but the
    /// stored preference survives for a CloudKit build.
    func testWithoutATransportThePreferenceIsKeptButTheSwitchIsOff() {
        let suite = "cloudsync-no-transport-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }
        let sync = CloudSyncController(transport: nil, files: nil, defaults: defaults, schedulesAutomatically: false)
        XCTAssertTrue(sync.isEnabled, "On by default; the preference is kept.")
        XCTAssertNil(sync.transport)
        XCTAssertFalse(SyncPageState.switchIsOn(sync: sync))
        XCTAssertFalse(SyncPageState.switchIsEnabled(sync: sync))
    }

    // MARK: Payloads

    func testRecordNamesAreASCIIHashesAndIDsStayEncrypted() async throws {
        let unicodeSite = "https://форум.example.com"
        let a = try makeDevice(AppSnapshot(forums: [Forum(siteURL: unicodeSite, kind: .discourse, name: "Unicode")]))
        await sync(a)
        for (recordName, record) in server.records() {
            XCTAssertTrue(recordName.allSatisfy { $0.isASCII && ($0.isHexDigit || $0.isLetter) }, recordName)
            XCTAssertLessThanOrEqual(recordName.count, 40)
            XCTAssertEqual(record.formatVersion, CloudRecord.formatVersion)
        }
        let record = try XCTUnwrap(server.records()[name(.forum, unicodeSite)])
        XCTAssertEqual(record.kind, "forum")
        XCTAssertNil(record.deletedAt)
        XCTAssertTrue(String(decoding: try SyncPayload.canonical(from: record.payload), as: UTF8.self).contains(unicodeSite))
    }

    func testBigAgentRunRoundTripsCompressed() async throws {
        var big = run(goal: "Big run", steps: 200)
        let date = big.createdAt
        big.transcript = (0..<400).map {
            ChatMessage(role: $0 % 2 == 0 ? .user : .assistant, content: String(repeating: "Observation \($0) ✓ 日本語 ", count: 150), createdAt: date)
        }
        big.followUps = [ChatMessage(role: .user, content: "Follow-up?", createdAt: date), ChatMessage(role: .assistant, content: "Yes.", createdAt: date)]
        big.topicIDs = (0..<30).map(String.init)
        let a = try makeDevice(AppSnapshot(agentRuns: [big]))
        let b = try makeDevice()
        await sync(a, b)
        let received = try XCTUnwrap(b.app.agentRuns.first { $0.id == big.id })
        XCTAssertEqual(try canonical(received), try canonical(a.app.agentRuns.first { $0.id == big.id }!))
        XCTAssertEqual(received.transcript.count, 400)
        XCTAssertEqual(received.steps.count, 200)
        let payload = try XCTUnwrap(server.records()[name(.run, big.id.uuidString)]?.payload)
        XCTAssertEqual(payload.first, UInt8(ascii: "Z"), "compressed")
        XCTAssertLessThan(payload.count, SyncPayload.maxBytes)
        let sent = await writes { await sync(a, b) }
        XCTAssertEqual(sent, 0)
    }

    /// A run too big for one record even compressed keeps its goal message
    /// and the newest transcript messages; the device that ran it keeps all.
    func testHugeAgentRunIsTruncatedDeterministically() async throws {
        var huge = run(goal: "Huge run")
        let date = huge.createdAt
        let goalMessage = ChatMessage(role: .user, content: "GOAL", createdAt: date)
        huge.transcript = [goalMessage] + (0..<300).map { index in
            // Random text barely compresses.
            let text = (0..<280).map { _ in UUID().uuidString }.joined()
            return ChatMessage(role: index % 2 == 0 ? .assistant : .user, content: "#\(index) " + text, createdAt: date)
        }
        let a = try makeDevice(AppSnapshot(agentRuns: [huge]))
        let b = try makeDevice()
        await sync(a, b)
        let received = try XCTUnwrap(b.app.agentRuns.first { $0.id == huge.id })
        XCTAssertLessThan(received.transcript.count, huge.transcript.count)
        XCTAssertGreaterThan(received.transcript.count, 1)
        XCTAssertEqual(received.transcript.first, goalMessage)
        XCTAssertEqual(received.transcript.last, huge.transcript.last)
        XCTAssertEqual(received.answer, huge.answer)
        XCTAssertEqual(a.app.agentRuns.first { $0.id == huge.id }?.transcript.count, 301, "the original stays whole")
        let payload = try XCTUnwrap(server.records()[name(.run, huge.id.uuidString)]?.payload)
        XCTAssertLessThanOrEqual(payload.count, SyncPayload.maxBytes)
        let sent = await writes { await sync(a, b, a) }
        XCTAssertEqual(sent, 0)
    }

    func testUnreadableRecordsAreSkippedWithAnErrorAndLeftAlone() async throws {
        let key = topic("1").topicKey
        let a = try makeDevice(AppSnapshot(sessions: [session("1", summary: "S")]))
        await sync(a)
        server.inject(CloudRecord(recordName: "deadbeef", kind: "session", deletedAt: nil, payload: Data("not a sync record".utf8), systemFields: nil))
        // A session's payload stored under the watched-topic name for the
        // same key is refused (a record is bound to its name).
        let sessionRecord = try XCTUnwrap(server.records()[name(.session, key)])
        server.inject(CloudRecord(
            recordName: name(.watched, key), kind: "watched", deletedAt: nil,
            payload: sessionRecord.payload, systemFields: nil
        ))

        let b = try makeDevice()
        await sync(b)
        guard case .error = b.sync.status else { return XCTFail("status \(b.sync.status)") }
        XCTAssertEqual(b.app.sessions[key]?.summary, "S")
        XCTAssertTrue(b.app.watchedTopics.isEmpty)
        XCTAssertEqual(server.records()["deadbeef"]?.payload, Data("not a sync record".utf8))
    }

    /// 500 sessions with chats: time per sync, and nothing sent once converged.
    func testFiveHundredSessionsConverge() async throws {
        // Kept, so the 40-summary cap (which archives the rest, HistoryArchive) leaves all 500 for the sync to move.
        let sessions = (0..<500).map { index in
            var value = session("\(index)", summary: String(repeating: "Summary line \(index). ", count: 60), chat: ["Question \(index)?", String(repeating: "Answer. ", count: 80)])
            value.kept = true
            return value
        }
        let a = try makeDevice(AppSnapshot(sessions: sessions))
        let b = try makeDevice()
        func timed(_ device: Device) async -> TimeInterval {
            let start = Date()
            await device.sync.performSync()
            return Date().timeIntervalSince(start)
        }
        let upload = await timed(a)
        let join = await timed(b)
        XCTAssertEqual(b.app.sessions.count, 500)
        _ = await timed(a)
        let before = server.writes
        let idle = await timed(b)
        XCTAssertEqual(server.writes, before)
        let relaunched = relaunch(b)
        let relaunch = await timed(relaunched)
        XCTAssertEqual(server.writes, before)
        print("CloudSync 500 sessions: upload \(upload)s, join \(join)s, idle \(idle)s, relaunch \(relaunch)s")
        XCTAssertLessThan(idle, 5)
        XCTAssertLessThan(join, 20)
    }

    func testMergeIsCommutative() {
        let t1 = Date(timeIntervalSince1970: 1_000), t2 = Date(timeIntervalSince1970: 2_000)
        let x = SyncRecord(kind: .watched, id: "w", fields: ["title": .string("A"), "knownPostCount": .int(5)], stamps: ["title": t1, "knownPostCount": t2])
        let y = SyncRecord(kind: .watched, id: "w", fields: ["title": .string("B"), "knownPostCount": .int(9)], stamps: ["title": t2, "knownPostCount": t1])
        let z = SyncRecord.tombstone(kind: .watched, id: "w", deletedAt: Date(timeIntervalSince1970: 1_500))
        XCTAssertEqual(SyncMerge.merge(x, y), SyncMerge.merge(y, x))
        XCTAssertEqual(SyncMerge.merge(x, y).fields?["title"], .string("B"))
        XCTAssertEqual(SyncMerge.merge(x, y).fields?["knownPostCount"], .int(9))
        // A tombstone wins only over copies last changed before it.
        XCTAssertFalse(SyncMerge.merge(x, z).isTombstone)
        let old = SyncRecord(kind: .watched, id: "w", fields: ["title": .string("A")], stamps: ["title": t1])
        XCTAssertTrue(SyncMerge.merge(old, z).isTombstone)
        XCTAssertTrue(SyncMerge.merge(z, old).isTombstone)
    }

    // MARK: Forum kind

    /// The kind is a unit of the forum record: it syncs, and a build that does
    /// not know it keeps the forum untouched.
    func testForumKindSyncsAndAnUnknownKindIsKept() async throws {
        let a = try makeDevice(AppSnapshot(forums: [
            Forum(siteURL: site, kind: .discourse, name: "Example"),
            Forum(siteURL: other, kind: SiteKind("ghost"), name: "Other")
        ]))
        let b = try makeDevice()
        await sync(a, b, a, b)
        XCTAssertEqual(b.app.forum(for: site)?.kind, .discourse)
        XCTAssertEqual(b.app.forum(for: other)?.kind, SiteKind("ghost"))
        XCTAssertTrue(try serverPlaintexts()[name(.forum, other)]?.contains("\"ghost\"") ?? false)

        // A rename elsewhere merges without losing the kind.
        b.app.recordVisit(siteURL: other, kind: SiteKind("ghost"), name: "Renamed", iconURL: nil)
        await sync(b, a, b, a)
        XCTAssertEqual(a.app.forum(for: other)?.name, "Renamed")
        XCTAssertEqual(a.app.forum(for: other)?.kind, SiteKind("ghost"))
        XCTAssertEqual(server.records().count, 3)
    }

    /// A record written before kinds existed (an older app on another device)
    /// is still a forum: Discourse, not skipped and not deleted.
    func testRemoteForumRecordWithoutKindDecodesAsDiscourse() async throws {
        let t = Date(timeIntervalSince1970: floor(Date().timeIntervalSince1970 - 3600))
        let old = SyncRecord(
            kind: .forum, id: site,
            fields: ["siteURL": .string(site), "name": .string("Old record"), "isPinned": .bool(true), "pinOrder": .int(0)],
            stamps: ["siteURL": t, "name": t, "isPinned": t, "pinOrder": t]
        )
        server.inject(try CloudRecord(old, systemFields: nil))
        let b = try makeDevice()
        await sync(b, b)

        let forum = try XCTUnwrap(b.app.forum(for: site))
        XCTAssertEqual(forum.kind, .discourse)
        XCTAssertEqual(forum.name, "Old record")
        XCTAssertTrue(forum.isPinned)
        let stored = try XCTUnwrap(server.records()[name(.forum, site)])
        XCTAssertNil(stored.deletedAt, "no tombstone")
        XCTAssertEqual(b.sync.status, .upToDate)
    }

    /// A pinned ordinary site (kind `.web`, no built-in reader) round-trips through
    /// iCloud sync and unpinning on another device syncs back cleanly.
    func testPinnedWebSiteWithNoReaderSyncsRoundTrip() async throws {
        let webSite = "https://en.wikipedia.org"
        let a = try makeDevice(AppSnapshot(forums: [
            Forum(siteURL: webSite, kind: .web, name: "Wikipedia", isPinned: true, pinOrder: 0)
        ]))
        let b = try makeDevice()
        await sync(a, b, a, b)

        let synced = try XCTUnwrap(b.app.forum(for: webSite))
        XCTAssertEqual(synced.kind, .web)
        XCTAssertEqual(synced.name, "Wikipedia")
        XCTAssertTrue(synced.isPinned)
        XCTAssertFalse(synced.hasReader)
        XCTAssertNil(b.app.adapter(for: webSite))
        XCTAssertTrue(try serverPlaintexts()[name(.forum, webSite)]?.contains("\"web\"") ?? false)

        // Unpinning on B syncs back to A without losing the `.web` kind.
        b.app.unpin(synced)
        await sync(b, a, b, a)
        let afterUnpin = try XCTUnwrap(a.app.forum(for: webSite))
        XCTAssertEqual(afterUnpin.kind, .web)
        XCTAssertFalse(afterUnpin.isPinned)
    }

    func testMergeKeepsTheKindUnitWhenOneSideHasNone() {
        let t1 = Date(timeIntervalSince1970: 1_000), t2 = Date(timeIntervalSince1970: 2_000)
        let withKind = SyncRecord(kind: .forum, id: site, fields: ["name": .string("A"), "kind": .string("discourse")], stamps: ["name": t1, "kind": t1])
        let withoutKind = SyncRecord(kind: .forum, id: site, fields: ["name": .string("B")], stamps: ["name": t2])
        for merged in [SyncMerge.merge(withKind, withoutKind), SyncMerge.merge(withoutKind, withKind)] {
            XCTAssertEqual(merged.fields?["kind"], .string("discourse"))
            XCTAssertEqual(merged.fields?["name"], .string("B"))
        }
    }

    func testPayloadCodecRoundTrips() throws {
        let record = SyncRecord(kind: .forum, id: site, fields: ["name": .string("Example")], stamps: ["name": Date(timeIntervalSince1970: 1_000)])
        let small = try SyncPayload.encode(record)
        XCTAssertEqual(small.first, UInt8(ascii: "J"))
        XCTAssertEqual(try SyncPayload.decode(small).record, record)
        let bigRecord = SyncRecord(kind: .forum, id: site, fields: ["name": .string(String(repeating: "x", count: 300_000))], stamps: [:])
        let big = try SyncPayload.encode(bigRecord)
        XCTAssertEqual(big.first, UInt8(ascii: "Z"))
        XCTAssertEqual(try SyncPayload.decode(big).record, bigRecord)
        XCTAssertThrowsError(try SyncPayload.decode(Data("?".utf8)))
    }

    func testScriptKindRecordNameAndMerge() {
        let recordName = SyncRecord.recordName(kind: .script, id: "tidy-hn")
        XCTAssertEqual(recordName.count, 40)
        XCTAssertFalse(recordName.contains("tidy-hn"))

        let t1 = Date(timeIntervalSince1970: 1_000), t2 = Date(timeIntervalSince1970: 2_000)
        let older = SyncRecord(
            kind: .script, id: "tidy-hn",
            fields: ["content": .string("v1"), "enabledSeed": .bool(true)],
            stamps: ["content": t1, "enabledSeed": t1]
        )
        let newer = SyncRecord(
            kind: .script, id: "tidy-hn",
            fields: ["content": .string("v2"), "enabledSeed": .bool(true)],
            stamps: ["content": t2, "enabledSeed": t1]
        )
        XCTAssertEqual(SyncMerge.merge(older, newer), SyncMerge.merge(newer, older))
        XCTAssertEqual(SyncMerge.merge(older, newer).fields?["content"], .string("v2"))
    }
}
