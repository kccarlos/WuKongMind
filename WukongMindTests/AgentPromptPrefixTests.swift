import Foundation
import XCTest
#if canImport(WukongMind)
@testable import WukongMind
#endif

/// Where the request prefix changes across a multi-turn agent run (prompt-cache stability, measure only).
///
/// One scripted Anthropic run long enough to cross `AgentHistoryPruner`'s thresholds (3 file reads,
/// 2 images): ten tool turns, then an answer. Each turn's request body is built by the real
/// `AIService.makeToolRequest`, compared with its golden in `Fixtures/AgentPromptPrefix`, and
/// request N is checked against request N+1: the cache reads request N's prefix only while it
/// is still a prefix of request N+1 (ignoring the moving `cache_control` breakpoint).
///
/// Finding: system and tools never change, and requests 1-6 are exact prefixes. From request 7 on
/// every turn rewrites an older tool result (the pruner's marker replaces it), so the cached
/// prefix ends at that message. History is stored whole; only the request carries the markers,
/// and the Anthropic encoding merges same-role turns and moves `cache_control` to the newest block.
@MainActor
final class AgentPromptPrefixTests: XCTestCase {
    private static let configuration = ProviderConfiguration(
        model: "claude-haiku-5-5", baseURL: AIProvider.anthropic.defaultBaseURL, apiKey: "fake"
    )

    // Calls 1...10: file reads at 1, 3, 5, 7, 9, 10 and screenshots at 2, 4, 6, 8.
    private static let script: [(name: String, offset: Int)] = [
        ("file_read", 0), ("screenshot", 0), ("file_read", 20), ("screenshot", 0), ("file_read", 40),
        ("screenshot", 0), ("file_read", 60), ("screenshot", 0), ("file_read", 80), ("file_read", 100)
    ]

    private struct Run {
        var bodies: [[String: Any]]
        var raw: [String]
        var history: [AgentModelTurn]
    }

    func testRequestPrefixChangesAreListedPerTurn() async throws {
        let run = try await Self.record()
        XCTAssertEqual(run.bodies.count, 11)

        // The system prompt and tools never move; only the messages can.
        for body in run.bodies.dropFirst() {
            XCTAssertEqual(try Self.bytes(body["system"]), try Self.bytes(run.bodies[0]["system"]))
            XCTAssertEqual(try Self.bytes(body["tools"]), try Self.bytes(run.bodies[0]["tools"]))
        }

        // Request N+1 against request N: the first message that differs, or nil when N is a prefix.
        var changes: [String] = []
        for index in 1..<run.bodies.count {
            let before = try Self.messages(run.bodies[index - 1])
            let after = try Self.messages(run.bodies[index])
            if let at = before.indices.first(where: { after[$0] != before[$0] }) {
                changes.append("request \(index + 1): message \(at) of \(before.count) changed")
            }
        }
        // Prints the finding: from request 7 on, every turn rewrites an older tool result.
        print("PREFIX CHANGES:\n" + changes.joined(separator: "\n"))
        XCTAssertEqual(changes, [
            "request 7: message 4 of 11 changed",
            "request 8: message 2 of 13 changed",
            "request 9: message 8 of 15 changed",
            "request 10: message 6 of 17 changed",
            "request 11: message 10 of 19 changed"
        ])

        // History is stored whole; the request carries markers instead of old reads and images.
        let stored = run.history.compactMap { turn -> [AgentModelToolResult]? in
            if case .toolResults(let results) = turn { results } else { nil }
        }.flatMap { $0 }
        XCTAssertEqual(stored.count, 10)
        XCTAssertTrue(stored.allSatisfy { !$0.content.contains("omitted") })
        XCTAssertEqual(stored.filter { !$0.images.isEmpty }.count, 4)
        let lastRequest = run.raw[10]
        XCTAssertEqual(lastRequest.components(separatedBy: "[file_read omitted").count - 1, 3)
        XCTAssertEqual(lastRequest.components(separatedBy: "[screenshot omitted").count - 1, 2)
    }

    func testEachRequestBodyMatchesItsGolden() async throws {
        let run = try await Self.record()
        for (index, body) in run.raw.enumerated() {
            let attachment = XCTAttachment(string: body)
            attachment.name = String(format: "request-%02d.json", index + 1)
            attachment.lifetime = .keepAlways
            add(attachment)
            let golden = try? String(contentsOf: Self.goldenURL(index), encoding: .utf8)
            XCTAssertEqual(body, golden, "request \(index + 1) differs from its golden")
        }
    }

    // MARK: - The scripted run

    private static func goldenURL(_ index: Int) -> URL {
        URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .appendingPathComponent("Fixtures/AgentPromptPrefix")
            .appendingPathComponent(String(format: "request-%02d.json", index + 1))
    }

    private static func bytes(_ value: Any?) throws -> Data {
        try JSONSerialization.data(withJSONObject: try XCTUnwrap(value), options: [.sortedKeys])
    }

    /// The messages with the moving `cache_control` breakpoint removed.
    private static func messages(_ body: [String: Any]) throws -> [Data] {
        try XCTUnwrap(body["messages"] as? [[String: Any]]).map { message in
            var message = message
            message["content"] = (message["content"] as? [[String: Any]])?.map { $0.filter { $0.key != "cache_control" } }
            return try bytes(message)
        }
    }

    private static func record() async throws -> Run {
        let client = WireRecordingClient()
        let loop = AgentLoop(modelClient: client, registry: ScriptedDispatcher(), maxSteps: 30)
        let result = try await loop.run(
            systemPrompt: "You are a browser agent.",
            initialHistory: [.user("Read the thread and check the page.")],
            configuration: configuration,
            provider: .anthropic
        )
        let raw = client.bodies
        let bodies = try raw.map { try XCTUnwrap(JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any]) }
        return Run(bodies: bodies, raw: raw, history: result.history)
    }

    private final class WireRecordingClient: AgentModelClient, @unchecked Sendable {
        private let lock = NSLock()
        private(set) var bodies: [String] = []

        func completeToolTurn(
            system: String, messages: [AgentModelTurn], tools: [AgentToolDefinition],
            configuration: ProviderConfiguration, provider: AIProvider, maxTokens: Int
        ) async throws -> AgentModelTurnResponse {
            let wire = try AIService().makeToolRequest(
                system: system, messages: messages, tools: tools,
                configuration: configuration, provider: provider, maxTokens: maxTokens
            )
            let turn = lock.withLock {
                bodies.append(String(decoding: wire.httpBody ?? Data(), as: UTF8.self))
                return bodies.count
            }
            guard turn <= AgentPromptPrefixTests.script.count else { return AgentModelTurnResponse(text: "Done.") }
            let step = AgentPromptPrefixTests.script[turn - 1]
            let arguments: [String: JSONValue] = step.name == "file_read"
                ? ["path": .string("crawls/f/t/thread.md"), "offset": .int(Int64(step.offset))]
                : ["area": .string("visible")]
            return AgentModelTurnResponse(text: "Notes \(turn).", toolCalls: [
                AgentModelToolCall(id: "call-\(turn)", name: step.name, arguments: arguments)
            ])
        }
    }

    private struct ScriptedDispatcher: ToolDispatching {
        let redactedSecrets: [String] = []
        let definitions = [
            AgentToolDefinition(name: "file_read", description: "Read a workspace file.", parameters: [
                ToolParameterSchema(name: "path", type: .string, description: "Path."),
                ToolParameterSchema(name: "offset", type: .integer, description: "Start.")
            ], required: ["path"]),
            AgentToolDefinition(name: "screenshot", description: "Capture the page.", parameters: [])
        ]

        func argumentSummary(for toolName: String, arguments: [String: JSONValue]) -> String { "" }

        func dispatch(toolName: String, rawArgumentsJSON: String, step: Int?) async throws -> ToolDispatchResult {
            try await dispatch(toolName: toolName, arguments: [:], step: step)
        }

        func dispatch(toolName: String, arguments: [String: JSONValue], step: Int?) async throws -> ToolDispatchResult {
            let isRead = toolName == "file_read"
            let output = isRead ? "characters \(arguments["offset"]?.strictIntValue ?? 0) of the thread" : "Screenshot taken."
            return ToolDispatchResult(
                toolName: toolName, argumentSummary: "", argumentsJSON: "{}", output: output, resultSummary: "",
                modelContent: UntrustedWebContent.wrap(output, toolName: toolName), isError: false,
                wasTruncated: false, totalCharacterCount: output.count, duration: 0,
                images: isRead ? [] : [AgentImage(data: "SU1BR0U=")]
            )
        }
    }
}
