import Combine
import XCTest
@testable import WukongMind

/// BM4 (docs/wukongmind/design-bookmarks.md section 9): bookmarks in the address suggestions. The merge, the shared
/// lookup on AddressEditState and the commit of a bookmark row.
final class BookmarkSuggestionTests: XCTestCase {
    private func mark(_ url: String, _ title: String = "") -> BookmarkSuggestion {
        BookmarkSuggestion(url: url, title: title, host: HistoryHost.of(url) ?? "")
    }

    private func page(_ url: String) -> HistorySuggestion {
        HistorySuggestion(url: url, title: "", host: HistoryHost.of(url) ?? "")
    }

    private func sites(_ n: Int) -> [AddressSuggestionRow] {
        (1...n).map { i in
            .site(HomeSite(siteURL: "https://s\(i).example.com", name: "S\(i)", iconURL: nil, forum: nil,
                           isPinned: false, visitCount: 1, lastVisitedAt: nil))
        }
    }

    private func marks(_ n: Int) -> [BookmarkSuggestion] { (1...n).map { mark("https://b.com/\($0)") } }
    private func pages(_ n: Int) -> [HistorySuggestion] { (1...n).map { page("https://h.com/\($0)") } }

    // MARK: Merge

    func testBookmarksComeAfterSitesAndBeforeHistoryAndNothingReorders() {
        let base = sites(2)
        let merged = AddressSuggestionsBuilder.merging(base, bookmarks: marks(1), history: pages(1))
        XCTAssertEqual(Array(merged.prefix(2)), base)
        XCTAssertEqual(merged.dropFirst(2).map(\.id), [AddressSuggestionRow.bookmark(marks(1)[0]).id, AddressSuggestionRow.history(pages(1)[0]).id])
    }

    func testAtMostTwoBookmarksAndThreeHistoryRowsUnderTheLimitOfSix() {
        let merged = AddressSuggestionsBuilder.merging(sites(1), bookmarks: marks(5), history: pages(5))
        XCTAssertEqual(merged.count, AddressSuggestionsBuilder.limit)
        XCTAssertEqual(merged.filter { if case .bookmark = $0 { true } else { false } }.count, 2)
        XCTAssertEqual(merged.filter { if case .history = $0 { true } else { false } }.count, 3)
    }

    func testBookmarksTakeSlotsBeforeHistoryWhenFewAreLeft() {
        let merged = AddressSuggestionsBuilder.merging(sites(4), bookmarks: marks(2), history: pages(3))
        XCTAssertEqual(merged.suffix(2).map(\.id), marks(2).map { AddressSuggestionRow.bookmark($0).id })
        XCTAssertEqual(AddressSuggestionsBuilder.merging(sites(6), bookmarks: marks(2), history: pages(3)), sites(6))
        XCTAssertEqual(AddressSuggestionsBuilder.merging([], bookmarks: marks(2), history: pages(3)), [], "nothing typed stays empty")
    }

    func testABookmarkIsNotRepeatedAsAHistoryRowOrAsASiteRow() {
        let saved = mark("https://b.com/1", "Saved")
        let merged = AddressSuggestionsBuilder.merging(sites(1), bookmarks: [saved], history: [page("https://b.com/1"), page("https://h.com/2")])
        XCTAssertEqual(merged.dropFirst().map(\.id), [AddressSuggestionRow.bookmark(saved).id, AddressSuggestionRow.history(page("https://h.com/2")).id])
        let siteRoot = mark("https://s1.example.com/")
        XCTAssertEqual(AddressSuggestionsBuilder.merging(sites(1), bookmarks: [siteRoot], history: []), sites(1), "the site row already shows it")
        XCTAssertEqual(AddressSuggestionsBuilder.merging(sites(1), bookmarks: [saved, saved], history: []).count, 2)
        let upper = AddressSuggestionsBuilder.merging(sites(1), bookmarks: [mark("https://B.com/Page")], history: [page("https://b.com/page")])
        XCTAssertEqual(upper.count, 3, "paths differing in case are two pages; hosts are not case-sensitive")
    }

    // MARK: Lookup on AddressEditState

    @MainActor
    func testTypingStartsOneSharedLookupAndABurstAsksOnlyForTheLastDraft() async {
        let history = FakeSource<HistorySuggestion>()
        let bookmarks = FakeSource<BookmarkSuggestion>()
        let state = AddressEditState()
        state.history = { history }
        state.bookmarks = { bookmarks }
        state.begin(initialText: "https://page.example.com")
        XCTAssertEqual(bookmarks.prefixes, [], "the initial text starts no lookup")
        state.draft = "a"
        state.draft = "ab"
        state.draft = "abc"
        await state.settleHistory()
        XCTAssertEqual(history.prefixes, ["abc"])
        XCTAssertEqual(bookmarks.prefixes, ["abc"], "both lists come from the one cancelled-and-replaced task")
        XCTAssertEqual(bookmarks.warmUps, 1)
    }

    @MainActor
    func testNeitherListWaitsForTheOtherToBePublished() async {
        let history = FakeSource<HistorySuggestion>()
        let bookmarks = FakeSource<BookmarkSuggestion>()
        history.answers = ["a": [page("https://a.com/")], "ab": [page("https://ab.com/")]]
        bookmarks.answers = ["a": [mark("https://a.com/saved")], "ab": [mark("https://ab.com/saved")]]
        bookmarks.delays = ["a": 300]
        history.delays = ["ab": 300]
        let state = AddressEditState()
        state.history = { history }
        state.bookmarks = { bookmarks }
        state.begin(initialText: "")
        state.draft = "a"
        try? await Task.sleep(for: .milliseconds(100))
        XCTAssertEqual(state.historyRows.map(\.url), ["https://a.com/"], "history does not wait for the bookmarks")
        XCTAssertEqual(state.bookmarkRows, [])
        state.draft = "ab"
        try? await Task.sleep(for: .milliseconds(100))
        XCTAssertEqual(state.bookmarkRows.map(\.url), ["https://ab.com/saved"], "bookmarks do not wait for history")
        XCTAssertEqual(state.historyRows, [])
        await state.settleHistory()
        XCTAssertEqual(state.historyRows.map(\.url), ["https://ab.com/"])
    }

    @MainActor
    func testListsThatAnswerTogetherArePublishedInOneUpdate() async {
        let history = FakeSource<HistorySuggestion>()
        let bookmarks = FakeSource<BookmarkSuggestion>()
        history.answers = ["a": [page("https://a.com/")]]
        bookmarks.answers = ["a": [mark("https://a.com/saved")]]
        history.delays = ["a": 1]
        let state = AddressEditState()
        state.history = { history }
        state.bookmarks = { bookmarks }
        state.begin(initialText: "")
        var historyShownWithBookmarks: [Bool] = []
        let watch = state.$bookmarkRows.sink { if !$0.isEmpty { historyShownWithBookmarks.append(!state.historyRows.isEmpty) } }
        state.draft = "a"
        await state.settleHistory()
        watch.cancel()
        XCTAssertEqual(historyShownWithBookmarks, [true], "bookmarks that answer first wait for the history in the same frame")
    }

    @MainActor
    func testBothListsAreAskedTogetherAndAStaleAnswerIsDropped() async {
        let history = FakeSource<HistorySuggestion>()
        let bookmarks = FakeSource<BookmarkSuggestion>()
        history.answers = ["a": [page("https://a.com/")], "ab": [page("https://ab.com/")]]
        bookmarks.answers = ["a": [mark("https://a.com/saved")], "ab": [mark("https://ab.com/saved")]]
        bookmarks.delays = ["a": 200]
        let state = AddressEditState()
        state.history = { history }
        state.bookmarks = { bookmarks }
        state.begin(initialText: "")
        state.draft = "a"
        try? await Task.sleep(for: .milliseconds(50))
        state.draft = "ab"
        await state.settleHistory()
        try? await Task.sleep(for: .milliseconds(300))
        XCTAssertEqual(state.bookmarkRows.map(\.url), ["https://ab.com/saved"])
        XCTAssertEqual(state.historyRows.map(\.url), ["https://ab.com/"])
    }

    @MainActor
    func testADraftChangeAndEndDropBookmarkRows() async {
        let bookmarks = FakeSource<BookmarkSuggestion>()
        bookmarks.answers = ["a": [mark("https://a.com/saved")]]
        let state = AddressEditState()
        state.bookmarks = { bookmarks }
        state.begin(initialText: "")
        state.draft = "a"
        await state.settleHistory()
        XCTAssertEqual(state.bookmarkRows.count, 1)
        state.draft = "ab"
        XCTAssertEqual(state.bookmarkRows, [], "an answer for another draft never stays")
        state.draft = "a"
        await state.settleHistory()
        state.end()
        XCTAssertEqual(state.bookmarkRows, [])
    }

    @MainActor
    func testABookmarkRowThatStillMatchesStaysWhileTheLookupRuns() async {
        let history = FakeSource<HistorySuggestion>()
        let bookmarks = FakeSource<BookmarkSuggestion>()
        let saved = mark("https://example.com/saved", "Saved Page")
        history.answers = ["ex": [page("https://ex.com/")]]
        bookmarks.answers = ["ex": [saved], "exa": [saved]]
        bookmarks.delays = ["exa": 300]
        let state = AddressEditState()
        state.history = { history }
        state.bookmarks = { bookmarks }
        state.begin(initialText: "")
        state.draft = "ex"
        await state.settleHistory()
        var published = 0
        let watch = state.$bookmarkRows.dropFirst().sink { _ in published += 1 }
        state.draft = "exa"
        XCTAssertEqual(state.bookmarkRows, [saved], "a row that matches the new text is not removed and rebuilt")
        XCTAssertEqual(state.historyRows, [], "history rows are dropped as before")
        await state.settleHistory()
        watch.cancel()
        XCTAssertEqual(published, 0, "the same answer changes nothing")
        state.draft = "pag"
        XCTAssertEqual(state.bookmarkRows, [saved], "a title word still matches")
        state.draft = "zz"
        XCTAssertEqual(state.bookmarkRows, [], "a row that does not match goes at once")
    }

    // MARK: Store

    func testTheStoreAnswersAsBookmarkSuggestions() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("BookmarkSuggestionTests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = BookmarkStore(url: directory.appendingPathComponent("bookmarks.json"))
        _ = await store.add(url: URL(string: "https://www.swift.org/blog")!, title: "Swift blog")
        _ = await store.add(url: URL(string: "https://other.net/")!, title: "Other")
        await store.warmUp()
        let found = await store.suggestions(prefix: "swi", limit: 2)
        XCTAssertEqual(found, [BookmarkSuggestion(url: "https://www.swift.org/blog", title: "Swift blog", host: "swift.org")])
    }

    func testALookupAmong2000BookmarksIsFast() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("BookmarkSuggestionTests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let file = directory.appendingPathComponent("bookmarks.json")
        let seeded = (0..<2_000).map { Bookmark(url: "https://host\($0).example.test/page", title: "Saved page \($0)", addedAt: Date(timeIntervalSinceReferenceDate: Double($0))) }
        try JSONEncoder().encode(seeded).write(to: file)
        let store = BookmarkStore(url: file)
        await store.warmUp()
        var millis: [Double] = []
        for prefix in ["h", "ho", "hos", "host", "host1", "host12", "saved", "saved p", "host1999", "zzz"] {
            // The fastest of five: a busy machine slows some of them, a slow lookup all.
            var tries: [Duration] = []
            for _ in 0..<5 {
                let start = ContinuousClock.now
                _ = await store.suggestions(prefix: prefix, limit: 2)
                tries.append(ContinuousClock.now - start)
            }
            millis.append(try XCTUnwrap(tries.min()) / .milliseconds(1))
        }
        print("BOOKMARK-LOOKUP-MS | sorted=\(millis.sorted().map { String(format: "%.3f", $0) }.joined(separator: ","))")
        XCTAssertLessThan(millis.sorted()[8], 5, "lookup p95 (design-bookmarks.md section 7): \(millis)")
    }

    /// design-bookmarks.md section 7: the first history row appears no later than without bookmarks. Real stores, 100,000 visits, 2,000 bookmarks none of which match (a full scan for every key).
    @MainActor
    func testTheFirstHistoryRowIsNoLaterWithBookmarks() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("BookmarkSuggestionTests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let historyFile = directory.appendingPathComponent("history.sqlite")
        try HistorySeedGenerator.build(at: historyFile, seed: 42, pages: 100_000)
        let file = directory.appendingPathComponent("bookmarks.json")
        let seeded = (0..<2_000).map { Bookmark(url: "https://saved\($0).example.test/page", title: "Saved page \($0)", addedAt: Date(timeIntervalSinceReferenceDate: Double($0))) }
        try JSONEncoder().encode(seeded).write(to: file)
        let history = HistoryStore(url: historyFile)
        let bookmarks = BookmarkStore(url: file)
        func state(_ marks: BookmarkStore?) async -> AddressEditState {
            let state = AddressEditState()
            state.history = { history }
            state.bookmarks = { marks }
            state.begin(initialText: "")
            await state.settleHistory()
            return state
        }
        let states = [await state(nil), await state(bookmarks)]
        var millis: [[Double]] = [[], []]
        for _ in 0..<50 {
            for prefix in ["h", "ho", "host", "host1"] {
                for (index, state) in states.enumerated() {
                    var shown: UInt64?
                    let start = DispatchTime.now().uptimeNanoseconds
                    state.draft = prefix
                    let watch = state.$historyRows.sink { if !$0.isEmpty, shown == nil { shown = DispatchTime.now().uptimeNanoseconds } }
                    await state.settleHistory()
                    watch.cancel()
                    let first = try XCTUnwrap(shown, "no history row for \(prefix)")
                    millis[index].append(Double(first - start) / 1_000_000)
                }
            }
        }
        let sorted = millis.map { $0.sorted() }
        for (name, values) in zip(["history-only", "with-2000-bookmarks"], sorted) {
            print(String(format: "FIRST-HISTORY-ROW | %@ lookups=%d p50_ms=%.2f p95_ms=%.2f", name, values.count,
                         values[values.count / 2], values[values.count * 95 / 100]))
        }
        XCTAssertLessThan(sorted[1][sorted[1].count / 2] - sorted[0][sorted[0].count / 2], 0.25)
    }

    // MARK: Commit in both callers

    @MainActor
    func testReturnRunsTheHighlightedBookmarkRowFromTheSameListBothCallersBuild() async {
        let saved = mark("https://b.com/page", "Saved page")
        let bookmarks = FakeSource<BookmarkSuggestion>()
        bookmarks.answers = ["b.com": [saved]]
        let state = AddressEditState()
        state.bookmarks = { bookmarks }
        state.begin(initialText: "")
        state.draft = "b.com"
        await state.settleHistory()
        let context = AddressInput.Context(currentSiteURL: nil, canAskAgent: false, webSearchURL: { _ in nil })
        let base = AddressSuggestionsBuilder.rows(for: "b.com", context: context, tiles: [])
        let merged = AddressSuggestionsBuilder.merging(base, bookmarks: state.bookmarkRows, history: state.historyRows)
        let index = merged.count - 1
        XCTAssertEqual(merged[index], .bookmark(saved))
        state.selectedSuggestionIndex = index

        let app = AppModel()
        let browser = ForumBrowserModel()
        browser.setEditingAddress(true)
        app.performSuggestionRow(merged[index], in: browser, actions: BrowserActions(addForum: {}, openForum: { _ in }, showForumsHome: {}))
        XCTAssertFalse(browser.isEditingAddress)
        XCTAssertEqual(browser.currentURL, URL(string: "https://b.com/page"))
    }
}

/// One fake for both lists: records the prefixes asked, can delay an answer.
private final class FakeSource<Row: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var _prefixes: [String] = []
    private var _warmUps = 0
    var delays: [String: Int] = [:]
    var answers: [String: [Row]] = [:]
    var prefixes: [String] { lock.withLock { _prefixes } }
    var warmUps: Int { lock.withLock { _warmUps } }

    func answer(_ prefix: String) async -> [Row] {
        lock.withLock { _prefixes.append(prefix) }
        if let ms = delays[prefix], ms > 0 { try? await Task.sleep(for: .milliseconds(ms)) }
        return answers[prefix] ?? []
    }
}

extension FakeSource: HistorySuggesting where Row == HistorySuggestion {
    func suggestions(prefix: String, limit: Int) async -> [HistorySuggestion] { await answer(prefix) }
    func warmUp() async { lock.withLock { _warmUps += 1 } }
}

extension FakeSource: BookmarkSuggesting where Row == BookmarkSuggestion {
    func suggestions(prefix: String, limit: Int) async -> [BookmarkSuggestion] { await answer(prefix) }
    func warmUp() async { lock.withLock { _warmUps += 1 } }
}
