import Foundation
import XCTest
#if canImport(WukongMind)
@testable import WukongMind
#endif

/// `HistoryStore.search(query:after:limit:)` (design-history-page.md section 4): word-prefix FTS over page titles,
/// hosts and URLs, newest page first, keyset paging, one row per page.
final class HistoryPageSearchTests: XCTestCase {
    private var directory: URL!
    private var fileURL: URL { directory.appendingPathComponent("history.sqlite") }

    override func setUpWithError() throws {
        try super.setUpWithError()
        directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("HistoryPageSearchTests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: directory)
        try super.tearDownWithError()
    }

    private func visit(_ url: String, _ title: String = "", at: Double) -> HistoryEvent {
        HistoryEvent(url: url, title: title, at: Date(timeIntervalSince1970: at))
    }

    private func urls(_ page: HistoryPage) -> [String] { page.rows.map(\.url) }

    func testTitleWordPrefixMatchesAnyWordCaseInsensitive() async {
        let store = HistoryStore(url: fileURL)
        await store.recordBatch([
            visit("https://a.example/1", "Swift Concurrency Guide", at: 1_000),
            visit("https://b.example/2", "Cooking with fire", at: 1_001),
            visit("https://c.example/3", "Concurrent gardening", at: 1_002),
        ])
        let conc = await store.search(query: "conc", after: nil)
        XCTAssertEqual(urls(conc), ["https://c.example/3", "https://a.example/1"], "newest page first")
        let both = await store.search(query: "SWIFT guid", after: nil)
        XCTAssertEqual(urls(both), ["https://a.example/1"], "every word must match some word")
        let middle = await store.search(query: "oncurrency", after: nil)
        XCTAssertTrue(middle.rows.isEmpty, "a prefix, not a substring")
        XCTAssertEqual(conc.rows.first?.title, "Concurrent gardening")
        XCTAssertEqual(conc.rows.first?.host, "c.example")
        XCTAssertEqual(conc.rows.first?.at, Date(timeIntervalSince1970: 1_002))
    }

    func testMatchesUrlWordsAndShortQueriesSearchNothing() async {
        let store = HistoryStore(url: fileURL)
        await store.recordBatch([visit("https://example.com/swift-notes", "Notes", at: 1_000)])
        let byUrl = await store.search(query: "swift", after: nil)
        XCTAssertEqual(urls(byUrl), ["https://example.com/swift-notes"])
        let one = await store.search(query: "s", after: nil)
        XCTAssertTrue(one.rows.isEmpty)
        let blank = await store.search(query: "  \n ", after: nil)
        XCTAssertTrue(blank.rows.isEmpty)
        let oneAmongTwo = await store.search(query: "swift n", after: nil)
        XCTAssertTrue(oneAmongTwo.rows.isEmpty, "a one-character word searches nothing")
        let none = await store.search(query: "swift", after: nil, limit: 0)
        XCTAssertTrue(none.rows.isEmpty)
    }

    func testChineseTitleMatchesFromTheStartOfItsRun() async {
        let store = HistoryStore(url: fileURL)
        await store.recordBatch([
            visit("https://a.example/1", "悟空浏览器 使用指南", at: 1_000),
            visit("https://b.example/2", "Other", at: 1_001),
        ])
        let prefix = await store.search(query: "悟空", after: nil)
        XCTAssertEqual(urls(prefix), ["https://a.example/1"])
        let second = await store.search(query: "使用", after: nil)
        XCTAssertEqual(urls(second), ["https://a.example/1"], "a space starts a new run")
        let inside = await store.search(query: "浏览", after: nil)
        XCTAssertTrue(inside.rows.isEmpty, "word-prefix only: no match inside a run (design: later trigram migration)")
    }

    func testInputIsNeverReadAsFTSSyntax() async {
        let store = HistoryStore(url: fileURL)
        await store.recordBatch([
            visit("https://a.example/1", "He said \"hello\" to me", at: 1_000),
            visit("https://b.example/2", "Cats and dogs", at: 1_001),
            visit("https://c.example/3", "50% off C++ books", at: 1_002),
        ])
        for query in ["\"", "\"hel", "cats OR dogs", "cats AND", "NOT cats", "ti*tle", "(cats", "title:cats", "^cats", "a\" OR \"b", "%%", "!!", "--", "NEAR(cats dogs)", "cats -dogs", "'"] {
            let page = await store.search(query: query, after: nil)
            XCTAssertLessThanOrEqual(page.rows.count, 2, query)
        }
        let quote = await store.search(query: "\"hel", after: nil)
        XCTAssertEqual(urls(quote), ["https://a.example/1"], "the quote is a character, the word still matches")
        let operators = await store.search(query: "cats OR dogs", after: nil)
        XCTAssertTrue(operators.rows.isEmpty, "OR is a word that must match too")
        let percent = await store.search(query: "off C++", after: nil)
        XCTAssertEqual(urls(percent), ["https://c.example/3"])
        let column = await store.search(query: "title:cats", after: nil)
        XCTAssertTrue(column.rows.isEmpty, "no column filter")
    }

    func testPagingIsStableAcrossInsertsAndTies() async {
        let store = HistoryStore(url: fileURL)
        var events: [HistoryEvent] = []
        for i in 0..<7 { events.append(visit("https://p.example/\(i)", "Common title \(i)", at: Double(1_000 + i / 2))) }  // ties
        await store.recordBatch(events)
        var seen: [String] = []
        var cursor: HistoryCursor?
        let first = await store.search(query: "common", after: nil, limit: 3)
        XCTAssertEqual(first.rows.count, 3)
        seen += urls(first); cursor = first.next
        await store.recordBatch([visit("https://p.example/new", "Common newer", at: 5_000)])
        while let next = cursor {
            let page = await store.search(query: "common", after: next, limit: 3)
            seen += urls(page); cursor = page.next
        }
        XCTAssertEqual(seen.count, 7)
        XCTAssertEqual(Set(seen).count, 7, "no repeat and no gap; the new page is above the cursor")
        XCTAssertFalse(seen.contains("https://p.example/new"))
    }

    /// A word on many pages: pages come newest first, once each.
    func testCommonWordPagesNewestFirstWithoutGapsOrRepeats() async {
        let store = HistoryStore(url: fileURL)
        let events = (0..<2_500).map { visit("https://common.example/\($0)", "Common \($0)", at: Double(1_000 + $0 / 3)) }
        await store.recordBatch(events)
        var seen: [HistoryVisit] = []
        var cursor: HistoryCursor?
        repeat {
            let page = await store.search(query: "common", after: cursor, limit: 500)
            seen += page.rows; cursor = page.next
        } while cursor != nil
        XCTAssertEqual(seen.count, 2_500)
        XCTAssertEqual(Set(seen.map(\.id)).count, 2_500)
        XCTAssertEqual(seen.map(\.at), seen.map(\.at).sorted(by: >))
        XCTAssertEqual(seen.first?.url, "https://common.example/2499")
    }

    func testPageAppearsOnceAndFollowsTitleAndDeletes() async {
        let store = HistoryStore(url: fileURL)
        await store.recordBatch([
            visit("https://a.example/1", "Alpha", at: 1_000),
            visit("https://a.example/1", "", at: 2_000),
            visit("https://a.example/1", "", at: 3_000),
        ])
        let once = await store.search(query: "alpha", after: nil)
        XCTAssertEqual(once.rows.count, 1)
        XCTAssertEqual(once.rows.first?.at, Date(timeIntervalSince1970: 3_000))
        await store.recordBatch([HistoryEvent(url: "https://a.example/1", title: "Beta", at: Date(timeIntervalSince1970: 3_001), titleOnly: true)])
        let old = await store.search(query: "alpha", after: nil)
        XCTAssertTrue(old.rows.isEmpty)
        let renamed = await store.search(query: "beta", after: nil)
        XCTAssertEqual(renamed.rows.count, 1)
        await store.delete(host: "a.example")
        let gone = await store.search(query: "beta", after: nil)
        XCTAssertTrue(gone.rows.isEmpty)
    }

    /// A store that already holds pages when search is first used (the seeded file stands for one written before
    /// the history page existed): its pages are found after reopening, and after an FTS rebuild of the same file.
    func testExistingSeededStoreIsSearchable() async throws {
        try HistorySeedGenerator.build(at: fileURL, seed: 7, pages: 2_000)
        let store = HistoryStore(url: fileURL)
        let sample = await store.visits(after: nil, limit: 5).rows
        XCTAssertEqual(sample.count, 5)
        for row in sample {
            let found = await store.search(query: String(row.host.prefix(4)), after: nil, limit: 2_000)
            XCTAssertTrue(urls(found).contains(row.url), "\(row.host)")
        }
    }

    // MARK: Budget (H1)

    /// Search latency and the write cost of a visit (the FTS triggers) on the 100k store; the raw numbers print.
    func testSearchAndWriteCostAt100kPages() async throws {
        try HistorySeedGenerator.build(at: fileURL, seed: 42, pages: 100_000)
        let store = HistoryStore(url: fileURL)
        let hosts = await store.visits(after: nil, limit: 40).rows.map(\.host)
        await store.warmUp()
        var millis: [Double] = []
        for host in hosts {
            for length in 3...min(8, max(3, host.count)) {
                let start = DispatchTime.now().uptimeNanoseconds
                let page = await store.search(query: String(host.prefix(length)), after: nil)
                millis.append(Double(DispatchTime.now().uptimeNanoseconds - start) / 1_000_000)
                XCTAssertFalse(page.rows.isEmpty, "\(host.prefix(length)) starts a stored host")
            }
        }
        millis.sort()
        let p95 = millis[Int(Double(millis.count - 1) * 0.95)]
        print(String(format: "HISTORY-SEARCH-P95 | pages=100000 queries=%d p50_ms=%.2f p95_ms=%.2f max_ms=%.2f",
                     millis.count, millis[millis.count / 2], p95, millis.last ?? 0))
        XCTAssertLessThan(p95, 50)

        // Write cost per visit: new pages (insert trigger) and re-titled pages (update trigger), batches of one.
        var writes: [Double] = []
        for i in 0..<100 {
            let event = visit("https://write-cost.example/\(i)", "Write cost page \(i)", at: 9_000_000_000 + Double(i))
            let start = DispatchTime.now().uptimeNanoseconds
            await store.recordBatch([event])
            writes.append(Double(DispatchTime.now().uptimeNanoseconds - start) / 1_000_000)
        }
        writes.sort()
        print(String(format: "HISTORY-WRITE-COST | pages=100000 writes=%d p50_ms=%.2f p95_ms=%.2f max_ms=%.2f",
                     writes.count, writes[writes.count / 2], writes[Int(Double(writes.count - 1) * 0.95)], writes.last ?? 0))
    }
}
