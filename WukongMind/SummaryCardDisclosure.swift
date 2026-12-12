import Foundation

/// What a person chose per summary card row; read by the card views, never observed.
@MainActor
final class SummaryCardChoices {
    var values: [UUID: Bool] = [:]
}

/// The rules behind the Agent's summary card: open or collapsed, and the one line it
/// shows while it writes or when it is collapsed (`design-summary-card.md` §3, §5, §7).
enum SummaryCardDisclosure {
    /// Open only for the newest summary card of the conversation; a person's tap wins.
    static func isOpen(row: UUID, newest: UUID?, choices: [UUID: Bool]) -> Bool {
        choices[row] ?? (row == newest)
    }

    /// The last finished sentence of a stream, as plain text; nil until one has ended.
    static func newestSentence(in text: String) -> String? {
        // Only the tail is read, so a long stream costs the same per token; the first piece of a cut window may be a fragment.
        let window = 600
        guard text.count > window else { return sentences(in: text).last }
        return sentences(in: String(text.suffix(window))).dropFirst().last
    }

    /// The first body sentence of the first section, at most 140 characters cut at a word.
    static func takeaway(from text: String) -> String? {
        guard let first = sentences(in: String(text.prefix(400)), includingTail: true).first else { return nil }
        guard first.count > 140 else { return first }
        let cut = first.prefix(140)
        return (cut.lastIndex(of: " ").map { String(cut[..<$0]) } ?? String(cut)) + "…"
    }

    /// Finished sentences in order, one pass. A sentence ends at `. ! ? 。！？` (a full stop only before a
    /// space, a closing mark or the end, so "2.5" does not end one) or at a line break. Heading lines are skipped.
    private static func sentences(in text: String, includingTail: Bool = false) -> [String] {
        var result: [String] = []
        var sentence = ""
        func finish() {
            if let clean = clean(sentence) { result.append(clean) }
            sentence = ""
        }
        var iterator = text.makeIterator()
        var pending = iterator.next()
        while let character = pending {
            pending = iterator.next()
            if character.isNewline {
                finish()
                continue
            }
            sentence.append(character)
            let isStop = "!?。！？".contains(character)
                || (character == "." && (pending.map { " *_)\"".contains($0) } ?? true))
            if isStop { finish() }
        }
        if includingTail { finish() }
        return result
    }

    private static func clean(_ raw: String) -> String? {
        var line = PostCitations.stripped(raw).trimmingCharacters(in: .whitespaces)
        if line.hasPrefix("#") { return nil }
        while let first = line.first, "#-*•>".contains(first) || first.isWhitespace { line.removeFirst() }
        line = line.replacingOccurrences(of: "**", with: "").replacingOccurrences(of: "_", with: "")
        line = line.trimmingCharacters(in: .whitespaces)
        return line.isEmpty ? nil : line
    }
}
