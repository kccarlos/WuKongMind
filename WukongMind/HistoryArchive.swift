import CryptoKit
import Foundation

extension AgentRun {
    /// An archived summary or answer as a finished run, for the read-only reader (`SavedAnswerView`) and for a Kept
    /// answer coming back live. A summary's chat shows as follow-ups.
    init(archived entry: HistoryArchive.Entry) {
        self.init(
            id: UUID(uuidString: entry.item.ref) ?? UUID(), siteURL: entry.url, goal: entry.item.title,
            provider: entry.provider ?? .openAI, model: entry.model ?? "", origin: .typed)
        loop = .agent
        result = .completed
        answer = entry.text
        initialAnswer = entry.text
        followUps = entry.thread
        sources = entry.sources
        createdAt = Date(timeIntervalSince1970: entry.item.at)
        updatedAt = createdAt
    }
}

/// The content of items the caps evicted from `state.json` (docs/wukongmind/design-history-page.md section 5):
/// one file per item in a folder next to `state.json`, written once at eviction. Each file carries its index
/// row, so the index can be rebuilt from the folder alone. A plain value over a directory; any thread may use it.
struct HistoryArchive: Sendable {
    let directory: URL

    struct Entry: Codable, Equatable, Sendable {
        /// The index row of the item.
        var item: HistoryItem
        /// A summary's page URL, an answer's site URL.
        var url: String
        /// The whole summary or answer (the row keeps only an excerpt).
        var text: String
        /// A summary's chat, an answer's follow-ups.
        var thread: [ChatMessage] = []
        var sources: [SavedSource] = []
        var instructions = ""
        /// An answer's provider and model, so a kept copy returns as it was.
        var provider: AIProvider?
        var model: String?

        /// Nil for a topic without a summary and for an unfinished run: neither is history.
        init?(_ session: TopicSession) {
            guard let item = HistoryIndex.item(session) else { return nil }
            self.item = item
            url = session.url.absoluteString
            text = session.summary
            thread = session.history
            instructions = session.instructions
        }

        init?(_ run: AgentRun) {
            guard let item = HistoryIndex.item(run) else { return nil }
            self.item = item
            url = run.siteURL
            text = run.answer
            thread = run.followUps
            sources = run.sources
            provider = run.provider
            model = run.model
        }
    }

    /// Keys contain slashes, so a file is named by the hash of its key.
    func fileURL(key: String) -> URL {
        let name = SHA256.hash(data: Data(key.utf8)).map { String(format: "%02x", $0) }.joined()
        return directory.appendingPathComponent(name + ".json")
    }

    /// False when the file could not be written: the record then stays where it is.
    func write(_ entry: Entry) -> Bool {
        do {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            try JSONEncoder().encode(entry).write(
                to: fileURL(key: entry.item.key), options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            return true
        } catch {
            return false
        }
    }

    func read(key: String) -> Entry? {
        (try? Data(contentsOf: fileURL(key: key))).flatMap { try? JSONDecoder().decode(Entry.self, from: $0) }
    }

    func delete(key: String) {
        try? FileManager.default.removeItem(at: fileURL(key: key))
    }

    func deleteAll() {
        try? FileManager.default.removeItem(at: directory)
    }

    /// Every readable file; one that does not decode is skipped.
    func entries() -> [Entry] {
        let files = (try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)) ?? []
        return files.compactMap { file in
            guard file.pathExtension == "json", let data = try? Data(contentsOf: file) else { return nil }
            return try? JSONDecoder().decode(Entry.self, from: data)
        }
    }
}
