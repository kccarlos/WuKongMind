import Foundation

/// The next steps under an answer whose model is not asked for any (`AgentNextSteps.isOffered`): the app's own,
/// from the finished answer's shape. Nothing is asked of a model, so the answer cannot suffer and nothing is paid
/// until a tap. In the app's language, as the page's suggestions are.
enum AnswerNextSteps {
    /// Shorter answers are a fact or a "done": there is nothing to go on from.
    static let minLength = 200
    static let longLength = 1_200

    static var summarizeFirst: String { String(localized: "Summarize the first one", comment: "Suggestion under an answer that lists links: sent as the person's next message") }
    static var compare: String { String(localized: "Compare them in a table", comment: "Suggestion under an answer that lists links: sent as the person's next message") }
    static var shorter: String { String(localized: "Make it shorter", comment: "Suggestion under a long answer: sent as the person's next message") }
    static var more: String { String(localized: "Tell me more", comment: "Suggestion under an answer: sent as the person's next message") }

    static func steps(after question: String, answer: String) -> [String] {
        let text = answer
            .replacingOccurrences(of: #"\]\(https?://[^)\s]*\)"#, with: "](u)", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines.union(CharacterSet(charactersIn: "*_")))
        let length = length(text)
        // An answer that asks something waits for the person's own words.
        guard length >= minLength, let last = text.last, last != "?", last != "？" else { return [] }
        var steps: [String] = []
        if matches(linkedItem, in: text) >= 2 {
            steps.append(summarizeFirst)
            if matches(tableRule, in: text) == 0 { steps.append(compare) }
        }
        // Not straight back: "Make it shorter", then "Tell me more".
        if ![shorter, more].contains(question) { steps.append(length >= longLength ? shorter : more) }
        return steps.filter { $0 != question }
    }

    /// An item that starts with a link: a result, not a sentence with its source (`[S1](…)`) behind it.
    private static let linkedItem = #"^[ \t]*(?:[-*+]|\d{1,2}[.)])[ \t]+(?:\*\*)?\[(?!S?\d+\])[^\]\n]+\]\(u\)"#
    private static let tableRule = #"^[ \t]*\|?[ \t]*:?-{3,}:?[ \t]*\|"#

    private static func matches(_ pattern: String, in text: String) -> Int {
        (try? NSRegularExpression(pattern: pattern, options: .anchorsMatchLines))?
            .numberOfMatches(in: text, range: NSRange(text.startIndex..., in: text)) ?? 0
    }

    /// A Chinese or Japanese character says about as much as two or three letters.
    private static func length(_ text: String) -> Int {
        text.unicodeScalars.reduce(0) { $0 + ($1.value >= 0x2E80 ? 2 : 1) }
    }
}
