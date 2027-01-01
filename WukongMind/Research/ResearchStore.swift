import Foundation

/// The research records, one file each. They go in every way a chat goes (`AppModel.deleteTaskRecords`), and, unlike
/// task records, not by number: a saved answer keeps its notes as long as it is there.
actor ResearchStore {
    /// A research that was stopped and never continued goes after this.
    static let unfinishedLifetime: TimeInterval = 7 * 24 * 60 * 60

    nonisolated let directory: URL
    /// Deleted by a person: a late page of a stopped run does not bring one back.
    private var deleted: Set<String> = []

    init(directory: URL) { self.directory = directory }

    /// False when it was deleted or cannot be written.
    @discardableResult
    func save(_ record: ResearchRecord) -> Bool {
        guard !deleted.contains(record.id) else { return false }
        do {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            try JSONEncoder().encode(record).write(
                to: file(record.id), options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication]
            )
            return true
        } catch {
            return false
        }
    }

    func load(_ id: String) -> ResearchRecord? {
        deleted.contains(id) ? nil : Self.read(file(id))
    }

    /// Continue: the record goes on under the new run's id. The old one goes only when the new one is on disk.
    func move(_ id: String, to newID: String, earlier: [String]) -> ResearchRecord? {
        guard var record = load(id), !record.isAnswered else { return nil }
        record.id = newID
        record.earlier = (record.earlier + earlier + [id]).reduce(into: []) { if !$0.contains($1) { $0.append($1) } }
        guard save(record) else { return nil }
        remove([id])
        return record
    }

    func all() -> [ResearchRecord] {
        let files = (try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)) ?? []
        return files.filter { $0.pathExtension == "json" }.compactMap(Self.read)
    }

    func remove(_ ids: some Sequence<String>) {
        for id in ids {
            deleted.insert(id)
            try? FileManager.default.removeItem(at: file(id))
        }
    }

    /// At launch.
    func prune(now: Date = Date()) {
        remove(all().filter { !$0.isAnswered && now.timeIntervalSince($0.updatedAt) > Self.unfinishedLifetime }.map(\.id))
    }

    private func file(_ id: String) -> URL { directory.appendingPathComponent(id + ".json") }

    private static func read(_ file: URL) -> ResearchRecord? {
        (try? Data(contentsOf: file)).flatMap { try? JSONDecoder().decode(ResearchRecord.self, from: $0) }
    }
}
