import XCTest
@testable import WukongMind

/// The Keep history setting and what the planner does with it
/// (HistoryRetention.swift, SessionRetention.plan), on a fake clock.
final class HistoryRetentionTests: XCTestCase {
    private let site = "https://forum.example.com"
    private let now = Date(timeIntervalSince1970: 2_000_000_000)
    private let day: TimeInterval = 24 * 60 * 60

    func testTheFourOptionsAndTheirStoredDays() {
        XCTAssertEqual(HistoryRetention.allCases.map(\.rawValue), [0, 7, 30, 90])
        XCTAssertEqual(HistoryRetention(rawValue: 0), .forever)
    }

    func testForeverIsTheDefaultAndAnUnknownStoredValueMeansForever() throws {
        let defaults = try XCTUnwrap(UserDefaults(suiteName: "HistoryRetentionTests-\(UUID())"))
        XCTAssertEqual(HistoryRetention.current(defaults), .forever)
        defaults.set(30, forKey: HistoryRetention.defaultsKey)
        XCTAssertEqual(HistoryRetention.current(defaults), .days30)
        defaults.set(5, forKey: HistoryRetention.defaultsKey)
        XCTAssertEqual(HistoryRetention.current(defaults), .forever)
    }

    func testForeverHasNoCutoffAndALimitCutsThatManyDaysBack() {
        XCTAssertNil(HistoryRetention.forever.cutoff(now: now))
        XCTAssertEqual(HistoryRetention.days7.cutoff(now: now), now.addingTimeInterval(-7 * day))
        XCTAssertEqual(HistoryRetention.days90.cutoff(now: now), now.addingTimeInterval(-90 * day))
    }

    func testForeverRemovesNothingByAge() {
        let sessions = [summary("old", daysAgo: 5_000), visit("older", daysAgo: 9_000)]
        let plan = plan(sessions, retention: .forever)
        XCTAssertTrue(plan.isEmpty)
    }

    func testALimitRemovesSummariesAndVisitsOlderThanItByTheirDate() {
        let sessions = [
            summary("old-summary", daysAgo: 8), summary("new-summary", daysAgo: 6),
            visit("old-visit", daysAgo: 8), visit("new-visit", daysAgo: 6)
        ]
        XCTAssertEqual(plan(sessions, retention: .days7).remove, [key("old-summary"), key("old-visit")])
    }

    func testTheBoundaryItemExactlyAtTheLimitStays() {
        let sessions = [summary("edge", daysAgo: 7), summary("past", daysAgo: 7, plus: -1)]
        XCTAssertEqual(plan(sessions, retention: .days7).remove, [key("past")])
    }

    func testKeptOpenWatchedAndRunningTopicsSurviveAnyLimit() {
        var kept = summary("kept", daysAgo: 500)
        kept.kept = true
        let sessions = [kept, summary("open", daysAgo: 500), summary("watched", daysAgo: 500),
                        summary("running", daysAgo: 500), summary("plain", daysAgo: 500)]
        let plan = plan(sessions, protected: [key("open"), key("watched"), key("running")], retention: .days7)
        XCTAssertEqual(plan.remove, [key("plain")])
    }

    func testAChatOrInstructionsNoLongerShieldASummary() {
        var chat = summary("chat", daysAgo: 500)
        chat.history = [ChatMessage(role: .user, content: "Q")]
        var instructions = summary("instructions", daysAgo: 500)
        instructions.instructions = "Be brief"
        XCTAssertEqual(plan([chat, instructions], retention: .days7).remove, [key("chat"), key("instructions")])
    }

    func testTheSummaryCapArchivesTheOldestAtForever() {
        let sessions = (0..<41).map { index -> TopicSession in
            var value = summary("s\(index)", daysAgo: 1, plus: Double(index))
            value.history = [ChatMessage(role: .user, content: "Q")]
            return value
        }
        let result = plan(sessions, retention: .forever)
        XCTAssertEqual(result.archive, [key("s0")])
        XCTAssertTrue(result.remove.isEmpty)
    }

    // MARK: Helpers

    private func plan(
        _ sessions: [TopicSession], protected: Set<String> = [], retention: HistoryRetention
    ) -> SessionRetention.Plan {
        SessionRetention.plan(
            sessions: Dictionary(uniqueKeysWithValues: sessions.map { ($0.topicKey, $0) }),
            protected: protected, citedByRuns: [], retention: retention, now: now
        )
    }

    private func key(_ id: String) -> String { TopicIdentity.key(siteURL: site, topicID: id) }

    /// `plus` shifts the date later in seconds (negative: earlier).
    private func summary(_ id: String, daysAgo: Double, plus: Double = 0) -> TopicSession {
        var value = base(id, daysAgo: daysAgo, plus: plus)
        value.summary = "Summary"
        return value
    }

    private func visit(_ id: String, daysAgo: Double) -> TopicSession {
        var value = base(id, daysAgo: daysAgo, plus: 0)
        value.openedByUserAt = value.updatedAt
        return value
    }

    private func base(_ id: String, daysAgo: Double, plus: Double) -> TopicSession {
        var value = TopicSession(
            siteURL: site, topicID: id, url: URL(string: "\(site)/t/\(id)")!, title: id
        )
        let date = now.addingTimeInterval(-daysAgo * day + plus)
        value.updatedAt = date
        return value
    }
}
