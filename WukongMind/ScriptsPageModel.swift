import Foundation
import Observation

/// What the scripts page shows (docs/wukongmind/design-scripts-page.md): Current site and Needs attention on top, then
/// the sites, for its search text and its All / On / Needs attention filter. It reads only script data: the store, and
/// closures for update notices and the page being browsed.
/// `query` is the text to apply; the view debounces typing before it sets it.
@MainActor
@Observable
final class ScriptsPageModel {
    enum Filter {
        case all, on, needsAttention
    }

    enum SiteOrder {
        case recentlyUsed, alphabetical
    }

    /// What the page lists. `currentSite` and `needsAttention` are pinned on top and only shown while not searching
    /// or filtering; a script is listed under every site it matches.
    struct Layout {
        var currentSite: ScriptStore.ManagerScriptGroup?
        var needsAttention: [UserScript]
        var sites: [ScriptStore.ManagerScriptGroup]

        var isEmpty: Bool { currentSite == nil && needsAttention.isEmpty && sites.isEmpty }
    }

    /// One site's page: its scripts, the learned read tools with their state, and the all-sites scripts that run there too.
    struct SitePage: Equatable {
        struct Tool: Equatable {
            enum Status { case learned, broken, notLearned }
            var slot: SiteToolSlot
            var status: Status
            /// The reader script behind a learned or broken tool; `nil` once it was deleted.
            var script: UserScript?
            var failure: String?
        }

        var host: String?
        var scripts: [UserScript]
        var tools: [Tool]
        var alsoRunsHere: [UserScript]
    }

    /// Below this many scripts the filter is hidden and only search shows.
    static let filterThreshold = 8

    var query = ""
    var filter: Filter = .all
    var siteOrder: SiteOrder = .recentlyUsed

    @ObservationIgnored private let store: ScriptStore
    @ObservationIgnored private let hasUpdate: (String) -> Bool
    @ObservationIgnored private let currentURL: () -> URL?
    /// Parsing a rule compiles a regex, so a script's hosts are kept until its rules change.
    @ObservationIgnored private var hostCache: [String: (rules: [String], hosts: [String?])] = [:]

    @ObservationIgnored private let toolState: (String) -> SiteToolState?

    init(store: ScriptStore, hasUpdate: @escaping (String) -> Bool, currentURL: @escaping () -> URL? = { nil }, toolState: @escaping (String) -> SiteToolState? = { _ in nil }) {
        self.store = store
        self.toolState = toolState
        self.hasUpdate = hasUpdate
        self.currentURL = currentURL
    }

    var showsFilter: Bool { store.scripts.count >= Self.filterThreshold }

    var needsAttentionCount: Int { store.scripts.lazy.filter(needsAttention).count }

    var isFiltering: Bool { !trimmedQuery.isEmpty || (showsFilter && filter != .all) }

    /// The page's sections for the query and the filter.
    var layout: Layout {
        guard isFiltering else {
            return Layout(currentSite: currentSiteGroup(), needsAttention: ScriptStore.sortedByName(store.scripts.filter(needsAttention)), sites: sites(of: store.scripts))
        }
        let text = trimmedQuery
        let activeFilter = showsFilter ? filter : .all
        let kept = store.scripts.filter { script in
            (text.isEmpty || Self.matches(script, text: text)) && passes(script, activeFilter)
        }
        return Layout(currentSite: nil, needsAttention: [], sites: sites(of: kept))
    }

    /// `host` is a site of the list, `nil` for All sites. Tool state is read once, for this site only; only a concrete
    /// host can have learned tools, and All sites has nothing else running there.
    func sitePage(host: String?) -> SitePage {
        let scripts = ScriptStore.sortedByName(store.scripts.filter { hosts(of: $0).contains(host) })
        guard let host else { return SitePage(host: nil, scripts: scripts, tools: [], alsoRunsHere: []) }
        let everywhere = ScriptStore.sortedByName(store.scripts.filter { hosts(of: $0).contains(nil) })
        guard !host.contains("*") else { return SitePage(host: host, scripts: scripts, tools: [], alsoRunsHere: everywhere) }
        let state = toolState(host)
        let tools = SiteToolSlot.allCases.map { slot -> SitePage.Tool in
            let slotState = state?.slot(slot) ?? SiteSlotState()
            switch slotState.status {
            case .learned:
                return .init(slot: slot, status: .learned, script: slotState.scriptID.flatMap(store.script(id:)), failure: nil)
            case .broken:
                return .init(slot: slot, status: .broken, script: slotState.scriptID.flatMap(store.script(id:)), failure: slotState.failure?.sentence)
            case .untried, .failed, .notApplicable:
                return .init(slot: slot, status: .notLearned, script: nil, failure: nil)
            }
        }
        return SitePage(host: host, scripts: scripts, tools: tools, alsoRunsHere: everywhere)
    }

    /// The scripts of the page being browsed, on or off; `nil` on the home page or when none match.
    private func currentSiteGroup() -> ScriptStore.ManagerScriptGroup? {
        guard let url = currentURL(), let host = url.host(percentEncoded: false) else { return nil }
        let matching = store.sortedMatchingScripts(for: url)
        return matching.isEmpty ? nil : ScriptStore.ManagerScriptGroup(host: host, scripts: matching)
    }

    /// One group per site, "All sites" first. Recently used: the site whose script ran last comes first, sites with
    /// no run after them; ties and A-Z by host. Scripts within a site are sorted by name.
    private func sites(of scripts: [UserScript]) -> [ScriptStore.ManagerScriptGroup] {
        var buckets: [String?: [UserScript]] = [:]
        for script in scripts {
            for host in hosts(of: script) { buckets[host, default: []].append(script) }
        }
        let groups = buckets.map { ScriptStore.ManagerScriptGroup(host: $0.key, scripts: ScriptStore.sortedByName($0.value)) }
        let lastRuns = Dictionary(groups.map { group in
            (group.host, group.scripts.compactMap { store.lastExecutedAt[$0.id] }.max() ?? Date.distantPast)
        }, uniquingKeysWith: { first, _ in first })
        return groups.sorted { lhs, rhs in
            switch (lhs.host, rhs.host) {
            case (nil, nil): return false
            case (nil, _): return true
            case (_, nil): return false
            case let (left?, right?):
                if siteOrder == .recentlyUsed, let l = lastRuns[lhs.host], let r = lastRuns[rhs.host], l != r { return l > r }
                return left.localizedStandardCompare(right) == .orderedAscending
            }
        }
    }

    private func hosts(of script: UserScript) -> [String?] {
        if let cached = hostCache[script.id], cached.rules == script.matchRules { return cached.hosts }
        let hosts = script.managerGroupHosts
        hostCache[script.id] = (script.matchRules, hosts)
        return hosts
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
