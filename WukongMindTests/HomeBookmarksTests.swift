import Combine
import XCTest
@testable import WukongMind

/// Bookmarks on Home (docs/wukongmind/design-home-bookmarks.md). Edge cases: none, one, more than shown, 2,000 (the cap),
/// front pages of a shown site (all of them, http against https, a query, a path, no title), remove, a failed remove,
/// the last one removed, removed or added elsewhere while Home is open, an unreadable file, reading once.
/// The long-press menu, the sheet and opening a row are HomeBookmarksUITests.
@MainActor
final class HomeBookmarksTests: XCTestCase {
    private var directory: URL!
    private var fileURL: URL { directory.appendingPathComponent("bookmarks.json") }

    override func setUp() async throws {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent("home-bookmarks-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    override func tearDown() async throws {
        try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: directory.path)
        try? FileManager.default.removeItem(at: directory)
    }

    /// Newest first, as the store keeps them.
    private func marks(_ urls: [String]) -> [Bookmark] {
        urls.enumerated().map { Bookmark(url: $1, title: "T\($0)", addedAt: Date(timeIntervalSinceReferenceDate: Double(urls.count - $0))) }
    }

    private func tile(_ siteURL: String) -> HomeSite {
        HomeSite(siteURL: siteURL, name: siteURL, iconURL: nil, forum: nil, isPinned: false, visitCount: 1, lastVisitedAt: nil)
    }

    private func rows(_ urls: [String], tiles: [String] = []) -> [String] {
        HomeBookmarks.rows(marks(urls), tiles: tiles.map(tile)).map(\.url)
    }

    private func model(_ urls: [String]) throws -> (HomeBookmarks, BookmarkStore) {
        try JSONEncoder().encode(marks(urls)).write(to: fileURL)
        let store = BookmarkStore(url: fileURL)
        return (HomeBookmarks(store: store), store)
    }

    private let pages = (0..<5).map { "https://h\($0).example/p" }

    func testNoneOneAndMoreThanShown() {
        XCTAssertEqual(rows([]), [])
        XCTAssertEqual(rows([pages[0]]), [pages[0]])
        XCTAssertEqual(rows(pages), Array(pages.prefix(3)))
    }

    func testAFrontPageOfAShownSiteIsLeftOutAndTheNextTakesItsPlace() {
        let urls = ["https://a.example/"] + pages
        XCTAssertEqual(rows(urls, tiles: ["https://a.example"]), Array(pages.prefix(3)))
        XCTAssertEqual(rows(urls), Array(urls.prefix(3)), "no tile, so it is shown")
        XCTAssertEqual(rows(["https://a.example/"], tiles: ["https://a.example"]), [], "only hidden rows: no section")
    }

    func testOtherPagesOfAShownSiteAreKept() {
        let urls = ["https://a.example/thread/1", "https://a.example/?page=2", "http://a.example/"]
        XCTAssertEqual(rows(urls, tiles: ["https://a.example"]), urls, "a path, a query and another scheme are not the tile")
        XCTAssertEqual(rows(["https://a.example:8443/", "https://www.a.example/"], tiles: ["https://a.example"]).count, 2)
    }

    func testTwoThousandKeepsOnlyWhatHomeCanShow() async throws {
        let (home, _) = try model((0..<BookmarkStore.capacity).map { "https://h\($0).example/p" })
        await home.loadOnce()
        XCTAssertEqual(home.newest.count, HomeBookmarks.limit + HomeSites.limit)
        XCTAssertEqual(HomeBookmarks.rows(home.newest, tiles: []).map(\.url), (0..<3).map { "https://h\($0).example/p" })
    }

    func testEveryTileHidingItsFrontPageStillLeavesThreeRows() async throws {
        let fronts = (0..<HomeSites.limit).map { "https://s\($0).example/" }
        let (home, _) = try model(fronts + pages)
        await home.loadOnce()
        let shown = HomeBookmarks.rows(home.newest, tiles: fronts.map { tile(String($0.dropLast())) })
        XCTAssertEqual(shown.map(\.url), Array(pages.prefix(3)))
    }

    func testRemoveFillsFromTheNextNewestAndTheLastOneEmpties() async throws {
        let (home, store) = try model(Array(pages.prefix(4)))
        await home.loadOnce()
        await home.remove(pages[0])
        XCTAssertEqual(HomeBookmarks.rows(home.newest, tiles: []).map(\.url), Array(pages[1...3]))
        XCTAssertNil(home.failedRemove)
        for page in pages[1...3] { await home.remove(page) }
        XCTAssertEqual(home.newest, [])
        let saved = await store.list()
        XCTAssertEqual(saved, [])
    }

    func testAFailedRemoveKeepsTheRowUntilTheNextRemoval() async throws {
        let (home, _) = try model(Array(pages.prefix(2)))
        await home.loadOnce()
        try FileManager.default.setAttributes([.posixPermissions: 0o500], ofItemAtPath: directory.path)
        await home.remove(pages[0])
        XCTAssertEqual(home.failedRemove, pages[0])
        XCTAssertEqual(home.newest.map(\.url), Array(pages.prefix(2)))
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: directory.path)
        await home.remove(pages[1])
        XCTAssertNil(home.failedRemove)
        XCTAssertEqual(home.newest.map(\.url), [pages[0]])
    }

    /// Later Home appearances read nothing; a change made elsewhere arrives with the refresh, and publishes only a change.
    func testReadsOnceThenPublishesOnlyWhatARefreshChanges() async throws {
        let (home, store) = try model(Array(pages.prefix(2)))
        var publishes = 0
        let watch = home.$newest.dropFirst().sink { _ in publishes += 1 }
        defer { watch.cancel() }
        await home.loadOnce()
        _ = await store.remove(url: pages[0])
        await home.loadOnce()
        XCTAssertEqual(home.newest.map(\.url), Array(pages.prefix(2)), "no second read")
        await home.refresh()
        XCTAssertEqual(home.newest.map(\.url), [pages[1]])
        await home.refresh()
        XCTAssertEqual(publishes, 2)
    }

    // MARK: The snapshot Home's first frame draws from

    /// Home as a later launch makes it: nothing awaited.
    private func firstFrame() -> [String] {
        HomeBookmarks(store: BookmarkStore(url: fileURL)).newest.map(\.url)
    }

    func testTheNextLaunchHasTheRowsBeforeAnyRead() async throws {
        let store = BookmarkStore(url: fileURL)
        for page in pages.prefix(2) { _ = await store.add(url: URL(string: page)!, title: "T") }
        XCTAssertEqual(firstFrame(), [pages[1], pages[0]])
        _ = await store.remove(url: pages[1])
        XCTAssertEqual(firstFrame(), [pages[0]])
        _ = await store.removeAll()
        XCTAssertEqual(firstFrame(), [])
    }

    func testAFileWithNoSnapshotYetIsReadOnceAndThenKept() async throws {
        let (home, _) = try model((0..<20).map { "https://h\($0).example/p" })
        XCTAssertEqual(home.newest, [])
        await home.loadOnce()
        XCTAssertEqual(firstFrame(), (0..<HomeBookmarks.limit + HomeSites.limit).map { "https://h\($0).example/p" })
    }

    func testWithASnapshotTheWholeFileIsNotReadForHome() async throws {
        let (first, _) = try model([pages[0]])
        await first.loadOnce()
        try Data("not json".utf8).write(to: fileURL) // a read would move this aside
        let home = HomeBookmarks(store: BookmarkStore(url: fileURL))
        await home.loadOnce()
        XCTAssertEqual(home.newest.map(\.url), [pages[0]])
        XCTAssertTrue(FileManager.default.fileExists(atPath: fileURL.path))
    }

    func testACorruptFileEmptiesTheSnapshotWhenItIsFound() async throws {
        let store = BookmarkStore(url: fileURL)
        _ = await store.add(url: URL(string: pages[0])!, title: "T")
        try Data("not json".utf8).write(to: fileURL)
        _ = await BookmarkStore(url: fileURL).list()
        XCTAssertEqual(firstFrame(), [])
    }

    func testNoFileAndAnUnreadableFileShowNothing() async throws {
        let empty = HomeBookmarks(store: BookmarkStore(url: fileURL))
        var publishes = 0
        let watch = empty.objectWillChange.sink { publishes += 1 }
        defer { watch.cancel() }
        await empty.loadOnce()
        XCTAssertEqual(publishes, 0, "no bookmarks: Home is not drawn again")
        try FileManager.default.createDirectory(at: fileURL, withIntermediateDirectories: true)
        let blocked = HomeBookmarks(store: BookmarkStore(url: fileURL))
        await blocked.loadOnce()
        XCTAssertEqual(blocked.newest, [])
    }

    func testThePageMenuAddAppearsOnHome() async throws {
        let app = AppModel(
            store: PersistentStore(fileURL: directory.appendingPathComponent("state.json"), keys: InMemoryProviderKeyStore()),
            cloudSync: CloudSyncController(transport: nil, files: nil, defaults: nil, schedulesAutomatically: false),
            spotlightIndex: FakeSpotlightIndex(),
            topicActivityDonor: FakeTopicActivityDonor()
        )
        await app.homeBookmarks.loadOnce()
        await app.addBookmark(url: URL(string: pages[0])!, title: "Added")
        XCTAssertEqual(app.homeBookmarks.newest.map(\.title), ["Added"])
    }
}
