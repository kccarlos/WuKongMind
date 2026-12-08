import Foundation
import XCTest
#if canImport(WukongMind)
@testable import WukongMind
#endif

/// Overloaded (529) retry in `AIService`: stubbed HTTP answers, no network, no real waiting.
final class AgentOverloadRetryTests: XCTestCase {
    #if canImport(WukongMind)
    private final class Stub: URLProtocol {
        nonisolated(unsafe) static var answers: [(status: Int, headers: [String: String], body: String)] = []
        nonisolated(unsafe) static var requests = 0

        override class func canInit(with request: URLRequest) -> Bool { true }
        override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
        override func startLoading() {
            let answer = Self.answers[min(Self.requests, Self.answers.count - 1)]
            Self.requests += 1
            let response = HTTPURLResponse(url: request.url!, statusCode: answer.status, httpVersion: "HTTP/1.1", headerFields: answer.headers)!
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: Data(answer.body.utf8))
            client?.urlProtocolDidFinishLoading(self)
        }
        override func stopLoading() {}
    }

    private static let overloadedBody = #"{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}"#
    private static let okBody = #"{"content":[{"type":"text","text":"done"}],"stop_reason":"end_turn","usage":{"input_tokens":1,"output_tokens":1}}"#
    private static let configuration = ProviderConfiguration(model: "claude-haiku-5-5", baseURL: AIProvider.anthropic.defaultBaseURL, apiKey: "k")

    private final class Waits: @unchecked Sendable {
        private let lock = NSLock()
        private var values: [TimeInterval] = []
        func add(_ value: TimeInterval) { lock.withLock { values.append(value) } }
        var all: [TimeInterval] { lock.withLock { values } }
    }

    private func service(_ answers: [(Int, [String: String], String)], waits: Waits) -> AIService {
        Stub.answers = answers.map { (status: $0.0, headers: $0.1, body: $0.2) }
        Stub.requests = 0
        addTeardownBlock { Stub.answers = [] }
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [Stub.self]
        let service = AIService.allowingAll(session: URLSession(configuration: config))
        service.overloadWait = { waits.add($0) }
        return service
    }

    private func toolTurn(_ service: AIService) async throws -> AgentModelTurnResponse {
        try await service.completeToolTurn(
            system: "s", messages: [.user("hi")], tools: [], configuration: Self.configuration, provider: .anthropic
        )
    }

    private func stream(_ service: AIService) async throws -> String {
        try await service.complete(system: "s", messages: [ChatMessage(role: .user, content: "q")], configuration: Self.configuration, provider: .anthropic)
    }

    private func assertHTTP(_ error: Error, _ status: Int, file: StaticString = #filePath, line: UInt = #line) {
        guard case AssistantError.http(let got, _) = error else { return XCTFail("Expected AssistantError.http, got \(error)", file: file, line: line) }
        XCTAssertEqual(got, status, file: file, line: line)
    }

    // MARK: - HTTP answers

    func test529ThenOKHonoursRetryAfter() async throws {
        let waits = Waits()
        let service = service([(529, ["Retry-After": "3"], Self.overloadedBody), (200, [:], Self.okBody)], waits: waits)
        let response = try await toolTurn(service)
        XCTAssertEqual(response.text, "done")
        XCTAssertEqual(waits.all, [3])
        XCTAssertEqual(Stub.requests, 2)
    }

    func testRepeated529EndsInTheErrorAfterThreeRetries() async {
        let waits = Waits()
        let service = service([(529, [:], Self.overloadedBody)], waits: waits)
        do { _ = try await toolTurn(service); XCTFail("Expected the error") } catch { assertHTTP(error, 529) }
        XCTAssertEqual(waits.all, [1, 2, 4])
        XCTAssertEqual(Stub.requests, 4)
    }

    func testRetryAfterOverTheCapGivesTheErrorAtOnce() async {
        let waits = Waits()
        let service = service([(529, ["Retry-After": "21"], Self.overloadedBody), (200, [:], Self.okBody)], waits: waits)
        do { _ = try await toolTurn(service); XCTFail("Expected the error") } catch { assertHTTP(error, 529) }
        XCTAssertEqual(waits.all, [])
        XCTAssertEqual(Stub.requests, 1)
    }

    func testRetryAfterAtTheCapIsHonoured() async throws {
        let waits = Waits()
        let service = service([(529, ["Retry-After": "20"], Self.overloadedBody), (200, [:], Self.okBody)], waits: waits)
        _ = try await toolTurn(service)
        XCTAssertEqual(waits.all, [20])
    }

    func test503SaysOverloadedRetriesButPlain503And500DoNot() async throws {
        let waits = Waits()
        let overloaded = service([(503, [:], "The model is overloaded."), (200, [:], Self.okBody)], waits: waits)
        _ = try await toolTurn(overloaded)
        XCTAssertEqual(waits.all, [1])

        for status in [503, 500, 429] {
            let waits = Waits()
            let other = service([(status, [:], "no capacity")], waits: waits)
            do { _ = try await toolTurn(other); XCTFail("Expected the error") } catch { assertHTTP(error, status) }
            XCTAssertEqual(waits.all, [], "HTTP \(status) must not retry")
            XCTAssertEqual(Stub.requests, 1)
        }
    }

    // MARK: - Streams

    private static let deltaLine = #"data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hi"}}"#
    private static let errorLine = #"data: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}"#

    func testStreamedOverloadedEventBeforeAnyDeltaRetries() async throws {
        let waits = Waits()
        let service = service([(200, [:], Self.errorLine), (200, [:], Self.deltaLine)], waits: waits)
        let text = try await stream(service)
        XCTAssertEqual(text, "Hi")
        XCTAssertEqual(waits.all, [1])
    }

    func testStreamedOverloadedEventAfterADeltaDoesNotRetry() async {
        let waits = Waits()
        let service = service([(200, [:], Self.deltaLine + "\n" + Self.errorLine), (200, [:], Self.deltaLine)], waits: waits)
        do { _ = try await stream(service); XCTFail("Expected the error") } catch { assertHTTP(error, 529) }
        XCTAssertEqual(waits.all, [])
        XCTAssertEqual(Stub.requests, 1)
    }

    func testStreamHTTP529Retries() async throws {
        let waits = Waits()
        let service = service([(529, ["Retry-After": "2"], Self.overloadedBody), (200, [:], Self.deltaLine)], waits: waits)
        _ = try await stream(service)
        XCTAssertEqual(waits.all, [2])
    }

    // MARK: - Stop

    func testStopDuringTheWaitCancelsIt() async throws {
        let waiting = expectation(description: "waiting")
        let service = service([(529, [:], Self.overloadedBody)], waits: Waits())
        service.overloadWait = { _ in
            waiting.fulfill()
            try await Task.sleep(for: .seconds(60))
        }
        let task = Task { try await self.toolTurn(service) }
        await fulfillment(of: [waiting], timeout: 5)
        task.cancel()
        do { _ = try await task.value; XCTFail("Expected cancellation") } catch {
            XCTAssertTrue(AgentLoop.isCancellation(error), "got \(error)")
        }
        XCTAssertEqual(Stub.requests, 1, "no further request after Stop")
    }
    #endif
}
