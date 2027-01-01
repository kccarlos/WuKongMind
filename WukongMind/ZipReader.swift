import Compression
import Foundation

/// Takes single files out of a ZIP that nobody vouches for. It reads the list of files at the end of the archive and
/// then only the bytes of the file that is asked for; nothing is written to disk, so a path in a name means nothing.
struct ZipReader {
    enum Failure: Error {
        case notAZip, damaged, unsupported, tooLarge
    }

    struct Entry {
        /// As stored: some tools do not write UTF-8.
        let name: Data
        let method: UInt16
        let isEncrypted: Bool
        let compressedSize: Int
        let size: Int
        let offset: Int

        func hasExtension(_ wanted: String) -> Bool {
            String(decoding: name.suffix(wanted.utf8.count + 1), as: UTF8.self).lowercased() == "." + wanted
        }
    }

    /// Reads `count` bytes at an offset of the archive, fewer only at its end.
    typealias Source = (_ offset: Int, _ count: Int) throws -> Data

    static let maximumEntries = 10_000
    private static let maximumListSize = 4 << 20

    let entries: [Entry]
    private let source: Source

    init(size: Int, source: @escaping Source) throws {
        self.source = source
        // Only the 22 bytes of the end record. An archive with a comment after it is refused: looking for the record
        // further up would read the files before it, and in a small Safari export those are the passwords.
        guard size >= 22 else { throw Failure.notAZip }
        let end = [UInt8](try source(size - 22, 22))
        guard end.count == 22, Self.number(end, 0, 4) == 0x0605_4b50, Self.number(end, 20, 2) == 0 else { throw Failure.notAZip }
        let count = Self.number(end, 10, 2), listSize = Self.number(end, 12, 4), listOffset = Self.number(end, 16, 4)
        guard count <= Self.maximumEntries, listSize <= Self.maximumListSize else { throw Failure.tooLarge }
        guard listOffset + listSize <= size - 22 else { throw Failure.damaged }
        let list = [UInt8](try source(listOffset, listSize))
        guard list.count == listSize else { throw Failure.damaged }
        var entries: [Entry] = [], at = 0
        for _ in 0..<count {
            guard at + 46 <= list.count, Self.number(list, at, 4) == 0x0201_4b50 else { throw Failure.damaged }
            let nameEnd = at + 46 + Self.number(list, at + 28, 2)
            let next = nameEnd + Self.number(list, at + 30, 2) + Self.number(list, at + 32, 2)
            guard next <= list.count else { throw Failure.damaged }
            entries.append(Entry(
                name: Data(list[(at + 46)..<nameEnd]), method: UInt16(Self.number(list, at + 10, 2)),
                isEncrypted: Self.number(list, at + 8, 2) & 1 == 1,
                compressedSize: Self.number(list, at + 20, 4), size: Self.number(list, at + 24, 4), offset: Self.number(list, at + 42, 4)
            ))
            at = next
        }
        self.entries = entries
    }

    /// The content of one file, at most `limit` bytes, packed or not. The size the archive states is not believed.
    func content(of entry: Entry, limit: Int) throws -> Data {
        // 0xFFFFFFFF stands for a ZIP64 value: over 4 GB, or a writer this reader does not know.
        guard !entry.isEncrypted, entry.method == 0 || entry.method == 8, entry.offset != 0xFFFF_FFFF else { throw Failure.unsupported }
        guard entry.size <= limit, entry.compressedSize <= limit else { throw Failure.tooLarge }
        let header = [UInt8](try source(entry.offset, 30 + entry.name.count))
        // The name again, so that an entry cannot point at another file's bytes.
        guard header.count == 30 + entry.name.count, Self.number(header, 0, 4) == 0x0403_4b50,
              Self.number(header, 26, 2) == entry.name.count, Data(header[30...]) == entry.name else { throw Failure.damaged }
        let start = entry.offset + 30 + entry.name.count + Self.number(header, 28, 2)
        let packed = try source(start, entry.compressedSize)
        guard packed.count == entry.compressedSize else { throw Failure.damaged }
        let content = entry.method == 0 ? packed : try Self.inflate(packed, limit: limit)
        guard content.count == entry.size else { throw Failure.damaged }
        return content
    }

    /// Unpacks in steps and stops at `limit`, whatever a small file grows into.
    private static func inflate(_ packed: Data, limit: Int) throws -> Data {
        var output = Data()
        var isOver = false
        do {
            let filter = try OutputFilter(.decompress, using: .zlib) { chunk in
                guard let chunk, !isOver else { return }
                if output.count + chunk.count > limit { isOver = true } else { output.append(chunk) }
            }
            var at = packed.startIndex
            while at < packed.endIndex, !isOver {
                let next = min(at + 16_384, packed.endIndex)
                try filter.write(packed[at..<next])
                at = next
            }
            if !isOver { try filter.finalize() }
        } catch {
            throw Failure.damaged
        }
        if isOver { throw Failure.tooLarge }
        return output
    }

    private static func number(_ bytes: [UInt8], _ at: Int, _ count: Int) -> Int {
        (0..<count).reduce(0) { $0 | Int(bytes[at + $1]) << (8 * $1) }
    }
}
