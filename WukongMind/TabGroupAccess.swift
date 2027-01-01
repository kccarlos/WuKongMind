import Foundation

/// Which tab groups one Agent run may see. Its own group always (the one of its conversation's tab); another one only
/// when the person wrote its name in this task or says yes on a card, which then counts until the run ends.
@MainActor
final class TabGroupAccess {
    private let tabs: BrowserTabs
    private let sourceTabID: String
    /// What the person wrote for this task.
    private let prompt: @MainActor () -> String
    /// Nil without a place to ask: then the answer is no.
    private let confirmations: AgentConfirmationGate?
    private var allowed: Set<UUID?> = []

    init(tabs: BrowserTabs, sourceTabID: String, prompt: @escaping @MainActor () -> String, confirmations: AgentConfirmationGate?) {
        self.tabs = tabs
        self.sourceTabID = sourceTabID
        self.prompt = prompt
        self.confirmations = confirmations
    }

    var ownGroupID: UUID? { (tabs.tab(id: sourceTabID) ?? tabs.currentTab).groupID }

    var ownTabs: [BrowserTab] { tabs.tabs(in: ownGroupID) }

    func isOpen(_ groupID: UUID?) -> Bool {
        groupID == ownGroupID || allowed.contains(groupID)
            || tabs.group(groupID).map { Self.names($0.name, in: prompt()) } == true
    }

    /// Asks for the groups that are not open yet, on one card.
    func open(_ groupIDs: [UUID?]) async throws -> Bool {
        let closed = groupIDs.filter { !isOpen($0) }
        guard let first = closed.first else { return true }
        let question = closed.count == 1
            ? String(localized: "Let the Agent see the tabs in “\(name(first))”?", comment: "Confirmation card: the Agent wants to list or read tabs of another tab group; the argument is the group's name")
            : String(localized: "Let the Agent see the tabs in all groups?", comment: "Confirmation card: the Agent wants to list the tabs of every tab group")
        guard try await confirmations?.ask(tool: "tabs", question: question) == true else { return false }
        allowed.formUnion(closed)
        return true
    }

    /// Closing a tab of another group is asked each time, whatever the run may see.
    func mayClose(_ tab: BrowserTab) async throws -> Bool {
        guard tab.groupID != ownGroupID else { return true }
        let question = String(localized: "Let the Agent close a tab in “\(name(tab.groupID))”?", comment: "Confirmation card: the Agent wants to close a tab of another tab group; the argument is the group's name")
        return try await confirmations?.ask(tool: "tabs", question: question, detail: tab.title) == true
    }

    /// The groups the model means by `raw`: one by its name (names can repeat), or "all". Empty when there is none.
    func groups(named raw: String) -> [UUID?] {
        let name = TabGroup.cleanName(raw)
        func same(_ other: String) -> Bool { name.compare(other, options: [.caseInsensitive, .widthInsensitive]) == .orderedSame }
        let named = tabs.groups.filter { same($0.name) }.map { UUID?.some($0.id) }
        if !named.isEmpty { return named }
        if same("all") { return [nil] + tabs.groups.map(\.id) }
        return same("Tabs") || same(BrowserTabs.ungroupedName) ? [nil] : []
    }

    func name(_ groupID: UUID?) -> String { tabs.group(groupID)?.name ?? BrowserTabs.ungroupedName }

    /// Whether the text has the name as words of its own. Chinese and Japanese have no spaces: there any place counts.
    static func names(_ name: String, in text: String) -> Bool {
        func joins(_ inside: Character?, _ outside: Character?) -> Bool {
            guard let inside, let outside, inside.unicodeScalars.first!.value < 0x2E80, outside.unicodeScalars.first!.value < 0x2E80 else { return false }
            return (inside.isLetter || inside.isNumber) && (outside.isLetter || outside.isNumber)
        }
        var start = text.startIndex
        while !name.isEmpty, let found = text.range(of: name, options: [.caseInsensitive, .widthInsensitive], range: start..<text.endIndex), !found.isEmpty {
            let before = found.lowerBound == text.startIndex ? nil : text[text.index(before: found.lowerBound)]
            let after = found.upperBound == text.endIndex ? nil : text[found.upperBound]
            if !joins(name.first, before), !joins(name.last, after) { return true }
            start = text.index(after: found.lowerBound)
        }
        return false
    }
}
