import XCTest
@testable import WukongMind

/// Every way of deleting chats reaches the Agent's task records, which hold page text and whole requests.
@MainActor
final class TaskRecordClearingTests: XCTestCase {
    private let site = WordPressFixtureSite.siteURL
    private var directory = FileManager.default.temporaryDirectory
    private let longText = String(repeating: "A long answer sentence. ", count: 10)

    override func tearDown() {
        UserDefaults.standard.removeObject(forKey: HistoryRetention.defaultsKey)
        super.tearDown()
    }

    private func makeApp() throws -> AppModel {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent("wukong-records-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        addTeardownBlock { [directory] in try? FileManager.default.removeItem(at: directory) }
        let store = PersistentStore(fileURL: directory.appendingPathComponent("state.json"), keys: InMemoryProviderKeyStore())
        try store.save(AppSnapshot(forums: [Forum(siteURL: site, kind: .wordpress, name: "Example Blog")]))
        let app = AppModel(
            store: store, forumService: WordPressFixtureSite(commentCount: 1).service(), sites: SiteRegistry.standard,
            aiService: StateAIStub(), workspaceDirectory: directory.appendingPathComponent("ws", isDirectory: true)
        )
        var config = app.settings.configuration(for: .anthropic)
        config.apiKey = "key"
        app.settings.setConfiguration(config, for: .anthropic)
        app.settings.setModel(ModelSelection(provider: .anthropic, model: "claude-test"), for: .browserAgent)
        app.settings.aiConsent[AIProvider.anthropic.rawValue] = .allowed(Date())
        return app
    }

    private func results(_ id: String) -> URL { directory.appendingPathComponent("ws/results/\(id)", isDirectory: true) }

    /// A finished run's record with a saved result, last written at `date`.
    private func record(_ id: String, at date: Date, page: String = "https://news.example.org/a", question: String? = nil, earlier: [String] = [], in app: AppModel) async throws {
        let store = app.taskRecordStore
        await store.append(taskID: id, .task(
            prompt: "Ask \(id)", question: question, earlier: earlier, provider: "P", model: "m",
            stepLimit: 5, truncationLimit: 100, pageURL: page, time: date
        ))
        await store.touch(taskID: id, url: page)
        await store.finish(taskID: id)
        try FileManager.default.createDirectory(at: results(id), withIntermediateDirectories: true)
        try Data("page text".utf8).write(to: results(id).appendingPathComponent("01-read_page.txt"))
        try FileManager.default.setAttributes(
            [.modificationDate: date], ofItemAtPath: store.directory.appendingPathComponent("\(id).jsonl").path
        )
    }

    /// Waits for the delete, which runs off the main actor; then nothing else may be missing.
    private func assertRecords(_ expected: Set<String>, _ app: AppModel, _ message: String = "", line: UInt = #line) async throws {
        let clock = ContinuousClock.now
        var ids = await Set(app.taskRecordStore.taskIDs())
        while ids != expected, ContinuousClock.now - clock < .seconds(10) {
            try await Task.sleep(for: .milliseconds(20))
            ids = await Set(app.taskRecordStore.taskIDs())
        }
        XCTAssertEqual(ids, expected, message, line: line)
    }

    private func turn(_ app: AppModel, _ question: String, reply: String? = nil) async throws -> String {
        app.browserAgent.configureDebugModelClient(RecordedModelClient([.success(AgentModelTurnResponse(text: reply ?? longText))]))
        await app.browserAgent.sendAndWait(question)
        return try XCTUnwrap(app.browserAgent.currentTaskID)
    }

    // MARK: By time

    func testClearBrowsingDataDeletesTheRecordsOfItsRange() async throws {
        let now = Date()
        for (boxes, range, left) in [
            (.history, .allTime, ["hour", "old"]), (.ai, .lastHour, ["old"]), (.ai, .allTime, [])
        ] as [(ClearBrowsingDataPlan.Boxes, ClearBrowsingDataPlan.Range, Set<String>)] {
            let app = try makeApp()
            try await record("hour", at: now.addingTimeInterval(-600), in: app)
            try await record("old", at: now.addingTimeInterval(-2 * 86_400), in: app)
            let plan = await ClearBrowsingDataPlan.make(boxes: boxes, range: range, now: now, app: app)
            XCTAssertEqual(plan.isEmpty, boxes == .history, "records alone are something to delete")
            if boxes == .ai { XCTAssertEqual(plan.alertTitle, String(localized: "Delete the Agent’s run records?", bundle: Bundle(for: AppModel.self))) }
            await plan.execute(app: app, client: LiveWebsiteDataClient(store: .nonPersistent()))
            let ids = await app.taskRecordStore.taskIDs()
            XCTAssertEqual(Set(ids), left, "\(boxes) \(range)")
            for id in ["hour", "old"] {
                XCTAssertEqual(FileManager.default.fileExists(atPath: results(id).path), left.contains(id), "the saved results go with the record")
            }
        }
    }

    func testTheKeepHistoryLimitDeletesOlderRecords() async throws {
        let app = try makeApp()
        try await record("new", at: Date().addingTimeInterval(-86_400), in: app)
        try await record("old", at: Date().addingTimeInterval(-40 * 86_400), in: app)
        await app.setHistoryRetention(.days30, deleting: true)
        try await assertRecords(["new"], app, "chosen in Settings")

        try await record("aged", at: Date().addingTimeInterval(-31 * 86_400), in: app)
        await app.runHistoryRetentionIfDue(now: Date().addingTimeInterval(2 * 86_400))?.value
        try await assertRecords(["new"], app, "the daily pass")
    }

    // MARK: One answer

    /// Rows: deleted in History, deleted there after it moved to the archive, deleted on another device.
    func testDeletingAnAnswerDeletesItsRunAndTheLaterRunsOfThatChat() async throws {
        enum Way: CaseIterable { case live, archived, otherDevice }
        for way in Way.allCases {
            let app = try makeApp()
            let first = try await turn(app, "First"), second = try await turn(app, "Second"), third = try await turn(app, "Third")
            app.browserAgent.resetConversation()
            let other = try await turn(app, "Second")
            try await assertRecords([first, second, third, other], app)
            let answer = try XCTUnwrap(app.agentRuns.last { $0.goal == "Second" })
            switch way {
            case .live:
                app.deleteAgentRun(id: answer.id)
            case .archived:
                let archive = HistoryArchive(directory: directory.appendingPathComponent("HistoryArchive", isDirectory: true))
                XCTAssertTrue(try archive.write(XCTUnwrap(HistoryArchive.Entry(answer))))
                app.deleteArchived(key: "a:" + answer.id.uuidString)
            case .otherDevice:
                app.applyRemote(SyncChanges(runs: [.init(id: answer.id.uuidString, expected: answer, value: nil)]))
            }
            try await assertRecords([first, other], app, "\(way)")
        }
    }

    func testAnAnswerAfterTheStepLimitTakesEveryPartOfItsRun() async throws {
        let app = try makeApp()
        let start = Date().addingTimeInterval(-600)
        try await record("before", at: start.addingTimeInterval(-60), in: app)
        let part1 = UUID().uuidString, part2 = UUID()
        try await record(part1, at: start, question: "Compare them", earlier: ["before"], in: app)
        try await record(part2.uuidString, at: start.addingTimeInterval(60), question: "Compare them", earlier: ["before", part1], in: app)
        var run = AgentRun(id: part2, siteURL: "https://news.example.org", goal: "Compare them", provider: .ollama, model: "m")
        run.createdAt = start.addingTimeInterval(60)
        try await record("continued", at: Date(), earlier: [run.id.uuidString], in: app)
        app.deleteTaskRecords(.init(answer: run))
        try await assertRecords(["before"], app)
    }

    /// Saved dates are whole seconds, so a date cannot tell two runs of one second apart.
    /// Rows: filed at the end of its turn, and a short answer filed when the chat is left.
    func testOfTwoRunsInOneSecondTheDeletedAnswersOwnRecordGoes() async throws {
        for reply in [longText, "Short."] {
            let app = try makeApp()
            let other = try await turn(app, "Same question", reply: reply)
            app.browserAgent.resetConversation()
            let own = try await turn(app, "Same question", reply: reply)
            app.browserAgent.resetConversation()
            XCTAssertEqual(app.agentRuns.count, 2)
            var answer = try XCTUnwrap(app.agentRuns.first)
            let neighbour = try XCTUnwrap(app.agentRuns.last)
            answer.createdAt = neighbour.createdAt
            app.deleteTaskRecords(.init(answer: answer))
            try await assertRecords([other], app, "not \(own)")
        }
    }

    /// Records and answers from before they had one id: the question decides between runs of one second.
    func testAnOlderAnswerFindsItsRecordByItsQuestion() async throws {
        let app = try makeApp()
        let asked = Date(timeIntervalSinceReferenceDate: 800_000_000)
        for (id, after) in [("one", 0.2), ("two", 0.7)] {
            var event = TaskRecordEvent.task(
                prompt: "Ask \(id)", provider: "P", model: "m", stepLimit: 5, truncationLimit: 100, pageURL: "", time: asked.addingTimeInterval(after)
            )
            event.fields["earlier"] = nil
            await app.taskRecordStore.append(taskID: id, event)
        }
        var run = AgentRun(siteURL: "https://news.example.org", goal: "Ask two", provider: .ollama, model: "m")
        run.createdAt = asked
        run.completedAt = asked.addingTimeInterval(3)
        app.deleteTaskRecords(.init(answer: run))
        try await assertRecords(["one"], app)
    }

    // MARK: One site

    /// Site A is read, the answer is continued elsewhere: the later record holds what was said of A.
    /// Rows: A was read two questions earlier and the answer does not name it; the answer is of A and its own record is
    /// gone, as with one from another device.
    func testClearingASiteTakesTheChatItsAnswerWasContinuedIn() async throws {
        let siteA = "https://a.example.org"
        for hasRecord in [true, false] {
            let app = try makeApp()
            let other = try await turn(app, "Other")
            app.browserAgent.resetConversation()
            var answer = AgentRun(siteURL: siteA, goal: "Of A", provider: .ollama, model: "m")
            answer.answer = longText
            var before: Set<String> = []
            if hasRecord {
                let first = try await turn(app, "Read A"), second = try await turn(app, "And now?")
                await app.taskRecordStore.touch(taskID: first, url: siteA + "/page")
                answer = try XCTUnwrap(app.agentRuns.first { $0.goal == "And now?" })
                XCTAssertNotEqual(answer.siteURL, siteA)
                before = [first, second]
                app.browserAgent.resetConversation()
            }
            app.browserAgent.restoreConversation(AppModel.conversation(continuing: answer, sources: []))
            let followUp = try await turn(app, "On site B")
            try await assertRecords(before.union([other, followUp]), app)
            app.clearSavedData(forSiteURL: siteA)
            try await assertRecords([other], app, "has its record: \(hasRecord)")
        }
    }

    func testDeletingASitesDataDeletesTheRunsThatTouchedIt() async throws {
        for delete in [true, false] {
            for removes in [true, false] where delete || removes {
                let app = try makeApp()
                let now = Date()
                try await record("there", at: now, page: site + "/a", in: app)
                try await record("after", at: now, earlier: ["there"], in: app)
                try await record("elsewhere", at: now, page: "https://not-\(try XCTUnwrap(HistoryHost.of(site)))/a", in: app)
                let forum = try XCTUnwrap(app.forum(for: site))
                if removes { app.removeForum(forum, deleteData: delete) } else { app.clearSavedData(forSiteURL: site) }
                try await assertRecords(delete ? ["elsewhere"] : ["there", "after", "elsewhere"], app, "deletes \(delete), removes \(removes)")
            }
        }
    }

    func testRemovingAnOrdinarySiteFromHomeDeletesItsRuns() async throws {
        let app = try makeApp()
        app.siteVisits.noteVisit(siteURL: "https://news.example.org", name: "News", isForum: false)
        try await record("there", at: Date(), page: "https://www.news.example.org/a", in: app)
        try await record("elsewhere", at: Date(), page: "https://example.org/a", in: app)
        app.removeSite(siteURL: "https://news.example.org", deleteData: false)
        try await assertRecords(["elsewhere"], app)
    }

    // MARK: A run that is going on

    func testAClearLeavesARunningRunItsRecord() async throws {
        let app = try makeApp()
        let earlier = try await turn(app, "Earlier")
        let asked = expectation(description: "the model was asked")
        let (gate, open) = AsyncStream<Void>.makeStream()
        let client = RecordedModelClient([.success(AgentModelTurnResponse(text: longText))])
        client.onRequest = { _ in
            asked.fulfill()
            for await _ in gate {}
        }
        app.browserAgent.configureDebugModelClient(client)
        async let run: Void = app.browserAgent.sendAndWait("Running")
        await fulfillment(of: [asked], timeout: 10)
        let running = try XCTUnwrap(app.browserAgent.currentTaskID)
        await ClearBrowsingDataPlan.make(boxes: .ai, range: .allTime, app: app)
            .execute(app: app, client: LiveWebsiteDataClient(store: .nonPersistent()))
        let left = await app.taskRecordStore.taskIDs()
        XCTAssertEqual(left, [running], "not \(earlier)")
        open.finish()
        await run
        guard case .completed = app.browserAgent.runState else { return XCTFail("\(app.browserAgent.runState)") }
        let types = await app.taskRecordStore.events(taskID: running).map(\.type)
        XCTAssertEqual(types.first, "task")
        XCTAssertEqual(types.last, "end")
    }

    func testALateLineOfAStoppedRunDoesNotBringItsRecordBack() async throws {
        let app = try makeApp()
        try await record("stopped", at: Date(), in: app)
        await app.deleteTaskRecords(.range(from: .distantPast, to: .distantFuture)).value
        await app.taskRecordStore.append(taskID: "stopped", .addition("late", time: Date()))
        let ids = await app.taskRecordStore.taskIDs()
        XCTAssertEqual(ids, [])
    }
}
