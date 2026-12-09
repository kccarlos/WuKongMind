import Foundation

/// One row of the AI item index in `history.sqlite` (docs/wukongmind/design-history-page.md section 4): a
/// projection of a summary, a saved answer or a failed work record. The records stay the source of truth.
struct HistoryItem: Sendable, Equatable, Codable {
    enum Kind: Int, Sendable, Codable { case summary = 0, answer = 1, failed = 2 }

    let key: String
    let kind: Kind
    let at: Double
    let host: String
    let title: String
    /// What search matches: the first `bodyLimit` characters of the summary or answer, the error of a failed record.
    let body: String
    /// What a tap opens: a topic key, a run id, or the page URL of a failed record.
    let ref: String
    let kept: Bool

    static let bodyLimit = 4_000
}

enum HistoryIndex {
    /// The rows the live records should have: summaries (a topic with a summary), finished runs, and failed or
    /// cancelled work other than the agent's (a run carries its own error). Pure and cheap enough for any thread.
    static func items(sessions: [TopicSession], runs: [AgentRun], activities: [WorkRecord]) -> [HistoryItem] {
        sessions.compactMap(item) + runs.compactMap(item) + activities.compactMap(item)
    }

    static func item(_ session: TopicSession) -> HistoryItem? {
        guard session.hasSummary else { return nil }
        return HistoryItem(
            key: "s:" + session.topicKey, kind: .summary,
            at: max(session.updatedAt, session.chatUpdatedAt ?? .distantPast).timeIntervalSince1970,
            host: HistoryHost.of(session.siteURL) ?? "", title: session.title,
            body: String(session.summary.prefix(HistoryItem.bodyLimit)), ref: session.topicKey, kept: session.kept)
    }

    static func item(_ run: AgentRun) -> HistoryItem? {
        guard run.isFinished else { return nil }
        return HistoryItem(
            key: "a:" + run.id.uuidString, kind: .answer, at: (run.completedAt ?? run.updatedAt).timeIntervalSince1970,
            host: HistoryHost.of(run.siteURL) ?? "", title: run.goal,
            body: String((run.answer.isEmpty ? run.error : run.answer).prefix(HistoryItem.bodyLimit)),
            ref: run.id.uuidString, kept: run.kept)
    }

    static func item(_ record: WorkRecord) -> HistoryItem? {
        guard record.status == .failed || record.status == .cancelled, record.type != .agent else { return nil }
        return HistoryItem(
            key: "f:" + record.id.uuidString, kind: .failed,
            at: (record.completedAt ?? record.updatedAt).timeIntervalSince1970,
            host: HistoryHost.of(record.siteURL) ?? "", title: record.title,
            body: String(record.error.prefix(HistoryItem.bodyLimit)), ref: record.url.absoluteString, kept: false)
    }
}
