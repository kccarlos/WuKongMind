import XCTest
@testable import WukongMind

/// Editing a question that was sent: what leaves the chat and the model's history, and what stays.
@MainActor
final class QuestionEditTests: XCTestCase {
    private let page = URL(string: "https://news.example.org/story")!
    private let ferries = URL(string: "https://ferries.example.net/night")!

    private func makeApp() -> AppModel {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: directory) }
        let app = AppModel(
            store: PersistentStore(fileURL: directory.appendingPathComponent("state.json"), keys: InMemoryProviderKeyStore()),
            cloudSync: CloudSyncController(transport: nil, files: nil, defaults: nil, schedulesAutomatically: false),
            spotlightIndex: FakeSpotlightIndex(),
            topicActivityDonor: FakeTopicActivityDonor()
        )
        var config = app.settings.configuration(for: .anthropic)
        config.apiKey = "sk-fixture-key"
        app.settings.setConfiguration(config, for: .anthropic)
        app.settings.aiConsent[AIProvider.anthropic.rawValue] = .allowed(Date())
        app.settings.setModel(ModelSelection(provider: .anthropic, model: "claude-test"), for: .browserAgent)
        app.browser.loadSamplePage("<p>Tides</p>", at: page)
        return app
    }

    private func sent(_ client: RecordedModelClient) -> String {
        client.recordedRequests.last?.messages.map { turn in
            switch turn {
            case .user(let text): text
            case .assistant(let text, _): text
            case .toolResults(let results): results.map(\.content).joined()
            }
        }.joined(separator: "\n") ?? ""
    }

    func testSendingAnEditReplacesTheQuestionAndAllAfterIt() async throws {
        let app = makeApp(), session = app.browserAgent
        let longAnswer = String(repeating: "High water is at noon. ", count: 20)
        let client = RecordedModelClient(["First answer.", longAnswer, "Third answer.", "New answer."].map { .success(AgentModelTurnResponse(text: $0)) })
        session.configureDebugModelClient(client)
        for question in ["First question", "Second question", "Third question"] {
            session.send(question)
            await session.waitForActiveRun()
        }
        let first = try XCTUnwrap(session.runs.first)
        XCTAssertEqual(app.agentRuns.map(\.goal), ["Second question"])

        XCTAssertTrue(session.replace(question: session.runs[1].id, with: " Edited question "))
        await session.waitForActiveRun()
        XCTAssertEqual(session.runs.map(\.prompt), ["First question", "Edited question"])
        XCTAssertEqual(session.runs.first, first)
        XCTAssertEqual(session.messages.map(\.text), ["First question", "First answer.", "Edited question", "New answer."])
        let request = sent(client)
        for kept in ["First question", "First answer.", "Edited question"] { XCTAssertTrue(request.contains(kept), kept) }
        for gone in ["Second question", "High water", "Third"] { XCTAssertFalse(request.contains(gone), gone) }
        XCTAssertFalse(request.contains("were not undone"), "Nothing had been done.")
        XCTAssertEqual(app.agentRuns.map(\.goal), ["Second question"], "History keeps the answer it had.")
    }

    /// The question's tabs go out again, also after the chat was saved and read back, and so does the stricter cross-site check.
    func testPickedTabsStayWithTheQuestion() async throws {
        let app = makeApp(), session = app.browserAgent
        let picked = try XCTUnwrap(PickedTabs([.init(id: "t2", title: "Night ferries", url: ferries)], hasPage: true, secrets: []))
        session.configureDebugModelClient(RecordedModelClient([.success(AgentModelTurnResponse(text: "Compared."))]))
        session.send("Compare these", context: nil, pickedTabs: picked)
        await session.waitForActiveRun()
        let saved = try JSONDecoder().decode(SavedAgentConversation.self, from: JSONEncoder().encode(session.exportConversation()))
        session.restoreConversation(saved)

        let client = RecordedModelClient([.failure(URLError(.badServerResponse))])
        session.configureDebugModelClient(client)
        let asked = try XCTUnwrap(session.runs.last)
        XCTAssertTrue(session.editNote(for: asked).contains("tabs"))
        XCTAssertTrue(session.replace(question: asked.id, with: "Compare prices"))
        await session.waitForActiveRun()
        let request = sent(client)
        XCTAssertTrue(request.contains(picked.block))
        XCTAssertTrue(request.hasSuffix("The user's message:\nCompare prices"))
        XCTAssertFalse(request.contains("Compare these"))
        XCTAssertEqual(session.runs.last?.pickedTabs, ["Night ferries"])
        XCTAssertEqual(session.crossSite?.readBeyondPage(pageURL: page.absoluteString), true)
        XCTAssertNotNil(session.runs.last?.question, "It can be edited again.")
    }

    func testTheModelIsToldWhichStepsWereNotUndone() async throws {
        let app = makeApp(), session = app.browserAgent
        let id = UUID()
        var run = BrowserAgentRun(
            id: id, prompt: "Order tea", toolCalls: ["read_page", "click", "tabs", "click"].map {
                BrowserAgentToolCallRow(callID: $0, runID: id, stepNumber: 1, toolName: $0, argumentSummary: "", argumentsJSON: "{}", isRunning: false)
            }, assistantText: "Ordered.", state: .completed(steps: 4, duration: 1), tokenUsage: .zero, startedAt: Date()
        )
        run.question = RunQuestion(historyCount: 0, messageCount: 0)
        session.restoreConversation(SavedAgentConversation(
            messages: [], runs: [run], tokenUsage: .zero, history: [.user("Order tea"), .assistant(text: "Ordered.", toolCalls: [])]
        ))
        let client = RecordedModelClient([.success(AgentModelTurnResponse(text: "Coffee it is.")), .success(AgentModelTurnResponse(text: "Yes."))])
        session.configureDebugModelClient(client)
        XCTAssertTrue(session.editNote(for: run).contains("not undone"))
        XCTAssertTrue(session.replace(question: id, with: "Order coffee"))
        await session.waitForActiveRun()
        XCTAssertTrue(sent(client).contains("were not undone (click)"), sent(client))
        XCTAssertFalse(sent(client).contains("Order tea"))

        // The second edit, after a turn without steps: the click still happened.
        let again = try XCTUnwrap(session.runs.last)
        XCTAssertTrue(again.toolCalls.isEmpty)
        XCTAssertTrue(session.editNote(for: again).contains("not undone"))
        XCTAssertTrue(session.replace(question: again.id, with: "Order cocoa"))
        await session.waitForActiveRun()
        XCTAssertTrue(sent(client).contains("were not undone (click)"), sent(client))
        XCTAssertFalse(sent(client).contains("Order coffee"))
    }

    func testARunningOrSpokenQuestionIsNotReplaced() async throws {
        let app = makeApp(), session = app.browserAgent
        let client = RecordedModelClient([.success(AgentModelTurnResponse(text: "One.")), .success(AgentModelTurnResponse(text: "Two."))])
        let started = expectation(description: "the request is out")
        let (release, releaser) = AsyncStream.makeStream(of: Void.self)
        client.onRequest = { index in
            guard index == 1 else { return }
            started.fulfill()
            for await _ in release { break }
        }
        session.configureDebugModelClient(client)
        session.send("Typed")
        await fulfillment(of: [started], timeout: 30)
        let typed = try XCTUnwrap(session.runs.last)
        XCTAssertNotNil(typed.question)
        XCTAssertFalse(session.replace(question: typed.id, with: "Changed"))
        XCTAssertEqual(session.runs.map(\.prompt), ["Typed"])
        releaser.yield()
        await session.waitForActiveRun()

        session.send("Spoken", origin: .voice)
        await session.waitForActiveRun()
        let spoken = try XCTUnwrap(session.runs.last)
        XCTAssertFalse(session.replace(question: spoken.id, with: "Changed"), "Voice has its own correction.")
        session.runStartGate = { "Too many runs" }
        XCTAssertFalse(session.replace(question: typed.id, with: "Changed"))
        XCTAssertEqual(session.runs.count, 2, "A refused send leaves the chat as it was.")
    }
}
