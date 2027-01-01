import XCTest
@testable import WukongMind

/// The Recently Closed list after the app quits, and everything that must empty it, on disk too.
@MainActor
final class RecentlyClosedStoreTests: XCTestCase {
    private var directory: URL!
    private var savedRetention: Any?

    override func setUp() async throws {
        try await super.setUp()
        directory = FileManager.default.temporaryDirectory.appendingPathComponent("RecentlyClosedStoreTests-\(UUID().uuidString)", isDirectory: true)
        savedRetention = UserDefaults.standard.object(forKey: HistoryRetention.defaultsKey)
        UserDefaults.standard.removeObject(forKey: HistoryRetention.defaultsKey)
    }

    override func tearDown() async throws {
        UserDefaults.standard.set(savedRetention, forKey: HistoryRetention.defaultsKey)
        try? FileManager.default.removeItem(at: directory)
        try await super.tearDown()
    }

    private func launch() -> AppModel {
        let app = AppModel(
            store: PersistentStore(fileURL: directory.appendingPathComponent("state.json"), keys: InMemoryProviderKeyStore()),
            cloudSync: CloudSyncController(transport: nil, files: nil, defaults: nil, schedulesAutomatically: false),
            podcastDirectory: directory.appendingPathComponent("Podcasts", isDirectory: true),
            workspaceDirectory: directory.appendingPathComponent("Workspace", isDirectory: true),
            spotlightIndex: FakeSpotlightIndex(),
            topicActivityDonor: FakeTopicActivityDonor(),
            backgroundGrace: NoBackgroundGrace()
        )
        app.suppressesPersistence = false
        return app
    }

    /// Launches and waits until the list from disk is in.
    private func relaunch() async throws -> AppModel {
        let app = launch()
        let deadline = Date().addingTimeInterval(60)
        while !app.hasLoadedRecentlyClosed, Date() < deadline { await Task.yield(); try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertTrue(app.hasLoadedRecentlyClosed, "the list was never read")
        return app
    }

    @discardableResult
    private func close(_ address: String, prompt: String? = nil, in app: AppModel) throws -> String {
        let tab = try XCTUnwrap(app.tabs.openTab(inFront: false))
        tab.browser.simulatePageUpdateForTesting(url: try XCTUnwrap(URL(string: address)), title: address)
        if let prompt {
            let run = BrowserAgentRun(id: UUID(), prompt: prompt, toolCalls: [], assistantText: "Answer.",
                                      state: .completed(steps: 1, duration: 1), tokenUsage: .zero, startedAt: Date())
            tab.agentSession.restoreConversation(SavedAgentConversation(messages: [], runs: [run], tokenUsage: .zero, history: []))
        }
        XCTAssertTrue(app.closeTabWithUndo(id: tab.id))
        return tab.id
    }

    private func addresses(_ app: AppModel) -> [String] { app.recentlyClosed.compactMap { $0.savedTab.url?.absoluteString } }

    private func quit(_ app: AppModel) {
        app.flushPendingSaves()
    }

    private func plan(_ kinds: HistoryClearPlan.Kinds, from: Date = .distantPast, to: Date = Date()) -> HistoryClearPlan {
        HistoryClearPlan(from: from, to: to, kinds: kinds, visits: 0, itemKeys: [])
    }

    func testClosedTabsComeBackAfterAQuitWithTheirConversationAndAreGoneOnceReopened() async throws {
        var app = launch()
        try close("https://a.example.com/1", in: app)
        try close("https://b.example.com/2", prompt: "What is it?", in: app)
        _ = app.closeTabWithUndo(id: try XCTUnwrap(app.tabs.openTab(inFront: false)).id) // an empty tab is nothing to keep
        XCTAssertEqual(app.agentRuns.map(\.goal), ["What is it?"])
        quit(app)

        app = try await relaunch()
        XCTAssertEqual(addresses(app), ["https://b.example.com/2", "https://a.example.com/1"], "newest first")
        XCTAssertTrue(app.canReopenClosedTab)
        let new = try XCTUnwrap(app.tabs.openTab(inFront: false))
        XCTAssertFalse(app.recentlyClosed.contains { $0.savedTab.id == new.id }, "a new tab takes no closed tab's id")
        let tab = try XCTUnwrap(app.reopenNewestClosedTab())
        XCTAssertEqual(tab.agentSession.runs.map(\.prompt), ["What is it?"])
        XCTAssertEqual(app.agentRuns.map(\.goal), [], "the chat is in its tab again, not twice")
        quit(app)

        app = try await relaunch()
        XCTAssertEqual(addresses(app), ["https://a.example.com/1"])
    }

    func testTheListKeepsTenAcrossAQuitAndATabClosedBeforeTheListIsReadStaysFirst() async throws {
        var app = launch()
        for n in 1...11 { try close("https://a.example.com/\(n)", in: app) }
        quit(app)
        app = launch()
        XCTAssertFalse(app.hasLoadedRecentlyClosed, "launch itself reads nothing")
        try close("https://new.example.com/", in: app)
        app.finishLoadingRecentlyClosed()
        XCTAssertEqual(addresses(app), ["https://new.example.com/"] + (3...11).reversed().map { "https://a.example.com/\($0)" })
        quit(app)
        let files = try FileManager.default.contentsOfDirectory(atPath: directory.appendingPathComponent("RecentlyClosed").path)
        XCTAssertEqual(files.count, 10)
    }

    /// Each way of deleting data takes the entries it should from the list and from the disk, also when it comes
    /// before the list was read.
    func testEveryWayOfClearingAlsoClearsTheDisk() async throws {
        let all = ["https://chat.example.com/c", "https://b.example.com/2", "https://a.example.com/1"]
        let rows: [(String, @MainActor (AppModel) async -> Void, [String])] = [
            ("Clear Recently Closed", { $0.clearRecentlyClosed() }, []),
            ("all data", { $0.clearAllSavedData() }, []),
            ("browsing history, last hour", { await $0.clearHistory(self.plan(.pages, from: Date().addingTimeInterval(-3_600))) }, []),
            ("AI conversations", { await $0.clearHistory(self.plan(.ai)) }, Array(all.dropFirst())),
            ("AI conversations of an earlier time", { await $0.clearHistory(self.plan(.ai, to: .distantPast)) }, all),
            ("a clear cut off before these were closed", { await $0.clearHistory(self.plan(.all, to: .distantPast), record: self.directory.appendingPathComponent("r")) }, all),
            ("the site's history", { $0.forgetSite(siteURL: "https://a.example.com") }, Array(all.prefix(2))),
            ("a forum's base path", { $0.forgetSite(siteURL: "https://a.example.com/forum") }, all),
            ("the site's saved data", { $0.clearSavedData(forSiteURL: "https://b.example.com") }, [all[0], all[2]]),
        ]
        for (name, clear, left) in rows {
            for isRead in [true, false] {
                try? FileManager.default.removeItem(at: directory)
                var app = launch()
                try close(all[2], in: app)
                try close(all[1], in: app)
                try close(all[0], prompt: "Hello", in: app)
                quit(app)
                app = launch()
                if isRead { app.finishLoadingRecentlyClosed() }
                await clear(app)
                app.finishLoadingRecentlyClosed()
                XCTAssertEqual(addresses(app), left, "\(name), read: \(isRead)")
                quit(app)
                XCTAssertEqual(app.recentlyClosedStore.load().compactMap { $0.tab.url?.absoluteString }, left, "\(name) on disk, read: \(isRead)")
            }
        }
    }

    /// `state.json` cannot be read: nothing is saved, but what a person deletes must still leave the disk.
    func testClearingReachesTheDiskWhileTheStateFileCannotBeRead() async throws {
        let all = ["https://c.example.com/3", "https://b.example.com/2", "https://a.example.com/1"]
        let state = directory.appendingPathComponent("state.json")
        func permissions(_ value: Int) throws { try FileManager.default.setAttributes([.posixPermissions: value], ofItemAtPath: state.path) }
        let rows: [(String, @MainActor (AppModel) async -> Void, [String])] = [
            ("nothing", { _ in }, all),
            ("Clear Recently Closed", { $0.clearRecentlyClosed() }, []),
            ("browsing history", { await $0.clearHistory(self.plan(.pages)) }, []),
            ("the site's history", { $0.forgetSite(siteURL: "https://a.example.com") }, Array(all.prefix(2))),
            ("the site's saved data", { $0.clearSavedData(forSiteURL: "https://b.example.com") }, [all[0], all[2]]),
            ("what is older than now", { app in app.dropRecentlyClosed { $0.closedAt < Date() } }, []),
        ]
        for (name, clear, left) in rows {
            try? FileManager.default.removeItem(at: directory)
            var app = launch()
            for address in all.reversed() { try close(address, in: app) }
            quit(app)
            try permissions(0o000)
            app = launch()
            XCTAssertTrue(app.store.refusesSaves)
            await clear(app)
            XCTAssertEqual(app.recentlyClosedStore.load().compactMap { $0.tab.url?.absoluteString }, left, name)
            try permissions(0o600)
        }
    }

    /// History's dates lose their fraction of a second in `state.json`; an answer deleted there after a quit must still
    /// be known as the closed tab's answer, or closing the tab again files it again.
    func testAnAnswerDeletedFromHistoryAfterAQuitIsNotFiledAgain() async throws {
        let second = Date(timeIntervalSinceReferenceDate: Date().timeIntervalSinceReferenceDate.rounded(.down) - 60)
        func run(_ prompt: String, _ offset: Double) -> BrowserAgentRun {
            BrowserAgentRun(id: UUID(), prompt: prompt, toolCalls: [], assistantText: "Answer.", state: .completed(steps: 1, duration: 1),
                            tokenUsage: .zero, startedAt: second.addingTimeInterval(offset))
        }
        var app = launch()
        let tab = try XCTUnwrap(app.tabs.openTab(inFront: false))
        tab.browser.simulatePageUpdateForTesting(url: try XCTUnwrap(URL(string: "https://a.example.com/1")), title: "A")
        tab.agentSession.restoreConversation(SavedAgentConversation(
            messages: [], runs: [run("One", 0.3), run("Two", 0.7), run("Three", 5.6)], tokenUsage: .zero, history: []))
        XCTAssertTrue(app.closeTabWithUndo(id: tab.id))
        XCTAssertEqual(Set(app.agentRuns.map(\.goal)), ["One", "Two", "Three"])
        quit(app)

        // Nothing deleted: reopening and closing files nothing twice.
        app = try await relaunch()
        XCTAssertTrue(app.closeTabWithUndo(id: try XCTUnwrap(app.reopenNewestClosedTab()).id))
        XCTAssertEqual(app.agentRuns.map(\.goal).sorted(), ["One", "Three", "Two"])
        quit(app)

        var left: Set = ["One", "Two", "Three"]
        for deleted in ["Three", "One", "Two"] { // "One" and "Two" are of the same second
            app = try await relaunch()
            app.deleteAgentRun(id: try XCTUnwrap(app.agentRuns.first { $0.goal == deleted }).id)
            left.remove(deleted)
            quit(app)
            app = try await relaunch()
            XCTAssertTrue(app.closeTabWithUndo(id: try XCTUnwrap(app.reopenNewestClosedTab()).id))
            XCTAssertEqual(app.agentRuns.map(\.goal).sorted(), left.sorted(), "after \(deleted) was deleted")
            quit(app)
        }
    }

    func testKeepHistoryLimitAppliesToTheList() async throws {
        var app = launch()
        try close("https://old.example.com/", in: app)
        try close("https://new.example.com/", in: app)
        app.recentlyClosedStore.flush()
        var old = try XCTUnwrap(app.recentlyClosedStore.load().last)
        old.closedAt = Date().addingTimeInterval(-8 * 86_400)
        app.recentlyClosedStore.save(old)
        quit(app)

        app = launch()
        app.finishLoadingRecentlyClosed()
        XCTAssertEqual(app.recentlyClosed.count, 2, "Forever keeps it")
        await app.clearHistory(plan(.all, to: Date().addingTimeInterval(-7 * 86_400)), pruning: true)
        XCTAssertEqual(addresses(app), ["https://new.example.com/"], "the daily pass")
        app.recentlyClosedStore.save(old)
        quit(app)

        UserDefaults.standard.set(HistoryRetention.days7.rawValue, forKey: HistoryRetention.defaultsKey)
        app = launch()
        app.finishLoadingRecentlyClosed()
        XCTAssertEqual(addresses(app), ["https://new.example.com/"], "the limit at launch")
        quit(app)
        XCTAssertEqual(app.recentlyClosedStore.load().count, 1)
    }

    func testClearBrowsingDataIsNotEmptyWhileAClosedTabIsListed() throws {
        func sheet(_ closed: Int) -> ClearBrowsingDataPlan {
            ClearBrowsingDataPlan(boxes: .history, range: .lastHour, start: .distantPast, end: Date(), history: plan(.pages),
                                  runningWork: false, closedTabs: closed)
        }
        XCTAssertTrue(sheet(0).isEmpty)
        XCTAssertFalse(sheet(1).isEmpty)
        XCTAssertEqual(sheet(1).alertTitle, String(localized: "Clear recently closed tabs?"))
    }
}

private struct NoBackgroundGrace: BackgroundGracing {
    func begin(name: String, expiration: @escaping () -> Void) -> UIBackgroundTaskIdentifier { .invalid }
    func end(_ id: UIBackgroundTaskIdentifier) {}
}
