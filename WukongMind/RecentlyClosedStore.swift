import Foundation

/// One Recently Closed entry on disk: what Reopen needs, without the page's picture.
struct SavedClosedTab: Codable, Sendable {
    var tab: SavedBrowserTab
    var index: Int
    var wasCurrent: Bool
    var hadConversation: Bool
    var addedHistoryRunIDs: [UUID]
    var conversation: SavedAgentConversation
    /// Seconds since the reference date: exact, unlike the dates in the file, so the order is kept.
    private var closedAtSeconds: Double
    var closedAt: Date {
        get { Date(timeIntervalSinceReferenceDate: closedAtSeconds) }
        set { closedAtSeconds = newValue.timeIntervalSinceReferenceDate }
    }

    init(_ entry: ClosedBrowserTabSnapshot) {
        tab = entry.savedTab
        index = entry.index
        wasCurrent = entry.wasCurrent
        hadConversation = entry.hadConversation
        addedHistoryRunIDs = entry.addedHistoryRunIDs
        conversation = entry.conversation
        closedAtSeconds = entry.closedAt.timeIntervalSinceReferenceDate
    }

    /// The Home tab that took a closed tab's place is not remembered: after a quit it is a tab like any other.
    var entry: ClosedBrowserTabSnapshot {
        ClosedBrowserTabSnapshot(
            savedTab: tab, index: index, wasCurrent: wasCurrent, snapshot: nil, conversation: conversation,
            hadConversation: hadConversation, addedHistoryRunIDs: addedHistoryRunIDs, replacementHomeTabID: nil, closedAt: closedAt
        )
    }
}

/// The Recently Closed list next to `state.json`: one file per entry (`RecentlyClosed/<conversation id>.json`), so a
/// close writes one file and forgetting an entry deletes one. Read and written off the main thread, in order.
final class RecentlyClosedStore: @unchecked Sendable {
    private let directory: URL
    private let queue = DispatchQueue(label: "WukongMind.recently-closed", qos: .utility)
    /// An answer and its History record are matched by time: the dates lose the same fraction of a second here as in
    /// `state.json` and the open tabs' files.
    private let encoder = JSONEncoder()
    private let decoder = JSONDecoder()

    init(baseDirectory: URL) {
        directory = baseDirectory.appendingPathComponent("RecentlyClosed", isDirectory: true)
        encoder.dateEncodingStrategy = .iso8601
        decoder.dateDecodingStrategy = .iso8601
    }

    func save(_ tab: SavedClosedTab) {
        queue.async { [self] in
            guard let data = try? encoder.encode(tab) else { return }
            try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            try? data.write(to: file(tab.tab.conversationID), options: .atomic)
        }
    }

    func remove(_ ids: Set<UUID>) {
        queue.async { [self] in
            for id in ids { try? FileManager.default.removeItem(at: file(id)) }
        }
    }

    func removeAll() {
        queue.sync { try? FileManager.default.removeItem(at: directory) }
    }

    /// Every entry, newest first. A file that cannot be read is deleted: nobody could see or clear it.
    func load() -> [SavedClosedTab] { queue.sync { read() } }

    func loaded() async -> [SavedClosedTab] {
        await withCheckedContinuation { done in queue.async { [self] in done.resume(returning: read()) } }
    }

    func flush() { queue.sync {} }

    func flushed() async {
        await withCheckedContinuation { done in queue.async { done.resume() } }
    }

    private func file(_ id: UUID) -> URL { directory.appendingPathComponent("\(id.uuidString).json") }

    private func read() -> [SavedClosedTab] {
        let files = (try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)) ?? []
        return files.compactMap { file in
            guard let data = try? Data(contentsOf: file) else { return nil } // locked device: the file stays
            if let tab = try? decoder.decode(SavedClosedTab.self, from: data) { return tab }
            try? FileManager.default.removeItem(at: file)
            return nil
        }.sorted { $0.closedAt > $1.closedAt }
    }
}

extension AppModel {
    /// While `state.json` cannot be read, the open tabs are not saved either: nothing is written or taken from the
    /// disk. Only what a person deletes still goes there (`usesRecentlyClosedDisk`), or it would come back.
    private var keepsRecentlyClosedOnDisk: Bool { usesRecentlyClosedDisk && !store.refusesSaves }

    private var usesRecentlyClosedDisk: Bool {
        #if DEBUG
        return !suppressesPersistence
        #else
        return true
        #endif
    }

    /// After launch, off the main thread: what was closed before the app quit goes behind what was closed since.
    func loadRecentlyClosedAfterLaunch() {
        Task { [weak self] in
            guard let store = self?.recentlyClosedStore, self?.keepsRecentlyClosedOnDisk == true else { return }
            let saved = await store.loaded()
            self?.addRecentlyClosed(saved)
        }
    }

    /// Before anything is forgotten by site or date, the entries not read yet are read, or they would come back.
    func finishLoadingRecentlyClosed() {
        guard !hasLoadedRecentlyClosed, keepsRecentlyClosedOnDisk else { return }
        addRecentlyClosed(recentlyClosedStore.load())
    }

    private func addRecentlyClosed(_ saved: [SavedClosedTab]) {
        guard !hasLoadedRecentlyClosed else { return }
        hasLoadedRecentlyClosed = true
        guard !saved.isEmpty else { return }
        let cutoff = HistoryRetention.current().cutoff(now: Date()) ?? .distantPast
        // A kill between two writes can leave a tab both open and closed: open wins.
        let known = Set(tabs.tabs.map(\.conversationID) + recentlyClosed.map(\.savedTab.conversationID))
        tabs.keepTabIDsFree(saved.map(\.tab.id))
        let older = saved.filter {
            $0.closedAt >= cutoff && !known.contains($0.tab.conversationID) && tabs.tab(id: $0.tab.id) == nil
        }
        recentlyClosedOnDisk.formUnion(saved.map(\.tab.conversationID))
        objectWillChange.send()
        recentlyClosed = Array((recentlyClosed + older.map(\.entry)).prefix(Self.recentlyClosedLimit))
    }

    /// Makes the files follow the list. Called on every change of it.
    func storeRecentlyClosed() {
        guard keepsRecentlyClosedOnDisk else { return }
        let kept = recentlyClosed.filter(\.isReopenable)
        let ids = Set(kept.map(\.savedTab.conversationID))
        let gone = recentlyClosedOnDisk.subtracting(ids)
        if !gone.isEmpty { recentlyClosedStore.remove(gone) }
        for entry in kept where !recentlyClosedOnDisk.contains(entry.savedTab.conversationID) {
            recentlyClosedStore.save(SavedClosedTab(entry))
        }
        recentlyClosedOnDisk = ids
    }

    func clearRecentlyClosed() {
        objectWillChange.send() // recentlyClosed is not @Published (the ⌘⇧T menu watches reopenAvailability); the overview button must refresh
        recentlyClosed.removeAll()
        guard usesRecentlyClosedDisk else { return }
        hasLoadedRecentlyClosed = true // a load still under way brings nothing back
        recentlyClosedStore.removeAll()
    }

    /// Drops the entries of one site: a page on it, or a History run the close archived for it.
    func clearRecentlyClosed(forSiteURL siteURL: String) {
        dropRecentlyClosed { entry in
            entry.savedTab.url.map { Self.origin(ofPage: $0.absoluteString) == siteURL || $0.absoluteString.hasPrefix(siteURL) } == true
                || self.agentRuns.contains { entry.addedHistoryRunIDs.contains($0.id) && $0.siteURL == siteURL }
        }
    }

    /// Forgetting a site: its pages, only those under a forum's base path when it has one.
    func clearRecentlyClosed(host: String, pathPrefix: String) {
        let base = pathPrefix.hasSuffix("/") ? String(pathPrefix.dropLast()) : pathPrefix
        dropRecentlyClosed { entry in
            guard let url = entry.savedTab.url, HistoryHost.of(url.absoluteString) == host else { return false }
            let path = url.path(percentEncoded: true)
            return base.isEmpty || path == base || path.hasPrefix(base + "/")
        }
    }

    /// Clear browsing data and the Keep history limit. Browsing history takes the whole list, whatever the range (the
    /// entries are few); AI conversations alone take the ones with a chat from that range; the limit takes the old ones.
    /// `resumed`: a clear that was cut off must not take what was closed after it.
    func clearRecentlyClosed(with plan: HistoryClearPlan, pruning: Bool, resumed: Bool) {
        if pruning {
            dropRecentlyClosed { $0.closedAt < plan.to }
        } else if plan.kinds.contains(.pages) {
            if resumed { dropRecentlyClosed { $0.closedAt < plan.to } } else { clearRecentlyClosed() }
        } else if plan.kinds.contains(.ai) {
            dropRecentlyClosed { $0.hadConversation && $0.closedAt >= plan.from && $0.closedAt < plan.to }
        }
    }

    func dropRecentlyClosed(where matches: (ClosedBrowserTabSnapshot) -> Bool) {
        finishLoadingRecentlyClosed()
        if usesRecentlyClosedDisk, store.refusesSaves {
            recentlyClosedStore.remove(Set(recentlyClosedStore.load().filter { matches($0.entry) }.map(\.tab.conversationID)))
        }
        guard recentlyClosed.contains(where: matches) else { return }
        objectWillChange.send()
        recentlyClosed.removeAll(where: matches)
    }
}
