import SwiftUI

/// One entry of the person's suggestion list (Settings › Agent › Suggestions):
/// a built-in's raw value with no text, so it keeps its icon and follows the
/// app's language, or any id with the person's text.
struct SuggestionEntry: Codable, Equatable, Identifiable {
    var id: String
    var text: String?
}

/// The rules of the list (`AppSettings.suggestions`, `nil`: never customized).
/// A built-in id this version does not know is kept and not shown.
enum SuggestionList {
    static let builtIns: [PageSuggestion] = [.summarize, .readAloud, .followReplies, .searchForum, .makeDark, .removeDistractions]
    static let maxCount = 20
    static let maxLength = 200

    enum Refusal: Error, Equatable { case empty, duplicate, full }

    static var defaults: [SuggestionEntry] { builtIns.map { SuggestionEntry(id: $0.rawValue) } }

    static func shown(_ list: [SuggestionEntry]?) -> [SuggestionEntry] {
        var seen = Set<String>()
        return (list ?? defaults).filter { entry in
            (entry.text != nil || builtIns.contains { $0.rawValue == entry.id }) && seen.insert(entry.id).inserted
        }
    }

    static func text(of entry: SuggestionEntry) -> String {
        entry.text ?? PageSuggestion(rawValue: entry.id)?.text ?? ""
    }

    /// A text ending in "…" (or "...") fills the box instead of sending.
    static func fills(_ text: String) -> Bool {
        text.hasSuffix("…") || text.hasSuffix("...")
    }

    /// The box text such a suggestion leaves: its sentence start plus a space.
    static func composerText(_ text: String) -> String {
        var start = Substring(text)
        if fills(text) {
            while start.last == "…" || start.last == "." { start.removeLast() }
        }
        return start.trimmingCharacters(in: .whitespaces) + " "
    }

    static func adding(_ text: String, to list: [SuggestionEntry]?) -> Result<[SuggestionEntry], Refusal> {
        let list = list ?? defaults
        if list.count >= maxCount { return .failure(.full) }
        return accepted(text, besides: shown(list)).map { list + [SuggestionEntry(id: UUID().uuidString, text: $0)] }
    }

    /// The list as it was when the text is unchanged.
    static func editing(_ id: String, to text: String, in list: [SuggestionEntry]?) -> Result<[SuggestionEntry]?, Refusal> {
        var entries = list ?? defaults
        guard let index = entries.firstIndex(where: { $0.id == id }) else { return .success(list) }
        if normalized(text) == self.text(of: entries[index]) { return .success(list) }
        return accepted(text, besides: shown(entries).filter { $0.id != id }).map {
            entries[index].text = $0
            return entries
        }
    }

    /// `offsets` and `destination` count the shown rows.
    static func deleting(_ offsets: IndexSet, from list: [SuggestionEntry]?) -> [SuggestionEntry] {
        let rows = shown(list)
        let gone = Set(offsets.map { rows[$0].id })
        return (list ?? defaults).filter { !gone.contains($0.id) }
    }

    static func moving(_ offsets: IndexSet, to destination: Int, in list: [SuggestionEntry]?) -> [SuggestionEntry]? {
        let rows = shown(list)
        var moved = rows
        moved.move(fromOffsets: offsets, toOffset: destination)
        if moved == rows { return list }
        // The shown rows take their new order; hidden entries stay where they are.
        var slots = Set(rows.map(\.id))
        var next = moved.makeIterator()
        return (list ?? defaults).map { slots.remove($0.id) == nil ? $0 : next.next() ?? $0 }
    }

    static func hasOwnText(_ list: [SuggestionEntry]?) -> Bool {
        list?.contains { $0.text != nil } ?? false
    }

    private static func normalized(_ text: String) -> String {
        let line = text.components(separatedBy: .newlines).filter { !$0.isEmpty }.joined(separator: " ")
        return String(line.trimmingCharacters(in: .whitespaces).prefix(maxLength)).trimmingCharacters(in: .whitespaces)
    }

    private static func accepted(_ text: String, besides rows: [SuggestionEntry]) -> Result<String, Refusal> {
        let text = normalized(text)
        if composerText(text) == " " { return .failure(.empty) }
        if rows.contains(where: { self.text(of: $0) == text }) { return .failure(.duplicate) }
        return .success(text)
    }
}
