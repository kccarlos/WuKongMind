import Foundation
import SQLite3
import os

/// One page load worth recording: the page's normalized URL, its title ("" when unknown) and when it happened.
struct HistoryEvent: Sendable, Equatable {
    let url: String
    let title: String
    let at: Date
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

struct HistoryPage: Sendable, Equatable {
    let rows: [HistoryVisit]
    /// Nil when there is nothing after `rows`.
    let next: HistoryCursor?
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
actor HistoryStore {
    private let url: URL
    private var db: OpaquePointer?
    private var unavailable = false
    private static let log = Logger(subsystem: AppIdentity.identifierPrefix, category: "history")

    init(url: URL) {
        self.url = url
    }

    deinit {
        sqlite3_close_v2(db)
    }

    // MARK: Writes

    /// One transaction: upsert each page (a non-empty title replaces the stored one, an empty title keeps it)
    /// and add one visit row. Events without a host are skipped.
    func recordBatch(_ events: [HistoryEvent]) {
        let rows = events.compactMap { event in HistoryHost.of(event.url).map { (event, $0) } }
        guard !rows.isEmpty, let db = connection() else { return }
        do {
            try exec(db, "BEGIN IMMEDIATE")
            do {
                let upsert = try Statement(db, Self.upsertSQL)
                let visit = try Statement(db, "INSERT INTO visit(page_id, at, host) VALUES (?, ?, ?)")
                for (event, host) in rows {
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
        } catch {
            handle(error)
            return HistoryPage(rows: [], next: nil)
        }
    }

    // MARK: SQL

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

    /// Schema versions, in order: entry N is the step from `user_version` N to N + 1. Entry 2 is reserved for
    /// the AI item table (design-history-page.md section 4); it is not created here.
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
        """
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
            return db
        } catch {
            sqlite3_close_v2(db)
            throw error
        }
    }

    /// A damaged file costs the history it held: close, move it aside and let the next use start empty.
    private func handle(_ error: Error) {
        Self.log.error("history.sqlite error: \(error.localizedDescription, privacy: .public)")
        guard let failure = error as? Failure, failure.recoverable else { return }
        sqlite3_close_v2(db)
        db = nil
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
