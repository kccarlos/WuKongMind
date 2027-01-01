import XCTest
@testable import WukongMind

/// Searching the open and recently closed tabs: in the tab overview, and as "Switch to tab" rows in the address bar.
@MainActor
final class TabSearchTests: XCTestCase {
    private var app: AppModel!

    override func setUp() async throws {
        try await super.setUp()
        app = DrawerPerformanceTests.makeApp(.init(name: "tab-search", runs: 0))
    }

    override func tearDown() async throws {
        app = nil
        try await super.tearDown()
    }

    /// An open tab that shows a page, without loading it.
    private func open(_ title: String, _ address: String, inFront: Bool = false) throws -> BrowserTab {
        let tab = try XCTUnwrap(app.tabs.openTab(inFront: inFront))
        tab.browser.simulatePageUpdateForTesting(url: try XCTUnwrap(URL(string: address)), title: title)
        return tab
    }

    private func suggestion(_ n: Int, url: String? = nil) -> OpenTabSuggestion {
        OpenTabSuggestion(id: "t\(n)", title: "Tab \(n)", url: url ?? "https://t\(n).example.com/", host: "t\(n).example.com")
    }

    private func site(_ n: Int) -> HomeSite {
        HomeSite(siteURL: "https://swift\(n).example.com", name: "Swift \(n)", iconURL: nil, forum: nil,
                 isPinned: false, visitCount: 1, lastVisitedAt: nil)
    }

    private let context = AddressInput.Context(currentSiteURL: nil, canAskAgent: false,
                                               webSearchURL: { _ in URL(string: "https://search.example.com") })

    func testAWordOfMarksTheComparisonIgnoresFindsNothing() {
        for word in ["\u{0301}", "\u{0301}\u{0308}", "\u{200D}", "\u{200B}", "\u{FE0F}", "\u{00AD}"] {
            for title in ["café", "a café", ""] {
                for atWordStart in [true, false] {
                    XCTAssertFalse(TabSearch.matches(title: title, url: nil, words: [word], atWordStart: atWordStart),
                                   "\(word.unicodeScalars.map(\.value)) in \(title)")
                }
            }
        }
    }

    func testEveryTypedWordMustBeInTheTitleOrTheAddress() throws {
        let url = try XCTUnwrap(URL(string: "https://www.news.example.com/travel/%E5%8C%97%E4%BA%AC"))
        // query, found anywhere (overview), found at a word's start (address bar)
        let rows: [(String, Bool, Bool)] = [
            ("ferries", true, true), ("FERRIES night", true, true), ("ferries train", false, false),
            ("erries", true, false), ("cafe", true, true), ("travel", true, true), ("ravel", true, false),
            ("https://www.news.example.com/tr", true, true), ("www.news", true, true), ("北京", true, true),
            ("渡轮", true, true), ("ｎｉｇｈｔ", true, true), ("https", false, false), ("   ", false, false),
        ]
        for (query, anywhere, atWordStart) in rows {
            let words = TabSearch.words(query)
            let title = "Night ferries: the Café 夜间渡轮"
            XCTAssertEqual(TabSearch.matches(title: title, url: url, words: words), anywhere, query)
            XCTAssertEqual(TabSearch.matches(title: title, url: url, words: words, atWordStart: true), atWordStart, query)
        }
    }

    func testAddressBarOffersMatchingPagesInOtherTabsAndGoesToTheChosenOne() throws {
        let ferry = try open("Night ferries", "https://news.example.com/ferries")
        _ = try open("Ferry map", "https://maps.example.com/")
        _ = try open("Ferry prices", "https://prices.example.com/")
        let front = try open("Ferry home", "https://ferry.example.com/", inFront: true)
        XCTAssertEqual(app.openTabSuggestions(for: "ferr").map(\.title), ["Night ferries", "Ferry map"], "two at most, never the tab in front")
        XCTAssertTrue(app.openTabSuggestions(for: "home").isEmpty, "the Home tab is no page")
        XCTAssertTrue(app.openTabSuggestions(for: " ").isEmpty)

        let row = AddressSuggestionRow.tab(try XCTUnwrap(app.openTabSuggestions(for: "night").first))
        front.browser.setEditingAddress(true)
        app.performSuggestionRow(row, in: front.browser, actions: BrowserActions(addForum: {}, openForum: { _ in }, showForumsHome: {}))
        XCTAssertEqual(app.tabs.currentTabID, ferry.id)
        XCTAssertFalse(front.browser.isEditingAddress)
        XCTAssertEqual(front.url?.host(), "ferry.example.com", "the page left behind stays as it was")
    }

    func testTabRowsComeAfterWhatReturnRunsAndKeepTheLimit() {
        let sites = (1...8).map(site)
        let rows = AddressSuggestionsBuilder.rows(for: "swift", context: context, tiles: sites, tabs: [suggestion(1), suggestion(2), suggestion(3)])
        XCTAssertEqual(rows.count, AddressSuggestionsBuilder.limit)
        guard case .action = rows[0] else { return XCTFail("Return still runs the typed text") }
        XCTAssertEqual(rows[1...2].map(\.id), ["tab-t1", "tab-t2"])
        XCTAssertFalse(rows[3...].contains { if case .site = $0 { false } else { true } })

        let open = suggestion(1, url: "https://b.com/1")
        let merged = AddressSuggestionsBuilder.merging(
            [.tab(open)],
            bookmarks: [BookmarkSuggestion(url: "https://b.com/1", title: "", host: "b.com")],
            history: [HistorySuggestion(url: "https://b.com/1/", title: "", host: "b.com"), HistorySuggestion(url: "https://b.com/2", title: "", host: "b.com")]
        )
        XCTAssertEqual(merged.map(\.id), ["tab-t1", "history-https://b.com/2"], "the open page is listed once")
    }

    func testSearchFindsAClosedTabAndOpensItInFront() throws {
        let closing = try open("Harbour walk", "https://walks.example.com/harbour")
        _ = try open("Night ferries", "https://news.example.com/ferries", inFront: true)
        XCTAssertTrue(app.closeTabWithUndo(id: closing.id))
        XCTAssertEqual(app.recentlyClosedRows(matching: ["harbour"]).map(\.id), [closing.id])
        XCTAssertEqual(app.recentlyClosedRows(matching: ["walks.example"]).map(\.id), [closing.id])
        XCTAssertTrue(app.recentlyClosedRows(matching: ["ferries"]).isEmpty)

        app.presentTabOverview(reduceMotion: true)
        app.openClosedTabFromSearch(id: closing.id, reduceMotion: true)
        XCTAssertEqual(app.tabs.currentTabID, closing.id)
        XCTAssertFalse(app.router.isTabOverviewPresented)
        XCTAssertTrue(app.recentlyClosed.isEmpty)
    }

    func testTheOverviewOpensWithoutTheLastSearch() {
        app.presentTabOverview(reduceMotion: true)
        app.router.isSearchingTabs = true
        app.dismissTabOverview(reduceMotion: true)
        app.presentTabOverview(reduceMotion: true)
        XCTAssertFalse(app.router.isSearchingTabs)
    }
}
