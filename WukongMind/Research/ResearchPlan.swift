import Foundation
import Observation

/// What the plan card shows. The person can take searches out before Start.
@MainActor
@Observable
final class ResearchPlan: Equatable, Sendable {
    let question: String
    private(set) var searches: [String]
    let pages: Int
    let engine: String
    let model: String
    let tokenLimit: Int

    init(question: String, searches: [String], pages: Int, engine: String, model: String, tokenLimit: Int = ResearchFeature.tokenLimit) {
        self.question = question
        self.searches = searches
        self.pages = pages
        self.engine = engine
        self.model = model
        self.tokenLimit = tokenLimit
    }

    var tokens: Int { min(pages * ResearchFeature.tokensPerPage, tokenLimit) }

    /// The last one stays: a research without a search is no research.
    func remove(_ search: String) {
        if searches.count > 1 { searches.removeAll { $0 == search } }
    }

    nonisolated static func == (lhs: ResearchPlan, rhs: ResearchPlan) -> Bool { lhs === rhs }
}
