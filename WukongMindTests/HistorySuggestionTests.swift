import Foundation
import SwiftUI
import WebKit
import XCTest
#if canImport(WukongMind)
@testable import WukongMind
#endif

/// Address-bar history rows (docs/wukongmind/design-page-history.md section 6): the index query, the shared
/// append-only merge, the cancel-and-replace lookup on AddressEditState, and the selected row committing.
final class HistorySuggestionTests: XCTestCase {
    private var directory: URL!
    private var fileURL: URL { directory.appendingPathComponent("history.sqlite") }

    override func setUpWithError() throws {
        try super.setUpWithError()
        directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("HistorySuggestionTests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: directory)
        try super.tearDownWithError()
    }

    private func visit(_ url: String, _ title: String = "", at: Double) -> HistoryEvent {
        HistoryEvent(url: url, title: title, at: Date(timeIntervalSince1970: at))
    }

    private func suggestion(_ url: String, _ title: String = "") -> HistorySuggestion {
        HistorySuggestion(url: url, title: title, host: HistoryHost.of(url) ?? "")
    }

    // MARK: Index query

    func testPrefixMatchesHostAndUrlWithoutScheme() async {
        let store = HistoryStore(url: fileURL)
        await store.recordBatch([
            visit("https://www.swift.org/blog/post", "Swift blog", at: 1_000),
            visit("https://example.com/swift-notes", "Notes", at: 1_001),
            visit("http://other.net/", "Other", at: 1_002),
        ])
        let now = Date(timeIntervalSince1970: 2_000)
        let byHost = await store.suggestions(prefix: "swi", limit: 3, now: now)
        XCTAssertEqual(byHost.map(\.url), ["https://www.swift.org/blog/post"])
        let byWww = await store.suggestions(prefix: "www.swift.org/b", limit: 3, now: now)
        XCTAssertEqual(byWww.map(\.url), ["https://www.swift.org/blog/post"])
        let byPath = await store.suggestions(prefix: "example.com/sw", limit: 3, now: now)
        XCTAssertEqual(byPath.map(\.url), ["https://example.com/swift-notes"])
        let withScheme = await store.suggestions(prefix: "HTTPS://Example.com", limit: 3, now: now)
        XCTAssertEqual(withScheme.map(\.url), ["https://example.com/swift-notes"])
        await store.recordBatch([visit("http://localhost:8080/app", "App", at: 1_003)])
        let byPort = await store.suggestions(prefix: "localhost:80", limit: 3, now: now)
        XCTAssertEqual(byPort.map(\.url), ["http://localhost:8080/app"])
        await store.recordBatch([visit("https://github.com/Apple/swift", "Swift", at: 1_004)])
        let mixedCase = await store.suggestions(prefix: "GitHub.com/Apple", limit: 3, now: now)
        XCTAssertEqual(mixedCase.map(\.url), ["https://github.com/Apple/swift"])
        let plainHttp = await store.suggestions(prefix: "oth", limit: 3, now: now)
        XCTAssertEqual(plainHttp.first?.title, "Other")
        XCTAssertEqual(plainHttp.first?.host, "other.net")
    }

    func testEmptyWildcardAndUnmatchedPrefixesGiveNothing() async {
        let store = HistoryStore(url: fileURL)
        await store.recordBatch([visit("https://a.com/x", at: 1_000), visit("https://a_b.com/", at: 1_001)])
        for prefix in ["", "   ", "%", "_", "zzz", "a.com/y"] {
            let rows = await store.suggestions(prefix: prefix, limit: 3)
            XCTAssertEqual(rows, [], "prefix \(prefix.debugDescription)")
        }
    }

    func testFrecencyOrdersByVisitsAndRecencyAndLimitApplies() async {
        let store = HistoryStore(url: fileURL)
        let now = 10_000_000.0
        await store.recordBatch([
            visit("https://a.com/old-popular", at: now - 90 * 86_400),
            visit("https://a.com/old-popular", at: now - 89 * 86_400),
            visit("https://a.com/old-popular", at: now - 88 * 86_400),
            visit("https://a.com/fresh", at: now - 60),
            visit("https://a.com/stale", at: now - 200 * 86_400),
            visit("https://a.com/fresh-popular", at: now - 3_600),
            visit("https://a.com/fresh-popular", at: now - 1_800),
        ])
        let rows = await store.suggestions(prefix: "a.com", limit: 3, now: Date(timeIntervalSince1970: now))
        XCTAssertEqual(rows.map(\.url), ["https://a.com/fresh-popular", "https://a.com/fresh", "https://a.com/old-popular"])
        let one = await store.suggestions(prefix: "a.com", limit: 1, now: Date(timeIntervalSince1970: now))
        XCTAssertEqual(one.count, 1)
    }

    func testReaderOpensOnWarmUpNotOnInit() async {
        let store = HistoryStore(url: fileURL)
        XCTAssertFalse(FileManager.default.fileExists(atPath: fileURL.path))
        await store.warmUp()
        XCTAssertTrue(FileManager.default.fileExists(atPath: fileURL.path))
    }

    // MARK: Budget

    /// design section 6: the actor's answer under 10 ms at p95 with 100k pages. Prefixes are what typing the
    /// host of real rows looks like, one to eight characters, so the one-letter lookups (the widest) count too.
    /// Run on the iPhone 13 through scripts/device-check.sh; the line below is the raw number.
    func testSuggestionLookupP95UnderTenMillisecondsAt100kPages() async throws {
        try HistorySeedGenerator.build(at: fileURL, seed: 42, pages: 100_000)
        let store = HistoryStore(url: fileURL)
        let hosts = await store.visits(after: nil, limit: 40).rows.map(\.host)
        XCTAssertFalse(hosts.isEmpty)
        await store.warmUp()
        var millis: [Double] = []
        for host in hosts {
            for length in 1...min(8, host.count) {
                let start = DispatchTime.now().uptimeNanoseconds
                let rows = await store.suggestions(prefix: String(host.prefix(length)), limit: AddressSuggestionsBuilder.historyLimit)
                millis.append(Double(DispatchTime.now().uptimeNanoseconds - start) / 1_000_000)
                XCTAssertFalse(rows.isEmpty, "\(host.prefix(length)) is the start of a stored host")
            }
        }
        millis.sort()
        let p95 = millis[Int(Double(millis.count - 1) * 0.95)]
        print(String(format: "HISTORY-SUGGESTION-P95 | pages=100000 lookups=%d p50_ms=%.2f p95_ms=%.2f max_ms=%.2f",
                     millis.count, millis[millis.count / 2], p95, millis.last ?? 0))
        XCTAssertLessThan(p95, 10)
    }

    // MARK: Shared merge

    private func sites(_ n: Int) -> [AddressSuggestionRow] {
        (1...n).map { i in
            .site(HomeSite(siteURL: "https://s\(i).example.com", name: "S\(i)", iconURL: nil, forum: nil,
                           isPinned: false, visitCount: 1, lastVisitedAt: nil))
        }
    }

    func testMergeAppendsAfterExistingRowsAndNeverReorders() {
        let base = sites(2)
        let history = [suggestion("https://h.com/1"), suggestion("https://h.com/2")]
        let merged = AddressSuggestionsBuilder.merging(base, bookmarks: [], history: history)
        XCTAssertEqual(Array(merged.prefix(2)), base)
        XCTAssertEqual(merged.dropFirst(2).map(\.id), history.map { AddressSuggestionRow.history($0).id })
    }

    func testMergeFillsOnlyLeftoverSlotsUpToTheLimit() {
        let history = (1...3).map { suggestion("https://h.com/\($0)") }
        XCTAssertEqual(AddressSuggestionsBuilder.merging(sites(5), bookmarks: [], history: history).count, AddressSuggestionsBuilder.limit)
        XCTAssertEqual(AddressSuggestionsBuilder.merging(sites(6), bookmarks: [], history: history), sites(6))
        XCTAssertEqual(AddressSuggestionsBuilder.merging([], bookmarks: [], history: history), [], "no rows (nothing typed) stay empty")
    }

    func testMergeSkipsDuplicateHistoryRows() {
        let one = suggestion("https://h.com/1")
        let merged = AddressSuggestionsBuilder.merging(sites(1), bookmarks: [], history: [one, one])
        XCTAssertEqual(merged.count, 2)
    }

    // MARK: Lookup on AddressEditState

    @MainActor
    func testOneLookupPerDraftChangeAndNoneForTheInitialText() async {
        let source = FakeHistory()
        let state = AddressEditState()
        state.history = { source }
        state.begin(initialText: "https://page.example.com")
        XCTAssertEqual(source.prefixes, [], "begin sets the draft to the initial text: no lookup")
        for draft in ["a", "ab", "abc"] {
            state.draft = draft
            await state.settleHistory()
        }
        XCTAssertEqual(source.prefixes, ["a", "ab", "abc"])
    }

    @MainActor
    func testABurstOfKeystrokesAsksOnlyForTheLastDraft() async {
        let source = FakeHistory()
        let state = AddressEditState()
        state.history = { source }
        state.begin(initialText: "")
        state.draft = "a"
        state.draft = "ab"
        state.draft = "abc"
        await state.settleHistory()
        XCTAssertEqual(source.prefixes, ["abc"], "a lookup cancelled before it started never reaches the store")
    }

    @MainActor
    func testStaleAnswerIsDropped() async {
        let source = FakeHistory()
        source.delays = ["a": 200, "ab": 0]
        source.answers = ["a": [suggestion("https://a.com/")], "ab": [suggestion("https://ab.com/")]]
        let state = AddressEditState()
        state.history = { source }
        state.begin(initialText: "")
        state.draft = "a"
        try? await Task.sleep(for: .milliseconds(50))  // the "a" lookup is in flight before "ab" is typed
        state.draft = "ab"
        await state.settleHistory()
        try? await Task.sleep(for: .milliseconds(300))
        XCTAssertEqual(source.prefixes, ["a", "ab"])
        XCTAssertEqual(state.historyRows.map(\.url), ["https://ab.com/"])
    }

    @MainActor
    func testRowsClearOnDraftChangeAndOnEnd() async {
        let source = FakeHistory()
        source.answers = ["a": [suggestion("https://a.com/")]]
        let state = AddressEditState()
        state.history = { source }
        state.begin(initialText: "")
        state.draft = "a"
        await state.settleHistory()
        XCTAssertEqual(state.historyRows.count, 1)
        state.draft = "ab"
        XCTAssertEqual(state.historyRows, [], "an answer for another draft never stays")
        state.draft = "a"
        await state.settleHistory()
        state.draft = "a."
        XCTAssertEqual(state.historyRows.map(\.url), ["https://a.com/"], "a row that still matches stays until the answer")
        await state.settleHistory()
        XCTAssertEqual(state.historyRows, [], "the answer for the new draft wins")
        state.draft = "a"
        await state.settleHistory()
        state.end()
        XCTAssertEqual(state.historyRows, [])
    }

    /// A kept row is one the store would still return: both follow one rule.
    func testARowStaysExactlyForThePrefixesTheStoreWouldFindItBy() async {
        let store = HistoryStore(url: fileURL)
        await store.recordBatch([
            visit("https://www.swift.org/blog/Post", "Swift blog", at: 1_000),
            visit("http://localhost:8080/app", "App", at: 1_001),
            visit("https://a_b.com/", "", at: 1_002),
        ])
        let all = await store.suggestions(prefix: "s", limit: 9) + store.suggestions(prefix: "l", limit: 9)
            + store.suggestions(prefix: "a", limit: 9)
        XCTAssertEqual(all.count, 3)
        for prefix in ["s", "SWI", " swift.org ", "www.swift.org", "https://sw", "swift.org/blog/P", "swift.org/blog/p",
                       "Swift.org/blog", "blog", "localhost:80", "localhost/", "a_", "a%", "https://", "   "] {
            let found = await store.suggestions(prefix: prefix, limit: 9)
            XCTAssertEqual(Set(all.filter { $0.matches(prefix: prefix) }.map(\.url)), Set(found.map(\.url)), prefix.debugDescription)
        }
    }

    // MARK: The overlay (hosted)

    /// Hosts the app on an open page with the address bar editing and Home mounted over it.
    /// `scrollViews` are the page-sized lists outside the web view, Home's among them.
    @MainActor
    private func editingOverAPage() async throws -> (app: AppModel, window: UIWindow, scrollViews: () -> [UIView]) {
        let app = DrawerPerformanceTests.makeApp(.init(name: "address-overlay", runs: 0))
        app.browser.simulatePageUpdateForTesting(url: try XCTUnwrap(URL(string: "https://example.com/page")), title: "Page")
        // No first-run cover over the page: a tap must reach what is under it.
        app.settings.hasCompletedOnboarding = true
        app.acceptTerms()
        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
        let window = scene.map(UIWindow.init(windowScene:)) ?? UIWindow(frame: .zero)
        window.frame = CGRect(x: 0, y: 0, width: 393, height: 852)
        window.rootViewController = UIHostingController(rootView: ContentView(app: app))
        window.makeKeyAndVisible()
        func lists(_ view: UIView) -> [UIView] {
            if view is WKWebView { return [] }
            let own = view is UIScrollView && view.bounds.height > 400 ? [view] : []
            return own + view.subviews.flatMap(lists)
        }
        PerfProbe.isEnabled = true
        PerfProbe.reset()
        app.browser.setEditingAddress(true)
        try await wait { (PerfProbe.snapshot.counts["HomeList.body"] ?? 0) > 0 }
        return (app, window, { lists(window) })
    }

    @MainActor
    private func wait(file: StaticString = #filePath, line: UInt = #line, for condition: () -> Bool) async throws {
        let deadline = ContinuousClock.now + .seconds(10)
        while !condition(), ContinuousClock.now < deadline { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertTrue(condition(), file: file, line: line)
    }

    @MainActor
    func testLeavingTheAddressBarFadesHomeOut() async throws {
        let (app, window, scrollViews) = try await editingOverAPage()
        defer { PerfProbe.isEnabled = false; window.isHidden = true; window.rootViewController = nil }
        window.layoutIfNeeded()
        let withHome = scrollViews()
        // The lists a tap in the middle of the page would land in.
        func tapped() -> [UIView] {
            let hit = window.hitTest(CGPoint(x: window.bounds.midX, y: window.bounds.midY), with: nil)
            return withHome.filter { hit?.isDescendant(of: $0) == true }
        }
        // Home takes taps once it has faded in.
        try await wait { !tapped().isEmpty }
        let before = tapped()
        app.browser.setEditingAddress(false)
        // One turn of the run loop renders the change; the fade ends many frames later.
        RunLoop.current.run(until: Date())
        XCTAssertEqual(scrollViews().count, withHome.count, "Home was cut, not faded")
        let during = tapped()
        try await wait { scrollViews().count == withHome.count - 1 }
        let left = scrollViews()
        let home = try XCTUnwrap(withHome.first { !left.contains($0) })
        XCTAssertTrue(before.contains(home), "the point is not on Home")
        XCTAssertFalse(during.contains(home), "Home takes the tap while it fades")
    }

    @MainActor
    func testLeavingFromTheSuggestionsFadesTheListNotHomesTiles() async throws {
        let (app, window, scrollViews) = try await editingOverAPage()
        defer { PerfProbe.isEnabled = false; window.isHidden = true; window.rootViewController = nil }
        let state = app.browser.addressEditState
        state.draft = "swift"
        try await wait { (PerfProbe.snapshot.counts["AddressSuggestionsList.body"] ?? 0) > 0 }
        await state.settleHistory()
        await quietRendering()
        window.layoutIfNeeded()
        let onScreen = scrollViews().count
        XCTAssertGreaterThan(onScreen, 0)
        PerfProbe.reset()
        app.browser.setEditingAddress(false)
        // One turn renders the change; the fade lasts many frames more.
        RunLoop.current.run(until: Date())
        XCTAssertEqual(scrollViews().count, onScreen, "The list was cut instead of faded")
        XCTAssertEqual(state.draft, "swift", "The list lost its draft while it faded")
        // The overlay leaves, then the state is cleared.
        try await wait { scrollViews().count < onScreen }
        try await wait { state.draft.isEmpty }
        await quietRendering()
        XCTAssertEqual(PerfProbe.snapshot.counts["HomeList.body"] ?? 0, 0, "Home's tiles showed while the overlay left")
        // Home itself, opened afterwards in the same tab, still draws.
        app.browser.showForumsHome()
        try await wait { (PerfProbe.snapshot.counts["HomeList.body"] ?? 0) > 0 }
    }

    @MainActor
    func testEndAfterFadeKeepsTheListUntilTheFadeIsOverAndBeginCancelsIt() async throws {
        let source = FakeHistory()
        source.answers = ["h.com": [suggestion("https://h.com/page", "H page")]]
        let state = AddressEditState()
        state.history = { source }
        state.begin(initialText: "")
        state.draft = "h.com"
        await state.settleHistory()
        XCTAssertEqual(state.historyRows.count, 1)
        state.endAfterFade()
        XCTAssertEqual([state.draft, "\(state.historyRows.count)"], ["h.com", "1"], "ended at once")
        try await wait { state.draft.isEmpty }
        XCTAssertTrue(state.historyRows.isEmpty)
        // A new edit before the fade is over clears the old one first and is not cleared by it.
        state.begin(initialText: "")
        state.draft = "h.com"
        await state.settleHistory()
        state.endAfterFade()
        state.begin(initialText: "")
        XCTAssertTrue(state.draft.isEmpty)
        state.draft = "x"
        try await Task.sleep(for: .milliseconds(400))
        XCTAssertEqual(state.draft, "x", "the old fade cleared the new edit")
        // Nothing to fade: ends at once.
        state.end()
        state.begin(initialText: "")
        state.endAfterFade()
        XCTAssertTrue(state.draft.isEmpty)
    }

    /// Returns once nothing has drawn for a tenth of a second (or after ten seconds).
    @MainActor
    private func quietRendering() async {
        let deadline = ContinuousClock.now + .seconds(10)
        var quiet = false
        while !quiet, ContinuousClock.now < deadline {
            let before = PerfProbe.snapshot.counts
            try? await Task.sleep(for: .milliseconds(100))
            quiet = PerfProbe.snapshot.counts == before
        }
    }

    @MainActor
    func testAPageLoadingBehindDoesNotRebuildTheSuggestions() async throws {
        let (app, window, _) = try await editingOverAPage()
        defer { PerfProbe.isEnabled = false; window.isHidden = true; window.rootViewController = nil }
        PerfProbe.reset()
        app.browser.addressEditState.draft = "swift"
        try await wait { (PerfProbe.snapshot.counts["AddressSuggestionsList.body"] ?? 0) > 0 }
        await app.browser.addressEditState.settleHistory()
        // The draft's own rebuilds reach the list late on a slow runner: wait for a quiet half second.
        var quiet = false
        for _ in 0..<20 where !quiet {
            PerfProbe.reset()
            RunLoop.current.run(until: Date().addingTimeInterval(0.5))
            quiet = PerfProbe.snapshot.counts["AddressSuggestionsList.body"] == nil
        }
        XCTAssertTrue(quiet, "The list never stopped redrawing")
        PerfProbe.reset()
        for step in 1...5 {
            app.browser.simulatePageUpdateForTesting(url: app.browser.currentURL, title: "Loading \(step)")
            CATransaction.flush()
            RunLoop.current.run(until: Date().addingTimeInterval(0.02))
        }
        XCTAssertEqual(PerfProbe.snapshot.counts["AddressSuggestionsList.body"] ?? 0, 0)
    }

    @MainActor
    func testBeginWarmsTheReader() async {
        let source = FakeHistory()
        let state = AddressEditState()
        state.history = { source }
        state.begin(initialText: "")
        await state.settleHistory()
        XCTAssertEqual(source.warmUps, 1)
    }

    // MARK: Commit in both callers

    @MainActor
    func testSelectedHistoryRowCommitsTheSameIndexListAndBarSee() async {
        let history = suggestion("https://h.com/page", "H page")
        let source = FakeHistory()
        source.answers = ["h.com": [history]]
        let state = AddressEditState()
        state.history = { source }
        state.begin(initialText: "")
        state.draft = "h.com"
        await state.settleHistory()
        let context = AddressInput.Context(currentSiteURL: nil, canAskAgent: false, forumSearchURL: nil, webSearchURL: { _ in nil })
        let base = AddressSuggestionsBuilder.rows(for: "h.com", context: context, tiles: [])
        let merged = AddressSuggestionsBuilder.merging(base, bookmarks: [], history: state.historyRows)
        let index = merged.count - 1
        XCTAssertEqual(merged[index], .history(history), "history sits after row 1")
        state.selectedSuggestionIndex = index
        XCTAssertEqual(merged[min(max(0, state.selectedSuggestionIndex ?? 0), merged.count - 1)], .history(history))

        let app = AppModel()
        let browser = ForumBrowserModel()
        browser.setEditingAddress(true)
        app.performSuggestionRow(merged[index], in: browser, actions: BrowserActions(addForum: {}, openForum: { _ in }, showForumsHome: {}))
        XCTAssertFalse(browser.isEditingAddress, "committing closes the address bar")
        XCTAssertEqual(browser.currentURL, URL(string: "https://h.com/page"))
    }
}

private final class FakeHistory: HistorySuggesting, @unchecked Sendable {
    private let lock = NSLock()
    private var _prefixes: [String] = []
    private var _warmUps = 0
    var delays: [String: Int] = [:]
    var answers: [String: [HistorySuggestion]] = [:]
    var prefixes: [String] { lock.withLock { _prefixes } }
    var warmUps: Int { lock.withLock { _warmUps } }

    func suggestions(prefix: String, limit: Int) async -> [HistorySuggestion] {
        lock.withLock { _prefixes.append(prefix) }
        if let ms = delays[prefix], ms > 0 { try? await Task.sleep(for: .milliseconds(ms)) }
        return answers[prefix] ?? []
    }

    func warmUp() async { lock.withLock { _warmUps += 1 } }
}
