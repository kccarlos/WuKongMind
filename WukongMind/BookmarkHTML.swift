import Foundation

/// What a bookmarks file holds, in the order of the file.
struct BookmarkFileContent: Sendable, Equatable {
    struct Folder: Sendable, Equatable {
        let name: String
        /// Index in `folders`; nil at the top level.
        let parent: Int?
    }

    struct Page: Sendable, Equatable {
        /// The page key (`HistoryPageKey`).
        let url: String
        let title: String
        let addedAt: Date?
        let folder: Int?
    }

    var folders: [Folder] = []
    var pages: [Page] = []
    /// Entries that are not http(s) pages: bookmarklets, files, separators with an address.
    var notPages = 0
    /// Pages after the most this reader keeps.
    var overLimit = 0
}

/// Reads the bookmark file that every browser writes ("NETSCAPE-Bookmark-file-1"). It is not an HTML engine: it goes
/// once over the bytes, looks at four kinds of tags and runs nothing. Each byte is passed a fixed number of times, so a
/// broken or hostile file costs no more than its length.
struct BookmarkHTMLReader {
    static let maximumPages = 50_000
    private static let maximumAddressLength = 8_192
    private static let maximumTextLength = 4_096

    private let bytes: UnsafeBufferPointer<UInt8>
    private var at = 0
    private var content = BookmarkFileContent()
    /// Open lists; the value is the folder whose content they hold.
    private var open: [Int?] = [nil]
    /// Lists opened below the deepest folder that is kept; their content goes to that folder.
    private var tooDeep = 0
    /// The folder that the next list belongs to.
    private var named: Int??

    /// nil when the file does not say that it holds bookmarks.
    static func read(_ data: Data) -> BookmarkFileContent? {
        guard String(decoding: data.prefix(1_024), as: UTF8.self).range(of: "NETSCAPE-Bookmark-file", options: .caseInsensitive) != nil else { return nil }
        return data.withUnsafeBytes { raw in
            var reader = BookmarkHTMLReader(bytes: raw.bindMemory(to: UInt8.self))
            reader.run()
            return reader.content
        }
    }

    private init(bytes: UnsafeBufferPointer<UInt8>) {
        self.bytes = bytes
    }

    private mutating func run() {
        while let start = next(UInt8(ascii: "<"), from: at) {
            at = start + 1
            if matches("!--") {
                at = end(of: "-->", from: at)
                continue
            }
            let nameStart = at
            while at < bytes.count, Self.isLetterOrDigit(bytes[at]) || (at == nameStart && bytes[at] == UInt8(ascii: "/")) { at += 1 }
            let name = String(decoding: bytes[nameStart..<min(at, nameStart + 8)], as: UTF8.self).lowercased()
            let attributes = readAttributes()
            switch name {
            case "h3": openFolder(named: readText())
            case "dl": openList()
            case "/dl": closeList()
            case "a": addPage(attributes)
            case "script", "style": at = end(of: "</" + name, from: at)
            default: break
            }
        }
    }

    // MARK: Folders and pages

    private mutating func openFolder(named text: String) {
        let parent = open[open.count - 1]
        guard tooDeep == 0, open.count <= BookmarkFolder.maximumDepth + 1, depth(of: parent) < BookmarkFolder.maximumDepth,
              content.folders.count < BookmarkFolder.capacity, let name = BookmarkFolder.cleanName(text) else {
            named = .some(parent)
            return
        }
        content.folders.append(.init(name: name, parent: parent))
        named = .some(content.folders.count - 1)
    }

    private func depth(of folder: Int?) -> Int {
        var depth = 0, next = folder
        while let index = next { depth += 1; next = content.folders[index].parent }
        return depth
    }

    private mutating func openList() {
        // Two lists more than folders: some files have one around everything.
        if open.count < BookmarkFolder.maximumDepth + 2, tooDeep == 0 {
            open.append(named ?? open[open.count - 1])
        } else {
            tooDeep += 1
        }
        named = nil
    }

    private mutating func closeList() {
        named = nil
        if tooDeep > 0 { tooDeep -= 1 } else if open.count > 1 { open.removeLast() }
    }

    private mutating func addPage(_ attributes: (address: Range<Int>?, date: Range<Int>?)) {
        named = nil
        let title = readText()
        guard let range = attributes.address else { return }
        guard range.count <= Self.maximumAddressLength,
              let url = URL(string: text(range).trimmingCharacters(in: .whitespacesAndNewlines)),
              Bookmark.isSavable(url), url.host?.isEmpty == false else {
            content.notPages += 1
            return
        }
        guard content.pages.count < Self.maximumPages else {
            content.overLimit += 1
            return
        }
        content.pages.append(.init(
            url: HistoryPageKey.of(url, links: nil).absoluteString,
            title: BookmarkStore.cleanTitle(title),
            addedAt: attributes.date.flatMap { Self.date(text($0.prefix(20))) },
            folder: open[open.count - 1]
        ))
    }

    /// Seconds since 1970 in every browser of today; some tools write milli- or microseconds. Digits only: `Double` also
    /// takes "inf" and "1e999", and dividing infinity never ends.
    private static func date(_ text: String) -> Date? {
        guard text.utf8.allSatisfy({ (48...57).contains($0) }), var seconds = Double(text), seconds > 0 else { return nil }
        while seconds > 100_000_000_000 { seconds /= 1_000 }
        return Date(timeIntervalSince1970: seconds)
    }

    // MARK: Bytes

    /// Reads to the end of the tag and keeps where the address and the date stand. Icons (long) are only passed over.
    private mutating func readAttributes() -> (address: Range<Int>?, date: Range<Int>?) {
        var found: (address: Range<Int>?, date: Range<Int>?) = (nil, nil)
        while at < bytes.count, bytes[at] != UInt8(ascii: ">") {
            guard Self.isLetterOrDigit(bytes[at]) else { at += 1; continue }
            let nameStart = at
            while at < bytes.count, Self.isLetterOrDigit(bytes[at]) || bytes[at] == UInt8(ascii: "_") || bytes[at] == UInt8(ascii: "-") { at += 1 }
            let name = nameStart..<at
            while at < bytes.count, Self.isSpace(bytes[at]) { at += 1 }
            guard at < bytes.count, bytes[at] == UInt8(ascii: "=") else { continue }
            at += 1
            while at < bytes.count, Self.isSpace(bytes[at]) { at += 1 }
            guard at < bytes.count else { break }
            let value: Range<Int>
            if bytes[at] == UInt8(ascii: "\"") || bytes[at] == UInt8(ascii: "'") {
                let close = next(bytes[at], from: at + 1) ?? bytes.count
                value = (at + 1)..<max(at + 1, close)
                at = min(close + 1, bytes.count)
            } else {
                let start = at
                while at < bytes.count, !Self.isSpace(bytes[at]), bytes[at] != UInt8(ascii: ">") { at += 1 }
                value = start..<at
            }
            if equals(name, "href") { found.address = value } else if equals(name, "add_date") { found.date = value }
        }
        at = min(at + 1, bytes.count)
        return found
    }

    /// The text up to the next tag.
    private mutating func readText() -> String {
        let end = next(UInt8(ascii: "<"), from: at) ?? bytes.count
        defer { at = end }
        return text((at..<end).prefix(Self.maximumTextLength))
    }

    private func text(_ range: Range<Int>) -> String {
        Self.decoded(String(decoding: bytes[range], as: UTF8.self))
    }

    private func next(_ byte: UInt8, from start: Int) -> Int? {
        start < bytes.count ? bytes[start...].firstIndex(of: byte) : nil
    }

    private func matches(_ text: String, at start: Int? = nil) -> Bool {
        let start = start ?? at
        return start + text.utf8.count <= bytes.count && equals(start..<(start + text.utf8.count), text)
    }

    /// `text` is lowercase.
    private func equals(_ range: Range<Int>, _ text: String) -> Bool {
        range.count == text.utf8.count && zip(bytes[range], text.utf8).allSatisfy { Self.lowercased($0) == $1 }
    }

    /// Just after the next `mark` (or its first byte's tag end is left to the main loop); the end when there is none.
    private func end(of mark: String, from start: Int) -> Int {
        guard let first = mark.utf8.first else { return start }
        var from = start
        while let found = next(first, from: from) {
            if matches(mark, at: found) { return found + mark.utf8.count }
            from = found + 1
        }
        return bytes.count
    }

    private static func lowercased(_ byte: UInt8) -> UInt8 { (65...90).contains(byte) ? byte + 32 : byte }
    private static func isLetterOrDigit(_ byte: UInt8) -> Bool { (97...122).contains(lowercased(byte)) || (48...57).contains(byte) }
    private static func isSpace(_ byte: UInt8) -> Bool { byte == 32 || (9...13).contains(byte) }

    /// The character references that browsers write, and any by number.
    static func decoded(_ text: String) -> String {
        guard text.contains("&") else { return text }
        var result = "", rest = Substring(text)
        while let start = rest.firstIndex(of: "&") {
            result += rest[..<start]
            rest = rest[start...]
            guard let end = rest.prefix(12).firstIndex(of: ";"), let character = character(rest[rest.index(after: start)..<end]) else {
                result.append("&")
                rest = rest.dropFirst()
                continue
            }
            result.append(character)
            rest = rest[rest.index(after: end)...]
        }
        return result + rest
    }

    private static func character(_ name: Substring) -> Character? {
        switch name.lowercased() {
        case "amp": return "&"
        case "lt": return "<"
        case "gt": return ">"
        case "quot": return "\""
        case "apos": return "'"
        case "nbsp": return " "
        default: break
        }
        guard name.first == "#" else { return nil }
        let digits = name.dropFirst()
        let value = digits.first?.lowercased() == "x" ? UInt32(digits.dropFirst(), radix: 16) : UInt32(digits)
        return value.flatMap(Unicode.Scalar.init).map(Character.init)
    }
}
