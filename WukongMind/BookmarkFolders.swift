import Foundation

/// A folder in the Bookmarks list. `parent` is another folder's id, or `BookmarkFolder.top`.
struct BookmarkFolder: Sendable, Equatable, Codable, Identifiable {
    /// The id of the top level, which is not a folder itself.
    static let top = ""
    static let maximumNameLength = 100
    /// More than a person makes by hand, and a limit for what an imported file can ask for.
    static let capacity = 1_000
    static let maximumDepth = 10

    let id: String
    var name: String
    var parent: String

    /// A name to store: one line, trimmed and cut; nil when nothing is left.
    static func cleanName(_ typed: String) -> String? {
        let name = typed.split(whereSeparator: \.isNewline).joined(separator: " ").trimmingCharacters(in: .whitespaces)
        return name.isEmpty ? nil : String(name.prefix(maximumNameLength))
    }
}

/// Where bookmarks stand: the folders, and the page keys of each folder in order. It lives in `bookmarks.folders.json`
/// beside `bookmarks.json`, which keeps its old form, so a build without folders can read and write the bookmarks and
/// loses none of them. A page that no folder lists stands at the top level, above the ones listed there, newest first.
struct BookmarkLayout: Sendable, Equatable, Codable {
    private(set) var version = 1
    /// In the order shown among folders of one parent.
    var folders: [BookmarkFolder] = []
    var pages: [String: [String]] = [:]

    /// Every folder's depth (1 at the top level), parents before what is in them. Folders in a loop are left out.
    func depths() -> [(id: String, depth: Int)] {
        let children = Dictionary(grouping: folders, by: \.parent)
        var found: [(id: String, depth: Int)] = (children[BookmarkFolder.top] ?? []).map { ($0.id, 1) }
        var next = 0
        while next < found.count {
            let (id, depth) = found[next]
            found += (children[id] ?? []).map { ($0.id, depth + 1) }
            next += 1
        }
        return found
    }

    var isTooDeep: Bool { depths().contains { $0.depth > BookmarkFolder.maximumDepth } }

    /// `folder` and every folder inside it.
    func family(of folder: String) -> Set<String> {
        let children = Dictionary(grouping: folders, by: \.parent)
        var family: Set = [folder], open = [folder]
        while let next = open.popLast() {
            for child in children[next] ?? [] where family.insert(child.id).inserted { open.append(child.id) }
        }
        return family
    }

    mutating func remove(page key: String) {
        for (folder, keys) in pages where keys.contains(key) { pages[folder] = keys.filter { $0 != key } }
    }

    /// Puts a page first in `folder`. At an unordered top level nothing is listed: the page stands there by its date.
    mutating func place(page key: String, in folder: String) {
        remove(page: key)
        if folder != BookmarkFolder.top || pages[folder] != nil { pages[folder, default: []].insert(key, at: 0) }
    }

    /// What the file said, made sound: no folder twice, no missing parent, no loop, each saved page in one place.
    func normalized(for bookmarks: [Bookmark]) -> BookmarkLayout {
        var result = BookmarkLayout()
        var known: Set = [BookmarkFolder.top]
        result.folders = folders.filter { known.insert($0.id).inserted }
        for index in result.folders.indices where !known.contains(result.folders[index].parent) {
            result.folders[index].parent = BookmarkFolder.top
        }
        // Walk down from the top; what was not reached hangs in a loop and comes up.
        var reached = result.family(of: BookmarkFolder.top)
        for index in result.folders.indices where !reached.contains(result.folders[index].id) {
            result.folders[index].parent = BookmarkFolder.top
            reached = result.family(of: BookmarkFolder.top)
        }
        var unplaced = Set(bookmarks.map(\.url))
        for folder in [BookmarkFolder.top] + result.folders.map(\.id) {
            guard let keys = pages[folder]?.filter({ unplaced.remove($0) != nil }), !keys.isEmpty else { continue }
            result.pages[folder] = keys
        }
        return result
    }
}

/// The bookmarks as the list shows them. Built by the store, off the main thread, after each change.
struct BookmarkTree: Sendable, Equatable {
    /// Every bookmark, newest first.
    let bookmarks: [Bookmark]
    let folders: [BookmarkFolder]
    private let rows: [String: [Bookmark]]
    private let children: [String: [BookmarkFolder]]
    private let counts: [String: Int]
    private let depths: [String: Int]
    /// The folder of each page that stands in one.
    private let places: [String: String]

    static let empty = BookmarkTree(bookmarks: [], layout: BookmarkLayout())

    /// `layout` is normalized for `bookmarks`.
    init(bookmarks: [Bookmark], layout: BookmarkLayout) {
        self.bookmarks = bookmarks
        folders = layout.folders
        let listed = Set(layout.pages.values.joined())
        let byKey = Dictionary(bookmarks.lazy.filter { listed.contains($0.url) }.map { ($0.url, $0) }, uniquingKeysWith: { first, _ in first })
        var rows = layout.pages.mapValues { $0.compactMap { byKey[$0] } }
        rows[BookmarkFolder.top] = bookmarks.filter { !listed.contains($0.url) } + (rows[BookmarkFolder.top] ?? [])
        self.rows = rows
        places = Dictionary(layout.pages.flatMap { folder, keys in keys.map { ($0, folder) } }, uniquingKeysWith: { first, _ in first })
        children = Dictionary(grouping: layout.folders, by: \.parent)
        let parents = Dictionary(layout.folders.map { ($0.id, $0.parent) }, uniquingKeysWith: { first, _ in first })
        let depths = layout.depths()
        var counts = rows.mapValues(\.count)
        for (id, _) in depths.reversed() { counts[parents[id] ?? BookmarkFolder.top, default: 0] += counts[id] ?? 0 }
        self.counts = counts
        self.depths = Dictionary(depths.map { ($0.id, $0.depth) }, uniquingKeysWith: { first, _ in first })
    }

    func bookmarks(in folder: String) -> [Bookmark] { rows[folder] ?? [] }
    func folders(in folder: String) -> [BookmarkFolder] { children[folder] ?? [] }
    func folder(_ id: String) -> BookmarkFolder? { folders.first { $0.id == id } }
    /// Bookmarks in the folder and in the folders inside it.
    func count(in folder: String) -> Int { counts[folder] ?? 0 }
    func depth(of folder: String) -> Int { depths[folder] ?? 0 }
    func folder(ofPage key: String) -> String { places[key] ?? BookmarkFolder.top }

    /// Every folder, each followed by what is in it, without `excluded` and its content: the rows of a folder picker.
    func outline(excluding excluded: String? = nil) -> [BookmarkFolder] {
        var outline: [BookmarkFolder] = []
        var open = Array(folders(in: BookmarkFolder.top).reversed())
        while let next = open.popLast() {
            guard next.id != excluded else { continue }
            outline.append(next)
            open += folders(in: next.id).reversed()
        }
        return outline
    }
}

enum BookmarkEditResult: Sendable, Equatable {
    case saved
    /// Another bookmark has this address.
    case exists
    /// Not an http(s) address, or no name.
    case invalid
    /// The folder limit, or folders too deep.
    case full
    case failed
}

// MARK: - Editing

extension BookmarkStore {
    /// The bookmarks in their folders; nil when a file exists but cannot be read.
    func tree() -> BookmarkTree? {
        guard let current = list(), let layout = layout() else { return nil }
        return BookmarkTree(bookmarks: current, layout: layout)
    }

    func addFolder(name typed: String, in parent: String, id: String = UUID().uuidString) -> BookmarkEditResult {
        guard let name = BookmarkFolder.cleanName(typed) else { return .invalid }
        return change { _, layout in
            guard parent == BookmarkFolder.top || layout.folders.contains(where: { $0.id == parent }) else { return .failed }
            layout.folders.append(BookmarkFolder(id: id, name: name, parent: parent))
            return layout.folders.count > BookmarkFolder.capacity || layout.isTooDeep ? .full : .saved
        }
    }

    /// Renames a folder and moves it; not into itself.
    func editFolder(_ id: String, name typed: String, parent: String) -> BookmarkEditResult {
        guard let name = BookmarkFolder.cleanName(typed) else { return .invalid }
        return change { _, layout in
            guard let index = layout.folders.firstIndex(where: { $0.id == id }),
                  parent == BookmarkFolder.top || layout.folders.contains(where: { $0.id == parent }) else { return .failed }
            guard !layout.family(of: id).contains(parent) else { return .invalid }
            layout.folders[index].name = name
            guard layout.folders[index].parent != parent else { return .saved }
            layout.folders[index].parent = parent
            return layout.isTooDeep ? .full : .saved
        }
    }

    /// Deletes a folder with the folders and bookmarks in it.
    func removeFolder(_ id: String) -> Bool {
        change { bookmarks, layout in
            let family = layout.family(of: id)
            let gone = Set(family.flatMap { layout.pages[$0] ?? [] })
            bookmarks.removeAll { gone.contains($0.url) }
            layout.folders.removeAll { family.contains($0.id) }
            return .saved
        } == .saved
    }

    /// Changes a bookmark's address, title and folder. Its date stays, so Home shows it where it was.
    func edit(url key: String, address: String, title: String, folder: String) -> BookmarkEditResult {
        guard let page = Self.pageURL(typed: address) else { return .invalid }
        let newKey = HistoryPageKey.of(page, links: nil).absoluteString
        return change { bookmarks, layout in
            guard let index = bookmarks.firstIndex(where: { $0.url == key }),
                  folder == BookmarkFolder.top || layout.folders.contains(where: { $0.id == folder }) else { return .failed }
            if newKey != key, bookmarks.contains(where: { $0.url == newKey }) { return .exists }
            bookmarks[index] = Bookmark(url: newKey, title: Self.cleanTitle(title), addedAt: bookmarks[index].addedAt)
            let old = layout.pages.first { $0.value.contains(key) }?.key ?? BookmarkFolder.top
            if old != folder {
                layout.remove(page: key)
                layout.place(page: newKey, in: folder)
            } else if let place = layout.pages[old]?.firstIndex(of: key) {
                layout.pages[old]?[place] = newKey
            }
            return .saved
        }
    }

    /// Sets the order of a folder's pages. Pages that are not named (added meanwhile) stay above.
    func order(pages keys: [String], in folder: String) -> Bool {
        change { bookmarks, layout in
            let now = BookmarkTree(bookmarks: bookmarks, layout: layout).bookmarks(in: folder).map(\.url)
            layout.pages[folder] = Self.merged(now, order: keys)
            return .saved
        } == .saved
    }

    /// Sets the order of the folders in `parent`.
    func order(folders ids: [String], in parent: String) -> Bool {
        change { _, layout in
            let siblings = layout.folders.filter { $0.parent == parent }
            let order = Self.merged(siblings.map(\.id), order: ids)
            let byID = Dictionary(siblings.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
            layout.folders = layout.folders.filter { $0.parent != parent } + order.compactMap { byID[$0] }
            return .saved
        } == .saved
    }

    private static func merged(_ now: [String], order: [String]) -> [String] {
        let present = Set(now), named = Set(order)
        return now.filter { !named.contains($0) } + order.filter(present.contains)
    }

    /// Folders by name, and bookmarks with every word of `query` in the title or address, newest first. Ignores case,
    /// accents and width.
    func search(_ query: String) -> (folders: [BookmarkFolder], bookmarks: [Bookmark]) {
        let words = Self.folded(query).split(separator: " ")
        guard !words.isEmpty, !Task.isCancelled, let current = list(), let layout = layout() else { return ([], []) }
        func matches(_ text: String) -> Bool {
            let text = Self.folded(text)
            return words.allSatisfy { text.contains($0) }
        }
        return (layout.folders.filter { matches($0.name) }, current.filter { matches($0.title + " " + $0.url) })
    }

    private static func folded(_ text: String) -> String {
        text.folding(options: [.caseInsensitive, .diacriticInsensitive, .widthInsensitive], locale: nil)
    }

    /// The address a person typed in the editor; `https` when they left the scheme out.
    static func pageURL(typed: String) -> URL? {
        let text = typed.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty, !text.contains(where: \.isWhitespace),
              let url = URL(string: text.contains("://") ? text : "https://" + text),
              Bookmark.isSavable(url), url.host?.isEmpty == false,
              // `mailto:a@b.c` is another kind of address, not a page at b.c.
              text.contains("://") || url.user == nil else { return nil }
        return url
    }
}
