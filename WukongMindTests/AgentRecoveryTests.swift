import Foundation
import XCTest
#if canImport(WukongMind)
@testable import WukongMind
#endif

/// The recovery table for a model turn (design-agent-recovery.md), rows (c) to (f): the real
/// `AIService` and `AgentLoop` against stubbed HTTP, no network, no real waiting.
final class AgentRecoveryTests: XCTestCase {
    #if canImport(WukongMind)
    private enum Answer {
        case reply(Int, [String: String], String)
        case fails(URLError.Code)
    }

    private final class Stub: URLProtocol {
        nonisolated(unsafe) static var answers: [Answer] = []
        nonisolated(unsafe) static var requests = 0
        /// Runs as each request starts.
        nonisolated(unsafe) static var onRequest: (@Sendable (Int) -> Void)?

        override class func canInit(with request: URLRequest) -> Bool { true }
        override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
        override func startLoading() {
            let answer = Self.answers[min(Self.requests, Self.answers.count - 1)]
            Self.requests += 1
            Self.onRequest?(Self.requests)
            switch answer {
            case .fails(let code):
                client?.urlProtocol(self, didFailWithError: URLError(code))
            case .reply(let status, let headers, let body):
                let response = HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: "HTTP/1.1", headerFields: headers)!
                client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
                client?.urlProtocol(self, didLoad: Data(body.utf8))
                client?.urlProtocolDidFinishLoading(self)
            }
        }
        override func stopLoading() {}
    }

    private final class Recorded<Value: Sendable>: @unchecked Sendable {
        private let lock = NSLock()
        private var values: [Value] = []
        func add(_ value: Value) { lock.withLock { values.append(value) } }
        var all: [Value] { lock.withLock { values } }
    }

    /// In front until a test sends it away; it comes back after being asked `returnsAfter` times.
    @MainActor
    private final class FakeForeground: AppForeground {
        var departures = 0
        var asked = 0
        private var away = 0
        /// Away until a test says it is back, however often it is asked.
        var staysAway = false
        nonisolated init() {}
        var isInBackground: Bool {
            if staysAway { return true }
            guard away > 0 else { return false }
            asked += 1
            away -= 1
            return true
        }
        func leave(returnsAfter: Int) {
            departures += 1
            away = returnsAfter
        }
    }

    private static let ok = Answer.reply(200, [:], #"{"content":[{"type":"text","text":"done"}],"stop_reason":"end_turn","usage":{"input_tokens":1,"output_tokens":1}}"#)
    private static func status(_ code: Int, retryAfter: String? = nil, _ body: String = "busy") -> Answer {
        .reply(code, retryAfter.map { ["Retry-After": $0] } ?? [:], body)
    }
    private static let configuration = ProviderConfiguration(model: "claude-haiku-5-5", baseURL: AIProvider.anthropic.defaultBaseURL, apiKey: "k")

    private let waits = Recorded<TimeInterval>()
    private let retries = Recorded<ModelRetry?>()

    private func service(_ answers: [Answer]) -> AIService {
        Stub.answers = answers
        Stub.requests = 0
        Stub.onRequest = nil
        addTeardownBlock { Stub.answers = []; Stub.onRequest = nil }
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [Stub.self]
        let service = AIService.allowingAll(session: URLSession(configuration: config))
        let waits = waits
        service.overloadWait = { waits.add($0) }
        // Not the test host's own state, which may not be in front yet.
        service.foreground = FakeForeground()
        return service
    }

    /// One whole run of one turn.
    private func run(_ service: AIService) async throws -> AgentLoopTurnResult {
        var events = AgentLoopEvents()
        let retries = retries
        events.onRetry = { retries.add($0) }
        return try await AgentLoop(modelClient: service, registry: ToolRegistry(tools: [])).run(
            systemPrompt: "s", initialHistory: [.user("hi")], configuration: Self.configuration,
            provider: .anthropic, events: events
        )
    }

    private func assertCompletes(_ service: AIService, file: StaticString = #filePath, line: UInt = #line) async {
        do {
            let result = try await run(service)
            guard case .completed(let text, _, _) = result.outcome else {
                return XCTFail("\(result.outcome)", file: file, line: line)
            }
            XCTAssertEqual(text, "done", file: file, line: line)
        } catch { XCTFail("The run failed: \(error)", file: file, line: line) }
    }

    private func assertFails(_ service: AIService, file: StaticString = #filePath, line: UInt = #line) async {
        do { _ = try await run(service); XCTFail("Expected the run to fail", file: file, line: line) } catch {}
    }

    // MARK: - (c)

    func testALostConnectionIsRetriedAndTheRunCompletes() async {
        await assertCompletes(service([.fails(.networkConnectionLost), Self.ok]))
        XCTAssertEqual(Stub.requests, 2)
        XCTAssertEqual(waits.all, [2])
        XCTAssertEqual(retries.all, [ModelRetry(attempt: 2, of: 3), nil])
    }

    func testA429IsRetriedAfterItsRetryAfter() async {
        await assertCompletes(service([Self.status(429, retryAfter: "7"), Self.ok]))
        XCTAssertEqual(Stub.requests, 2)
        XCTAssertEqual(waits.all, [7])
    }

    func testEveryBusyStatusAndNetworkErrorIsRetried() async {
        let busy: [Answer] = [500, 502, 503, 504, 529].map { Self.status($0) }
            + [.fails(.notConnectedToInternet), .fails(.cannotConnectToHost), .fails(.dnsLookupFailed)]
        for answer in busy {
            await assertCompletes(service([answer, Self.ok]))
            XCTAssertEqual(Stub.requests, 2, "\(answer)")
        }
    }

    func testThreeTriesThenTheRunFails() async {
        await assertFails(service([.fails(.networkConnectionLost)]))
        XCTAssertEqual(Stub.requests, 3)
        XCTAssertEqual(waits.all, [2, 6])
        XCTAssertEqual(retries.all, [ModelRetry(attempt: 2, of: 3), ModelRetry(attempt: 3, of: 3)])
    }

    func testARefusedKeyIsNotRetried() async {
        await assertFails(service([Self.status(401)]))
        XCTAssertEqual(Stub.requests, 1)
    }

    // MARK: - (d)

    func testATimeoutIsRetriedOnce() async {
        await assertCompletes(service([.fails(.timedOut), Self.ok]))
        XCTAssertEqual(Stub.requests, 2)
        XCTAssertEqual(waits.all, [], "300 s were already waited")

        await assertFails(service([.fails(.timedOut), .fails(.timedOut), Self.ok]))
        XCTAssertEqual(Stub.requests, 2)
    }

    // MARK: - (e)

    @MainActor
    func testARequestThatFailedInTheBackgroundWaitsForTheAppAndIsSentAgain() async {
        let service = service([.fails(.networkConnectionLost), Self.ok])
        let foreground = FakeForeground()
        service.foreground = foreground
        Stub.onRequest = { count in
            if count == 1 { DispatchQueue.main.sync { MainActor.assumeIsolated { foreground.leave(returnsAfter: 2) } } }
        }
        await assertCompletes(service)
        XCTAssertEqual(Stub.requests, 2)
        XCTAssertEqual(foreground.asked, 2, "waited for the app to come back")
        XCTAssertEqual(waits.all, [], "no back-off on top of the wait for the app")
    }

    /// A run that goes on in the background: its request starts there, and the failure is only
    /// seen once the app is back.
    @MainActor
    func testARequestStartedInTheBackgroundIsSentAgainAtOnce() async {
        let service = service([.fails(.networkConnectionLost), Self.ok])
        let foreground = FakeForeground()
        foreground.departures = 1
        foreground.staysAway = true
        service.foreground = foreground
        Stub.onRequest = { _ in DispatchQueue.main.sync { MainActor.assumeIsolated { foreground.staysAway = false } } }
        await assertCompletes(service)
        XCTAssertEqual(Stub.requests, 2)
        XCTAssertEqual(waits.all, [], "row (e), not the back-off of row (c)")
    }

    // MARK: - (f)

    @MainActor
    func testOneTurnMakesAtMostFiveRequests() async {
        // Background (1), then a timeout, a 429, a context overflow with its own resend, and more 429s.
        let tooLong = Self.status(400, "prompt is too long")
        let service = service([
            .fails(.networkConnectionLost), .fails(.timedOut), Self.status(429), Self.status(429),
            tooLong, Self.ok
        ])
        let foreground = FakeForeground()
        service.foreground = foreground
        Stub.onRequest = { count in
            if count == 1 { DispatchQueue.main.sync { MainActor.assumeIsolated { foreground.leave(returnsAfter: 1) } } }
        }
        await assertFails(service)
        XCTAssertEqual(Stub.requests, 5)
    }

    func testAContextOverflowResendSharesTheTurnsTries() async {
        await assertCompletes(service([Self.status(429), Self.status(400, "prompt is too long"), Self.status(429), Self.ok]))
        XCTAssertEqual(Stub.requests, 4)
        XCTAssertEqual(waits.all, [2, 6])
    }

    // MARK: - Stop

    func testStopDuringTheWaitStopsTheRunAtOnce() async throws {
        let service = service([.fails(.networkConnectionLost), Self.ok])
        let waiting = expectation(description: "waiting")
        service.overloadWait = { _ in
            waiting.fulfill()
            try await Task.sleep(for: .seconds(60))
        }
        let task = Task { try await self.run(service) }
        await fulfillment(of: [waiting], timeout: 5)
        task.cancel()
        let result = try await task.value
        guard case .stopped = result.outcome else { return XCTFail("\(result.outcome)") }
        XCTAssertEqual(Stub.requests, 1)
    }

    // MARK: - Waiting row

    func testTheRunningStepSaysItIsReconnecting() {
        let run = BrowserAgentRun(
            id: UUID(), prompt: "p", toolCalls: [], assistantText: "", state: .running(step: 3, maxSteps: 30),
            tokenUsage: .zero, startedAt: Date(timeIntervalSince1970: 0)
        )
        XCTAssertEqual(
            AgentWaitingRow.text(run: run, confirmationWaiting: false, retry: ModelRetry(attempt: 2, of: 3)),
            "Reconnecting, 2 of 3"
        )
    }
    #endif
}
