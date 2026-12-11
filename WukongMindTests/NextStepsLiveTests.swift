import XCTest
#if canImport(WukongMind)
@testable import WukongMind
#endif

/// Live measurement of `suggest_next`: real turns through `BrowserAgentSession`, each question once with
/// the tool and once without it (the test's client drops the tool and its rule), for the seconds added.
/// Skipped without a key. Run with `--secret NAME=TEST_RUNNER_GEMINI_API_KEY` (AI Studio, 25 turns) or `--secret ANTHROPIC_API_KEY=TEST_RUNNER_ANTHROPIC_API_KEY` (claude-haiku-5-5 only).
@MainActor
final class NextStepsLiveTests: XCTestCase {
    private static let questions = [
        "What's new on this site", "Summarize this page", "Which thread is the busiest?", "总结一下这个页面",
        "What are people saying about Northwick?", "When do the pier works start?", "Any season tickets on offer?",
        "这里最热门的帖子是哪个？", "Explain what a night ferry is", "Thanks, that's all", "What is 17 times 23?",
        "Translate the first thread title into French", "Who should I ask about the ferry timetable?",
        "Is there anything urgent here?", "List the thread titles", "帮我看看有没有关于船票的消息",
        "Compare the three threads", "Draft a short reply about the ferry plan", "What changed since yesterday?",
        "Hello"
    ]

    func testLiveGemini() async throws {
        let env = ProcessInfo.processInfo.environment
        guard let key = env["GEMINI_API_KEY"], !key.isEmpty else { throw XCTSkip("Set TEST_RUNNER_GEMINI_API_KEY.") }
        // AI Studio (the Vertex project is gone), capped at 25 turns: only the first 5 also run without the tool.
        try await measure(.gemini, model: "gemini-3.8-flash", key: key, turns: 20, baselines: 5)
    }

    func testLiveHaiku() async throws {
        let env = ProcessInfo.processInfo.environment
        guard let key = env["ANTHROPIC_API_KEY"], !key.isEmpty else { throw XCTSkip("Set TEST_RUNNER_ANTHROPIC_API_KEY.") }
        try await measure(.anthropic, model: "claude-haiku-5-5", key: key, turns: 10, baselines: 10)
    }

    private func measure(_ provider: AIProvider, model: String, key: String, turns: Int, baselines: Int) async throws {
        var added: [Double] = []
        var called = 0, withoutText = 0, shown = 0, failed = 0
        for (index, question) in Self.questions.prefix(turns).enumerated() {
            var seconds: [Bool: Double] = [:]
            // Alternate which goes first, so neither variant always gets the warm cache.
            for offered in index.isMultiple(of: 2) ? [true, false] : [false, true] where offered || index < baselines {
                let client = MeasuringClient(offered: offered)
                let session = Self.session(client, provider: provider, model: model, key: key)
                let start = Date()
                await session.sendAndWait(question)
                let elapsed = Date().timeIntervalSince(start)
                let run = try XCTUnwrap(session.runs.last)
                let completed = if case .completed = run.state { true } else { false }
                if !completed { failed += 1 } else { seconds[offered] = elapsed }
                var line = "NEXTSTEPS \(model) q=\(index + 1) offered=\(offered) modelTurns=\(client.turns) completed=\(completed) secs=\(String(format: "%.2f", elapsed))"
                if offered {
                    called += client.called ? 1 : 0
                    withoutText += client.calledWithoutText ? 1 : 0
                    shown += run.nextSteps == nil ? 0 : 1
                    line += " called=\(client.called) withoutText=\(client.calledWithoutText) raw=\(client.raw) shown=\(run.nextSteps ?? [])"
                }
                if case .failed(let message) = run.state { line += " error=\(message.prefix(160))" }
                print(line)
            }
            if let with = seconds[true], let without = seconds[false] { added.append(with - without) }
        }
        let mean = added.reduce(0, +) / Double(max(added.count, 1))
        let median = added.sorted().dropFirst(added.count / 2).first ?? 0
        print("NEXTSTEPS TOTAL \(model) turns=\(turns) called=\(called) withoutText=\(withoutText) shown=\(shown) "
            + "failedRuns=\(failed) addedSeconds mean=\(String(format: "%.2f", mean)) median=\(String(format: "%.2f", median)) pairs=\(added.count)")
        XCTAssertEqual(failed, 0)
    }

    private static func session(_ client: AgentModelClient, provider: AIProvider, model: String, key: String) -> BrowserAgentSession {
        BrowserAgentSession(
            pageDriver: ForumPage(), modelClient: client,
            configProvider: {
                BrowserAgentRuntimeConfig(
                    selection: ModelSelection(provider: provider, model: model),
                    configuration: ProviderConfiguration(model: model, baseURL: provider.defaultBaseURL, apiKey: key),
                    maxSteps: 6, truncationLimit: 20_000, customInstructions: "", redactedSecrets: [key]
                )
            }
        )
    }
}

/// The real client, noting what each response did with `suggest_next`.
private final class MeasuringClient: AgentModelClient, @unchecked Sendable {
    /// The test page is made up, so the consent backstop is off.
    private let base: AIService = {
        var service = AIService()
        service.consentCheck = { _, _ in }
        return service
    }()
    private let offered: Bool
    private let lock = NSLock()
    private(set) var turns = 0
    private(set) var called = false
    private(set) var calledWithoutText = false
    private(set) var raw: [String] = []

    init(offered: Bool) { self.offered = offered }

    func completeToolTurn(
        system: String, messages: [AgentModelTurn], tools: [AgentToolDefinition],
        configuration: ProviderConfiguration, provider: AIProvider, maxTokens: Int
    ) async throws -> AgentModelTurnResponse {
        var system = system
        var tools = tools
        if !offered {
            tools.removeAll { $0.name == AgentNextSteps.toolName }
            if let rule = system.range(of: " The one exception is `suggest_next`") {
                let end = system.range(of: "otherwise skip it.", range: rule.upperBound..<system.endIndex)
                system.removeSubrange(rule.lowerBound..<(end?.upperBound ?? rule.lowerBound))
            }
            precondition(!system.contains(AgentNextSteps.toolName), "the baseline still names the tool")
        }
        let response = try await base.completeToolTurn(
            system: system, messages: messages, tools: tools,
            configuration: configuration, provider: provider, maxTokens: maxTokens
        )
        lock.withLock {
            turns += 1
            let calls = response.toolCalls.filter { $0.name == AgentNextSteps.toolName }
            guard !calls.isEmpty else { return }
            called = true
            raw += calls.flatMap { call -> [String] in
                if case .array(let items)? = call.arguments["items"] { items.compactMap(\.stringValue) } else { [] }
            }
            // The case that costs a second request: nothing but this call, and no answer with it.
            if calls.count == response.toolCalls.count,
               response.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { calledWithoutText = true }
        }
        return response
    }
}

private final class ForumPage: AgentPageDriving, @unchecked Sendable {
    private static let text = """
    Harbour Forum
    Night ferries: which towns next? — updated today, 24 new replies. Most ask for Northwick; some for Saltby.
    Saltby pier works this winter — updated today. Works start 6 January and last eight weeks.
    Season ticket swap — updated today, five new offers.
    """

    func currentPageMetadata() async -> AgentPageMetadata {
        AgentPageMetadata(url: "https://forum.example.com/", title: "Harbour Forum")
    }
    func readPage(mode: PageReadMode, selector: String?, maxLength: Int?) async throws -> String { Self.text }
    func runJS(code: String, environment: AgentExecutionEnvironment, timeout: TimeInterval) async throws -> JSExecutionResult {
        JSExecutionResult(valueJSON: "null", consoleOutput: [], error: nil)
    }
    func injectCSS(css: String, id: String?) async throws -> CSSInjectionResult { CSSInjectionResult(sheetID: "s", appliedRootCount: 1) }
    func waitFor(selector: String?, milliseconds: Int?) async throws -> WaitForResult {
        WaitForResult(mode: .delay, matched: true, elapsedMs: 0, selector: selector)
    }
}
