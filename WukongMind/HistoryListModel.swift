import Foundation
import os

/// History's first page, read off the main thread from the tap that opens History, so the sheet's first draw can have
/// its rows: a read that starts with the list's task waits behind that draw.
final class HistoryPreload: Sendable {
    private let page = OSAllocatedUnfairLock<HistoryTimelinePage?>(initialState: nil)

    /// Reads after `writes`, the queued index writes, so the rows are as new as the list's own read.
    init(store: HistoryStore, after writes: Task<Void, Never>?, limit: Int) {
        Task.detached(priority: .userInitiated) { [page] in
            await writes?.value
            let read = await store.timeline(type: .all, host: nil, after: nil, limit: limit)
            page.withLock { $0 = read }
        }
    }

    /// Nil while the read is still running; nothing waits for it.
    var ready: HistoryTimelinePage? { page.withLock { $0 } }
}

/// What the History list shows: the rows loaded so far for one type, site and search, read from `HistoryStore` 50 at a
/// time (design-history-page.md section 3 and 4). Created when History opens, never at launch. Every change of type,
/// site or text restarts the read from the top and drops what an older read returns; the text is debounced.
@MainActor
final class HistoryListModel: ObservableObject {
    static let pageSize = 50
    /// The next page loads when a row this close to the end appears.
    static let prefetchDistance = 10

    @Published private(set) var groups: [HistoryDayGroup] = []
    @Published private(set) var rowCount = 0
    @Published private(set) var isLoaded = false
    @Published var type: HistoryType = .all { didSet { if type != oldValue { reload() } } }
    @Published var host: String? { didSet { if host != oldValue { reload() } } }
    @Published var query = "" { didSet { if query != oldValue { reload(debounced: true) } } }

    private let store: HistoryStore
    private let prepare: () async -> Void
    private let debounce: Duration
    private let calendar: Calendar
    private var rows: [HistoryRow] = []
    private var trailing: Set<String> = []
    private var cursor: HistoryTimelineCursor?
    private var fetching: Task<Void, Never>?

    init(store: HistoryStore, prepare: @escaping () async -> Void = {}, debounce: Duration = .milliseconds(200), calendar: Calendar = .current, first: HistoryTimelinePage? = nil) {
        self.store = store
        self.prepare = prepare
        self.debounce = debounce
        self.calendar = calendar
        if let first {
            rows = first.rows
            cursor = first.next
            isLoaded = true
            publish()
        }
    }

    /// Running work and Following are live features, not history: only an unfiltered list shows them.
    var showsLiveWork: Bool { trimmedQuery.isEmpty && host == nil && type != .pages }

    /// What the search field holds, without the whitespace around it.
    var trimmedQuery: String { query.trimmingCharacters(in: .whitespacesAndNewlines) }

    /// Catches the index up with the live records, then reads the first page.
    func start() async {
        PerfProbe.mark("history.start")
        // Rows read ahead are on screen with this task's first frame; the read below only brings them up to date.
        if isLoaded { PerfProbe.mark("history.rows") }
        await prepare()
        PerfProbe.mark("history.prepared")
        reload()
    }

    func loadMoreIfNeeded(at row: HistoryRow) {
        guard fetching == nil, cursor != nil, trailing.contains(row.id) else { return }
        fetching = Task { await self.load(after: self.cursor) }
    }

    func sites(prefix: String) async -> [String] { await store.sites(prefix: prefix) }

    /// One visit of a page (the timeline's row); a search result is a whole page, so the view does not offer it.
    func deleteVisit(_ row: HistoryRow) async {
        await store.delete(visitID: row.rowID)
        remove(row)
    }

    func remove(_ row: HistoryRow) {
        rows.removeAll { $0.id == row.id }
        publish()
    }

    func setKept(_ kept: Bool, for row: HistoryRow) {
        guard let index = rows.firstIndex(where: { $0.id == row.id }) else { return }
        let old = rows[index]
        rows[index] = HistoryRow(
            source: old.source, rowID: old.rowID, at: old.at, title: old.title, host: old.host,
            ref: old.ref, key: old.key, kind: old.kind, kept: kept)
        publish()
    }

    /// Reads the list again from the top (after a Clear).
    func reload(debounced: Bool = false) {
        fetching?.cancel()
        fetching = Task {
            if debounced { try? await Task.sleep(for: debounce) }
            await load(after: nil)
        }
    }

    private func load(after start: HistoryTimelineCursor?) async {
        let page = trimmedQuery.isEmpty
            ? await store.timeline(type: type, host: host, after: start, limit: Self.pageSize)
            : await store.search(query: trimmedQuery, type: type, host: host, after: start, limit: Self.pageSize)
        guard !Task.isCancelled else { return }
        let firstRows = !isLoaded
        rows = start == nil ? page.rows : rows + page.rows
        cursor = page.next
        isLoaded = true
        fetching = nil
        publish()
        if firstRows { PerfProbe.mark("history.rows") }
    }

    private func publish() {
        trailing = Set(rows.suffix(Self.prefetchDistance).map(\.id))
        groups = HistoryDayGroups.groups(rows, calendar: calendar)
        rowCount = rows.count
    }
}
