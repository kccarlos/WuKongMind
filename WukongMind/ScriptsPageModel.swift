import Foundation
import Observation

/// What the scripts page shows for its search text and its All / On / Needs attention filter
/// (docs/wukongmind/design-scripts-page.md). It reads only script data: the store, and a closure for update notices.
/// `query` is the text to apply; the view debounces typing before it sets it.
@MainActor
@Observable
final class ScriptsPageModel {
    enum Filter: CaseIterable {
        case all, on, needsAttention
    }

    /// Below this many scripts the filter is hidden and only search shows.
    static let filterThreshold = 8

    var query = ""
    var filter: Filter = .all

    @ObservationIgnored private let store: ScriptStore
    @ObservationIgnored private let hasUpdate: (String) -> Bool

    init(store: ScriptStore, hasUpdate: @escaping (String) -> Bool) {
        self.store = store
        self.hasUpdate = hasUpdate
    }

    var showsFilter: Bool { store.scripts.count >= Self.filterThreshold }

    var needsAttentionCount: Int { store.scripts.lazy.filter(needsAttention).count }

    var isFiltering: Bool { !trimmedQuery.isEmpty || (showsFilter && filter != .all) }

    /// The groups to list: the scripts that match the query and the filter, grouped as the manager always did.
    var groups: [ScriptStore.ManagerScriptGroup] {
        guard isFiltering else { return store.managerGroups }
        let text = trimmedQuery
        let activeFilter = showsFilter ? filter : .all
        let kept = store.scripts.filter { script in
            (text.isEmpty || Self.matches(script, text: text)) && passes(script, activeFilter)
        }
        return ScriptStore.managerGroups(of: kept)
    }

    /// An error, a script turned off by the app (after errors, or a library that failed its check), or an update waiting.
    func needsAttention(_ script: UserScript) -> Bool {
        store.error(for: script.id) != nil
            || (!script.isEnabled && script.disabledReason?.isEmpty == false)
            || hasUpdate(script.id)
    }

    /// Name, any @match rule, @description or provided tool name contains `text`, ignoring case and accents.
    nonisolated static func matches(_ script: UserScript, text: String) -> Bool {
        func has(_ field: String) -> Bool {
            field.range(of: text, options: [.caseInsensitive, .diacriticInsensitive]) != nil
        }
        return has(script.name)
            || script.matchRules.contains(where: has)
            || script.metadata.values(for: "@description").contains(where: has)
            || script.metadata.provides.contains(where: has)
    }

    private var trimmedQuery: String { query.trimmingCharacters(in: .whitespacesAndNewlines) }

    private func passes(_ script: UserScript, _ filter: Filter) -> Bool {
        switch filter {
        case .all: true
        case .on: script.isEnabled
        case .needsAttention: needsAttention(script)
        }
    }
}
