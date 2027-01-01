import Foundation

/// The two decisions about deep research that are the owner's, each in this one place.
enum ResearchFeature {
    /// The one switch. Off: the Agent gets no research tool and its prompt is as before.
    static let isOnByDefault = false

    static var isOn: Bool {
        #if DEBUG
        if let forced { return forced }
        if ProcessInfo.processInfo.arguments.contains("-dc-deep-research") { return true }
        #endif
        return isOnByDefault
    }

    /// Whether the searches on the plan card need a second yes when they go to the search engine.
    enum SearchRule: Sendable {
        /// Each search asks, as an address the Agent wrote itself does everywhere else.
        case askEachTime
        /// The plan card showed the exact words, and nothing had been read before it: its searches count as addresses the
        /// person gave. Later searches come as one card with all their words.
        case planIsApproval
    }

    static let searchRule = SearchRule.askEachTime

    static let pageLimit = 20
    static let tokenLimit = 500_000
    /// Kept back for writing the report.
    static let reportTokens = 40_000
    /// For the estimate on the card.
    static let tokensPerPage = 15_000

    #if DEBUG
    /// Tests turn it on or off here.
    nonisolated(unsafe) static var forced: Bool?
    #endif
}
