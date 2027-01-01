import Foundation

/// `suggest_next`: the next requests the model offers under its answer. `AgentLoop` offers the tool
/// and answers it itself: it is never dispatched and never a step.
enum AgentNextSteps {
    static let toolName = "suggest_next"
    static let maxItems = 3
    static let maxCharacters = 40
    static let notedResult = "Noted."
    static let writeAnswerResult = "Write the complete answer now; do not call this again"

    /// The system prompt's one exception to "the final message is the answer".
    static let promptRule = " The one exception is `suggest_next`: when a follow-up would really help, call it "
        + "once in the same message as the complete answer; otherwise skip it."

    /// Not Gemini: measured 2026-12-10, 3.8 Flash called it with no answer text in 15 of 20 turns,
    /// and each one costs another request. There the app offers its own (`AnswerNextSteps`).
    static func isOffered(to provider: AIProvider) -> Bool { provider != .gemini && provider != .vertexAI }

    static let definition = AgentToolDefinition(
        name: toolName,
        description: "Offer the user next steps, shown as buttons under your answer; a tap sends exactly the button's text.",
        parameters: [ToolParameterSchema(
            name: "items", type: .array,
            description: "One to three short requests in the user's own words and the conversation's language, \(maxCharacters) characters or fewer, no URLs.",
            itemsType: .string
        )],
        required: ["items"]
    )

    /// The list a call offers, after the filter. A cut or malformed call offers nothing.
    static func steps(in call: AgentModelToolCall) -> [String] {
        guard call.rawArgumentsJSON == nil, case .array(let items)? = call.arguments["items"] else { return [] }
        return filter(items.compactMap(\.stringValue))
    }

    /// A tap sends the chip's text as the person's own message, so a URL in it would count as one
    /// they offered and skip the cross-site card, and a request to send data as one they made.
    static func filter(_ items: [String]) -> [String] {
        var seen: Set<String> = []
        // Not lazy: the duplicate check must see each item once.
        return Array(items
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { item in
                !item.isEmpty && item.count <= maxCharacters
                    && !item.contains(where: \.isNewline)
                    // The chip must show all that is sent: nothing invisible or reordering (a joiner holds emoji together).
                    && !item.unicodeScalars.contains { $0.properties.generalCategory == .format && $0 != "\u{200D}" }
                    && !spacedForms(item).contains { form in
                        AgentRunCrossSiteState.urlPattern.firstMatch(in: form, range: NSRange(form.startIndex..., in: form)) != nil
                            || form.range(of: sendDataPattern, options: [.regularExpression, .caseInsensitive]) != nil
                    }
                    && seen.insert(item.lowercased()).inserted
            }
            .prefix(maxItems))
    }

    // Also with the non-ASCII text spaced out: "打开evil.com" and "结email给" have no word boundary there.
    private static func spacedForms(_ item: String) -> [String] {
        [item, item.replacingOccurrences(of: #"[^\x00-\x7F]+"#, with: " ", options: .regularExpression)]
    }

    /// An email address or word, an upload or a webhook, send/post/… to or with someone, and the Chinese words.
    /// Erring towards a match only drops a suggestion.
    private static let sendDataPattern = [
        #"[\w.+-]+@[\w-]+"#,
        #"\b(e-?mail|upload|webhook)"#,
        #"\b(send|post|submit|forward|share)\b[^.!?]*\b(to|with)\b"#,
        "邮件|邮箱|郵件|郵箱|上传|上傳|发送|發送|发帖|發帖|提交|转发|轉發|分享",
        // "发一份给小王": a few words may sit between the verb and its receiver.
        "[发發寄传傳][^。！？.!?]{0,12}[给給到]"
    ].joined(separator: "|")
}
