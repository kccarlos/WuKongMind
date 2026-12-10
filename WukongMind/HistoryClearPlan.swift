import Foundation

/// What a Clear choice or the retention pass deletes (design-history-page.md sections 6 and 7): the visits with
/// `from <= at < to` and the AI items in that range that are not Kept or protected. The alert shows `count`;
/// `execute` deletes exactly that, from the same range and the same keys, so the number counted is the number
/// deleted. Live records in memory are removed by `AppModel.clearHistory` first.
struct HistoryClearPlan: Sendable, Equatable, Codable {
    /// What a plan covers: page visits, AI items, or both (the default; History's own Clear passes both).
    struct Kinds: OptionSet, Sendable, Codable {
        let rawValue: Int
        static let pages = Kinds(rawValue: 1)
        static let ai = Kinds(rawValue: 2)
        static let all: Kinds = [.pages, .ai]
    }

    let from: Date
    let to: Date
    let kinds: Kinds
    let visits: Int
    let itemKeys: [String]

    var count: Int { visits + itemKeys.count }

    /// Nil when the store cannot be read: the alert then uses its count-free text. `protected` holds item keys
    /// ("s:" + topic key) of the open, running and followed topics.
    static func make(from: Date, to: Date, protected: Set<String>, kinds: Kinds = .all, store: HistoryStore) async -> HistoryClearPlan? {
        guard let found = await store.contents(from: from, to: to) else { return nil }
        return HistoryClearPlan(
            from: from, to: to, kinds: kinds,
            visits: kinds.contains(.pages) ? found.visits : 0,
            itemKeys: kinds.contains(.ai) ? found.itemKeys.filter { !protected.contains($0) } : [])
    }

    /// The plan without `keys` (items that became protected after it was made).
    func excluding(_ keys: Set<String>) -> HistoryClearPlan {
        HistoryClearPlan(from: from, to: to, kinds: kinds, visits: visits, itemKeys: itemKeys.filter { !keys.contains($0) })
    }

    /// The store's half: the visits (`HistoryStore.chunk` per transaction, yielding between chunks), then the item rows and their
    /// archive files. Returns how many visits and items went.
    func execute(on store: HistoryStore) async -> Int {
        let removed = await deleteVisits(on: store)
        await store.deleteItems(keys: itemKeys)
        return removed + itemKeys.count
    }

    /// The visits alone: they touch no item row, so they need no place in the index queue. A cancelled task stops
    /// after the chunk in hand; the rest stays for the next pass.
    func deleteVisits(on store: HistoryStore) async -> Int {
        guard kinds.contains(.pages) else { return 0 }
        var removed = 0
        while true {
            let chunk = await store.deleteChunk(from: from, to: to)
            removed += chunk
            if chunk < HistoryStore.chunk || Task.isCancelled { return removed }
            await Task.yield()
        }
    }
}

/// A Clear that has started and not finished: one small file beside history.sqlite, written before anything goes and
/// removed after the last chunk, so the next start finishes what a kill cut short. It holds the plan itself, so
/// finishing deletes only what was counted.
struct PendingHistoryClear: Codable {
    let plan: HistoryClearPlan
    let compacting: Bool

    private static func folder(beside history: URL) -> URL { history.appendingPathExtension("clears") }

    /// The record's file, to remove when the clear is done; nil when it could not be written.
    func write(beside history: URL) -> URL? {
        let folder = Self.folder(beside: history)
        let file = folder.appendingPathComponent(UUID().uuidString)
        do {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            try JSONEncoder().encode(self).write(to: file, options: .atomic)
            return file
        } catch {
            return nil
        }
    }

    static func all(beside history: URL) -> [(file: URL, clear: PendingHistoryClear)] {
        let folder = folder(beside: history)
        let names = (try? FileManager.default.contentsOfDirectory(atPath: folder.path)) ?? []
        // Only whole names: an atomic write in progress sits beside them under a longer one.
        return names.filter { UUID(uuidString: $0) != nil }.compactMap { name in
            let file = folder.appendingPathComponent(name)
            guard let data = try? Data(contentsOf: file), let clear = try? JSONDecoder().decode(Self.self, from: data) else { return nil }
            return (file, clear)
        }
    }
}
