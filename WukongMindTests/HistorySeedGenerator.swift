import Foundation
import SQLite3

/// Builds a deterministic `history.sqlite` fixture for tests: the `page` and `visit` tables of
/// docs/wukongmind/design-page-history.md section 3 (with FTS), with `visit.host` and its index from
/// design-history-page.md section 11. The file is a complete schema version 1 file, so `HistoryStore`
/// opens it as is (a test pins that). Plain SQLite, no app dependency. The same seed and page count
/// always produce the same rows.
enum HistorySeedGenerator {
    struct SQLiteError: Error { let message: String }

    /// Pages get 1 to `maxVisitsPerPage` visits each, so `visit_count` always equals the page's visit rows.
    static func build(at url: URL, seed: UInt64, pages: Int, maxVisitsPerPage: Int = 3) throws {
        try? FileManager.default.removeItem(at: url)
        var db: OpaquePointer?
        guard sqlite3_open(url.path, &db) == SQLITE_OK, let db else {
            defer { sqlite3_close(db) }
            throw SQLiteError(message: "open failed")
        }
        defer { sqlite3_close(db) }
        try exec(db, schema)
        try exec(db, "BEGIN")
        let page = try prepare(db, "INSERT INTO page(id, url, host, title, visit_count, first_at, last_at) VALUES (?,?,?,?,?,?,?)")
        let visit = try prepare(db, "INSERT INTO visit(page_id, at, host) VALUES (?,?,?)")
        defer { sqlite3_finalize(page); sqlite3_finalize(visit) }

        var rng = SplitMix64(seed: seed)
        let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
        for id in stride(from: 1, through: pages, by: 1) {
            let host = "host\(rng.next(below: hostCount)).example.com"
            let times = (0..<(1 + rng.next(below: maxVisitsPerPage))).map { _ in epoch + Double(rng.next(below: yearSeconds)) }.sorted()
            sqlite3_bind_int64(page, 1, Int64(id))
            sqlite3_bind_text(page, 2, "https://\(host)/p/\(id)", -1, transient)
            sqlite3_bind_text(page, 3, host, -1, transient)
            sqlite3_bind_text(page, 4, "Page \(id) \(words[rng.next(below: words.count)])", -1, transient)
            sqlite3_bind_int64(page, 5, Int64(times.count))
            sqlite3_bind_double(page, 6, times[0])
            sqlite3_bind_double(page, 7, times[times.count - 1])
            try step(db, page)
            for at in times {
                sqlite3_bind_int64(visit, 1, Int64(id))
                sqlite3_bind_double(visit, 2, at)
                sqlite3_bind_text(visit, 3, host, -1, transient)
                try step(db, visit)
            }
        }
        try exec(db, "COMMIT")
        try exec(db, indexes)
        try exec(db, "INSERT INTO page_fts(page_fts) VALUES('rebuild')")
        try exec(db, triggers)
    }

    private static let hostCount = 2_000
    private static let yearSeconds = 365 * 86_400
    private static let epoch = 1_700_000_000.0
    private static let words = ["forum", "guide", "news", "thread", "recipe", "review", "docs", "home"]

    private static let schema = """
    CREATE TABLE page (
      id INTEGER PRIMARY KEY,
      url TEXT NOT NULL UNIQUE,
      host TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      visit_count INTEGER NOT NULL DEFAULT 1,
      first_at REAL NOT NULL,
      last_at REAL NOT NULL
    );
    CREATE TABLE visit (
      id INTEGER PRIMARY KEY,
      page_id INTEGER NOT NULL REFERENCES page(id) ON DELETE CASCADE,
      at REAL NOT NULL,
      host TEXT NOT NULL
    );
    CREATE VIRTUAL TABLE page_fts USING fts5(
      title, host, url, content='page', content_rowid='id',
      tokenize='unicode61 remove_diacritics 2', prefix='2 3 4'
    );
    """

    // After the bulk insert and the FTS rebuild, so the bulk load does not pay for them row by row.
    private static let triggers = """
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
    PRAGMA user_version = 1;
    """

    // Built after the bulk insert, as the store's own bulk paths would.
    private static let indexes = """
    CREATE INDEX page_last ON page(last_at DESC);
    CREATE INDEX page_host ON page(host, last_at DESC);
    CREATE INDEX visit_at ON visit(at DESC, id DESC);
    CREATE INDEX visit_host_at ON visit(host, at DESC, id DESC);
    """

    private static func exec(_ db: OpaquePointer, _ sql: String) throws {
        guard sqlite3_exec(db, sql, nil, nil, nil) == SQLITE_OK else { throw SQLiteError(message: String(cString: sqlite3_errmsg(db))) }
    }

    private static func prepare(_ db: OpaquePointer, _ sql: String) throws -> OpaquePointer {
        var statement: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &statement, nil) == SQLITE_OK, let statement else {
            throw SQLiteError(message: String(cString: sqlite3_errmsg(db)))
        }
        return statement
    }

    private static func step(_ db: OpaquePointer, _ statement: OpaquePointer) throws {
        guard sqlite3_step(statement) == SQLITE_DONE else { throw SQLiteError(message: String(cString: sqlite3_errmsg(db))) }
        sqlite3_reset(statement)
    }
}

/// A small seeded generator (SplitMix64), so output never depends on the system's random source.
private struct SplitMix64 {
    var state: UInt64
    init(seed: UInt64) { state = seed }
    mutating func next() -> UInt64 {
        state &+= 0x9E37_79B9_7F4A_7C15
        var z = state
        z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
        z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
        return z ^ (z >> 31)
    }
    mutating func next(below bound: Int) -> Int { Int(next() % UInt64(bound)) }
}
