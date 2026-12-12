import Foundation

// MARK: - Home's Sites grid, Bookmarks and Recent list (design-unified.md §3): the decisions, no views
//
// - `SiteVisit`        a site the user visited, kept on this device only
// - `SiteVisitStore`   the visits, pinned web sites and counts (UserDefaults)
// - `HomeSite`         one tile: a forum from the directory, or any other site
// - `HomeSites`        which tiles show and in what order (pinned first, then most visited)
// - `HomeBookmarks`    the saved pages Home lists
// - `HomeRecent`       the newest History items Home lists

/// A site the user visited. Forums keep their name, icon and pin in the forum
/// directory (the engines' data model, unchanged); this record adds the visit
/// count for them, and everything for other sites. Stored on this device, not
/// synced.
struct SiteVisit: Codable, Equatable, Identifiable {
    /// `scheme://host[:port]` of a web site; the directory's site URL for a forum.
    var siteURL: String
    var name: String
    var isForum: Bool
    var visitCount: Int
    var lastVisitedAt: Date
    /// Pinned web sites only; forums are pinned in the directory.
    var isPinned = false
    var pinOrder = 0

    var id: String { siteURL }
}

/// One tile on Home's Sites grid.
struct HomeSite: Identifiable, Equatable {
    let siteURL: String
    var name: String
    var iconURL: URL?
    /// The directory forum behind a forum tile; nil for any other site.
    var forum: Forum?
    var isPinned: Bool
    var visitCount: Int
    var lastVisitedAt: Date?

    var id: String { siteURL }
    var isForum: Bool { forum?.hasReader == true }
    var host: String { ForumSite.host(of: siteURL) }
    var url: URL? { URL(string: siteURL) }
    /// Whether a page of `siteURL` belongs to this tile.
    func isAt(_ siteURL: String?) -> Bool { siteURL.map(HomeSites.tileKey) == HomeSites.tileKey(self.siteURL) }
}

enum HomeSites {
    /// Tiles shown before the Add tile.
    static let limit = 11
    /// The most recent visit within this many seconds does not count again.
    static let visitDebounce: TimeInterval = 60

    /// Pinned first (forums in their order, then web sites in theirs), then by
    /// visit count, newest visit breaking ties. Records of one site (`tileKey`)
    /// are one tile.
    static func tiles(forums: [Forum], visits: [SiteVisit], limit: Int = limit) -> [HomeSite] {
        var records: [String: (forums: [Forum], visits: [SiteVisit])] = [:]
        var keys: [String] = []
        for forum in forums {
            let key = tileKey(forum.siteURL)
            if records[key] == nil { keys.append(key) }
            records[key, default: ([], [])].forums.append(forum)
        }
        for visit in visits {
            let key = tileKey(visit.siteURL)
            if records[key] == nil { keys.append(key) }
            records[key, default: ([], [])].visits.append(visit)
        }
        var pinnedForums: [(order: Int, tile: HomeSite)] = []
        var pinnedWeb: [(order: Int, tile: HomeSite)] = []
        var others: [HomeSite] = []
        for key in keys {
            guard let record = records[key], let (tile, pinOrder) = merged(record.forums, record.visits) else { continue }
            if !tile.isPinned {
                others.append(tile)
            } else if tile.forum != nil {
                pinnedForums.append((pinOrder, tile))
            } else {
                pinnedWeb.append((pinOrder, tile))
            }
        }
        let pinned = pinnedForums.sorted { $0.order < $1.order } + pinnedWeb.sorted { $0.order < $1.order }
        return Array((pinned.map(\.tile) + others.sorted(by: frequentFirst)).prefix(limit))
    }

    /// One site's records as its tile and pin order. The directory entry wins for
    /// name, icon, pin and address (one with a reader first, then a pinned one);
    /// without one the most recently visited address does. Counts add up and the
    /// newest visit dates the tile. A forum visit alone is no tile.
    private static func merged(_ forums: [Forum], _ visits: [SiteVisit]) -> (HomeSite, Int)? {
        let entry = forums.max {
            ($0.hasReader ? 1 : 0, $0.isPinned ? 1 : 0, $0.lastVisitedAt ?? .distantPast)
                < ($1.hasReader ? 1 : 0, $1.isPinned ? 1 : 0, $1.lastVisitedAt ?? .distantPast)
        }
        let web = entry == nil ? visits.filter { !$0.isForum } : visits
        let latest = web.max { $0.lastVisitedAt < $1.lastVisitedAt }
        var count = web.reduce(0) { $0 + $1.visitCount }
        guard let entry else {
            guard let latest else { return nil }
            let pins = web.filter(\.isPinned).map(\.pinOrder)
            let tile = HomeSite(
                siteURL: latest.siteURL, name: latest.name, iconURL: nil, forum: nil,
                isPinned: !pins.isEmpty, visitCount: count, lastVisitedAt: latest.lastVisitedAt
            )
            return (tile, pins.min() ?? 0)
        }
        // A forum visited before counts were kept has been visited once at least.
        count += forums.filter { forum in forum.lastVisitedAt != nil && !web.contains { $0.siteURL == forum.siteURL } }.count
        let pins = forums.filter(\.isPinned).map(\.pinOrder)
        let tile = HomeSite(
            siteURL: entry.siteURL,
            name: entry.displayName,
            iconURL: entry.iconURL,
            forum: entry,
            isPinned: !pins.isEmpty,
            visitCount: count,
            lastVisitedAt: (forums.compactMap(\.lastVisitedAt) + [latest?.lastVisitedAt].compactMap { $0 }).max()
        )
        return (tile, pins.min() ?? 0)
    }

    /// What makes two records one site on Home: the host without a leading
    /// `www.`, a port that is not the scheme's own, and the base path. The scheme
    /// does not count. Plain string work: this runs in `HomeList.body`.
    static func tileKey(_ siteURL: String) -> String {
        var rest = Substring(siteURL)
        var defaultPort = ":443"
        if let colon = rest.firstIndex(of: ":"), rest[colon...].hasPrefix("://") {
            if rest[..<colon].lowercased() == "http" { defaultPort = ":80" }
            rest = rest[colon...].dropFirst(3)
        }
        while rest.hasSuffix("/") { rest = rest.dropLast() }
        let slash = rest.firstIndex(of: "/") ?? rest.endIndex
        var host = rest[..<slash].lowercased()
        if host.hasPrefix("www.") { host.removeFirst(4) }
        if host.hasSuffix(defaultPort) { host.removeLast(defaultPort.count) }
        return host + rest[slash...]
    }

    private static func frequentFirst(_ lhs: HomeSite, _ rhs: HomeSite) -> Bool {
        if lhs.visitCount != rhs.visitCount { return lhs.visitCount > rhs.visitCount }
        return (lhs.lastVisitedAt ?? .distantPast) > (rhs.lastVisitedAt ?? .distantPast)
    }

    /// The site a page belongs to: `scheme://host[:port]`, nil for anything
    /// that is not an http(s) page.
    static func originOf(_ url: URL?) -> String? {
        guard let url, let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https",
              let host = url.host?.lowercased(), !host.isEmpty
        else {
            return nil
        }
        let port = url.port.map { ":\($0)" } ?? ""
        return "\(scheme)://\(host)\(port)"
    }

    /// "news.example.com" for `https://www.news.example.com`.
    static func displayName(forOrigin origin: String) -> String {
        var host = ForumSite.host(of: origin)
        if host.hasPrefix("www.") { host.removeFirst(4) }
        return host
    }

    /// Tiles whose name or address contains `text` (the address field's suggestions).
    static func matches(_ tiles: [HomeSite], for text: String, limit: Int = 4) -> [HomeSite] {
        let needle = text.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !needle.isEmpty else { return [] }
        return Array(
            tiles.filter { $0.name.lowercased().contains(needle) || $0.host.lowercased().contains(needle) }
                .prefix(limit)
        )
    }
}

/// The visits behind Home's Sites grid. Local to the device.
@MainActor
final class SiteVisitStore: ObservableObject {
    nonisolated static let defaultsKey = "wk.siteVisits"
    /// Visits kept; the least visited, oldest ones go first.
    nonisolated static let maximumSites = 200

    @Published private(set) var visits: [SiteVisit]
    /// DEBUG `-dc-no-forums`: Home shows no visited sites (nothing is deleted).
    var hidesVisits = false {
        didSet { objectWillChange.send() }
    }
    private let defaults: UserDefaults
    private let key: String

    init(defaults: UserDefaults = .standard, key: String = SiteVisitStore.defaultsKey) {
        self.defaults = defaults
        self.key = key
        if let data = defaults.data(forKey: key), let decoded = try? JSONDecoder().decode([SiteVisit].self, from: data) {
            visits = decoded
        } else {
            visits = []
        }
    }

    /// The visits Home lists.
    var shownVisits: [SiteVisit] { hidesVisits ? [] : visits }

    func visit(for siteURL: String) -> SiteVisit? {
        visits.first { $0.siteURL == siteURL }
    }

    /// Counts a visit to `siteURL`; a second visit within a minute does not count.
    func noteVisit(siteURL: String, name: String, isForum: Bool, at now: Date = Date()) {
        if let index = visits.firstIndex(where: { $0.siteURL == siteURL }) {
            guard now.timeIntervalSince(visits[index].lastVisitedAt) > HomeSites.visitDebounce else { return }
            visits[index].visitCount += 1
            visits[index].lastVisitedAt = now
            if !name.isEmpty, !isForum { visits[index].name = name }
        } else {
            visits.append(SiteVisit(siteURL: siteURL, name: name, isForum: isForum, visitCount: 1, lastVisitedAt: now))
            prune()
        }
        save()
    }

    /// Pins (or unpins) a web site. A pinned site goes last among the pinned ones.
    func setPinned(_ pinned: Bool, siteURL: String) {
        guard let index = visits.firstIndex(where: { $0.siteURL == siteURL }), visits[index].isPinned != pinned else { return }
        visits[index].pinOrder = pinned ? (visits.filter(\.isPinned).map(\.pinOrder).max() ?? -1) + 1 : 0
        visits[index].isPinned = pinned
        save()
    }

    /// Forgets a site (a web site is back on Home after its next visit).
    func remove(siteURL: String) {
        guard visits.contains(where: { $0.siteURL == siteURL }) else { return }
        visits.removeAll { $0.siteURL == siteURL }
        save()
    }

    private func prune() {
        guard visits.count > Self.maximumSites else { return }
        let keep = visits.sorted {
            if $0.isPinned != $1.isPinned { return $0.isPinned }
            if $0.visitCount != $1.visitCount { return $0.visitCount > $1.visitCount }
            return $0.lastVisitedAt > $1.lastVisitedAt
        }
        visits = Array(keep.prefix(Self.maximumSites))
    }

    private func save() {
        if let data = try? JSONEncoder().encode(visits) { defaults.set(data, forKey: key) }
    }
}

// MARK: - Bookmarks

/// The bookmarks behind Home's section (docs/wukongmind/design-home-bookmarks.md): taken from the store's snapshot
/// before the first frame (so no second draw), then read again only after an add or a delete.
@MainActor
final class HomeBookmarks: ObservableObject {
    nonisolated static let limit = 3

    @Published private(set) var newest: [Bookmark] = []
    @Published private(set) var failedRemove: String?

    private let store: BookmarkStore
    private var hasRead = false

    init(store: BookmarkStore) {
        self.store = store
        if let saved = store.homeSnapshot() {
            newest = saved
            hasRead = true
        }
    }

    func loadOnce() async {
        if !hasRead { await refresh() }
    }

    /// Publishes only a change, so Home without bookmarks is not drawn again.
    func refresh() async {
        let list = await store.list()
        hasRead = list != nil
        let next = Array((list ?? []).prefix(BookmarkStore.homeCount))
        if next != newest { newest = next }
    }

    func remove(_ key: String) async {
        if failedRemove != nil { failedRemove = nil }
        if await store.remove(url: key) {
            await refresh()
        } else {
            failedRemove = key
        }
    }

    /// The newest `limit`, leaving out the front page of a site that already has a tile.
    nonisolated static func rows(_ newest: [Bookmark], tiles: [HomeSite]) -> [Bookmark] {
        let sites = Set(tiles.compactMap { HomeSites.originOf($0.url) })
        let rows = newest.lazy.filter { bookmark in
            guard let url = URL(string: bookmark.url), url.query == nil, url.path == "/" || url.path.isEmpty,
                  let origin = HomeSites.originOf(url) else { return true }
            return !sites.contains(origin)
        }
        return Array(rows.prefix(limit))
    }
}

// MARK: - Recent

/// One row of Home's Recent: an item of History (design-unified.md §3). Its
/// text is the first words of what was asked or summarized.
struct HomeRecentItem: Identifiable, Equatable {
    enum Kind: Equatable {
        /// A saved Agent answer, from a forum or an ordinary page.
        case agent
        /// An "Ask the forum" run.
        case ask
        case summary
    }

    enum Target: Equatable {
        case topic(String)
        case askRun(UUID)
    }

    var id: String
    var kind: Kind
    var title: String
    var host: String
    var date: Date
    var target: Target

    /// Gold marks the Agent: its conversations and the forum search it runs.
    var isAgent: Bool { kind == .agent || kind == .ask }
}

enum HomeRecent {
    static let limit = 3
    static let titleLength = 80

    /// The newest `limit` History items: saved summaries and the
    /// saved answers (Research and Agent).
    static func items(
        sessions: [TopicSession],
        runs: [AgentRun],
        limit: Int = limit
    ) -> [HomeRecentItem] {
        // Newest first, and only the newest `limit` of each kind are turned into rows.
        var items: [HomeRecentItem] = []
        var kept = 0
        for session in sessions.sorted(by: { $0.updatedAt > $1.updatedAt }) where kept < limit && session.hasSummary {
            kept += 1
            items.append(HomeRecentItem(
                id: "session-\(session.topicKey)",
                kind: .summary,
                title: firstWords(session.title),
                host: ForumSite.host(of: session.siteURL),
                date: session.updatedAt,
                target: .topic(session.topicKey)
            ))
        }
        for run in runs.sorted(by: { $0.createdAt > $1.createdAt }).prefix(limit) {
            items.append(HomeRecentItem(
                id: "run-\(run.id.uuidString)",
                kind: run.loop == .agent ? .agent : .ask,
                title: firstWords(run.goal),
                host: ForumSite.host(of: run.siteURL),
                date: run.createdAt,
                target: .askRun(run.id)
            ))
        }
        return Array(items.sorted { $0.date > $1.date }.prefix(limit))
    }

    /// The one-line title of a conversation for History and the saved answer, and whether
    /// the goal has more than that line (so the whole question can still be opened).
    static func headline(of goal: String) -> (title: String, isCut: Bool) {
        let title = firstWords(goal)
        return (title, title != goal)
    }

    /// The text cut at a word near `titleLength`, on one line. It reads only
    /// the first line's first `titleLength` characters, not the whole text.
    static func firstWords(_ text: String) -> String {
        guard let start = text.firstIndex(where: { !$0.isWhitespace }) else { return "" }
        let line = text[start...]
        let head = line.prefix(titleLength).prefix(while: { !$0.isNewline })
        let rest = line.dropFirst(titleLength).prefix(while: { !$0.isNewline })
        let trimmedHead = String(head).trimmingCharacters(in: .whitespacesAndNewlines)
        guard head.count == titleLength, !rest.allSatisfy(\.isWhitespace) else { return trimmedHead }
        let cut = head
        if let space = cut.lastIndex(of: " "), cut.distance(from: cut.startIndex, to: space) > titleLength / 2 {
            return String(cut[..<space]) + "…"
        }
        return String(cut) + "…"
    }
}
