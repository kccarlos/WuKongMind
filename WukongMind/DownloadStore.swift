import Foundation

/// One row of the Downloads list (design-downloads.md, sections 4 and 7).
struct DownloadRecord: Codable, Equatable, Identifiable, Sendable {
    enum State: String, Codable, Sendable { case downloading, finished, failed, stopped }

    let id: UUID
    var name: String
    /// What a retry re-requests: kept while downloading, failed or stopped, dropped once finished (it may hold a token).
    var sourceURL: URL?
    var size: Int64?
    var date: Date
    var state: State
    /// Where it came from, for the row's caption (the source URL itself is dropped once finished).
    var host: String?
    /// The failure was a full disk: the row says so.
    var outOfSpace: Bool?
    var fileCreated: Date?  // the saved file's creation date: Delete's proof that a file is still this row's
}

/// `Application Support/WukongMind/downloads.json`: the list's rows. Read when the Downloads sheet opens and written
/// when a download ends or the list changes, never at launch; the actor keeps the file I/O off the main thread.
actor DownloadStore {
    static let maxRows = 200

    private let fileURL: URL

    init(fileURL: URL = DownloadStore.defaultFileURL) {
        self.fileURL = fileURL
    }

    static var defaultFileURL: URL {
        FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent("WukongMind", isDirectory: true)
            .appendingPathComponent("downloads.json")
    }

    /// The rows, or none when the file is missing or unreadable.
    func load() -> [DownloadRecord] {
        guard let data = try? Data(contentsOf: fileURL),
              let rows = try? Self.decoder.decode([DownloadRecord].self, from: data) else { return [] }
        return rows
    }

    /// Adds or replaces one row (matched by id) and saves; one actor turn, so two downloads ending together both land.
    func upsert(_ record: DownloadRecord) throws {
        var rows = load()
        if let index = rows.firstIndex(where: { $0.id == record.id }) { rows[index] = record } else { rows.append(record) }
        try save(rows)
    }

    /// Drops rows by id and saves.
    func remove(_ ids: Set<UUID>) throws {
        try save(load().filter { !ids.contains($0.id) })
    }

    /// Writes at most `maxRows` rows: when there are more, the oldest ones that aren't downloading drop off the list
    /// (not off disk). Finished rows lose their source URL.
    func save(_ records: [DownloadRecord]) throws {
        var rows = records.map { row -> DownloadRecord in
            var row = row
            if row.state == .finished { row.sourceURL = nil }
            return row
        }
        let excess = rows.count - Self.maxRows
        if excess > 0 {
            let dropped = Set(rows.filter { $0.state != .downloading }.sorted { $0.date < $1.date }.prefix(excess).map(\.id))
            rows.removeAll { dropped.contains($0.id) }
        }
        try FileManager.default.createDirectory(at: fileURL.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Self.encoder.encode(rows).write(to: fileURL, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }

    private static let encoder: JSONEncoder = {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        return encoder
    }()

    private static let decoder: JSONDecoder = {
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        return decoder
    }()
}

/// Turns the name a server suggests into a safe, unique file in the Downloads folder.
enum DownloadFileName {
    static let maxCharacters = 120
    static let maxBytes = 200
    static let folderName = "Downloads"

    /// `Documents/Downloads`, the folder the Files app shows and the Agent workspace never touches.
    static var folder: URL {
        AgentWorkspace.defaultRoot.appendingPathComponent(folderName, isDirectory: true)
    }

    /// `name.ext`, or `name 2.ext`, `name 3.ext` when that exists in `folder` or is `taken` (promised to a download
    /// that has no file yet); never an existing file.
    static func destination(for suggested: String, in folder: URL = DownloadFileName.folder, taken: Set<URL> = []) -> URL {
        let name = sanitized(suggested)
        let ext = (name as NSString).pathExtension
        let stem = ext.isEmpty ? name : String(name.dropLast(ext.count + 1))
        var candidate = folder.appendingPathComponent(name)
        var number = 2
        while taken.contains(candidate) || FileManager.default.fileExists(atPath: candidate.path) {
            candidate = folder.appendingPathComponent(ext.isEmpty ? "\(stem) \(number)" : "\(stem) \(number).\(ext)")
            number += 1
        }
        return candidate
    }

    /// The last path component without control characters or leading dots, shortened to fit (the extension kept).
    static func sanitized(_ suggested: String) -> String {
        let last = suggested.split(whereSeparator: { $0 == "/" || $0 == "\\" }).last.map(String.init) ?? ""
        let clean = String(String.UnicodeScalarView(last.unicodeScalars.filter { !CharacterSet.controlCharacters.contains($0) }))
        let trimmed = String(clean.drop { $0 == "." || $0.isWhitespace }).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "download" }
        var ext = (trimmed as NSString).pathExtension
        if ext.count > 16 { ext = "" }
        var stem = ext.isEmpty ? trimmed : String(trimmed.dropLast(ext.count + 1))
        let suffix = ext.isEmpty ? "" : "." + ext
        while !stem.isEmpty, stem.count + suffix.count > maxCharacters || stem.utf8.count + suffix.utf8.count > maxBytes {
            stem.removeLast()
        }
        return stem.isEmpty ? "download" + suffix : stem + suffix
    }
}
