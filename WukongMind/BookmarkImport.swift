import Foundation

/// What an import does: counted before anything is written, and again when it is.
struct BookmarkImportCounts: Sendable, Equatable {
    var added = 0
    /// Folders that are new.
    var folders = 0
    /// Already saved, or twice in the file.
    var known = 0
    /// No http(s) page.
    var notPages = 0
    /// No room: the list is full.
    var leftOut = 0
}

/// Gets the bookmarks out of a picked file: a browser's HTML file, or the ZIP that Safari exports. That ZIP also holds
/// passwords and payment cards. Apple translates the file names in it, so the bookmarks are found as its only HTML
/// file; nothing else in it is read, the browsing history included, which cannot be told from the cards by its name.
enum BookmarkImportFile {
    enum Failure: Error, Equatable {
        case noBookmarks, tooLarge, unreadable
    }

    struct Picked: Sendable, Equatable {
        let content: BookmarkFileContent
        let isZip: Bool
    }

    /// 50,000 bookmarks with their icons stay below this.
    static let maximumSize = 64 << 20

    /// Call off the main thread.
    static func read(_ url: URL) throws -> Picked {
        let isScoped = url.startAccessingSecurityScopedResource()
        defer { if isScoped { url.stopAccessingSecurityScopedResource() } }
        var problem: NSError?
        var result: Result<Picked, Error> = .failure(Failure.unreadable)
        // Also fetches a file that is still in iCloud.
        NSFileCoordinator().coordinate(readingItemAt: url, options: .withoutChanges, error: &problem) { url in
            result = Result {
                let file = try FileHandle(forReadingFrom: url)
                defer { try? file.close() }
                let size = try file.seekToEnd()
                return try read(size: Int(clamping: size)) { offset, count in
                    try file.seek(toOffset: UInt64(offset))
                    return try file.read(upToCount: count) ?? Data()
                }
            }
        }
        do { return try result.get() } catch let failure as Failure { throw failure } catch { throw Failure.unreadable }
    }

    static func read(size: Int, source: @escaping ZipReader.Source) throws -> Picked {
        guard try source(0, 2) == Data("PK".utf8) else {
            guard size <= maximumSize else { throw Failure.tooLarge }
            guard let content = BookmarkHTMLReader.read(try source(0, size)) else { throw Failure.noBookmarks }
            return Picked(content: content, isZip: false)
        }
        do {
            let zip = try ZipReader(size: size, source: source)
            for entry in zip.entries.filter({ $0.hasExtension("html") && !$0.name.starts(with: Data("__MACOSX/".utf8)) }).prefix(3) {
                if let content = BookmarkHTMLReader.read(try zip.content(of: entry, limit: maximumSize)) { return Picked(content: content, isZip: true) }
            }
        } catch ZipReader.Failure.tooLarge {
            throw Failure.tooLarge
        } catch is ZipReader.Failure {
            throw Failure.unreadable
        }
        throw Failure.noBookmarks
    }
}

extension BookmarkStore {
    /// What importing `file` would do now; nil when the bookmarks cannot be read. Writes nothing.
    func importCounts(_ file: BookmarkFileContent) -> BookmarkImportCounts? {
        guard var bookmarks = list(), var layout = layout() else { return nil }
        return Self.merge(file, into: &bookmarks, &layout, now: Date())
    }

    /// Adds the file's new bookmarks in one write; nil when that failed, and then nothing is added.
    func importBookmarks(_ file: BookmarkFileContent, now: Date = Date()) -> BookmarkImportCounts? {
        var counts = BookmarkImportCounts()
        let result = change { bookmarks, layout in
            counts = Self.merge(file, into: &bookmarks, &layout, now: now)
            return .saved
        }
        return result == .saved ? counts : nil
    }

    /// Imported pages come after the ones already saved, so Home goes on showing what it showed. A folder of the same
    /// name in the same place is used again; folders that would stay empty are not made.
    private static func merge(_ file: BookmarkFileContent, into bookmarks: inout [Bookmark], _ layout: inout BookmarkLayout, now: Date) -> BookmarkImportCounts {
        struct Place: Hashable { let parent: String; let name: String }
        var counts = BookmarkImportCounts(notPages: file.notPages, leftOut: file.overLimit)
        var known = Set(bookmarks.map(\.url))
        var folders = Dictionary(layout.folders.map { (Place(parent: $0.parent, name: $0.name), $0.id) }, uniquingKeysWith: { first, _ in first })
        var ids: [Int: String] = [:]
        func id(of index: Int?) -> String {
            guard let index else { return BookmarkFolder.top }
            if let id = ids[index] { return id }
            let place = Place(parent: id(of: file.folders[index].parent), name: file.folders[index].name)
            var id = folders[place] ?? place.parent
            if folders[place] == nil, layout.folders.count < BookmarkFolder.capacity {
                id = UUID().uuidString
                layout.folders.append(BookmarkFolder(id: id, name: place.name, parent: place.parent))
                folders[place] = id
                counts.folders += 1
            }
            ids[index] = id
            return id
        }
        var added: [Bookmark] = []
        for page in file.pages {
            guard !known.contains(page.url) else { counts.known += 1; continue }
            guard known.count < capacity else { counts.leftOut += 1; continue }
            known.insert(page.url)
            layout.pages[id(of: page.folder), default: []].append(page.url)
            added.append(Bookmark(url: page.url, title: page.title, addedAt: min(page.addedAt ?? now, now)))
        }
        counts.added = added.count
        // Newest first; pages of one date (or none in the file) keep the file's order.
        bookmarks += added.enumerated().sorted { ($1.element.addedAt, $0.offset) < ($0.element.addedAt, $1.offset) }.map(\.element)
        return counts
    }
}
