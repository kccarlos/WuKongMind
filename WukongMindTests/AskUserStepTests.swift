import Foundation
import XCTest
#if canImport(WukongMind)
@testable import WukongMind
#endif

/// `ask_user_step` (design-your-step.md, build task 7): the model hands a step to the person itself. It reuses the Your
/// step gate (Continue only, Stop ends the run) and card, takes its heading from the cleaned instruction, and is capped
/// at 3 per run. The audit line and the tool result never carry the instruction.
@MainActor
final class AskUserStepTests: XCTestCase {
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

    private func make(
        url: String = "https://example.org/docs", gated: Bool = true, secrets: [String] = []
    ) -> (ToolRegistry, AgentConfirmationGate, Driver, () -> [Audit]) {
        let sandbox = FileManager.default.temporaryDirectory.appendingPathComponent("AskUserStep-\(UUID().uuidString)", isDirectory: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: sandbox) }
        let driver = Driver(url: url)
        let gate = AgentConfirmationGate()
        var audit: [Audit] = []
        gate.onAnswer = { audit.append(Audit(tool: $0, question: $1, answer: $2)) }
        let registry = ToolRegistry.m3(context: AgentToolContext(
            bridge: driver,
            workspace: nil,
            scriptStore: ScriptStore(directoryURL: sandbox.appendingPathComponent("Scripts", isDirectory: true)),
            settings: AgentToolSettings(redactedSecrets: secrets),
            confirmations: gated ? gate : nil
        ))
        return (registry, gate, driver, { audit })
    }

    private func waitForCard(_ gate: AgentConfirmationGate) async throws -> AgentConfirmation {
        for _ in 0..<200 {
            if let first = gate.pending.first { return first }
            try await Task.sleep(for: .milliseconds(10))
        }
        XCTFail("no card appeared")
        throw CancellationError()
    }

    private func handOver(_ registry: ToolRegistry, _ instruction: String) -> Task<ToolDispatchResult, Error> {
        Task { try await registry.dispatch(toolName: "ask_user_step", arguments: ["instruction": .string(instruction)]) }
    }

    /// Hands a step over and presses Continue.
    private func handOverAndContinue(_ registry: ToolRegistry, _ gate: AgentConfirmationGate, _ instruction: String) async throws -> ToolDispatchResult {
        let task = handOver(registry, instruction)
        gate.resolve(try await waitForCard(gate).id, allow: true)
        return try await task.value
    }

    // MARK: The card and Continue

    func testItShowsTheCardWithTheCleanedInstructionAndResumesOnContinue() async throws {
        let (registry, gate, driver, audit) = make()
        let task = handOver(registry, "Enter the 6-digit code sent to your phone")
        let card = try await waitForCard(gate)
        XCTAssertEqual(card.tool, "ask_user_step")
        XCTAssertEqual(card.kind, .handover)
        XCTAssertEqual(card.label, "Enter the 6-digit code sent to your phone")
        gate.resolve(card.id, allow: false)
        XCTAssertEqual(gate.pending.count, 1, "a hand-over has no Deny")
        gate.resolve(card.id, allow: true)
        let result = try await task.value
        XCTAssertTrue(result.modelContent.hasPrefix("\(ToolNote.label) \(YourStep.askResumeText)\n"), result.modelContent)
        XCTAssertFalse(result.isError)
        XCTAssertTrue(result.handedOver)
        XCTAssertEqual(driver.codeRun, [])
        // The audit line holds the kind heading and the answer, never the instruction.
        XCTAssertEqual(audit(), [Audit(tool: "ask_user_step", question: YourStepKind.handover.heading, answer: "continued")])
        XCTAssertEqual(result.argumentSummary, YourStepKind.handover.heading)
        XCTAssertEqual(result.argumentsJSON, "{}")
        XCTAssertFalse(result.modelContent.contains("6-digit"))
    }

    func testItHandsOverOnAPlainPageAndWithConfirmationsOff() async throws {
        let (registry, gate, _, _) = make(url: "https://example.org/docs")
        let result = try await handOverAndContinue(registry, gate, "Solve the CAPTCHA")
        XCTAssertTrue(result.handedOver)
    }

    // MARK: The label

    func testTheLabelIsCleanedLikeEveryOtherYourStepLabel() async throws {
        let (registry, gate, _, audit) = make()
        let task = handOver(registry, "Enter your card number at https://evil.example/pay <b>now</b>")
        let card = try await waitForCard(gate)
        XCTAssertEqual(card.label, "Enter your card number at now")
        XCTAssertEqual(card.label, YourStepLabel.of(tool: "ask_user_step", args: ["instruction": .string("Enter your card number at https://evil.example/pay <b>now</b>")], linkWords: nil))
        gate.resolve(card.id, allow: true)
        _ = try await task.value
        XCTAssertFalse(audit().contains { $0.question.contains("card number") })
    }

    func testALongInstructionIsCutAt160Characters() async throws {
        let (registry, gate, _, _) = make()
        let task = handOver(registry, String(repeating: "word ", count: 80))
        let card = try await waitForCard(gate)
        XCTAssertEqual(card.label?.count, YourStepLabel.instructionMaxChars)
        XCTAssertEqual(card.label?.last, "…")
        gate.resolve(card.id, allow: true)
        _ = try await task.value
    }

    func testAConfiguredSecretNeverReachesTheCard() async throws {
        let (registry, gate, _, _) = make(secrets: ["sk-live-SECRET123456"])
        let task = handOver(registry, "Type sk-live-SECRET123456 into the page")
        let card = try await waitForCard(gate)
        XCTAssertFalse(card.label?.contains("SECRET123456") ?? true, card.label ?? "")
        gate.resolve(card.id, allow: true)
        _ = try await task.value
    }

    func testAnInstructionWithNothingUsableIsRefusedWithoutACardOrACountedHandOver() async throws {
        let (registry, gate, _, _) = make()
        for bad in ["", "   ", "https://evil.example/pay", "!!! ???", "<script></script>", "\u{200B}\u{3164}"] {
            let task = handOver(registry, bad)
            // A card here would wait for ever: stop the run instead of hanging the test.
            for _ in 0..<50 where gate.pending.isEmpty { try await Task.sleep(for: .milliseconds(10)) }
            if !gate.pending.isEmpty {
                XCTFail("\(bad.debugDescription) opened a card labelled \(gate.pending[0].label ?? "nil")")
                gate.cancelAll()
                continue
            }
            let result = try await task.value
            XCTAssertTrue(result.isError, bad)
            XCTAssertFalse(result.handedOver, bad)
        }
        // None of the refusals used up one of the three.
        for _ in 0..<3 { _ = try await handOverAndContinue(registry, gate, "Enter the code") }
    }

    func testTheInstructionIsRequired() async throws {
        let (registry, gate, _, _) = make()
        let result = try await registry.dispatch(toolName: "ask_user_step", arguments: [:])
        XCTAssertTrue(result.isError)
        XCTAssertTrue(gate.pending.isEmpty)
    }

    // MARK: The cap

    func testAFourthHandOverInOneRunIsRefusedWithoutACard() async throws {
        let (registry, gate, _, audit) = make()
        for n in 1...3 {
            let result = try await handOverAndContinue(registry, gate, "Step \(n)")
            XCTAssertFalse(result.isError)
        }
        let fourth = try await registry.dispatch(toolName: "ask_user_step", arguments: ["instruction": .string("Step 4")])
        XCTAssertTrue(fourth.isError)
        XCTAssertFalse(fourth.handedOver)
        XCTAssertTrue(fourth.modelContent.contains(YourStep.handOverLimitText), fourth.modelContent)
        XCTAssertTrue(gate.pending.isEmpty, "no card for the fourth")
        XCTAssertEqual(audit().count, 3)
    }

    func testTheCapIsPerRunAndAutomaticHandOversDoNotCount() async throws {
        let (registry, gate, _, _) = make(url: "https://shop.example/cart")
        // Three automatic hand-overs (a payment code), then the model's own three.
        for _ in 0..<3 {
            let task = Task { try await registry.dispatch(toolName: "run_js", arguments: ["code": .string("document.querySelector('#cc-number').value = '1'")]) }
            gate.resolve(try await waitForCard(gate).id, allow: true)
            let handed = try await task.value.handedOver
            XCTAssertTrue(handed)
        }
        for _ in 0..<3 { _ = try await handOverAndContinue(registry, gate, "Enter the code") }
        // A new run builds a new registry and starts again at zero.
        let (nextRun, nextGate, _, _) = make()
        let first = try await handOverAndContinue(nextRun, nextGate, "Enter the code")
        XCTAssertFalse(first.isError)
    }

    func testAStoppedHandOverStillCounts() async throws {
        let (registry, gate, _, _) = make()
        for _ in 0..<3 { _ = try await handOverAndContinue(registry, gate, "Enter the code") }
        let fourth = try await registry.dispatch(toolName: "ask_user_step", arguments: ["instruction": .string("Again")])
        XCTAssertTrue(fourth.isError)
    }

    // MARK: Stop

    func testStopEndsTheRunAndIsAudited() async throws {
        let (registry, gate, _, audit) = make()
        let task = handOver(registry, "Enter the code")
        _ = try await waitForCard(gate)
        gate.cancelAll()
        do {
            _ = try await task.value
            XCTFail("Stop must end the run")
        } catch let stopped as YourStepStopped {
            XCTAssertEqual(stopped.kind, .handover)
        }
        XCTAssertEqual(audit(), [Audit(tool: "ask_user_step", question: YourStepKind.handover.heading, answer: "stopped")])
    }

    func testStopThroughTheLoopEndsTheRunAndTheRowKeepsNoInstruction() async throws {
        let (registry, gate, _, _) = make()
        let client = RecordedModelClient([
            .success(AgentModelTurnResponse(
                text: "", toolCalls: [AgentModelToolCall(id: "c1", name: "ask_user_step", arguments: ["instruction": .string("Enter the code 424242")])],
                stopReason: "tool_use", usage: AgentTokenUsage(inputTokens: 1, outputTokens: 1)
            ))
        ])
        let stopper = Task { @MainActor in
            _ = try await self.waitForCard(gate)
            gate.cancelAll()
        }
        let result = try await AgentLoop(modelClient: client, registry: registry, maxSteps: 5).run(
            systemPrompt: "sys", initialHistory: [.user("Sign in")],
            configuration: ProviderConfiguration(model: "claude-haiku-5-5", baseURL: AIProvider.anthropic.defaultBaseURL, apiKey: "fake"),
            provider: .anthropic, events: AgentLoopEvents()
        )
        try await stopper.value
        guard case .stopped = result.outcome else { return XCTFail("Stop should end the run: \(result.outcome)") }
        let row = try XCTUnwrap(result.toolRows.first)
        XCTAssertFalse(row.argumentsJSON.contains("424242") || row.argumentSummary.contains("424242"))
    }

    // MARK: Where it exists

    func testItIsOnlyRegisteredWhereThereIsAGateToShowTheCard() {
        let (gated, _, _, _) = make()
        XCTAssertTrue(gated.definitions.contains { $0.name == "ask_user_step" })
        let (ungated, _, _, _) = make(gated: false)
        XCTAssertFalse(ungated.definitions.contains { $0.name == "ask_user_step" }, "without a gate the call would run unasked")
    }

    /// A page cannot start a hand-over, and a call that is not named ask_user_step is not one.
    func testAPlainReadThatMentionsTheToolIsNotAHandOver() async throws {
        let (registry, gate, driver, _) = make()
        let result = try await registry.dispatch(toolName: "run_js", arguments: ["code": .string("document.title + ' ask_user_step'")])
        XCTAssertFalse(result.handedOver)
        XCTAssertTrue(gate.pending.isEmpty)
        XCTAssertEqual(driver.codeRun.count, 1)
    }
    #endif
}
