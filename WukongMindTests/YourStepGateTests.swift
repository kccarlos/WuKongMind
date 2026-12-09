import Foundation
import XCTest
#if canImport(WukongMind)
@testable import WukongMind
#endif

/// A Your step call never reaches the bridge: the gate holds it for Continue, Continue returns the extension's resume
/// text, Stop ends the run, and the audit line carries the kind and the answer, never code, a label or a value.
@MainActor
final class YourStepGateTests: XCTestCase {
    #if canImport(WukongMind)
    private final class Driver: AgentPageDriving, @unchecked Sendable {
        private let lock = NSLock()
        private var ran: [String] = []
        let url: String
        init(url: String) { self.url = url }
        var codeRun: [String] { lock.withLock { ran } }
        func currentPageMetadata() async -> AgentPageMetadata { AgentPageMetadata(url: url, title: "") }
        func readPage(mode: PageReadMode, selector: String?, maxLength: Int?) async throws -> String { "" }
        func runJS(code: String, environment: AgentExecutionEnvironment, timeout: TimeInterval) async throws -> JSExecutionResult {
            lock.withLock { ran.append(code) }
            return JSExecutionResult(valueJSON: "1", consoleOutput: [], error: nil)
        }
        func injectCSS(css: String, id: String?) async throws -> CSSInjectionResult {
            CSSInjectionResult(sheetID: id ?? "s", appliedRootCount: 1)
        }
        func waitFor(selector: String?, milliseconds: Int?) async throws -> WaitForResult {
            WaitForResult(mode: .delay, matched: true, elapsedMs: 0, selector: nil)
        }
    }

    private struct Audit: Equatable { let tool: String, question: String, answer: String }

    private func make(url: String) -> (ToolRegistry, AgentConfirmationGate, Driver, () -> [Audit]) {
        let sandbox = FileManager.default.temporaryDirectory.appendingPathComponent("YourStep-\(UUID().uuidString)", isDirectory: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: sandbox) }
        let driver = Driver(url: url)
        let gate = AgentConfirmationGate()
        var audit: [Audit] = []
        gate.onAnswer = { audit.append(Audit(tool: $0, question: $1, answer: $2)) }
        let registry = ToolRegistry.m3(context: AgentToolContext(
            bridge: driver,
            workspace: nil,
            scriptStore: ScriptStore(directoryURL: sandbox.appendingPathComponent("Scripts", isDirectory: true)),
            confirmations: gate
        ))
        return (registry, gate, driver, { audit })
    }

    private func waitForCard(_ gate: AgentConfirmationGate) async throws -> AgentConfirmation {
        for _ in 0..<200 {
            if let first = gate.pending.first { return first }
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTFail("no card appeared: the call was not handed over")
        throw CancellationError()
    }

    private static let secretCode = "document.querySelector('#cc-number').value = '4242424242424242'"

    func testContinueReturnsTheResumeTextAndTheCallNeverRuns() async throws {
        let (registry, gate, driver, audit) = make(url: "https://shop.example/cart")
        let task = Task { try await registry.dispatch(toolName: "run_js", arguments: ["code": .string(Self.secretCode)]) }
        let card = try await waitForCard(gate)
        XCTAssertEqual(card.kind, .payment)
        XCTAssertEqual(driver.codeRun, [], "the call is held, not run")
        gate.resolve(card.id, allow: false)
        XCTAssertEqual(gate.pending.count, 1, "a Your step has no Deny")
        gate.resolve(card.id, allow: true)
        let result = try await task.value
        // The resume text rides the trusted note channel, ahead of the untrusted wrapper.
        XCTAssertTrue(result.modelContent.hasPrefix("\(ToolNote.label) \(YourStep.resumeText)\n"), result.modelContent)
        XCTAssertFalse(result.modelContent.contains(Self.secretCode))
        XCTAssertFalse(result.isError)
        XCTAssertTrue(result.handedOver)
        XCTAssertEqual(driver.codeRun, [], "Continue does not run the call either")
        XCTAssertEqual(audit(), [Audit(tool: "run_js", question: card.question, answer: "continued")])
        for line in audit() {
            XCTAssertFalse(line.question.contains("4242") || line.question.contains("cc-number"))
        }
    }

    func testStopEndsTheRunAndIsAudited() async throws {
        let (registry, gate, driver, audit) = make(url: "https://shop.example/checkout")
        let task = Task { try await registry.dispatch(toolName: "run_js", arguments: ["code": .string("document.body.click()")]) }
        _ = try await waitForCard(gate)
        gate.cancelAll()
        do {
            _ = try await task.value
            XCTFail("Stop must end the run")
        } catch is YourStepStopped {}
        XCTAssertEqual(driver.codeRun, [])
        XCTAssertEqual(audit().map(\.answer), ["stopped"])
    }

    /// Through the agent loop: the step line the audit log gets holds the heading, never the code or a value.
    func testTheLoopsAuditStepLineCarriesNoCode() async throws {
        let (registry, gate, driver, _) = make(url: "https://shop.example/cart")
        let client = RecordedModelClient([
            .success(AgentModelTurnResponse(
                text: "", toolCalls: [AgentModelToolCall(id: "c1", name: "run_js", arguments: ["code": .string(Self.secretCode)])],
                stopReason: "tool_use", usage: AgentTokenUsage(inputTokens: 1, outputTokens: 1)
            )),
            .success(AgentModelTurnResponse(text: "Done.", toolCalls: [], stopReason: "end_turn", usage: AgentTokenUsage(inputTokens: 1, outputTokens: 1)))
        ])
        let lines = LineBox()
        var events = AgentLoopEvents()
        events.onToolResult = { _, row, executed in
            if executed { lines.add(AuditLine.step(row: row, taskID: "t", time: Date(), pageURL: nil)) }
        }
        let continuer = Task { @MainActor in
            let card = try await self.waitForCard(gate)
            gate.resolve(card.id, allow: true)
        }
        let result = try await AgentLoop(modelClient: client, registry: registry, maxSteps: 5).run(
            systemPrompt: "sys", initialHistory: [.user("Pay")],
            configuration: ProviderConfiguration(model: "claude-haiku-5-5", baseURL: AIProvider.anthropic.defaultBaseURL, apiKey: "fake"),
            provider: .anthropic, events: events
        )
        try await continuer.value
        guard case .completed = result.outcome else { return XCTFail("run should complete after Continue") }
        XCTAssertEqual(driver.codeRun, [])
        let step = try XCTUnwrap(lines.all.first)
        XCTAssertEqual(step.tool, "run_js")
        for text in [step.arguments, step.resultSummary, result.toolRows.first?.argumentsJSON, result.toolRows.first?.argumentSummary] {
            XCTAssertFalse((text ?? "").contains("4242") || (text ?? "").contains("cc-number"), text ?? "")
        }
    }

    /// Stop through the loop: the cancelled step's audit line carries the heading too, never the code.
    func testTheLoopsAuditLineOnStopCarriesNoCode() async throws {
        let (registry, gate, driver, audit) = make(url: "https://shop.example/cart")
        let client = RecordedModelClient([
            .success(AgentModelTurnResponse(
                text: "", toolCalls: [AgentModelToolCall(id: "c1", name: "run_js", arguments: ["code": .string(Self.secretCode)])],
                stopReason: "tool_use", usage: AgentTokenUsage(inputTokens: 1, outputTokens: 1)
            ))
        ])
        let lines = LineBox()
        var events = AgentLoopEvents()
        events.onToolResult = { _, row, executed in
            if executed { lines.add(AuditLine.step(row: row, taskID: "t", time: Date(), pageURL: nil)) }
        }
        let stopper = Task { @MainActor in
            _ = try await self.waitForCard(gate)
            gate.cancelAll()
        }
        let result = try await AgentLoop(modelClient: client, registry: registry, maxSteps: 5).run(
            systemPrompt: "sys", initialHistory: [.user("Pay")],
            configuration: ProviderConfiguration(model: "claude-haiku-5-5", baseURL: AIProvider.anthropic.defaultBaseURL, apiKey: "fake"),
            provider: .anthropic, events: events
        )
        try await stopper.value
        guard case .stopped = result.outcome else { return XCTFail("Stop should cancel the run: \(result.outcome)") }
        XCTAssertEqual(driver.codeRun, [])
        XCTAssertEqual(audit().map(\.answer), ["stopped"])
        let step = try XCTUnwrap(lines.all.first)
        for text in [step.arguments, step.resultSummary, result.toolRows.first?.argumentsJSON, result.toolRows.first?.argumentSummary] {
            XCTAssertFalse((text ?? "").contains("4242") || (text ?? "").contains("cc-number"), text ?? "")
        }
    }

    private final class LineBox: @unchecked Sendable {
        private let lock = NSLock()
        private var lines: [AuditLine] = []
        func add(_ line: AuditLine) { lock.withLock { lines.append(line) } }
        var all: [AuditLine] { lock.withLock { lines } }
    }

    func testAPlainCallOutsideYourStepRunsWithoutACard() async throws {
        let (registry, gate, driver, audit) = make(url: "https://example.org/docs")
        let result = try await registry.dispatch(toolName: "run_js", arguments: ["code": .string("document.title")])
        XCTAssertFalse(result.isError)
        XCTAssertEqual(driver.codeRun, ["document.title"])
        XCTAssertTrue(gate.pending.isEmpty)
        XCTAssertTrue(audit().isEmpty)
    }
    #endif
}
