import Foundation

/// One page a research opened, as its answer and its chat keep it. No text of the page.
struct ResearchPage: Codable, Equatable, Identifiable, Sendable {
    enum Outcome: String, Codable, Sendable {
        /// Read, and it says something about the question.
        case read
        /// Read, and it says nothing about the question.
        case nothing
        /// Could not be read; `problem` says why.
        case failed
    }

    /// The address it was asked for; `url` is where that led.
    var asked: String
    var url: String
    var title: String
    var outcome: Outcome
    var problem: String?
    /// The page read before it that has the same text: one source, not two.
    var sameAs: String?

    var id: String { asked }
}

/// What the answer of a research keeps beside its text. It syncs with the answer.
struct ResearchSummary: Codable, Equatable, Sendable {
    var pages: [ResearchPage] = []
    var tokens = 0
    var pageLimit: Int
    var tokenLimit: Int

    var readCount: Int { pages.count { $0.outcome != .failed } }
}

/// What one page says about the question: the model's short notes, and quotes that are word for word in the page's text.
/// Both come from a web page: they reach a model only wrapped as untrusted.
struct ResearchNotes: Codable, Equatable, Sendable {
    var points: [String] = []
    var quotes: [String] = []

    var isEmpty: Bool { points.isEmpty && quotes.isEmpty }
}

/// One research on disk, written after each page, so that none is read or paid for twice. On this device only.
struct ResearchRecord: Codable, Equatable, Identifiable, Sendable {
    /// The run's task id, which is also its saved answer's id.
    var id: String
    /// The chat's runs before it, and the answers it was continued from (as in a task record).
    var earlier: [String] = []
    var question: String
    var createdAt: Date
    var updatedAt: Date
    /// The page the person asked on.
    var pageURL = ""
    /// The searches on the plan the person agreed to.
    var searches: [String] = []
    /// The links its searches showed: addresses it may open without asking.
    var given: [String] = []
    var summary: ResearchSummary
    /// By `ResearchPage.asked`.
    var notes: [String: ResearchNotes] = [:]
    /// The report is written; without it the research can go on.
    var isAnswered = false

    /// Hosts whose pages it opened, or was asked on.
    var hosts: Set<String> {
        Set(([pageURL] + summary.pages.flatMap { [$0.asked, $0.url] }).compactMap(HistoryHost.of))
    }

    var head: TaskRecordHead {
        TaskRecordHead(id: id, start: createdAt, modified: updatedAt, question: String(question.prefix(500)), earlier: earlier, hosts: hosts)
    }
}
