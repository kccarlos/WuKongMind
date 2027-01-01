import XCTest
@testable import WukongMind

/// What the Agent's `tabs` tool sees of the person's tab groups (`TabGroupAccess`): its own group; another one only when
/// the person named it in the task or said yes on a card.
@MainActor
final class TabGroupAgentTests: XCTestCase {
    private struct NoOpBackgroundGrace: BackgroundGracing {
        func begin(name: String, expiration: @escaping () -> Void) -> UIBackgroundTaskIdentifier { .invalid }
        func end(_ id: UIBackgroundTaskIdentifier) {}
    }

    private var folder: URL!
    private var app: AppModel!
    private var work: UUID!
    private var questions: [String] = []
    private var answer = false

    /// Tabs: t1 (the run's tab) and t2. Work: t3 and t4, where t4 is a page.
    override func setUp() async throws {
        try await super.setUp()
        folder = FileManager.default.temporaryDirectory.appendingPathComponent("TabGroupAgent-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        app = AppModel(
            store: PersistentStore(fileURL: folder.appendingPathComponent("state.json"), keys: InMemoryProviderKeyStore()),
            browser: nil,
            websiteDataStore: .nonPersistent(),
            cloudSync: CloudSyncController(transport: nil, files: nil, defaults: nil, schedulesAutomatically: false),
            podcastDirectory: folder.appendingPathComponent("Podcasts", isDirectory: true),
            workspaceDirectory: folder.appendingPathComponent("Workspace", isDirectory: true),
            spotlightIndex: FakeSpotlightIndex(),
            topicActivityDonor: FakeTopicActivityDonor(),
            backgroundGrace: NoOpBackgroundGrace()
        )
        app.allowAllAIProviders()
        var anthropic = app.settings.configuration(for: .anthropic)
        anthropic.apiKey = "test-key"
        anthropic.model = "claude-haiku-5-5"
        app.settings.setConfiguration(anthropic, for: .anthropic)
        app.settings.setModel(ModelSelection(provider: .anthropic, model: "claude-haiku-5-5"), for: .browserAgent)
        _ = app.tabs.openTab(inFront: false)
        work = try XCTUnwrap(app.tabs.addGroup(named: "Work")).id
        for _ in 3...4 {
            let id = try XCTUnwrap(app.tabs.openTab(inFront: false)).id
            XCTAssertTrue(app.tabs.moveTab(id: id, toGroup: work))
        }
        let page = try XCTUnwrap(app.tabs.tab(id: "t4")).browser
        page.hideForumsHome()
        page.loadSamplePage("<title>Secret plan</title><p>Nobody knows</p>", at: URL(string: "https://plan.example.com/")!)
        questions = []
        answer = false
        app.tabs.currentTab.confirmations.onAsk = { [weak self] item in
            guard let self else { return }
            questions.append(item.question)
            app.tabs.currentTab.confirmations.resolve(item.id, allow: answer)
        }
    }

    override func tearDown() async throws {
        for tab in app.tabs.tabs { tab.browser.stopLoading() }
        app = nil
        try? FileManager.default.removeItem(at: folder)
        try await super.tearDown()
    }

    /// The tools of one run, started with `prompt` in t1.
    private func tools(_ prompt: String = "Compare these") -> ToolRegistry {
        let tab = app.tabs.tab(id: "t1")!
        return ToolRegistry.m3(context: AgentToolContext(
            bridge: tab.browser.agentBridge, workspace: app.agentWorkspace, scriptStore: app.scriptStore,
            tabs: TabsToolContext(tabs: app.tabs, sourceTabID: "t1", timeout: 10, prompt: { prompt }, confirmations: tab.confirmations)
        ))
    }

    private func call(_ run: ToolRegistry, _ action: String, tab: String? = nil, group: String? = nil) async throws -> (text: String, failed: Bool) {
        var arguments: [String: JSONValue] = ["action": .string(action)]
        if let tab { arguments["tab_id"] = .string(tab) }
        if let group { arguments["group"] = .string(group) }
        let result = try await run.dispatch(toolName: "tabs", arguments: arguments)
        return (result.output, result.isError)
    }

    private func listedIDs(_ text: String) throws -> [String] {
        let list = try XCTUnwrap(text.split(separator: "\n").first { $0.hasPrefix("[") }, text)
        let rows = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(list.utf8)) as? [[String: Any]])
        return rows.compactMap { $0["tab_id"] as? String }
    }

    func testWithoutAGroupTheListIsTheRunsOwnGroupAndANumber() async throws {
        let run = tools()
        for action in ["list", "switch"] {
            let result = try await call(run, action, tab: action == "switch" ? "t2" : nil)
            XCTAssertEqual(try listedIDs(result.text), ["t1", "t2"])
            XCTAssertTrue(result.text.contains("2 tabs in other groups"), result.text)
            for word in ["Secret", "plan.example", "Work", "t3", "t4"] { XCTAssertFalse(result.text.contains(word), result.text) }
        }
        // The run keeps to its tab's group: where the person looks, or moves the tab, does not open another one.
        XCTAssertTrue(app.tabs.showGroup(work))
        let elsewhere = try await call(run, "list")
        XCTAssertEqual(try listedIDs(elsewhere.text), ["t1", "t2"])
        XCTAssertTrue(app.tabs.moveTab(id: "t1", toGroup: work))
        let moved = try await call(run, "list")
        XCTAssertEqual(try listedIDs(moved.text), ["t3", "t4", "t1"])
        XCTAssertTrue(questions.isEmpty)
    }

    func testAnotherGroupIsReadOnlyAfterAYesThatLastsForTheRun() async throws {
        let first = tools()
        for (action, tab, group) in [("read", "t3", nil), ("switch", "t3", nil), ("list", nil, "Work")] as [(String, String?, String?)] {
            let refused = try await call(first, action, tab: tab, group: group)
            XCTAssertTrue(refused.failed, action)
            XCTAssertTrue(refused.text.contains(ToolRegistry.declinedMessage), refused.text)
        }
        XCTAssertEqual(app.tabs.currentTabID, "t1")
        XCTAssertEqual(questions, Array(repeating: "Let the Agent see the tabs in “Work”?", count: 3))

        answer = true
        let read = try await call(first, "read", tab: "t3")
        XCTAssertEqual(read.text, "Tab t3 is on Home (no web page loaded).")
        let list = try await call(first, "list", group: "work")
        XCTAssertEqual(try listedIDs(list.text), ["t3", "t4"])
        XCTAssertTrue(list.text.contains("plan.example") && list.text.contains("\"group\":\"Work\""), list.text)
        XCTAssertEqual(questions.count, 4, "One yes is enough for a run.")

        _ = try await call(tools(), "read", tab: "t3")
        XCTAssertEqual(questions.count, 5, "The next run asks again.")
    }

    func testAGroupThePersonNamedNeedsNoCardAndAllGroupsNeedOne() async throws {
        let named = tools("What is open in my work group?")
        let list = try await call(named, "list", group: "Work")
        XCTAssertEqual(try listedIDs(list.text), ["t3", "t4"])
        let read = try await call(named, "read", tab: "t3")
        XCTAssertFalse(read.failed, read.text)
        XCTAssertTrue(questions.isEmpty)

        _ = app.tabs.addGroup(named: "Trip")
        answer = true
        let all = try await call(tools("List all my tabs"), "list", group: "all")
        XCTAssertEqual(try listedIDs(all.text), ["t1", "t2", "t3", "t4"])
        XCTAssertEqual(questions, ["Let the Agent see the tabs in all groups?"])
        let none = try await call(named, "list", group: "Home")
        XCTAssertEqual(none.text, "Error: No tab group named 'Home'.")
    }

    func testClosingInAnotherGroupIsAskedEachTimeAlsoWhenItWasNamed() async throws {
        let run = tools("Close the tabs in Work")
        let refused = try await call(run, "close", tab: "t3")
        XCTAssertTrue(refused.failed)
        XCTAssertEqual(app.tabs.tabs.count, 4)
        answer = true
        let closed = try await call(run, "close", tab: "t3")
        XCTAssertFalse(closed.failed, closed.text)
        XCTAssertEqual(app.tabs.tabs.map(\.id), ["t1", "t2", "t4"])
        XCTAssertEqual(questions, Array(repeating: "Let the Agent close a tab in “Work”?", count: 2))
        let own = try await call(run, "close", tab: "t2")
        XCTAssertFalse(own.failed, own.text)
        XCTAssertEqual(questions.count, 2, "Its own group is as it was before there were groups.")
    }

    func testShowingAGroupTellsTheModelNothingOfItsTabs() async throws {
        let shown = try await call(tools("open my Work group"), "switch", group: "Work")
        XCTAssertEqual(shown.text, "The browser now shows the tab group 'Work'.")
        XCTAssertEqual(app.tabs.currentGroupID, work)
        let all = try await call(tools(), "switch", group: "all")
        XCTAssertTrue(all.failed, all.text)
        XCTAssertTrue(questions.isEmpty)
    }

    func testANameCountsOnlyAsWordsOfItsOwn() {
        let rows: [(String, String, Bool)] = [
            ("Work", "open my work group", true), ("Work", "Work", true), ("Work", "“WORK”, please", true), ("Work", "my homework", false),
            ("Work", "workout", false), ("Work", "homework and work", true), ("Job hunt", "see Job Hunt.", true), ("Job hunt", "a job", false),
            ("工作", "看看我的工作组", true), ("Trip 2", "trip 21", false), ("", "anything", false),
        ]
        for (name, text, expected) in rows { XCTAssertEqual(TabGroupAccess.names(name, in: text), expected, "\(name) in \(text)") }
    }

    /// A real run has the person's words and the tab's cards: the named group opens without a card, another task asks.
    func testARunOfTheAppUsesThePersonsWordsAndTheTabsCards() async throws {
        let session = app.tabs.currentTab.agentSession
        for (prompt, asked) in [("What is open in Work?", 0), ("What is open?", 1)] {
            questions = []
            session.configureDebugModelClient(RecordedModelClient([
                .success(AgentModelTurnResponse(text: "", toolCalls: [
                    AgentModelToolCall(id: "list", name: "tabs", arguments: ["action": "list", "group": "Work"])
                ])),
                .success(AgentModelTurnResponse(text: "Done."))
            ]))
            await session.sendAndWait(prompt)
            XCTAssertEqual(questions.count, asked, prompt)
            XCTAssertEqual(session.toolCalls.last?.isError, asked == 1, session.toolCalls.last?.resultText ?? "no call")
        }
    }
}
