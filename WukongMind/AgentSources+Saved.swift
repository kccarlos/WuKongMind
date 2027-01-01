import Foundation

/// The sources of a saved answer: every link it cites, whatever the site, and the threads the run read.
extension AppModel {
    func savedSources(of answer: String, siteURL: String, shapes: [ForumShape]) -> [SavedSource] {
        AgentSources.extract(
            from: answer, visits: AgentSources.visits(of: shapes), parse: linkParser(siteURL: siteURL, shapes: shapes)
        )
        .prefix(SavedSource.limit).map(SavedSource.init)
    }
}

extension AgentSources {
    /// The list that ends a copied or shared answer: one line for each cited source, "1. Title: address". Empty without one.
    static func list(of sources: [Source]) -> String {
        let lines = sources.filter(\.cited).map { source in
            let address = source.url.absoluteString, title = source.title.trimmingCharacters(in: .whitespaces)
            // A title that only numbers the link, such as "1" or "S1", or repeats the address says nothing.
            let isPlain = title == address || title.range(of: #"^S?\d+$"#, options: .regularExpression) != nil
            return "\(source.number). " + (isPlain ? address : "\(title): \(address)")
        }
        guard !lines.isEmpty else { return "" }
        return "\n\n" + String(localized: "Sources") + "\n" + lines.joined(separator: "\n")
    }
}
