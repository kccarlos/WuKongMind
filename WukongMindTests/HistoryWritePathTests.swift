import UIKit
import WebKit
import XCTest
#if canImport(WukongMind)
@testable import WukongMind
#endif

/// Design-page-history.md section 4 and section 11 task 3: the page key, what counts as a visit, and the
/// batched write path from the browser to the store.
final class HistoryWritePathTests: XCTestCase {
    private let discourse = DiscourseAdapter().links
    private let wordpress = WordPressAdapter().links
    private let hackerNews = HackerNewsAdapter().links
    private let t0 = Date(timeIntervalSince1970: 1_000)

    private func key(_ text: String, _ links: (any SiteLinks)? = nil) -> String {
        HistoryPageKey.of(URL(string: text)!, links: links).absoluteString
    }

    // MARK: Page key

    func testDiscourseTopicPostsAreOnePage() {
        let page = "https://forum.example/t/slug/123"
        XCTAssertEqual(key("https://forum.example/t/slug/123", discourse), page)
        XCTAssertEqual(key("https://forum.example/t/slug/123/45", discourse), page)
        XCTAssertEqual(key("https://forum.example/t/slug/123/90?u=x#frag", discourse), page)
    }

    func testDiscourseNonTopicPagesKeepTheirQuery() {
        XCTAssertEqual(key("https://forum.example/search?q=rust", discourse), "https://forum.example/search?q=rust")
        XCTAssertNotEqual(key("https://forum.example/search?q=rust", discourse), key("https://forum.example/search?q=swift", discourse))
        XCTAssertEqual(key("https://forum.example/latest?order=views#top", discourse), "https://forum.example/latest?order=views")
    }

    func testWordPressOnlyPostIDURLsCollapse() {
        XCTAssertEqual(key("https://blog.example/?p=1001#comment-9", wordpress), "https://blog.example/?p=1001")
        XCTAssertEqual(key("https://blog.example/?page_id=2&utm=x", wordpress), "https://blog.example/?page_id=2")
        XCTAssertEqual(key("https://blog.example/2026/05/slug/comment-page-2/", wordpress), "https://blog.example/2026/05/slug/comment-page-2/")
        XCTAssertNotEqual(key("https://blog.example/2026/05/slug/", wordpress), key("https://blog.example/2026/05/slug/comment-page-2/", wordpress))
    }

    func testHackerNewsItemCollapsesToTheItem() {
        XCTAssertEqual(key("https://news.ycombinator.com/item?id=42&p=2#c", hackerNews), "https://news.ycombinator.com/item?id=42")
    }

    func testUnknownSiteKeepsPathAndQueryAndDropsOnlyTheFragment() {
        XCTAssertEqual(key("https://shop.example/t/shoes/12?color=red"), "https://shop.example/t/shoes/12?color=red")
        XCTAssertNotEqual(key("https://shop.example/t/shoes/12?color=red"), key("https://shop.example/t/shoes/12?color=blue"))
        XCTAssertEqual(key("https://maps.example/maps/@1.5,2.5,14z?utm_source=a#x"), "https://maps.example/maps/@1.5,2.5,14z?utm_source=a")
    }

    // MARK: Event rules

    private func discourseKey(_ post: Int? = nil) -> URL {
        HistoryPageKey.of(URL(string: "https://forum.example/t/slug/123\(post.map { "/\($0)" } ?? "")")!, links: discourse)
    }

    func testFinishedLoadIsOneVisitWithTrimmedTitle() {
        var tracker = HistoryTracker()
        let event = tracker.finished(key: discourseKey(), title: "  Topic  ", at: t0)
        XCTAssertEqual(event, HistoryEvent(url: "https://forum.example/t/slug/123", title: "Topic", at: t0))
    }

    func testDefaultTitleAndEmptyTitleMeanNoTitle() {
        var tracker = HistoryTracker()
        XCTAssertEqual(tracker.finished(key: discourseKey(), title: ForumBrowserModel.defaultPageTitle, at: t0).title, "")
        XCTAssertEqual(tracker.finished(key: discourseKey(), title: "", at: t0).title, "")
    }

    func testReplaceStateNeverCountsAVisit() {
        var tracker = HistoryTracker()
        _ = tracker.finished(key: discourseKey(), title: "Topic", at: t0)
        // Scrolling a Discourse topic, a map pan, type-ahead: all replaceState.
        for post in [2, 3, 4] {
            XCTAssertNil(tracker.routed(.replace, key: discourseKey(post), title: "Topic", isLoading: false, at: t0))
        }
        let map = URL(string: "https://maps.example/maps/@1,2,14z")!
        XCTAssertNil(tracker.routed(.replace, key: map, title: "Map", isLoading: false, at: t0))
        XCTAssertEqual(tracker.lastKey, discourseKey())
    }

    func testPushBetweenPostsOfOneDiscourseTopicWritesNothing() {
        var tracker = HistoryTracker()
        _ = tracker.finished(key: discourseKey(), title: "Topic", at: t0)
        XCTAssertNil(tracker.routed(.push, key: discourseKey(45), title: "Topic", isLoading: false, at: t0))
        XCTAssertNil(tracker.routed(.pop, key: discourseKey(90), title: "Topic", isLoading: false, at: t0))
    }

    func testPushAndPopToAnotherPageWriteOneVisitEach() {
        var tracker = HistoryTracker()
        _ = tracker.finished(key: URL(string: "https://forum.example/latest")!, title: "Latest", at: t0)
        let push = tracker.routed(.push, key: discourseKey(), title: "Topic", isLoading: false, at: t0)
        XCTAssertEqual(push?.url, "https://forum.example/t/slug/123")
        let pop = tracker.routed(.pop, key: URL(string: "https://forum.example/latest")!, title: "Latest", isLoading: false, at: t0)
        XCTAssertEqual(pop?.url, "https://forum.example/latest")
        XCTAssertNil(tracker.routed(.push, key: URL(string: "https://forum.example/latest")!, title: "Latest", isLoading: false, at: t0))
    }

    func testSearchPagesOnAKnownHostAreTwoPages() {
        var tracker = HistoryTracker()
        let rust = HistoryPageKey.of(URL(string: "https://forum.example/search?q=rust")!, links: discourse)
        let swift = HistoryPageKey.of(URL(string: "https://forum.example/search?q=swift")!, links: discourse)
        _ = tracker.finished(key: rust, title: "", at: t0)
        XCTAssertEqual(tracker.routed(.push, key: swift, title: "", isLoading: false, at: t0)?.url, "https://forum.example/search?q=swift")
    }

    func testRouteDuringALoadWritesNothingAndDidFinishIsTheSource() {
        var tracker = HistoryTracker()
        _ = tracker.finished(key: URL(string: "https://forum.example/latest")!, title: "Latest", at: t0)
        XCTAssertNil(tracker.routed(.push, key: discourseKey(), title: "Topic", isLoading: true, at: t0))
        XCTAssertEqual(tracker.lastKey, URL(string: "https://forum.example/latest")!)
    }

    func testTitleOnlyUpdatesTheCurrentPageOnceAndIsNotAVisit() {
        var tracker = HistoryTracker()
        _ = tracker.finished(key: discourseKey(), title: "", at: t0)
        let update = tracker.titleChanged(key: discourseKey(45), title: "Real title", at: t0)
        XCTAssertEqual(update, HistoryEvent(url: "https://forum.example/t/slug/123", title: "Real title", at: t0, titleOnly: true))
        XCTAssertNil(tracker.titleChanged(key: discourseKey(), title: "Real title", at: t0), "same title twice is not sent twice")
        XCTAssertNil(tracker.titleChanged(key: discourseKey(), title: ForumBrowserModel.defaultPageTitle, at: t0))
        XCTAssertNil(tracker.titleChanged(key: URL(string: "https://forum.example/other")!, title: "Other", at: t0), "another page than the recorded one")
    }

    // MARK: Store and recorder

    private var directory: URL!

    override func setUpWithError() throws {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent("HistoryWritePathTests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.removeItem(at: directory)
    }

    private func page(_ store: HistoryStore, _ url: String) async -> (title: String, visits: Int)? {
        let rows = await store.visits(after: nil, limit: 500).rows
        let mine = rows.filter { $0.url == url }
        return mine.first.map { ($0.title, mine.count) }
    }

    func testTitleOnlyEventUpdatesTheTitleWithoutAVisitAndIsDroppedWithoutARow() async {
        let store = HistoryStore(url: directory.appendingPathComponent("h.sqlite"))
        await store.recordBatch([
            HistoryEvent(url: "https://a.example/x", title: "", at: t0),
            HistoryEvent(url: "https://a.example/x", title: "Title", at: t0, titleOnly: true),
            HistoryEvent(url: "https://a.example/none", title: "Ghost", at: t0, titleOnly: true),
        ])
        let row = await page(store, "https://a.example/x")
        XCTAssertEqual(row?.title, "Title")
        XCTAssertEqual(row?.visits, 1)
        let ghost = await page(store, "https://a.example/none")
        XCTAssertNil(ghost)
    }

    func testRecorderWritesABatchAfterTheWindowAndDebouncesTheSameKey() async throws {
        let store = HistoryStore(url: directory.appendingPathComponent("h.sqlite"))
        let recorder = HistoryRecorder(store: store, window: .milliseconds(100))
        recorder.record(HistoryEvent(url: "https://a.example/x", title: "X", at: t0))
        recorder.record(HistoryEvent(url: "https://a.example/x", title: "X", at: t0.addingTimeInterval(29)))
        recorder.record(HistoryEvent(url: "https://a.example/x", title: "X", at: t0.addingTimeInterval(31)))
        // The write runs at utility priority after the window: a busy machine takes seconds.
        var row = await page(store, "https://a.example/x")
        for _ in 0..<200 where row?.visits != 2 {
            try await Task.sleep(for: .milliseconds(100))
            row = await page(store, "https://a.example/x")
        }
        XCTAssertEqual(row?.visits, 2, "29 s later is the same visit, 31 s later is a new one")
    }

    func testRecorderWritesTwentyEventsWithoutWaitingForTheWindow() async throws {
        let store = HistoryStore(url: directory.appendingPathComponent("h.sqlite"))
        let recorder = HistoryRecorder(store: store, window: .seconds(60))
        for index in 0..<20 {
            recorder.record(HistoryEvent(url: "https://a.example/\(index)", title: "", at: t0))
        }
        for _ in 0..<50 {
            if await store.visits(after: nil, limit: 100).rows.count == 20 { return }
            try await Task.sleep(for: .milliseconds(100))
        }
        XCTFail("20 events did not flush as one batch")
    }

    func testFlushWritesPendingEventsBeforeItReturns() async {
        let store = HistoryStore(url: directory.appendingPathComponent("h.sqlite"))
        let recorder = HistoryRecorder(store: store, window: .seconds(60))
        recorder.record(HistoryEvent(url: "https://a.example/last", title: "Last", at: t0))
        await recorder.flush()
        let row = await page(store, "https://a.example/last")
        XCTAssertEqual(row?.title, "Last")
    }

    func testEnqueueCostIsFarUnderATenthOfAMillisecond() {
        let recorder = HistoryRecorder(store: HistoryStore(url: directory.appendingPathComponent("h.sqlite")), window: .seconds(60))
        let count = 2_000
        let start = ContinuousClock.now
        for index in 0..<count {
            recorder.record(HistoryEvent(url: "https://a.example/\(index)", title: "t", at: t0, titleOnly: true))
        }
        let perCall = (ContinuousClock.now - start) / count
        let millis = Double(perCall.components.attoseconds) / 1e15
        print("history enqueue: \(millis) ms per event")
        XCTAssertLessThan(millis, 0.1)
    }
}

/// The route observer in a real web view: which page changes reach `onVisit` (design section 4).
@MainActor
final class HistoryRouteObserverTests: XCTestCase {
    private var server: LocalHTTPServer!
    private var browser: ForumBrowserModel!
    private var window: UIWindow!
    private var events: [HistoryEvent] = []

    override func setUp() async throws {
        server = try await LocalHTTPServer.start()
        browser = ForumBrowserModel(
            contentRules: ContentRuleLibrary(store: nil, directory: nil),
            websiteDataStore: WKWebsiteDataStore.nonPersistent()
        )
        browser.onVisit = { [unowned self] in events.append($0) }
        window = UIWindow(frame: CGRect(x: 0, y: 0, width: 390, height: 844))
        let root = UIViewController()
        root.view.frame = window.bounds
        root.view.addSubview(browser.webView)
        browser.webView.frame = root.view.bounds
        window.rootViewController = root
        window.makeKeyAndVisible()
    }

    override func tearDown() async throws {
        browser.stopLoading()
        browser.webView.removeFromSuperview()
        window.isHidden = true
        window = nil
        browser = nil
        server.stop()
    }

    /// A title WebKit reports after `didFinish` is a title-only update of the same visit, not another visit.
    private var visits: [HistoryEvent] { events.filter { !$0.titleOnly } }

    /// A page WebKit gives no title (here a text file) is still one visit, written untitled, with no extra script read.
    func testUntitledFinishedLoadIsOneUntitledVisit() async throws {
        let base = "http://127.0.0.1:\(server.port)"
        _ = try await browser.agentLoad(URL(string: base + "/notes.txt")!, wait: true, timeout: 20)
        try await Task.sleep(for: .milliseconds(400))
        XCTAssertEqual(visits.map(\.url), [base + "/notes.txt"])
        XCTAssertEqual(events.last?.title, "")
    }

    /// Runs `script` and returns once the app has the route message it caused: the observer's zero-delay timer
    /// is queued before this one, and WebKit delivers its message before this reply.
    private func runAndAwaitRouteMessage(_ script: String) async throws {
        _ = try await browser.webView.callAsyncJavaScript(
            script + "; await new Promise(done => setTimeout(done, 0))", contentWorld: .page
        )
    }

    private func waitFor(_ what: String, _ condition: () -> Bool) async throws {
        let deadline = Date().addingTimeInterval(20)
        while !condition(), Date() < deadline { try await Task.sleep(for: .milliseconds(20)) }
        XCTAssertTrue(condition(), "Timed out waiting for \(what): \(events.map(\.url))")
    }

    func testFinishedLoadIsOneVisitAndOnlyPushedRoutesAreMore() async throws {
        let base = "http://127.0.0.1:\(server.port)"
        _ = try await browser.agentLoad(URL(string: base + "/page?id=1")!, wait: true, timeout: 20)
        try await waitFor("the page's title") { events.last?.title == "Fixture" }
        try await runAndAwaitRouteMessage("")
        XCTAssertEqual(visits.map(\.url), [base + "/page?id=1"], "one visit for the load")
        XCTAssertEqual(events.last?.title, "Fixture", "the title, early or late, is the page's final one")

        // Scrolling, panning and type-ahead rewrite the address with replaceState: nothing.
        try await runAndAwaitRouteMessage("history.replaceState(null, '', '/page?id=1&q=a'); history.replaceState(null, '', '/page?id=1&q=ab')")
        XCTAssertEqual(visits.count, 1)

        // A pushState then a replaceState in one task is one push, at the final address.
        try await runAndAwaitRouteMessage("history.pushState(null, '', '/page?id=2'); history.replaceState(null, '', '/page?id=3')")
        XCTAssertEqual(visits.map(\.url), [base + "/page?id=1", base + "/page?id=3"])

        // Going back is a visit to the page it lands on.
        // The traversal and its popstate come later than the script's reply.
        try await runAndAwaitRouteMessage("history.back()")
        try await waitFor("the visit for going back") { visits.count >= 3 }
        XCTAssertEqual(visits.last?.url, base + "/page?id=1&q=ab")
        XCTAssertEqual(visits.count, 3)
    }
}
