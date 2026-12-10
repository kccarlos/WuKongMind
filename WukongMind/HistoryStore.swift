import Foundation
import SQLite3
import os

/// One page load worth recording: the page's normalized URL, its title ("" when unknown) and when it happened.
/// A `titleOnly` event only sets the title of a page that already has a row; it is not a visit.
struct HistoryEvent: Sendable, Equatable {
    let url: String
    let title: String
    let at: Date
    var titleOnly = false
}

/// Where the next page of visits starts: the last row of the previous page.
struct HistoryCursor: Sendable, Equatable {
    let at: Double
    let id: Int64
}

struct HistoryVisit: Sendable, Equatable {
    let id: Int64
    let url: String
    let title: String
    let host: String
    let at: Date
}

/// One address-bar suggestion from history: a page the person has visited ("" title when it never had one).
struct HistorySuggestion: Sendable, Equatable, Identifiable {
    let url: String
    let title: String
    let host: String
    var id: String { url }
}

/// What the address bar needs from history; `HistoryStore` is the app's one conformer.
protocol HistorySuggesting: Sendable {
    func suggestions(prefix: String, limit: Int) async -> [HistorySuggestion]
    /// Opens the reader so the first lookup after the bar gains focus does not pay for it.
    func warmUp() async
}

struct HistoryPage: Sendable, Equatable {
    let rows: [HistoryVisit]
    /// Nil when there is nothing after `rows`.
    let next: HistoryCursor?
}

/// Which rows a timeline or search returns: the All / Pages / AI control of the history page.
enum HistoryType: Sendable { case all, pages, ai }

/// Where the next timeline page starts: the last row of the previous page. Rows order by (at, source, id) descending,
/// because the ids of two tables collide and `source` breaks the tie (design-history-page.md section 4).
struct HistoryTimelineCursor: Sendable, Equatable {
    let at: Double
    let source: HistoryRow.Source
    let id: Int64
}

/// One row of the timeline: a page visit or an AI item. In a search a page appears once and its `rowID` is the page id.
struct HistoryRow: Sendable, Equatable, Identifiable {
    enum Source: Int, Sendable { case visit = 0, item = 1 }

    let source: Source
    let rowID: Int64
    let at: Date
    let title: String
    let host: String
    /// A page's URL, or what a tap on an AI item opens (`HistoryItem.ref`).
    let ref: String
    /// The item's key; "" for a page.
    let key: String
    /// Nil for a page.
    let kind: HistoryItem.Kind?
    let kept: Bool
    var id: String { "\(source.rawValue):\(rowID)" }
}

struct HistoryTimelinePage: Sendable, Equatable {
    let rows: [HistoryRow]
    /// Nil when there is nothing after `rows`.
    let next: HistoryTimelineCursor?
}

enum HistoryHost {
    /// Lowercased, without a leading "www."; nil when the string has no host (`about:blank`, text that is not a URL).
    static func of(_ url: String) -> String? {
        guard let host = URLComponents(string: url)?.host?.lowercased(), !host.isEmpty else { return nil }
        return host.hasPrefix("www.") ? String(host.dropFirst(4)) : host
    }
}

/// Page-visit history in `history.sqlite` (docs/wukongmind/design-page-history.md sections 2, 3, 5 and 10).
/// The file is opened on first use, never at launch, and only ever touched from this actor's executor.
/// History is convenience data: a file that is corrupt or newer than this app understands is moved aside
/// and the store starts empty; any other failure drops the work and the app carries on.
actor HistoryStore: HistorySuggesting {
    private let url: URL
    /// Where evicted items live (HistoryArchive.swift); nil for a store without one (page visits only).
    private let archive: HistoryArchive?
    private var db: OpaquePointer?
    private var unavailable = false
    private let checkpointer: HistoryCheckpointer
    private static let log = Logger(subsystem: AppIdentity.identifierPrefix, category: "history")

    init(url: URL, archive: HistoryArchive? = nil) {
        self.url = url
        self.archive = archive
        checkpointer = HistoryCheckpointer(path: url.path)
    }

    deinit {
        sqlite3_close_v2(db)
    }

    // MARK: Writes

    /// One transaction: upsert each page (a non-empty title replaces the stored one, an empty title keeps it)
    /// and add one visit row. Events without a host are skipped. A title-only event sets the title of an existing
    /// page and counts nothing (no row, no change).
    func recordBatch(_ events: [HistoryEvent]) {
        let rows = events.compactMap { event in HistoryHost.of(event.url).map { (event, $0) } }
        guard !rows.isEmpty, let db = connection() else { return }
        do {
            try exec(db, "BEGIN IMMEDIATE")
            do {
                let upsert = try Statement(db, Self.upsertSQL)
                let visit = try Statement(db, "INSERT INTO visit(page_id, at, host) VALUES (?, ?, ?)")
                let retitle = try Statement(db, "UPDATE page SET title = ?1 WHERE url = ?2")
                for (event, host) in rows {
                    if event.titleOnly {
                        retitle.bind(1, event.title); retitle.bind(2, event.url)
                        guard try retitle.step() == SQLITE_DONE else { throw Failure(db: db) }
                        try retitle.reset()
                        continue
                    }
                    let at = event.at.timeIntervalSince1970
                    upsert.bind(1, event.url); upsert.bind(2, host); upsert.bind(3, event.title); upsert.bind(4, at)
                    guard try upsert.step() == SQLITE_ROW else { throw Failure(db: db) }
                    visit.bind(1, sqlite3_column_int64(upsert.handle, 0)); visit.bind(2, at); visit.bind(3, host)
                    try upsert.reset()
                    guard try visit.step() == SQLITE_DONE else { throw Failure(db: db) }
                    try visit.reset()
                }
                try exec(db, "COMMIT")
            } catch {
                sqlite3_exec(db, "ROLLBACK", nil, nil, nil)
                throw error
            }
        } catch {
            handle(error)
        }
    }

    // MARK: AI item index

    /// Makes the `archived = 0` rows of `item` equal `live`: upserts what differs, deletes what is gone, in one
    /// transaction, and writes nothing when nothing differs. Rows with `archived = 1` are never deleted here; a live
    /// record of the same key takes its row back (`archived = 0`).
    func apply(_ live: [HistoryItem]) {
        guard let db = connection() else { return }
        do {
            var stored: [String: HistoryItem] = [:]
            let all = try Statement(db, "SELECT key, kind, at, host, title, body, ref, kept FROM item WHERE archived = 0")
            while try all.step() == SQLITE_ROW {
                let item = HistoryItem(
                    key: all.text(0), kind: HistoryItem.Kind(rawValue: Int(sqlite3_column_int64(all.handle, 1))) ?? .summary,
                    at: sqlite3_column_double(all.handle, 2), host: all.text(3), title: all.text(4), body: all.text(5),
                    ref: all.text(6), kept: sqlite3_column_int64(all.handle, 7) != 0)
                stored[item.key] = item
            }
            let changed = live.filter { stored.removeValue(forKey: $0.key) != $0 }
            guard !changed.isEmpty || !stored.isEmpty else { return }
            // A live record of an archived key wins: the file goes and the row follows it below.
            if let archive {
                let archived = try Statement(db, "SELECT archived FROM item WHERE key = ?")
                for item in changed {
                    archived.bind(1, item.key)
                    if try archived.step() == SQLITE_ROW, sqlite3_column_int64(archived.handle, 0) != 0 { archive.delete(key: item.key) }
                    try archived.reset()
                }
            }
            try transaction(db) {
                try upsert(db, changed, archived: false)
                let delete = try Statement(db, "DELETE FROM item WHERE key = ? AND archived = 0")
                for key in stored.keys {
                    delete.bind(1, key)
                    _ = try delete.step()
                    try delete.reset()
                }
            }
        } catch {
            handle(error)
        }
    }

    /// Marks rows as no longer backed by a live record (a failed record pushed out of `activities`): the row stays
    /// and `apply` leaves it alone. Creates the row when the diff never saw the record.
    func archive(_ items: [HistoryItem]) {
        guard !items.isEmpty, let db = connection() else { return }
        do {
            try transaction(db) { try upsert(db, items, archived: true) }
        } catch {
            handle(error)
        }
    }

    private func upsert(_ db: OpaquePointer, _ items: [HistoryItem], archived: Bool) throws {
        guard !items.isEmpty else { return }
        let statement = try Statement(db, """
            INSERT INTO item(key, kind, at, host, title, body, ref, kept, archived) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
            ON CONFLICT(key) DO UPDATE SET kind = excluded.kind, at = excluded.at, host = excluded.host, title = excluded.title,
              body = excluded.body, ref = excluded.ref, kept = excluded.kept, archived = excluded.archived
            """)
        for item in items {
            statement.bind(1, item.key); statement.bind(2, Int64(item.kind.rawValue)); statement.bind(3, item.at)
            statement.bind(4, item.host); statement.bind(5, item.title); statement.bind(6, item.body); statement.bind(7, item.ref)
            statement.bind(8, Int64(item.kept ? 1 : 0)); statement.bind(9, Int64(archived ? 1 : 0))
            _ = try statement.step()
            try statement.reset()
        }
    }

    // MARK: Deletes

    /// Deletes the pages of `host` (as `HistoryHost.of` gives it) and, through the cascade and the FTS triggers,
    /// their visits and index entries. With `pathPrefix` only pages whose path is that prefix or below it go
    /// (a forum at `/forum` leaves `/forums` and the rest of the host alone). Forgetting the whole host (no prefix)
    /// also deletes its AI items; with a prefix they stay, because an item records only its host.
    func delete(host: String, pathPrefix: String? = nil) {
        guard let db = connection() else { return }
        do {
            let prefix = pathPrefix.map { $0.hasSuffix("/") ? String($0.dropLast()) : $0 } ?? ""
            let pages = try Statement(db, "SELECT id, url FROM page WHERE host = ?")
            pages.bind(1, host)
            var doomed: [Int64] = []
            while try pages.step() == SQLITE_ROW {
                let path = URLComponents(string: pages.text(1))?.path ?? ""
                if prefix.isEmpty || path == prefix || path.hasPrefix(prefix + "/") { doomed.append(sqlite3_column_int64(pages.handle, 0)) }
            }
            try transaction(db) {
                let delete = try Statement(db, "DELETE FROM page WHERE id = ?")
                for id in doomed {
                    delete.bind(1, id)
                    _ = try delete.step()
                    try delete.reset()
                }
                if prefix.isEmpty {
                    if let archive {
                        let files = try Statement(db, "SELECT key FROM item WHERE host = ? AND archived = 1")
                        files.bind(1, host)
                        while try files.step() == SQLITE_ROW { archive.delete(key: files.text(0)) }
                    }
                    let items = try Statement(db, "DELETE FROM item WHERE host = ?")
                    items.bind(1, host)
                    _ = try items.step()
                }
            }
        } catch {
            handle(error)
        }
    }

    /// One AI item's row (its archive file is the caller's).
    func delete(itemKey: String) {
        guard let db = connection() else { return }
        do {
            let delete = try Statement(db, "DELETE FROM item WHERE key = ?")
            delete.bind(1, itemKey)
            _ = try delete.step()
        } catch {
            handle(error)
        }
    }

    /// Every page, visit and AI item, then `VACUUM` and a truncating checkpoint so the file keeps no deleted text.
    func deleteAll() {
        guard let db = connection() else { return }
        do {
            try transaction(db) { try exec(db, "DELETE FROM visit; DELETE FROM page; DELETE FROM item") }
            archive?.deleteAll()
        } catch {
            handle(error)
        }
        compact()
    }

    /// Returns when no checkpoint is under way; the store stays free meanwhile. A pass waits here between chunks:
    /// writing on beside a checkpoint never lets the log rewind, and it grows for as long as the pass runs.
    nonisolated func checkpointed() async {
        await checkpointer.finished()
    }

    /// `VACUUM` and a truncating checkpoint, so the file keeps no deleted text.
    func compact() {
        guard let db = connection() else { return }
        do {
            try exec(db, "VACUUM")
            // A checkpoint running beside this one would turn the truncate away and leave the deleted text.
            checkpointer.wait()
            try exec(db, "PRAGMA wal_checkpoint(TRUNCATE)")
        } catch {
            handle(error)
        }
    }

    /// The rows, and the archive file of each, of the AI items with these keys (a Clear or retention pass).
    func deleteItems(keys: [String]) {
        guard !keys.isEmpty, let db = connection() else { return }
        do {
            try transaction(db) {
                let delete = try Statement(db, "DELETE FROM item WHERE key = ?")
                for key in keys {
                    delete.bind(1, key)
                    _ = try delete.step()
                    try delete.reset()
                    archive?.delete(key: key)
                }
            }
        } catch {
            handle(error)
        }
    }

    /// One visit; its page loses a visit, or goes when it was the last.
    func delete(visitID: Int64) {
        guard let db = connection() else { return }
        do {
            try transaction(db) { _ = try removeVisits(db, "id = ?", visitID) }
        } catch {
            handle(error)
        }
    }

    /// Visits with `from <= at < to`: what a range delete (and `prune`) would remove.
    func count(from: Date, to: Date) -> Int {
        contents(from: from, to: to)?.visits ?? 0
    }

    /// What a Clear or retention pass over `from <= at < to` would delete: the visit count and the keys of the AI
    /// items (archived ones too) that are not Kept. Nil when the store cannot be read, so a failed count is not 0.
    func contents(from: Date, to: Date) -> (visits: Int, itemKeys: [String])? {
        guard let db = connection() else { return nil }
        do {
            let visits = try Statement(db, "SELECT COUNT(*) FROM visit WHERE at >= ?1 AND at < ?2")
            let items = try Statement(db, "SELECT key FROM item WHERE at >= ?1 AND at < ?2 AND kept = 0 ORDER BY key")
            for statement in [visits, items] {
                statement.bind(1, from.timeIntervalSince1970); statement.bind(2, to.timeIntervalSince1970)
            }
            guard try visits.step() == SQLITE_ROW else { return nil }
            var keys: [String] = []
            while try items.step() == SQLITE_ROW { keys.append(items.text(0)) }
            return (Int(sqlite3_column_int64(visits.handle, 0)), keys)
        } catch {
            handle(error)
            return nil
        }
    }

    /// Keep history: deletes visits older than `retentionDays` days (0 = Forever: nothing runs, the file is not
    /// opened). The same pass as `delete(from:to:)`, from the beginning of time to the cutoff.
    @discardableResult
    func prune(retentionDays: Int, now: Date = Date()) -> Int {
        guard retentionDays > 0 else { return 0 }
        return delete(from: .distantPast, to: now.addingTimeInterval(-Double(retentionDays) * 86_400))
    }

    /// Deletes the visits with `from <= at < to` (exactly what `count(from:to:)` reports), `chunk` visits per
    /// transaction so the writer is never held long; pages left with no visits go and the rest are recomputed.
    /// Returns how many visits went.
    @discardableResult
    func delete(from: Date, to: Date) -> Int {
        var total = 0
        while true {
            let removed = deleteChunk(from: from, to: to)
            total += removed
            if removed < Self.chunk { return total }
        }
    }

    /// Visits per delete transaction: what a recorded visit or a lookup can wait behind.
    static let chunk = 200

    /// One transaction of at most `chunk` visits. A pass that awaits between chunks lets the recorder, History reads
    /// and suggestions (the same actor) in.
    func deleteChunk(from: Date, to: Date) -> Int {
        guard let db = connection() else { return 0 }
        var removed = 0
        do {
            try transaction(db) {
                removed = try removeVisits(db, "id IN (SELECT id FROM visit WHERE at >= ?1 AND at < ?2 ORDER BY at LIMIT \(Self.chunk))") {
                    $0.bind(1, from.timeIntervalSince1970); $0.bind(2, to.timeIntervalSince1970)
                }
            }
        } catch {
            handle(error)
            return 0
        }
        return removed
    }

    /// Deletes the visits matching `condition` (one bound value), then deletes each affected page left with
    /// no visits and recomputes `visit_count`, `first_at` and `last_at` for the rest. Returns the visits removed.
    private func removeVisits(_ db: OpaquePointer, _ condition: String, _ value: Int64) throws -> Int {
        try removeVisits(db, condition) { $0.bind(1, value) }
    }

    private func removeVisits(_ db: OpaquePointer, _ condition: String, bind: (Statement) -> Void) throws -> Int {
        let pages = try Statement(db, "SELECT DISTINCT page_id FROM visit WHERE \(condition)")
        bind(pages)
        var affected: [Int64] = []
        while try pages.step() == SQLITE_ROW { affected.append(sqlite3_column_int64(pages.handle, 0)) }
        guard !affected.isEmpty else { return 0 }
        let delete = try Statement(db, "DELETE FROM visit WHERE \(condition)")
        bind(delete)
        _ = try delete.step()
        let removed = Int(sqlite3_changes(db))
        let drop = try Statement(db, "DELETE FROM page WHERE id = ?1 AND NOT EXISTS (SELECT 1 FROM visit WHERE page_id = ?1)")
        let recompute = try Statement(db, """
            UPDATE page SET (visit_count, first_at, last_at) = (SELECT COUNT(*), MIN(at), MAX(at) FROM visit WHERE page_id = ?1)
            WHERE id = ?1 AND EXISTS (SELECT 1 FROM visit WHERE page_id = ?1)
            """)
        for id in affected {
            for statement in [drop, recompute] {
                statement.bind(1, id)
                _ = try statement.step()
                try statement.reset()
            }
        }
        return removed
    }

    private func transaction(_ db: OpaquePointer, _ body: () throws -> Void) throws {
        try exec(db, "BEGIN IMMEDIATE")
        do {
            try body()
            try exec(db, "COMMIT")
        } catch {
            sqlite3_exec(db, "ROLLBACK", nil, nil, nil)
            throw error
        }
    }

    // MARK: Reads

    /// Newest first. `after` is `next` of the previous page. Keyset paging, so page 40 costs what page 1 does.
    func visits(after cursor: HistoryCursor?, limit: Int = 50) -> HistoryPage {
        guard limit > 0, let db = connection() else { return HistoryPage(rows: [], next: nil) }
        do {
            let statement = try Statement(db, Self.visitsSQL(after: cursor != nil))
            var slot: Int32 = 1
            if let cursor {
                statement.bind(1, cursor.at); statement.bind(2, cursor.id)
                slot = 3
            }
            statement.bind(slot, Int64(limit + 1))  // one extra row tells whether another page exists
            return try Self.page(from: statement, limit: limit)
        } catch {
            handle(error)
            return HistoryPage(rows: [], next: nil)
        }
    }

    /// Pages whose title, host or URL has a word starting with each typed word, newest `last_at` first, one row per
    /// page (its `id` is the page id, its `at` the last visit). `after` is `next` of the previous page: the same
    /// keyset paging as `visits`. Each word is quoted and given a trailing `*`, so input is never read as FTS syntax.
    /// Fewer than two characters in a word, or no word at all, search nothing. A run of Chinese is one `unicode61`
    /// token, so it matches from its start (design-history-page.md section 4).
    func search(query: String, after cursor: HistoryCursor?, limit: Int = 50) -> HistoryPage {
        let words = query.split(whereSeparator: \.isWhitespace).map(String.init)
        guard limit > 0, !words.isEmpty, !words.contains(where: { $0.count < 2 }), let db = connection() else {
            return HistoryPage(rows: [], next: nil)
        }
        do {
            let statement = try Statement(db, Self.searchSQL(after: cursor != nil))
            statement.bind(1, Self.matchQuery(words, prefix: true))
            var slot: Int32 = 2
            if let cursor {
                statement.bind(2, cursor.at); statement.bind(3, cursor.id)
                slot = 4
            }
            statement.bind(slot, Int64(limit + 1))
            return try Self.page(from: statement, limit: limit)
        } catch {
            handle(error)
            return HistoryPage(rows: [], next: nil)
        }
    }

    /// The newest rows first across page visits and AI items, filtered by `type` and by `host` (a site; the host as
    /// `HistoryHost.of` gives it). One row per visit. Each branch is one index range scan (`visit_at`, `visit_host_at`,
    /// `item_at`, `item_host_at`), so page 40 costs what page 1 does.
    func timeline(type: HistoryType, host: String?, after cursor: HistoryTimelineCursor?, limit: Int = 50) -> HistoryTimelinePage {
        var filters = Filters(host: host, cursor: cursor)
        var branches: [String] = []
        if type != .ai {
            branches.append(Self.visitBranch(from: "visit v JOIN page p ON p.id = v.page_id", at: "v.at", id: "v.id", host: "v.host", filters))
        }
        if type != .pages { branches.append(Self.itemBranch(where: [], filters)) }
        return read(branches, filters, limit: limit)
    }

    /// Search over pages and AI items, newest first with the timeline's cursor. A page appears once (its `last_at`).
    /// Each word is quoted, so input is never read as FTS syntax. Pages match by word prefix (`page_fts`, words of two
    /// characters or more, as `search(query:after:limit:)`); AI items match anywhere inside their title, body or host
    /// (`item_fts`, trigram, words of three characters or more, which finds unspaced Chinese). A query with a shorter
    /// word scans the AI titles instead, so one or two characters still find an item.
    func search(query: String, type: HistoryType, host: String?, after cursor: HistoryTimelineCursor?, limit: Int = 50) -> HistoryTimelinePage {
        let words = query.split(whereSeparator: \.isWhitespace).map(String.init)
        var filters = Filters(host: host, cursor: cursor)
        var branches: [String] = []
        if type != .ai, !words.isEmpty, !words.contains(where: { $0.count < 2 }) {
            let match = filters.add(.text(Self.matchQuery(words, prefix: true)))
            branches.append(Self.visitBranch(
                from: "page p INDEXED BY page_last", at: "p.last_at", id: "p.id", host: "p.host", filters,
                extra: "p.id IN (SELECT rowid FROM page_fts WHERE page_fts MATCH \(match))"))
        }
        if type != .pages, !words.isEmpty {
            if words.contains(where: { $0.count < 3 }) {
                let titles = words.map { "i.title LIKE " + filters.add(.text("%" + Self.escapeLike($0) + "%")) + " ESCAPE '\\'" }
                branches.append(Self.itemBranch(where: titles, filters))
            } else {
                let match = filters.add(.text(Self.matchQuery(words, prefix: false)))
                branches.append(Self.itemBranch(where: ["i.id IN (SELECT rowid FROM item_fts WHERE item_fts MATCH \(match))"], filters))
            }
        }
        return read(branches, filters, limit: limit)
    }

    /// Hosts that start with `prefix` (case-insensitive, `www.` ignored), pages and AI items together, in order, at most
    /// 20: the site sheet's typed query. Two index ranges (`page_host`, `item_host_at`), never a list of every host.
    func sites(prefix: String) -> [String] {
        var typed = prefix.lowercased()
        if typed.hasPrefix("www.") { typed.removeFirst(4) }
        guard !typed.isEmpty, let db = connection() else { return [] }
        do {
            let statement = try Statement(db, """
                SELECT host FROM (SELECT DISTINCT host FROM page WHERE host >= ?1 AND host < ?2 LIMIT 20)
                UNION SELECT host FROM (SELECT DISTINCT host FROM item WHERE host >= ?1 AND host < ?2 LIMIT 20)
                ORDER BY host LIMIT 20
                """)
            statement.bind(1, typed); statement.bind(2, typed + Self.rangeEnd)
            var hosts: [String] = []
            while try statement.step() == SQLITE_ROW { hosts.append(statement.text(0)) }
            return hosts
        } catch {
            handle(error)
            return []
        }
    }

    /// Bound values and the site and cursor conditions the branches of one query share. Numbered placeholders, so a
    /// value used by two branches is bound once.
    private struct Filters {
        enum Arg { case text(String), real(Double), int(Int64) }

        private(set) var args: [Arg] = []
        private let cursor: HistoryTimelineCursor?
        private var host: String?
        private var cursorAt = ""
        private var cursorID = ""

        init(host: String?, cursor: HistoryTimelineCursor?) {
            self.cursor = cursor
            if let host { self.host = add(.text(host)) }
            if let cursor {
                cursorAt = add(.real(cursor.at))
                cursorID = add(.int(cursor.id))
            }
        }

        mutating func add(_ arg: Arg) -> String {
            args.append(arg)
            return "?\(args.count)"
        }

        /// The site condition and the cursor condition of a branch reading `source`: rows strictly after the cursor in
        /// (at, source, id) order, so a tie on `at` is cut by source and then by id.
        func conditions(source: HistoryRow.Source, at: String, id: String, host column: String) -> [String] {
            var conditions: [String] = []
            if let host { conditions.append("\(column) = \(host)") }
            if let cursor {
                if source == cursor.source {
                    conditions.append("(\(at), \(id)) < (\(cursorAt), \(cursorID))")
                } else {
                    conditions.append("\(at) \(source.rawValue < cursor.source.rawValue ? "<=" : "<") \(cursorAt)")
                }
            }
            return conditions
        }
    }

    private static func visitBranch(from: String, at: String, id: String, host: String, _ filters: Filters, extra: String? = nil) -> String {
        branch("SELECT \(at) AS at, 0 AS src, \(id) AS id, p.title AS title, \(host) AS host, p.url AS ref, '' AS key, -1 AS kind, 0 AS kept FROM \(from)",
               filters.conditions(source: .visit, at: at, id: id, host: host) + [extra].compactMap { $0 }, order: "\(at) DESC, \(id) DESC")
    }

    private static func itemBranch(where extra: [String], _ filters: Filters) -> String {
        branch("SELECT i.at AS at, 1 AS src, i.id AS id, i.title AS title, i.host AS host, i.ref AS ref, i.key AS key, i.kind AS kind, i.kept AS kept FROM item i",
               filters.conditions(source: .item, at: "i.at", id: "i.id", host: "i.host") + extra, order: "i.at DESC, i.id DESC")
    }

    private static func branch(_ select: String, _ conditions: [String], order: String) -> String {
        select + (conditions.isEmpty ? "" : " WHERE " + conditions.joined(separator: " AND ")) + " ORDER BY " + order
    }

    /// Runs the branches as one `UNION ALL`: each takes its newest `limit + 1` rows (one extra row says whether another
    /// page exists), then the union is cut to the same count in (at, source, id) order.
    private func read(_ branches: [String], _ filters: Filters, limit: Int) -> HistoryTimelinePage {
        guard limit > 0, !branches.isEmpty, let db = connection() else { return HistoryTimelinePage(rows: [], next: nil) }
        var filters = filters
        let cap = filters.add(.int(Int64(limit + 1)))
        let sql = "SELECT * FROM ("
            + branches.map { "SELECT * FROM (\($0) LIMIT \(cap))" }.joined(separator: " UNION ALL ")
            + ") ORDER BY at DESC, src DESC, id DESC LIMIT \(cap)"
        do {
            let statement = try Statement(db, sql)
            for (index, arg) in filters.args.enumerated() {
                switch arg {
                case .text(let value): statement.bind(Int32(index + 1), value)
                case .real(let value): statement.bind(Int32(index + 1), value)
                case .int(let value): statement.bind(Int32(index + 1), value)
                }
            }
            var rows: [HistoryRow] = []
            var cursors: [HistoryTimelineCursor] = []
            while try statement.step() == SQLITE_ROW {
                let handle = statement.handle
                let at = sqlite3_column_double(handle, 0)
                let source = HistoryRow.Source(rawValue: Int(sqlite3_column_int64(handle, 1))) ?? .item
                let id = sqlite3_column_int64(handle, 2)
                cursors.append(HistoryTimelineCursor(at: at, source: source, id: id))
                rows.append(HistoryRow(
                    source: source, rowID: id, at: Date(timeIntervalSince1970: at), title: statement.text(3), host: statement.text(4),
                    ref: statement.text(5), key: statement.text(6), kind: HistoryItem.Kind(rawValue: Int(sqlite3_column_int64(handle, 7))),
                    kept: sqlite3_column_int64(handle, 8) != 0))
            }
            guard rows.count > limit else { return HistoryTimelinePage(rows: rows, next: nil) }
            return HistoryTimelinePage(rows: Array(rows.prefix(limit)), next: cursors[limit - 1])
        } catch {
            handle(error)
            return HistoryTimelinePage(rows: [], next: nil)
        }
    }

    /// The words quoted for `MATCH` (a quote inside a word is doubled), each with a trailing `*` for a word prefix.
    private static func matchQuery(_ words: [String], prefix: Bool) -> String {
        words.map { "\"" + $0.replacingOccurrences(of: "\"", with: "\"\"") + (prefix ? "\"*" : "\"") }.joined(separator: " ")
    }

    private static func escapeLike(_ word: String) -> String {
        word.replacingOccurrences(of: "\\", with: "\\\\").replacingOccurrences(of: "%", with: "\\%").replacingOccurrences(of: "_", with: "\\_")
    }

    /// Reads rows of (at, id, url, title, host) and cuts the one extra row that says whether another page exists.
    private static func page(from statement: Statement, limit: Int) throws -> HistoryPage {
        var rows: [HistoryVisit] = []
        var ats: [Double] = []
        while try statement.step() == SQLITE_ROW {
            let at = sqlite3_column_double(statement.handle, 0)
            ats.append(at)
            rows.append(HistoryVisit(
                id: sqlite3_column_int64(statement.handle, 1),
                url: statement.text(2), title: statement.text(3), host: statement.text(4),
                at: Date(timeIntervalSince1970: at)))
        }
        guard rows.count > limit else { return HistoryPage(rows: rows, next: nil) }
        return HistoryPage(rows: Array(rows.prefix(limit)), next: HistoryCursor(at: ats[limit - 1], id: rows[limit - 1].id))
    }

    /// Address-bar lookup (design section 6): pages whose host, or URL without its scheme, starts with `prefix`
    /// (case-insensitive, `www.` ignored), best "frecency" first: `visit_count` divided by the weeks since the last
    /// visit. Index ranges only (`page_host`, the `url` unique index); `LIKE` is never used, so `%` and `_` are plain
    /// characters. Title matching waits for the FTS index (B4a).
    func suggestions(prefix: String, limit: Int) -> [HistorySuggestion] {
        suggestions(prefix: prefix, limit: limit, now: Date())
    }

    func suggestions(prefix: String, limit: Int, now: Date) -> [HistorySuggestion] {
        let typed = Self.normalizedPrefix(prefix)
        guard limit > 0, !typed.isEmpty, let db = connection() else { return [] }
        do {
            let statement = try Statement(db, Self.suggestionsSQL)
            // A host has no "/" or ":", so those typed means the URL ranges; otherwise the host range is complete.
            // The unused ranges are bound empty (lo = hi), which the index answers without a row.
            let byUrl = typed.contains("/") || typed.contains(":")
            func bindRange(_ slot: Int32, _ lower: String, _ used: Bool) {
                statement.bind(slot, lower); statement.bind(slot + 1, used ? lower + Self.rangeEnd : lower)
            }
            bindRange(1, typed, !byUrl)
            for (slot, scheme) in ["https://", "http://", "https://www.", "http://www."].enumerated() {
                bindRange(Int32(3 + slot * 2), scheme + typed, byUrl)
            }
            statement.bind(11, now.timeIntervalSince1970); statement.bind(12, Int64(limit))
            var rows: [HistorySuggestion] = []
            while try statement.step() == SQLITE_ROW {
                rows.append(HistorySuggestion(url: statement.text(0), title: statement.text(1), host: statement.text(2)))
            }
            return rows
        } catch {
            handle(error)
            return []
        }
    }

    /// Opens the file if it is not open yet (the address bar calls this when it gains focus).
    func warmUp() {
        _ = connection()
    }

    /// Trimmed, host part lowercased, without a scheme or leading `www.`.
    private static func normalizedPrefix(_ text: String) -> String {
        var typed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        for lead in ["https://", "http://", "www."] where typed.lowercased().hasPrefix(lead) { typed.removeFirst(lead.count) }
        // The host is stored lowercase; a path keeps the case it was typed in, as the URL index compares bytes.
        guard let slash = typed.firstIndex(of: "/") else { return typed.lowercased() }
        return typed[..<slash].lowercased() + typed[slash...]
    }

    /// Sorts after every string that starts with the typed prefix, so `>= p AND < p + rangeEnd` is a prefix match.
    private static let rangeEnd = "\u{10FFFF}"

    // MARK: SQL

    /// At most `candidateCap` pages per range are ranked, taken in index order: a one-letter prefix on 100k pages
    /// would otherwise sort every page (about 40 ms); by the third letter the matches are few and the ranking is exact.
    private static let candidateCap = 500

    private static let suggestionsSQL = """
        SELECT url, title, host FROM page WHERE id IN (
          SELECT id FROM (SELECT id FROM page WHERE host >= ?1 AND host < ?2 LIMIT \(candidateCap))
          UNION ALL SELECT id FROM (SELECT id FROM page WHERE url >= ?3 AND url < ?4 LIMIT \(candidateCap))
          UNION ALL SELECT id FROM (SELECT id FROM page WHERE url >= ?5 AND url < ?6 LIMIT \(candidateCap))
          UNION ALL SELECT id FROM (SELECT id FROM page WHERE url >= ?7 AND url < ?8 LIMIT \(candidateCap))
          UNION ALL SELECT id FROM (SELECT id FROM page WHERE url >= ?9 AND url < ?10 LIMIT \(candidateCap))
        ) ORDER BY visit_count * 1.0 / (1.0 + max(0.0, ?11 - last_at) / 604800.0) DESC, last_at DESC, id DESC LIMIT ?12
        """

    private static let upsertSQL = """
        INSERT INTO page(url, host, title, visit_count, first_at, last_at) VALUES (?1, ?2, ?3, 1, ?4, ?4)
        ON CONFLICT(url) DO UPDATE SET
          title = CASE WHEN excluded.title != '' THEN excluded.title ELSE title END,
          visit_count = visit_count + 1,
          first_at = min(first_at, excluded.first_at),
          last_at = max(last_at, excluded.last_at)
        RETURNING id
        """

    /// An index range scan in sort order (`visit_at` is `(at DESC, id DESC)`): no sorter, one page probe per row.
    static func visitsSQL(after: Bool) -> String {
        """
        SELECT v.at, v.id, p.url, p.title, p.host FROM visit v JOIN page p ON p.id = v.page_id
        \(after ? "WHERE (v.at, v.id) < (?, ?)" : "")
        ORDER BY v.at DESC, v.id DESC LIMIT ?
        """
    }

    /// The matching ids are put in a set and `page_last` is walked newest first, so the walk stops after one page of
    /// hits. Sorting the matches instead costs twice as much for a word on every page (100k pages: about 15 ms).
    static func searchSQL(after: Bool) -> String {
        """
        SELECT p.last_at, p.id, p.url, p.title, p.host FROM page p INDEXED BY page_last
        WHERE p.id IN (SELECT rowid FROM page_fts WHERE page_fts MATCH ?1)
        \(after ? "AND (p.last_at, p.id) < (?2, ?3)" : "")
        ORDER BY p.last_at DESC, p.id DESC LIMIT ?
        """
    }

    /// The system SQLite folds diacritics in trigram only from 3.45; an older one would fail the whole migration
    /// (and with it page history), so the option is added only where it exists.
    private static let trigramOptions = sqlite3_libversion_number() >= 3_045_000 ? " remove_diacritics 1" : ""

    /// Schema versions, in order: entry N is the step from `user_version` N to N + 1. Entry 1 adds the AI item
    /// index (design-history-page.md section 4); trigram folds case and, from SQLite 3.45, diacritics.
    private static let migrations = [
        """
        CREATE TABLE page (
          id INTEGER PRIMARY KEY,
          url TEXT NOT NULL UNIQUE,
          host TEXT NOT NULL,
          title TEXT NOT NULL DEFAULT '',
          visit_count INTEGER NOT NULL DEFAULT 1,
          first_at REAL NOT NULL,
          last_at REAL NOT NULL
        );
        CREATE INDEX page_last ON page(last_at DESC);
        CREATE INDEX page_host ON page(host, last_at DESC);
        CREATE TABLE visit (
          id INTEGER PRIMARY KEY,
          page_id INTEGER NOT NULL REFERENCES page(id) ON DELETE CASCADE,
          at REAL NOT NULL,
          host TEXT NOT NULL
        );
        CREATE INDEX visit_at ON visit(at DESC, id DESC);
        CREATE INDEX visit_host_at ON visit(host, at DESC, id DESC);
        CREATE VIRTUAL TABLE page_fts USING fts5(
          title, host, url, content='page', content_rowid='id',
          tokenize='unicode61 remove_diacritics 2', prefix='2 3 4'
        );
        CREATE TRIGGER page_ai AFTER INSERT ON page BEGIN
          INSERT INTO page_fts(rowid, title, host, url) VALUES (new.id, new.title, new.host, new.url);
        END;
        CREATE TRIGGER page_ad AFTER DELETE ON page BEGIN
          INSERT INTO page_fts(page_fts, rowid, title, host, url) VALUES ('delete', old.id, old.title, old.host, old.url);
        END;
        CREATE TRIGGER page_au AFTER UPDATE ON page WHEN old.title IS NOT new.title BEGIN
          INSERT INTO page_fts(page_fts, rowid, title, host, url) VALUES ('delete', old.id, old.title, old.host, old.url);
          INSERT INTO page_fts(rowid, title, host, url) VALUES (new.id, new.title, new.host, new.url);
        END;
        """,
        """
        CREATE TABLE item (
          id INTEGER PRIMARY KEY,
          key TEXT NOT NULL UNIQUE,
          kind INTEGER NOT NULL,
          at REAL NOT NULL,
          host TEXT NOT NULL,
          title TEXT NOT NULL,
          body TEXT NOT NULL DEFAULT '',
          ref TEXT NOT NULL DEFAULT '',
          kept INTEGER NOT NULL DEFAULT 0,
          archived INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX item_at ON item(at DESC, id DESC);
        CREATE INDEX item_host_at ON item(host, at DESC, id DESC);
        CREATE VIRTUAL TABLE item_fts USING fts5(
          title, body, host, content='item', content_rowid='id', tokenize='trigram\(trigramOptions)'
        );
        CREATE TRIGGER item_ai AFTER INSERT ON item BEGIN
          INSERT INTO item_fts(rowid, title, body, host) VALUES (new.id, new.title, new.body, new.host);
        END;
        CREATE TRIGGER item_ad AFTER DELETE ON item BEGIN
          INSERT INTO item_fts(item_fts, rowid, title, body, host) VALUES ('delete', old.id, old.title, old.body, old.host);
        END;
        CREATE TRIGGER item_au AFTER UPDATE OF title, body, host ON item BEGIN
          INSERT INTO item_fts(item_fts, rowid, title, body, host) VALUES ('delete', old.id, old.title, old.body, old.host);
          INSERT INTO item_fts(rowid, title, body, host) VALUES (new.id, new.title, new.body, new.host);
        END;
        """,
        // A range delete looks a page's visits up by `page_id` for every page it touches, and the cascade of a deleted
        // page does too: without this index each lookup scans every visit.
        "CREATE INDEX visit_page ON visit(page_id)"
    ]

    // MARK: Connection

    /// The open connection, opening it (and, once, recovering from a corrupt or newer file) on first use.
    private func connection() -> OpaquePointer? {
        if let db { return db }
        guard !unavailable else { return nil }
        for attempt in 0..<2 {
            do {
                db = try open()
                return db
            } catch let failure as Failure where failure.recoverable && attempt == 0 {
                Self.log.error("history.sqlite unusable (\(failure.message, privacy: .public)); starting empty")
                moveAside()
            } catch {
                Self.log.error("history.sqlite unavailable: \(error.localizedDescription, privacy: .public)")
                break
            }
        }
        unavailable = true
        return nil
    }

    private func open() throws -> OpaquePointer {
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        var handle: OpaquePointer?
        // Readable after first unlock, so a batch can be written while the phone is locked.
        let flags = SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_NOMUTEX
            | SQLITE_OPEN_FILEPROTECTION_COMPLETEUNTILFIRSTUSERAUTHENTICATION
        guard sqlite3_open_v2(url.path, &handle, flags, nil) == SQLITE_OK, let db = handle else {
            let failure = Failure(db: handle)
            sqlite3_close_v2(handle)
            throw failure
        }
        do {
            try exec(db, "PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON")
            let version = try Statement(db, "PRAGMA user_version")
            guard try version.step() == SQLITE_ROW else { throw Failure(db: db) }
            let current = Int(sqlite3_column_int64(version.handle, 0))
            guard current <= Self.migrations.count else {
                throw Failure(message: "schema version \(current) is newer than \(Self.migrations.count)", recoverable: true)
            }
            for next in current..<Self.migrations.count {
                try exec(db, "BEGIN")
                do {
                    try exec(db, Self.migrations[next])
                    try exec(db, "PRAGMA user_version = \(next + 1)")
                    try exec(db, "COMMIT")
                } catch {
                    sqlite3_exec(db, "ROLLBACK", nil, nil, nil)
                    throw error
                }
            }
            // In place of the automatic checkpoint, which runs inside a COMMIT.
            sqlite3_wal_hook(db, { context, _, _, pages in
                if pages >= 1000, let context { Unmanaged<HistoryCheckpointer>.fromOpaque(context).takeUnretainedValue().start() }
                return SQLITE_OK
            }, Unmanaged.passUnretained(checkpointer).toOpaque())
            if current == 0 { try restoreArchivedRows(db) }
            return db
        } catch {
            sqlite3_close_v2(db)
            throw error
        }
    }

    /// A new file (first use, or after a damaged one moved aside) gets its archived rows back from the archive
    /// folder; each file carries its row. Live records come back with the first `apply`.
    private func restoreArchivedRows(_ db: OpaquePointer) throws {
        guard let entries = archive?.entries(), !entries.isEmpty else { return }
        try transaction(db) { try upsert(db, entries.map(\.item), archived: true) }
    }

    /// A damaged file costs the history it held: close, move it aside and let the next use start empty.
    private func handle(_ error: Error) {
        Self.log.error("history.sqlite error: \(error.localizedDescription, privacy: .public)")
        guard let failure = error as? Failure, failure.recoverable else { return }
        sqlite3_close_v2(db)
        db = nil
        checkpointer.wait()
        moveAside()
    }

    private func moveAside() {
        let manager = FileManager.default
        let aside = URL(fileURLWithPath: url.path + ".corrupt")
        try? manager.removeItem(at: aside)
        try? manager.moveItem(at: url, to: aside)
        for suffix in ["-wal", "-shm"] { try? manager.removeItem(atPath: url.path + suffix) }
    }

    private func exec(_ db: OpaquePointer, _ sql: String) throws {
        guard sqlite3_exec(db, sql, nil, nil, nil) == SQLITE_OK else { throw Failure(db: db) }
    }

    private struct Failure: Error, LocalizedError {
        let message: String
        /// Corrupt, not a database, or newer than this app: moving the file aside is the fix.
        let recoverable: Bool
        var errorDescription: String? { message }

        init(message: String, recoverable: Bool) {
            self.message = message
            self.recoverable = recoverable
        }

        init(db: OpaquePointer?) {
            let code = sqlite3_errcode(db) & 0xFF
            self.init(message: db.map { String(cString: sqlite3_errmsg($0)) } ?? "sqlite error \(code)",
                      recoverable: code == SQLITE_CORRUPT || code == SQLITE_NOTADB)
        }
    }

    /// A prepared statement, finalized when released.
    private final class Statement {
        let handle: OpaquePointer
        private let db: OpaquePointer
        private static let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)

        init(_ db: OpaquePointer, _ sql: String) throws {
            var statement: OpaquePointer?
            guard sqlite3_prepare_v2(db, sql, -1, &statement, nil) == SQLITE_OK, let statement else {
                let failure = Failure(db: db)
                sqlite3_finalize(statement)
                throw failure
            }
            self.db = db
            handle = statement
        }

        deinit { sqlite3_finalize(handle) }

        func bind(_ index: Int32, _ value: String) { sqlite3_bind_text(handle, index, value, -1, Self.transient) }
        func bind(_ index: Int32, _ value: Double) { sqlite3_bind_double(handle, index, value) }
        func bind(_ index: Int32, _ value: Int64) { sqlite3_bind_int64(handle, index, value) }
        func text(_ column: Int32) -> String { sqlite3_column_text(handle, column).map { String(cString: $0) } ?? "" }

        /// SQLITE_ROW or SQLITE_DONE; anything else throws.
        func step() throws -> Int32 {
            let code = sqlite3_step(handle)
            guard code == SQLITE_ROW || code == SQLITE_DONE else { throw Failure(db: db) }
            return code
        }

        func reset() throws {
            guard sqlite3_reset(handle) == SQLITE_OK else { throw Failure(db: db) }
        }
    }
}

/// Copies the write-ahead log into the database beside the store, never inside one of its transactions: the
/// checkpoint's disk syncs can take seconds on a busy disk, and everything queued on the store would wait for them.
/// A passive checkpoint on its own connection blocks neither readers nor the writer.
private final class HistoryCheckpointer: Sendable {
    private let path: String
    private let queue = DispatchQueue(label: AppIdentity.identifierPrefix + ".history-checkpoint", qos: .utility)
    private let running = OSAllocatedUnfairLock(initialState: false)

    init(path: String) { self.path = path }

    /// Does nothing while one is already under way.
    func start() {
        let idle = running.withLock { running in
            defer { running = true }
            return !running
        }
        guard idle else { return }
        queue.async { [path, running] in
            var db: OpaquePointer?
            if sqlite3_open_v2(path, &db, SQLITE_OPEN_READWRITE, nil) == SQLITE_OK {
                // The pragma, not the C call: that one does nothing on a connection that has read nothing yet.
                // Twice: the second copies what was written during the first's syncs, so the next write can rewind.
                for _ in 0..<2 { sqlite3_exec(db, "PRAGMA wal_checkpoint(PASSIVE)", nil, nil, nil) }
            }
            sqlite3_close_v2(db)
            running.withLock { $0 = false }
        }
    }

    /// Both return when no checkpoint is under way.
    func wait() { queue.sync {} }
    func finished() async { await withCheckedContinuation { done in queue.async { done.resume() } } }
}
