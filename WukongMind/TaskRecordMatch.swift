import Foundation

/// Which task records go when a person deletes something (`TaskRecordStore.delete`).
enum TaskRecordMatch: Sendable, Equatable {
    /// Runs that were going on at some time in `from <= at < to`.
    case range(from: Date, to: Date)
    /// Runs that touched this host (as `HistoryHost.of` gives it), and the later runs of those chats.
    case host(String)
    /// The run behind a saved answer, the runs it continued, and the later runs of that chat: each holds the answer.
    case answer(id: UUID, question: String, from: Date, to: Date)

    init(answer run: AgentRun) {
        self = .answer(id: run.id, question: run.goal, from: run.createdAt, to: run.completedAt ?? run.createdAt)
    }

    func ids(in records: [TaskRecordHead]) -> Set<String> {
        switch self {
        case .range(let from, let to):
            return Set(records.filter { $0.start < to && $0.modified >= from }.map(\.id))
        case .host(let host):
            return Self.withLaterRuns(Set(records.filter { $0.touched(host) }.map(\.id)), in: records)
        case .answer(let id, let question, let from, let to):
            // A saved answer has its run's id. One saved before that is known by its question, asked in that time.
            let linked = records.filter { $0.id == id.uuidString }
            let own = !linked.isEmpty ? linked : records.filter { record in
                record.earlier == nil && record.question == String(question.prefix(500))
                    && record.start >= from.addingTimeInterval(-1) && record.start <= to.addingTimeInterval(1)
            }
            let continued = records.filter { record in
                own.contains { $0.earlier?.contains(record.id) == true && $0.question == record.question }
            }
            let matched = Set((own + continued).map(\.id))
            return Self.withLaterRuns(matched.union([id.uuidString]), in: records).intersection(records.map(\.id))
        }
    }

    /// Also through a saved answer: the chat it is continued in names the answer, not the runs before it.
    private static func withLaterRuns(_ ids: Set<String>, in records: [TaskRecordHead]) -> Set<String> {
        let all = ids.union(records.filter { !ids.isDisjoint(with: $0.earlier ?? []) }.map(\.id))
        return all == ids ? ids : withLaterRuns(all, in: records)
    }
}

/// What a match needs to know of a record, from its first line.
struct TaskRecordHead: Sendable {
    let id: String
    /// Nil for a research, which knows its hosts.
    let url: URL?
    private let hosts: Set<String>
    /// The last line's time.
    let modified: Date
    let start: Date
    let question: String
    /// Nil in a record from before this was written.
    let earlier: [String]?

    init(id: String, start: Date, modified: Date, question: String, earlier: [String], hosts: Set<String>) {
        self.id = id
        url = nil
        self.hosts = hosts
        self.modified = modified
        self.start = start
        self.question = question
        self.earlier = earlier
    }

    init(id: String, url: URL, modified: Date) {
        self.id = id
        self.url = url
        hosts = []
        self.modified = modified
        let first = Self.firstLine(of: url).flatMap { try? AuditLog.decoder.decode(TaskRecordEvent.self, from: $0) }
        start = first?.time ?? modified
        func text(_ key: String) -> String? { if case .string(let text)? = first?.fields[key] { text } else { nil } }
        question = text("question") ?? text("prompt") ?? ""
        earlier = first?.fields["earlier"]?.decoded(as: [String].self)
    }

    /// A record can be many megabytes: only its start is read.
    private static func firstLine(of url: URL) -> Data? {
        guard let handle = try? FileHandle(forReadingFrom: url) else { return nil }
        defer { try? handle.close() }
        return (try? handle.read(upToCount: 65_536))?.split(separator: 0x0A, maxSplits: 1).first.map { Data($0) }
    }

    /// Each touched host is a line of its own (`TaskRecordStore.touch`). A search of the bytes, not a decode.
    func touched(_ host: String) -> Bool {
        guard let url else { return hosts.contains(host) }
        guard let data = try? Data(contentsOf: url, options: .mappedIfSafe) else { return false }
        return [host, "www." + host].contains { name in
            let line = Array(#"{"fields":{"host":"\#(name)"}"#.utf8)
            return data.withUnsafeBytes { bytes in
                bytes.baseAddress.map { memmem($0, bytes.count, line, line.count) != nil } ?? false
            }
        }
    }
}

extension AppModel {
    /// The open tabs' runs that are going on.
    private var runningTaskIDs: Set<String> {
        Set(tabs.tabs.map(\.agentSession).filter(\.isRunning).compactMap(\.currentTaskID))
    }

    func taskRecordCount(from: Date, to: Date) async -> Int {
        let researches = await researchStore.all().map(\.head)
        return await taskRecordStore.ids(.range(from: from, to: to), running: runningTaskIDs, researches: researches).count
    }

    /// Deletes the records of what was just deleted, a research's notes too, off the main actor.
    @discardableResult
    func deleteTaskRecords(_ match: TaskRecordMatch) -> Task<Void, Never> {
        Task.detached(priority: .utility) { [taskRecordStore, researchStore, running = runningTaskIDs] in
            // Matched together: a chat can hold both, and a research outlives its run's task record.
            let researches = await researchStore.all().map(\.head)
            let ids = await taskRecordStore.ids(match, running: running, researches: researches)
            await taskRecordStore.delete(ids: ids)
            await researchStore.remove(researches.map(\.id).filter(ids.contains))
        }
    }

    /// The records of a site whose saved data was deleted.
    func deleteTaskRecords(ofSite siteURL: String) {
        HistoryHost.of(siteURL).map { _ = deleteTaskRecords(.host($0)) }
    }
}
