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

    /// The output limit on the wire, for the Agent's tool turn and for the streamed reply.
    private func limit(_ provider: AIProvider, _ model: String, streamed: Bool = false) throws -> Int {
        let configuration = ProviderConfiguration(model: model, baseURL: provider.defaultBaseURL, apiKey: "k")
        let wire = streamed
            ? try AIService().makeRequest(system: "s", messages: [ChatMessage(role: .user, content: "q")], configuration: configuration, provider: provider, maxTokens: 4_096)
            : try AIService().makeToolRequest(system: "s", messages: [.user("q")], tools: [], configuration: configuration, provider: provider, maxTokens: 4_096)
        let body = try XCTUnwrap(JSONSerialization.jsonObject(with: try XCTUnwrap(wire.httpBody)) as? [String: Any])
        if let generation = body["generationConfig"] as? [String: Any] { return try XCTUnwrap(generation["maxOutputTokens"] as? Int) }
        return try XCTUnwrap(body["max_tokens"] as? Int)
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
    }

    func testOtherModelsKeepTheirLimit() throws {
        XCTAssertEqual(try limit(.gemini, "gemini-2.0-flash"), 4_096)
        XCTAssertEqual(try limit(.openAI, "gpt-4o"), 4_096)
        XCTAssertEqual(try limit(.anthropic, "claude-haiku-5-5"), 4_096)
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
