import Foundation

/// One saved page (docs/wukongmind/design-bookmarks.md section 8): its page key (`HistoryPageKey`), a title ("" when
/// the page had none) and when it was saved.
struct Bookmark: Sendable, Equatable, Codable, Identifiable {
    let url: String
    let title: String
    let addedAt: Date
    var id: String { url }
    var host: String { HistoryHost.of(url) ?? "" }

    /// Only http(s) pages with a host are saved (not `about:blank`, not the app's Home).
    static func isSavable(_ url: URL) -> Bool {
        guard let scheme = url.scheme?.lowercased() else { return false }
        return (scheme == "http" || scheme == "https") && url.host != nil
    }
}

/// One address-bar suggestion from the bookmarks (design-bookmarks.md section 4.4).
struct BookmarkSuggestion: Sendable, Equatable, Identifiable {
    let url: String
    let title: String
    let host: String
    var id: String { url }

    /// Whether the store would still match this row for `prefix`.
    func matches(prefix: String) -> Bool {
        let needle = BookmarkStore.needle(prefix)
        return !needle.isEmpty && BookmarkStore.searchKey(host: host, url: url, title: title).contains { $0.hasPrefix(needle) }
    }
}

/// What the address bar needs from the bookmarks; `BookmarkStore` is the app's one conformer.
protocol BookmarkSuggesting: Sendable {
    func suggestions(prefix: String, limit: Int) async -> [BookmarkSuggestion]
    /// Reads the file so the first lookup after the bar gains focus does not pay for it.
    func warmUp() async
}

enum BookmarkAddResult: Sendable, Equatable {
    case added
    case exists
    /// 2,000 are saved.
    case full
    /// Not saved: the write failed, the file could not be read, or the address is not an http(s) page.
    case failed
}

/// Saved pages in one JSON file, `bookmarks.json` (design-bookmarks.md section 8). The file is read on first use, never for
/// launch, and only ever touched from this actor. Newest first. A file that reads but does not decode is moved to
/// `bookmarks.json.corrupt` and the store starts empty; a file that cannot be read is never overwritten, and
/// `list()` answers nil until a read succeeds. Next to it, `bookmarks.home.json` repeats the newest rows Home can need,
/// small enough to read before Home's first frame.
actor BookmarkStore: BookmarkSuggesting {
    static let capacity = 2_000
    static let maximumTitleLength = 300

    /// What the snapshot holds: Home's rows, plus one hidden front page per tile.
    static let homeCount = HomeBookmarks.limit + HomeSites.limit

    private let url: URL
    private nonisolated let homeURL: URL
    private var loaded: [Bookmark]? { didSet { keys = nil } }
    /// What a typed prefix is compared with, one entry per row of `loaded`: host, address without its scheme, title words.
    /// Derived once, not per keystroke (parsing 2,000 addresses took 7 ms a lookup).
    private var keys: [[String]]?

    init(url: URL) {
        self.url = url
        homeURL = url.deletingPathExtension().appendingPathExtension("home.json")
    }

    /// The snapshot, read where it is called; nil when there is none yet.
    nonisolated func homeSnapshot() -> [Bookmark]? {
        (try? Data(contentsOf: homeURL)).flatMap { try? JSONDecoder().decode([Bookmark].self, from: $0) }
    }

    /// Newest first; nil when the file exists but cannot be read (the file is untouched; the next call tries again).
    func list() -> [Bookmark]? {
        loadIfNeeded()
    }

    func add(url pageURL: URL, title: String, at date: Date = Date()) -> BookmarkAddResult {
        guard Bookmark.isSavable(pageURL), let current = loadIfNeeded() else { return .failed }
        let key = HistoryPageKey.of(pageURL, links: nil).absoluteString
        if current.contains(where: { $0.url == key }) { return .exists }
        guard current.count < Self.capacity else { return .full }
        let name = String(title.trimmingCharacters(in: .whitespacesAndNewlines).prefix(Self.maximumTitleLength))
        return save([Bookmark(url: key, title: name, addedAt: date)] + current) ? .added : .failed
    }

    /// True when the page is no longer saved (it was removed, or was never there); false when the file is unreadable
    /// or the write failed.
    func remove(url key: String) -> Bool {
        guard let current = loadIfNeeded() else { return false }
        guard current.contains(where: { $0.url == key }) else { return true }
        return save(current.filter { $0.url != key })
    }

    /// True when nothing is saved any more; false when the file is unreadable or the write failed (nothing changes).
    func removeAll() -> Bool {
        guard let current = loadIfNeeded() else { return false }
        return current.isEmpty || save([])
    }

    /// Bookmarks whose title has a word, or whose host or address (without its scheme) starts with `prefix`,
    /// case-insensitively, newest first.
    func matches(prefix: String, limit: Int) -> [Bookmark] {
        let needle = Self.needle(prefix)
        guard !needle.isEmpty, limit > 0, let current = loadIfNeeded() else { return [] }
        let hits = zip(current, searchKeys(current)).lazy.filter { $0.1.contains { $0.hasPrefix(needle) } }
        return Array(hits.prefix(limit).map { $0.0 })
    }

    private func searchKeys(_ current: [Bookmark]) -> [[String]] {
        if let keys { return keys }
        let built = current.map { Self.searchKey(host: $0.host, url: $0.url, title: $0.title) }
        keys = built
        return built
    }

    static func needle(_ prefix: String) -> String {
        prefix.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    /// What one saved page matches by: host, address without its scheme, title words.
    static func searchKey(host: String, url: String, title: String) -> [String] {
        [host, String(url.lowercased().drop { $0 != ":" }.dropFirst(3))]
            + title.lowercased().split(whereSeparator: { !$0.isLetter && !$0.isNumber }).map(String.init)
    }

    func suggestions(prefix: String, limit: Int) -> [BookmarkSuggestion] {
        matches(prefix: prefix, limit: limit).map { BookmarkSuggestion(url: $0.url, title: $0.title, host: $0.host) }
    }

    func warmUp() {
        if let current = loadIfNeeded() { _ = searchKeys(current) }
    }

    // MARK: File

    private func loadIfNeeded() -> [Bookmark]? {
        if let loaded { return loaded }
        let data: Data
        do {
            data = try Data(contentsOf: url)
        } catch let error as CocoaError where error.code == .fileReadNoSuchFile || error.code == .fileNoSuchFile {
            loaded = []
            return loaded
        } catch {
            return nil
        }
        if let decoded = try? JSONDecoder().decode([Bookmark].self, from: data) {
            loaded = decoded
            // A file from before the snapshot, or a write that stopped between the two files.
            if !FileManager.default.fileExists(atPath: homeURL.path) { writeSnapshot(decoded) }
        } else {
            let aside = url.appendingPathExtension("corrupt")
            try? FileManager.default.removeItem(at: aside)
            try? FileManager.default.moveItem(at: url, to: aside)
            loaded = []
            writeSnapshot([])
        }
        return loaded
    }

    /// A failed write leaves no snapshot rather than an old one: Home then reads the whole file.
    private func writeSnapshot(_ all: [Bookmark]) {
        do {
            try JSONEncoder().encode(Array(all.prefix(Self.homeCount)))
                .write(to: homeURL, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        } catch {
            try? FileManager.default.removeItem(at: homeURL)
        }
    }

    /// Writes `next` atomically; memory changes only when the file did.
    private func save(_ next: [Bookmark]) -> Bool {
        do {
            let data = try JSONEncoder().encode(next)
            // Gone first, so stopping between the two writes cannot leave removed rows on Home.
            try? FileManager.default.removeItem(at: homeURL)
            try data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            writeSnapshot(next)
            loaded = next
            return true
        } catch {
            return false
        }
    }
}
