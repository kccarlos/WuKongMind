import XCTest
#if canImport(WukongMind)
@testable import WukongMind
#endif

/// `suggest_next` is answered by the loop itself: never dispatched, never a step, and no call is
/// left without its result in the history, the record or the export.
final class NextStepsLoopTests: XCTestCase {
    private static let configuration = ProviderConfiguration(model: "m", baseURL: "", apiKey: "k")

    private final class Dispatcher: ToolDispatching, @unchecked Sendable {
        var definitions = [AgentToolDefinition(name: "read_page", description: "Read.", parameters: [])]
        let redactedSecrets: [String] = []
        private(set) var dispatched: [String] = []
        func argumentSummary(for toolName: String, arguments: [String: JSONValue]) -> String { "" }
        func dispatch(toolName: String, rawArgumentsJSON: String, step: Int?) async throws -> ToolDispatchResult {
            try await dispatch(toolName: toolName, arguments: [:], step: step)
        }
        func dispatch(toolName: String, arguments: [String: JSONValue], step: Int?) async throws -> ToolDispatchResult {
            dispatched.append(toolName)
            return ToolDispatchResult(
                toolName: toolName, argumentSummary: "", argumentsJSON: "{}", output: "page", resultSummary: "",
                modelContent: "page", isError: false, wasTruncated: false, totalCharacterCount: 4, duration: 0
            )
        }
    }

    private final class Seen: @unchecked Sendable {
        var responses: [AgentModelTurnResponse] = []
        var toolNames: [[String]] = []
        var systems: [String] = []
        var results: [(name: String, executed: Bool)] = []
    }

    private static func suggest(_ items: String..., id: String = "s1") -> AgentModelToolCall {
        AgentModelToolCall(id: id, name: "suggest_next", arguments: ["items": .array(items.map { .string($0) })])
    }

    private static func read(_ id: String = "r1") -> AgentModelToolCall {
        AgentModelToolCall(id: id, name: "read_page")
    }

    private static func reply(_ text: String, _ calls: [AgentModelToolCall] = [], stop: String = "tool_use") -> AgentModelTurnResponse {
        AgentModelTurnResponse(text: text, toolCalls: calls, stopReason: calls.isEmpty && stop == "tool_use" ? "end_turn" : stop)
    }

    private func run(
        _ responses: [AgentModelTurnResponse], maxSteps: Int = 10, dispatcher: Dispatcher = Dispatcher(), seen: Seen = Seen()
    ) async throws -> (result: AgentLoopTurnResult, client: RecordedModelClient) {
        let client = RecordedModelClient(responses.map { .success($0) })
        var events = AgentLoopEvents()
        events.onModelRequest = { _, _, _, tools in seen.toolNames.append(tools.map(\.name)) }
        events.onModelResponse = { _, response in seen.responses.append(response) }
        events.onToolResult = { call, _, executed in seen.results.append((call.name, executed)) }
        let result = try await AgentLoop(modelClient: client, registry: dispatcher, maxSteps: maxSteps).run(
            systemPrompt: "s", initialHistory: [.user("hi")], configuration: Self.configuration,
            provider: .anthropic, events: events
        )
        assertPaired(result.history)
        return (result, client)
    }

    /// Every call has its result in the next turn, in order.
    private func assertPaired(_ history: [AgentModelTurn], file: StaticString = #filePath, line: UInt = #line) {
        for (index, turn) in history.enumerated() {
            guard case .assistant(_, let calls) = turn, !calls.isEmpty else { continue }
            guard index + 1 < history.count, case .toolResults(let results) = history[index + 1] else {
                return XCTFail("unpaired calls at \(index)", file: file, line: line)
            }
            XCTAssertEqual(results.map(\.toolCallID), calls.map(\.id), file: file, line: line)
        }
    }

    private func completedText(_ result: AgentLoopTurnResult) -> String? {
        if case .completed(let text, _, _) = result.outcome { text } else { nil }
    }

    func testTheLoopOffersTheToolItselfOnceAfterTheRegistrys() async throws {
        let seen = Seen()
        let (_, client) = try await run([Self.reply("Done.")], seen: seen)
        XCTAssertEqual(client.recordedRequests[0].tools.map(\.name), ["read_page", "suggest_next"])
        XCTAssertEqual(seen.toolNames, [["read_page", "suggest_next"]])
        // A replayed export already lists it.
        let replayed = Dispatcher()
        replayed.definitions = client.recordedRequests[0].tools
        let (_, again) = try await run([Self.reply("Done.")], dispatcher: replayed)
        XCTAssertEqual(again.recordedRequests[0].tools.map(\.name), ["read_page", "suggest_next"])
        XCTAssertTrue(BrowserAgentPrompt.system().contains("`suggest_next`"))
    }

    func testGeminiIsOfferedNeitherTheToolNorItsRule() async throws {
        for provider in [AIProvider.gemini, .vertexAI, .anthropic] {
            let client = RecordedModelClient([.success(Self.reply("Done."))])
            var events = AgentLoopEvents()
            let box = Seen()
            events.onModelRequest = { _, system, _, tools in
                box.systems.append(system)
                box.toolNames.append(tools.map(\.name))
            }
            _ = try await AgentLoop(modelClient: client, registry: Dispatcher(), maxSteps: 5).run(
                systemPrompt: BrowserAgentPrompt.system(), initialHistory: [.user("Hi")],
                configuration: Self.configuration, provider: provider, events: events
            )
            XCTAssertEqual(box.systems[0].contains("suggest_next"), provider == .anthropic, provider.rawValue)
            XCTAssertEqual(box.toolNames[0].contains("suggest_next"), provider == .anthropic, provider.rawValue)
        }
    }

    func testAnswerWithSuggestionsIsTheFinalAnswerWithNoCallLeft() async throws {
        let seen = Seen()
        let dispatcher = Dispatcher()
        let (result, client) = try await run(
            [Self.reply("Three threads.", [Self.suggest("Summarize the first")])], dispatcher: dispatcher, seen: seen
        )
        XCTAssertEqual(client.recordedRequests.count, 1)
        XCTAssertEqual(completedText(result), "Three threads.")
        XCTAssertEqual(result.nextSteps, ["Summarize the first"])
        XCTAssertEqual(result.history, [.user("hi"), .assistant(text: "Three threads.", toolCalls: [])])
        XCTAssertEqual(seen.responses.map(\.toolCalls), [[]])
        XCTAssertTrue(seen.results.isEmpty)
        XCTAssertTrue(result.toolRows.isEmpty)
        XCTAssertTrue(dispatcher.dispatched.isEmpty)
    }

    func testACutCallNeitherContinuesNorAddsTheCutNotice() async throws {
        for stop in ["max_tokens", "MAX_TOKENS", "length"] {
            let cut = AgentModelToolCall(id: "s1", name: "suggest_next", rawArgumentsJSON: "{\"items\":[\"Re")
            let (result, client) = try await run([Self.reply("All of it.", [cut], stop: stop)])
            XCTAssertEqual(client.recordedRequests.count, 1)
            XCTAssertEqual(completedText(result), "All of it.")
            XCTAssertEqual(result.nextSteps, [])
        }
    }

    func testBesideAnotherCallItIsAnsweredAtItsIndexAndCostsNoStep() async throws {
        let seen = Seen()
        let dispatcher = Dispatcher()
        let (result, _) = try await run(
            [Self.reply("Looking.", [Self.suggest("Early one"), Self.read()]), Self.reply("Answer.")],
            maxSteps: 1, dispatcher: dispatcher, seen: seen
        )
        XCTAssertEqual(dispatcher.dispatched, ["read_page"])
        XCTAssertEqual(result.toolRows.map(\.toolName), ["read_page"])
        XCTAssertEqual(result.toolRows.first?.stepNumber, 1)
        XCTAssertEqual(result.toolRows.first?.modelTurn?.isFirstOfTurn, true)
        XCTAssertEqual(seen.results.map(\.name), ["suggest_next", "read_page"])
        XCTAssertEqual(seen.results.map(\.executed), [false, true])
        XCTAssertEqual(completedText(result), "Answer.")
        XCTAssertEqual(result.nextSteps, ["Early one"])
    }

    func testTheLastCallOfACutReplyIsStillTheOneCut() async throws {
        let dispatcher = Dispatcher()
        let (result, _) = try await run(
            [Self.reply("", [Self.read(), Self.suggest("One")], stop: "max_tokens"), Self.reply("Answer.")],
            dispatcher: dispatcher
        )
        XCTAssertEqual(dispatcher.dispatched, ["read_page"])
        XCTAssertEqual(completedText(result), "Answer.")
    }

    func testALaterValidListReplacesTheEarlierAndAnEmptyOneDoesNot() async throws {
        let (replaced, _) = try await run([
            Self.reply("", [Self.suggest("Old"), Self.read()]), Self.reply("Answer.", [Self.suggest("New", id: "s2")])
        ])
        XCTAssertEqual(replaced.nextSteps, ["New"])
        let (kept, _) = try await run([
            Self.reply("", [Self.suggest("Old"), Self.read()]), Self.reply("Answer.", [Self.suggest("evil.com", id: "s2")])
        ])
        XCTAssertEqual(kept.nextSteps, ["Old"])
    }

    func testWithoutTextItAsksForTheAnswerOnce() async throws {
        let dispatcher = Dispatcher()
        let (result, client) = try await run(
            [Self.reply("", [Self.suggest("Early")]), Self.reply("The answer.")], dispatcher: dispatcher
        )
        XCTAssertEqual(client.recordedRequests.count, 2)
        XCTAssertEqual(client.recordedRequests[1].messages.last, .toolResults([AgentModelToolResult(
            toolCallID: "s1", toolName: "suggest_next",
            content: "Write the complete answer now; do not call this again", isError: false
        )]))
        XCTAssertEqual(completedText(result), "The answer.")
        XCTAssertEqual(result.nextSteps, ["Early"])
        XCTAssertTrue(dispatcher.dispatched.isEmpty)
        XCTAssertTrue(result.toolRows.isEmpty)

        // A second time is an empty reply, not a loop.
        do {
            _ = try await run([Self.reply("", [Self.suggest("A")]), Self.reply("", [Self.suggest("B", id: "s2")])])
            XCTFail("an empty reply ends the run")
        } catch {
            XCTAssertEqual(error.localizedDescription, AssistantError.emptyResponse.localizedDescription)
        }
    }

    // MARK: - The session: stored on the run, in the record and the export

    @MainActor
    func testTheRunKeepsItsStepsAcrossARelaunchAndTheRecordStaysPaired() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("next-\(UUID().uuidString)")
        addTeardownBlock { try? FileManager.default.removeItem(at: directory) }
        let records = TaskRecordStore(directory: directory, cookieSource: NoCookies())
        let client = RecordedModelClient([
            .success(Self.reply("", [Self.suggest("Early")])),
            .success(Self.reply("The answer.", [Self.suggest("Summarize the first", id: "s2")])),
            .success(Self.reply("Again."))
        ])
        let session = BrowserAgentSession(
            pageDriver: PageStub(), modelClient: client,
            configProvider: {
                BrowserAgentRuntimeConfig(
                    selection: ModelSelection(provider: .anthropic, model: "claude-haiku-5-5"),
                    configuration: Self.configuration, maxSteps: 5, truncationLimit: 20_000,
                    customInstructions: "", redactedSecrets: []
                )
            },
            taskRecords: records
        )
        await session.sendAndWait("What's new")
        let run = try XCTUnwrap(session.runs.last)
        XCTAssertEqual(run.nextSteps, ["Summarize the first"])
        XCTAssertTrue(run.toolCalls.isEmpty)
        XCTAssertEqual(run.assistantText, "The answer.")
        XCTAssertNotNil(run.finalTurn)

        let recorded = await records.turns(taskID: run.id.uuidString)
        assertPaired(recorded)
        XCTAssertEqual(recorded, session.history)

        let data = try JSONEncoder().encode(run)
        XCTAssertEqual(try JSONDecoder().decode(BrowserAgentRun.self, from: data).nextSteps, run.nextSteps)
        var old = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        old["nextSteps"] = nil
        let decoded = try JSONDecoder().decode(BrowserAgentRun.self, from: JSONSerialization.data(withJSONObject: old))
        XCTAssertNil(decoded.nextSteps)

        await session.sendAndWait("Summarize the first")
        XCTAssertNil(session.runs.last?.nextSteps, "a new turn replaces them")
    }

    /// Gemini is not asked (`AgentNextSteps.isOffered`): the app's own steps, after the answer and with no other request.
    @MainActor
    func testAModelThatIsNotAskedGetsTheAppsSteps() async throws {
        let answer = String(repeating: "The ferry leaves the old harbor at nine. ", count: 6)
        let client = RecordedModelClient([.success(Self.reply(answer)), .success(Self.reply("Done."))])
        var provider = AIProvider.gemini
        let session = BrowserAgentSession(
            pageDriver: PageStub(), modelClient: client,
            configProvider: {
                BrowserAgentRuntimeConfig(
                    selection: ModelSelection(provider: provider, model: "m"),
                    configuration: Self.configuration, maxSteps: 5, truncationLimit: 20_000,
                    customInstructions: "", redactedSecrets: []
                )
            }
        )
        await session.sendAndWait("What's new")
        XCTAssertEqual(session.runs.last?.nextSteps, [AnswerNextSteps.more])
        XCTAssertEqual(session.runs.last?.assistantText, answer)
        XCTAssertEqual(client.recordedRequests.count, 1)
        XCTAssertFalse(try XCTUnwrap(client.recordedRequests.first).tools.contains { $0.name == AgentNextSteps.toolName })
        XCTAssertFalse("\(session.history)".contains(AnswerNextSteps.more), "the model is not told of them")

        await session.sendAndWait("Thanks")
        XCTAssertNil(session.runs.last?.nextSteps)

        // A model that is asked and offers none has judged that none would help.
        provider = .anthropic
        client.append(.success(Self.reply(answer)))
        await session.sendAndWait("And now")
        XCTAssertNil(session.runs.last?.nextSteps)
    }
}

private struct NoCookies: TaskCookieSource {
    func cookies(forHosts hosts: Set<String>) async -> [KnownCookie]? { [] }
}

private final class PageStub: AgentPageDriving, @unchecked Sendable {
    func currentPageMetadata() async -> AgentPageMetadata { AgentPageMetadata(url: "https://news.example.org/", title: "News") }
    func readPage(mode: PageReadMode, selector: String?, maxLength: Int?) async throws -> String { "page" }
    func runJS(code: String, environment: AgentExecutionEnvironment, timeout: TimeInterval) async throws -> JSExecutionResult {
        JSExecutionResult(valueJSON: "true", consoleOutput: [], error: nil)
    }
    func injectCSS(css: String, id: String?) async throws -> CSSInjectionResult { CSSInjectionResult(sheetID: "s", appliedRootCount: 1) }
    func waitFor(selector: String?, milliseconds: Int?) async throws -> WaitForResult {
        WaitForResult(mode: .delay, matched: true, elapsedMs: 0, selector: selector)
    }
}
