import CoreSpotlight
import CryptoKit
import Foundation

// Bookmarks in Spotlight: title and address of every saved page, on this device only, under the same switch as the topics
// (Spotlight.swift). After any change to the bookmarks one pass compares the store with what was last indexed (a file with
// one hash per item) and sends the difference, so a removed bookmark leaves Spotlight whichever way it was removed. All of
// it runs off the main thread; at launch the bookmarks are read only when a pass is owed.

extension SpotlightCatalog {
    static let bookmarkPrefix = "bookmark:"

    /// Short whatever the address is; the page is found again among the bookmarks, so only a saved page can be opened.
    static func identifier(for bookmark: Bookmark) -> String { bookmarkPrefix + shortHash(bookmark.url) }

    static func isBookmark(identifier: String) -> Bool { identifier.hasPrefix(bookmarkPrefix) }

    static func item(for bookmark: Bookmark) -> CSSearchableItem {
        let attributes = CSSearchableItemAttributeSet(contentType: .url)
        let title = bookmark.title.isEmpty ? bookmark.host : bookmark.title
        attributes.title = title
        attributes.displayName = title
        attributes.contentDescription = bookmark.url
        attributes.keywords = [bookmark.host]
        attributes.contentURL = URL(string: bookmark.url)
        attributes.contentCreationDate = bookmark.addedAt
        let item = CSSearchableItem(
            uniqueIdentifier: identifier(for: bookmark), domainIdentifier: "bookmarks", attributeSet: attributes)
        item.expirationDate = .distantFuture
        return item
    }

    static func shortHash(_ text: String) -> String {
        Data(SHA256.hash(data: Data(text.utf8)).prefix(12)).base64EncodedString()
    }
}

@MainActor
final class BookmarkSpotlight {
    enum Pass {
        /// Only when the last pass did not finish, or there was none.
        case launch
        case change
        /// The app's whole index was deleted.
        case rebuild
    }

    /// What was last indexed: one hash of the shown text per item.
    private struct Indexed: Codable {
        var version: Int
        var items: [String: String]
        /// Written before a pass sends anything and cleared after it: a pass that was cut off or failed runs again.
        var isOwed: Bool
    }

    /// Bump when the items' content or identifiers change.
    nonisolated private static let version = 1

    private let index: SpotlightIndexing
    private let file: URL
    /// The bookmarks; nil while the switch is off.
    private let store: () -> BookmarkStore?
    /// Passes run one after another.
    private var tail: Task<Void, Never>?

    init(index: SpotlightIndexing, file: URL, store: @escaping () -> BookmarkStore?) {
        self.index = index
        self.file = file
        self.store = store
    }

    func update(_ pass: Pass) {
        let previous = tail
        tail = Task(priority: .utility) { [weak self] in
            await previous?.value
            guard let self else { return }
            await Self.run(pass, index: self.index, file: self.file, store: self.store())
        }
    }

    /// Deletes the app's whole index between two passes, then the bookmarks are indexed again. The file says so first, so
    /// the next launch makes up for it when the app is ended at any point.
    func emptyIndex() async {
        let previous = tail
        let emptying = Task(priority: .utility) { [index, file] in
            await previous?.value
            await Self.forget(file)
            try? await index.deleteAll()
        }
        tail = emptying
        update(.rebuild)
        await emptying.value
    }

    /// Waits for the queued passes (tests).
    func settle() async {
        while let current = tail {
            await current.value
            if tail == current { return }
        }
    }

    /// Nothing counts as indexed any more; the identifiers stay known, for the deletes.
    nonisolated private static func forget(_ file: URL) async {
        guard var last = read(file) else { return }
        last.items = last.items.mapValues { _ in "" }
        last.isOwed = true
        save(last, to: file)
    }

    nonisolated private static func read(_ file: URL) -> Indexed? {
        (try? Data(contentsOf: file)).flatMap { try? JSONDecoder().decode(Indexed.self, from: $0) }
    }

    nonisolated private static func run(_ pass: Pass, index: SpotlightIndexing, file: URL, store: BookmarkStore?) async {
        let last = read(file)
        let known = last?.items ?? [:]
        guard let store else {
            // Off. The file stays when the delete fails, so the next launch tries again.
            do {
                if !known.isEmpty { try await index.delete(identifiers: known.keys.sorted()) }
                try? FileManager.default.removeItem(at: file)
            } catch {}
            return
        }
        if pass == .launch, let last, last.version == version, !last.isOwed { return }
        // Unreadable: what is indexed stays until a read succeeds.
        guard let bookmarks = await store.list() else { return }

        let wanted = bookmarks.map { (id: SpotlightCatalog.identifier(for: $0), shown: SpotlightCatalog.shortHash($0.title), bookmark: $0) }
        let ids = Set(wanted.map(\.id))
        let removed = known.keys.filter { !ids.contains($0) }.sorted()
        let startsOver = pass == .rebuild || last?.version != version
        let changed = startsOver ? wanted : wanted.filter { known[$0.id] != $0.shown }
        if let last, !last.isOwed, !startsOver, removed.isEmpty, changed.isEmpty { return }

        // Starting over: no old hash may count when this pass is cut off.
        var next = Indexed(version: version, items: startsOver ? known.mapValues { _ in "" } : known, isOwed: true)
        save(next, to: file)
        var failed = false
        if !removed.isEmpty {
            do {
                try await index.delete(identifiers: removed)
                for id in removed { next.items[id] = nil }
            } catch {
                failed = true
            }
        }
        for start in stride(from: 0, to: changed.count, by: 100) {
            let batch = changed[start..<min(start + 100, changed.count)]
            do {
                try await index.index(batch.map { SpotlightCatalog.item(for: $0.bookmark) })
                for row in batch { next.items[row.id] = row.shown }
            } catch {
                for row in batch { next.items[row.id] = "" }
                failed = true
            }
        }
        next.isOwed = failed
        save(next, to: file)
    }

    nonisolated private static func save(_ indexed: Indexed, to file: URL) {
        try? JSONEncoder().encode(indexed).write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }
}

extension AppModel {
    /// Once at launch. Nothing in tests, previews and sample runs, which have no index.
    func startBookmarkSpotlight(directory: URL) {
        guard !(spotlight.index is DisabledSpotlightIndex) else { return }
        let bookmarks = BookmarkSpotlight(
            index: spotlight.index,
            file: directory.appendingPathComponent("spotlight-bookmarks.json"),
            store: { [weak self] in self.flatMap { $0.settings.spotlightEnabled ? $0.bookmarkStore() : nil } })
        spotlight.bookmarks = bookmarks
        let delay = spotlight.delay
        Task { [weak bookmarks] in
            try? await Task.sleep(for: delay)
            bookmarks?.update(.launch)
        }
    }

    /// A tapped result: the page opens in its own tab, so the one in front stays. A bookmark deleted since opens nothing.
    func openBookmark(spotlightIdentifier identifier: String) async {
        let bookmarks = await bookmarkStore().list() ?? []
        let found = await Task.detached { bookmarks.first { SpotlightCatalog.identifier(for: $0) == identifier } }.value
        guard let url = found.flatMap({ URL(string: $0.url) }) else { return }
        // During the walkthrough: its last step opens the page.
        guard acceptsSystemWork else { return handle(IncomingLinkRequest(url: url)) }
        router.item = nil
        requestedSettingsPage = nil
        if router.isTabOverviewPresented { dismissTabOverview() }
        if tabs.currentTab.browser.currentURL != nil, tabs.canOpenTab {
            tabs.openTab(url: url, inFront: true)
        } else {
            tabs.currentTab.browser.load(url)
        }
        panelRoute = .topic
    }
}
