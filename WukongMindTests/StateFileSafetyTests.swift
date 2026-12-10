import Foundation
import XCTest
#if canImport(WukongMind)
@testable import WukongMind
#endif

/// A state.json that cannot be read keeps its bytes and the person is told. Edge cases:
/// - missing: an empty app, no alert, saves work;
/// - exists but the read fails: empty app, one alert, no save, no history index diff, tab sidecar files kept;
/// - readable again: the file wins whole (HistoryArchiveTests covers the archive half of this task);
/// - undecodable: copied aside, the alert names the copy; with no copy written, nothing may replace the file.
@MainActor
final class StateFileSafetyTests: XCTestCase {
    private var directory: URL!
    private var file: URL { directory.appendingPathComponent("state.json") }
    private let site = "https://forum.example.com"

    override func setUp() async throws {
        directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("StateFileSafetyTests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    override func tearDown() async throws {
        try permissions(0o700, directory)
        try? permissions(0o600, file)
        try? FileManager.default.removeItem(at: directory)
    }

    private func permissions(_ mode: Int, _ url: URL) throws {
        try FileManager.default.setAttributes([.posixPermissions: mode], ofItemAtPath: url.path)
    }

    private func store() -> PersistentStore {
        PersistentStore(fileURL: file, keys: InMemoryProviderKeyStore())
    }

    private func savedState() throws -> Data {
        var session = TopicSession(siteURL: site, topicID: "1", url: URL(string: "\(site)/t/1")!, title: "Topic 1")
        session.summary = "Saved summary"
        try store().save(AppSnapshot(sessions: [session]))
        return try Data(contentsOf: file)
    }

    private func use(_ app: AppModel) async {
        app.settings.hasCompletedOnboarding = true
        app.save()
        app.flushPendingSaves()
        await app.flushHistoryIndex()
    }

    func testAMissingFileIsAnEmptyAppThatSaves() async throws {
        let app = AppModel(store: store())
        XCTAssertEqual(app.errorQueue.map(\.message), [])
        await use(app)
        XCTAssertNoThrow(try Data(contentsOf: file))
    }

    func testAFileThatCannotBeReadKeepsItsBytesAndSaysSo() async throws {
        let original = try savedState()
        let sidecar = directory.appendingPathComponent("TabConversations/\(UUID().uuidString).json")
        try FileManager.default.createDirectory(at: sidecar.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data("{}".utf8).write(to: sidecar)
        try permissions(0o000, file)

        let app = AppModel(store: store())
        await use(app)

        try permissions(0o600, file)
        XCTAssertEqual(try Data(contentsOf: file), original)
        XCTAssertEqual(app.errorQueue.count, 1)
        XCTAssertTrue(app.errorQueue.first?.message.contains("Nothing was deleted.") == true, "\(app.errorQueue.map(\.message))")
        XCTAssertTrue(FileManager.default.fileExists(atPath: sidecar.path))
    }

    func testAnUnreadableSessionKeepsTheSavedThumbnail() async throws {
        _ = try savedState()
        try permissions(0o000, file)
        let app = AppModel(store: store())
        let tabID = app.tabs.currentTabID
        let thumbnail = directory.appendingPathComponent("TabSnapshots/\(tabID).jpg")
        try FileManager.default.createDirectory(at: thumbnail.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data("saved".utf8).write(to: thumbnail)
        app.tabs.closeTab(id: tabID)
        app.flushPendingSaves()
        XCTAssertEqual(try? Data(contentsOf: thumbnail), Data("saved".utf8))
    }

    /// The holder swaps models: the one it drops must not stay alive beside the new one.
    func testTheReplacedModelIsReleased() async throws {
        _ = try savedState()
        try permissions(0o000, file)
        var app: AppModel? = AppModel(store: store())
        try permissions(0o600, file)
        let reloaded = app?.reloadedIfReadable()
        XCTAssertNotNil(reloaded)
        weak let old = app
        app = nil
        for _ in 0..<100 where old != nil { try await Task.sleep(for: .milliseconds(50)) }
        XCTAssertNil(old)
    }

    func testAnUnreadableSessionLeavesTheHistoryIndexAlone() async throws {
        _ = try savedState()
        let first = AppModel(store: store())
        await use(first)
        let before = await first.historyStore().contents(from: .distantPast, to: .distantFuture)?.itemKeys
        XCTAssertEqual(before?.count, 1)
        try permissions(0o000, file)

        let app = AppModel(store: store())
        await use(app)
        await app.makeHistoryListModel().start() // opening History catches the index up on its own
        await app.flushHistoryIndex()
        let after = await app.historyStore().contents(from: .distantPast, to: .distantFuture)?.itemKeys
        XCTAssertEqual(after, before)
    }

    func testOnceReadableTheSavedFileWinsWhole() async throws {
        _ = try savedState()
        try permissions(0o000, file)
        let app = AppModel(store: store())
        XCTAssertNil(app.reloadedIfReadable(), "still unreadable")
        app.settings.hasCompletedOnboarding = true // done meanwhile, dropped
        try permissions(0o600, file)

        let reloaded = try XCTUnwrap(app.reloadedIfReadable())
        XCTAssertEqual(reloaded.errorQueue.map(\.message), [])
        XCTAssertEqual(reloaded.sessions.values.map(\.summary), ["Saved summary"])
        XCTAssertFalse(reloaded.settings.hasCompletedOnboarding)
        XCTAssertNil(reloaded.reloadedIfReadable())
        await use(reloaded)
        XCTAssertEqual(store().load().sessions.map(\.summary), ["Saved summary"])
    }

    func testAnUndecodableFileIsCopiedAsideAndThePersonIsToldTheName() async throws {
        let bad = Data(#"{"sessions":[{"topicID":1}]}"#.utf8)
        try bad.write(to: file)
        let app = AppModel(store: store())
        let copy = try XCTUnwrap(FileManager.default.contentsOfDirectory(atPath: directory.path)
            .first { $0.hasPrefix("state.unreadable-") })
        XCTAssertEqual(app.errorQueue.count, 1)
        XCTAssertTrue(app.errorQueue.first?.message.contains(copy) == true, "\(app.errorQueue.map(\.message))")
    }

    func testAnUndecodableFileWithNoCopyIsNeverReplaced() async throws {
        let bad = Data(#"{"sessions":[{"topicID":1}]}"#.utf8)
        try bad.write(to: file)
        try permissions(0o500, directory)   // the copy cannot be written
        let app = AppModel(store: store())
        try permissions(0o700, directory)
        await use(app)
        XCTAssertEqual(try Data(contentsOf: file), bad)
        XCTAssertEqual(app.errorQueue.count, 1)
    }
}
