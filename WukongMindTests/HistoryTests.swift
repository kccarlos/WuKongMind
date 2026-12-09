import XCTest
@testable import WukongMind

/// How an Ask run remembers where it started (the list itself: HistoryListModelTests, HistoryTimelineTests).
@MainActor
final class HistoryTests: XCTestCase {
    func testAnAskRunDefaultsToTypedAndKeepsItsOriginThroughSync() throws {
        func run(_ origin: AgentRunOrigin = .typed) -> AgentRun {
            AgentRun(siteURL: "https://alpha.example.org", goal: "x", provider: .ollama, model: "m", origin: origin)
        }
        XCTAssertEqual(run().origin, .typed)
        for origin in AgentRunOrigin.allCases {
            let data = try JSONEncoder().encode(run(origin))
            XCTAssertEqual(try JSONDecoder().decode(AgentRun.self, from: data).origin, origin)
        }
    }
}
