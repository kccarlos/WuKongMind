import Foundation

// MARK: - Tab groups
//
// A group is a name that tabs carry (`BrowserTab.groupID`); `BrowserTabs.tabs` stays one list in order, and a group is a
// filter over it. A tab without a group is in the unnamed Tabs. The browser shows the group of the tab in front.

struct TabGroup: Codable, Equatable, Identifiable, Sendable {
    static let limit = 20
    static let maxNameLength = 40

    private(set) var id = UUID()
    var name: String
    /// The tab last in front in this group.
    var frontTabID: String?

    init(name: String, frontTabID: String? = nil) {
        self.name = name
        self.frontTabID = frontTabID
    }

    /// One line, without spaces around it, at most 40 characters.
    static func cleanName(_ raw: String) -> String {
        let line = raw.split(whereSeparator: \.isNewline).joined(separator: " ").trimmingCharacters(in: .whitespaces)
        return String(line.prefix(maxNameLength)).trimmingCharacters(in: .whitespaces)
    }
}

extension BrowserTabs {
    /// The group shown; nil is Tabs.
    var currentGroupID: UUID? { currentTab.groupID }

    /// The tabs of the group shown, in order; never empty.
    var shownTabs: [BrowserTab] { tabs(in: currentGroupID) }

    func tabs(in groupID: UUID?) -> [BrowserTab] { tabs.filter { $0.groupID == groupID } }

    func group(_ id: UUID?) -> TabGroup? { id.flatMap { id in groups.first { $0.id == id } } }

    var canAddGroup: Bool { groups.count < TabGroup.limit }
}
