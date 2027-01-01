import Foundation
import XCTest
#if canImport(WukongMind)
@testable import WukongMind
#endif

/// Thinking models spend their output limit on thoughts: the request leaves room, and a reply that is
/// all thoughts is a clear failure. Recorded replies, no network.
final class ThinkingRoomTests: XCTestCase {
    #if canImport(WukongMind)
    private final class Stub: URLProtocol {
        nonisolated(unsafe) static var body = ""
        override class func canInit(with request: URLRequest) -> Bool { true }
        override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
        override func startLoading() {
            let response = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: nil)!
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: Data(Self.body.utf8))
            client?.urlProtocolDidFinishLoading(self)
        }
        override func stopLoading() {}
    }

    /// The request on the wire, for the Agent's tool turn and for the streamed reply.
    private func body(_ provider: AIProvider, _ model: String, streamed: Bool = false, tools: [AgentToolDefinition] = []) throws -> [String: Any] {
        let configuration = ProviderConfiguration(model: model, baseURL: provider.defaultBaseURL, apiKey: "k")
        let wire = streamed
            ? try AIService().makeRequest(system: "s", messages: [ChatMessage(role: .user, content: "q")], configuration: configuration, provider: provider, maxTokens: 4_096)
            : try AIService().makeToolRequest(system: "s", messages: [.user("q")], tools: tools, configuration: configuration, provider: provider, maxTokens: 4_096)
        return try XCTUnwrap(JSONSerialization.jsonObject(with: try XCTUnwrap(wire.httpBody)) as? [String: Any])
    }

    private func limit(_ provider: AIProvider, _ model: String, streamed: Bool = false) throws -> Int {
        let body = try body(provider, model, streamed: streamed)
        if let generation = body["generationConfig"] as? [String: Any] { return try XCTUnwrap(generation["maxOutputTokens"] as? Int) }
        return try XCTUnwrap((body["max_completion_tokens"] ?? body["max_tokens"]) as? Int)
    }

    /// Settings a model refuses are an error 400, so each default gets the ones its maker documents.
    func testRequestsFitTheModel() throws {
        let tools = [AgentNextSteps.definition]
        for model in [AIProvider.openAI.defaultModel, "gpt-5-mini", "o3-mini"] {
            for body in [try body(.openAI, model, streamed: true), try body(.openAI, model, tools: tools)] {
                XCTAssertNil(body["max_tokens"], model)
                XCTAssertNil(body["temperature"], model)
            }
        }
        XCTAssertEqual(try body(.openAI, AIProvider.openAI.defaultModel, tools: tools)["reasoning_effort"] as? String, "none")
        XCTAssertNil(try body(.openAI, AIProvider.openAI.defaultModel, streamed: true)["reasoning_effort"])
        XCTAssertNil(try body(.openAI, "gpt-5-mini", tools: tools)["reasoning_effort"], "GPT-5 has no such level.")
        let older = try body(.openAI, "gpt-4o", tools: tools)
        XCTAssertEqual(older["temperature"] as? Double, 0.2)
        XCTAssertNotNil(older["max_tokens"])

        func thinking(_ body: [String: Any]) -> String? { (body["thinking"] as? [String: Any])?["type"] as? String }
        XCTAssertEqual(thinking(try body(.deepSeek, AIProvider.deepSeek.defaultModel, streamed: true)), "disabled")
        XCTAssertEqual(thinking(try body(.deepSeek, "deepseek-v4-pro", tools: tools)), "disabled")
        XCTAssertNil(thinking(try body(.deepSeek, "deepseek-v4-pro", streamed: true)), "A chosen model thinks as its maker set it.")
        let router = try body(.openRouter, AIProvider.openRouter.defaultModel, tools: tools)
        XCTAssertEqual((router["reasoning"] as? [String: Any])?["effort"] as? String, "low")
        XCTAssertNil(router["temperature"])

        for provider in [AIProvider.gemini, .vertexAI] {
            for streamed in [true, false] {
                func temperature(_ model: String) throws -> Any? {
                    try XCTUnwrap(body(provider, model, streamed: streamed)["generationConfig"] as? [String: Any])["temperature"]
                }
                XCTAssertNil(try temperature(provider.defaultModel))
                XCTAssertEqual(try temperature("gemini-2.5-pro") as? Double, 0.2)
            }
        }
    }

    func testThinkingModelsGetRoomOnTopOfTheAnswerLimit() throws {
        let room = AIService.thinkingRoom
        XCTAssertEqual(try limit(.gemini, "gemini-2.5-flash"), 4_096 + room)
        XCTAssertEqual(try limit(.vertexAI, "gemini-3-pro-preview"), 4_096 + room)
        XCTAssertEqual(try limit(.openAI, "o3-mini"), 4_096 + room)
        XCTAssertEqual(try limit(.openRouter, "openai/gpt-5"), 4_096 + room)
        XCTAssertEqual(try limit(.deepSeek, "deepseek-reasoner"), 4_096 + room)
        XCTAssertEqual(try limit(.vertexAI, AIProvider.vertexAIDefaultAgentModel), 4_096 + room, "the Agent's own default")
        XCTAssertEqual(try limit(.gemini, "gemini-2.5-flash", streamed: true), 4_096 + room)
        XCTAssertEqual(try limit(.openAI, "o3-mini", streamed: true), 4_096 + room)
        XCTAssertEqual(try limit(.openAI, "gpt-4o", streamed: true), 4_096)
        // Every cloud default thinks, or may.
        for provider in [AIProvider.openRouter, .openAI, .anthropic, .groq, .gemini, .vertexAI, .xAI] {
            XCTAssertEqual(try limit(provider, provider.defaultModel), 4_096 + room, provider.rawValue)
            XCTAssertEqual(try limit(provider, provider.defaultModel, streamed: true), 4_096 + room, provider.rawValue)
        }
    }

    func testOtherModelsKeepTheirLimit() throws {
        XCTAssertEqual(try limit(.gemini, "gemini-2.0-flash"), 4_096)
        XCTAssertEqual(try limit(.openAI, "gpt-4o"), 4_096)
        XCTAssertEqual(try limit(.anthropic, "claude-haiku-4-5-20251001"), 4_096)
    }

    func testAStreamOfOnlyThoughtsStaysAClearFailure() async {
        Stub.body = #"data: {"candidates":[{"content":{"parts":[]},"finishReason":"MAX_TOKENS"}],"usageMetadata":{"thoughtsTokenCount":4096}}"#
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [Stub.self]
        let service = AIService.allowingAll(session: URLSession(configuration: config))
        let configuration = ProviderConfiguration(model: "gemini-2.5-flash", baseURL: AIProvider.gemini.defaultBaseURL, apiKey: "k")
        do {
            _ = try await service.complete(system: "s", messages: [ChatMessage(role: .user, content: "q")], configuration: configuration, provider: .gemini)
            XCTFail("Expected the empty-response error")
        } catch AssistantError.emptyResponse {
        } catch {
            XCTFail("Expected emptyResponse, got \(error)")
        }
    }
    #endif
}
