import Foundation

/// The words the Your step card names a step with (design-your-step.md, "iOS tool set"). iOS has no tool that hands the
/// app a field's own label, so only a link's words (`open_link`) or the `ask_user_step` instruction name one. Every
/// other tool, and text with nothing usable left, gets nil and the card falls back to the kind's heading.
/// The cleaning is the extension's `handOverInstruction`; the label is page or model text, shown as plain text only.
enum YourStepLabel {
    static let linkMaxChars = 60
    /// The extension's HAND_OVER_INSTRUCTION_MAX_CHARS.
    static let instructionMaxChars = 160

    static func of(tool: String, args: [String: JSONValue], linkWords: String?) -> String? {
        switch tool {
        case BrowseToolName.openLink: linkWords.flatMap { clean($0, limit: linkMaxChars) }
        case "ask_user_step": args["instruction"]?.stringValue.flatMap { clean($0, limit: instructionMaxChars) }
        default: nil
        }
    }

    /// One plain line: no markup, links, addresses, phone numbers or invisible characters, at most `limit` characters
    /// (ending in "…" when cut). Nil when nothing with a letter or digit is left.
    static func clean(_ raw: String, limit: Int) -> String? {
        var text = raw.precomposedStringWithCompatibilityMapping.unicodeScalars
            .map { $0.properties.isWhitespace ? " " : isInvisible($0) ? "" : String($0) }.joined()
        for (pattern, template) in steps { text = text.replacingMatches(of: pattern, with: template) }
        text = text.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        guard text.contains(where: { $0.isLetter || $0.isNumber }) else { return nil }
        guard text.count > limit else { return text }
        return String(text.prefix(limit - 1)).trimmingCharacters(in: .whitespaces) + "…"
    }

    private static func isInvisible(_ scalar: Unicode.Scalar) -> Bool {
        switch scalar.properties.generalCategory {
        case .format, .control: true
        // Blank fillers that are letters or marks, not format characters. U+3164 and U+FFA0 become U+1160 once compatibility-mapped.
        default: ["\u{115F}", "\u{1160}", "\u{17B4}", "\u{17B5}", "\u{2800}", "\u{3164}"].contains(scalar)
        }
    }

    private static let steps: [(String, String)] = [
        (#"<[^>]*>"#, " "),
        (#"\[([^\]]*)\]\([^)]*\)"#, "$1"),
        (#"\b(?:[a-z][a-z0-9+.-]*://|www\.|javascript:|data:)\S*"#, " "),
        (#"\S+@\S+"#, " "),
        (#"\s*\[\.\]\s*|\s+\.\s+(?=\p{L})|。"#, "."),
        (#"[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.\p{L}{2,}\b\S*"#, " "),
        (#"\+?\d(?:[\s().-]*\d){6,}"#, " "),
        (#"[<>]"#, " ")
    ]
}

private extension String {
    func replacingMatches(of pattern: String, with template: String) -> String {
        replacingOccurrences(of: pattern, with: template, options: [.regularExpression, .caseInsensitive])
    }
}
