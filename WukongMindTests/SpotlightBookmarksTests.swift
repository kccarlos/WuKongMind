import CoreSpotlight
import XCTest
@testable import WukongMind

/// Bookmarks in Spotlight: every way a bookmark goes takes its item along, whatever was missed is made up for at the next
/// launch, and nothing is read or sent without a reason. A fake index stands in for CoreSpotlight.
@MainActor
final class SpotlightBookmarksTests: XCTestCase {
    private var directory: URL!
    private var file: URL { directory.appendingPathComponent("spotlight-bookmarks.json") }
    private let one = URL(string: "https://one.example.test/page")!
    private let two = URL(string: "https://two.example.test/page")!

    override func setUp() async throws {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent("spotlight-bookmarks-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    override func tearDown() async throws {
        try? FileManager.default.removeItem(at: directory)
    }

    func testTheItemShowsTitleAndAddress() {
        let item = SpotlightCatalog.item(for: Bookmark(url: one.absoluteString, title: "First page", addedAt: Date()))
        XCTAssertTrue(SpotlightCatalog.isBookmark(identifier: item.uniqueIdentifier))
        XCTAssertNil(SpotlightCatalog.topicKey(fromIdentifier: item.uniqueIdentifier))
        XCTAssertEqual(item.attributeSet.title, "First page")
        XCTAssertEqual(item.attributeSet.contentDescription, one.absoluteString)
        XCTAssertEqual(item.attributeSet.contentURL, one)
        let untitled = SpotlightCatalog.item(for: Bookmark(url: one.absoluteString, title: "", addedAt: Date()))
        XCTAssertEqual(untitled.attributeSet.title, "one.example.test")
    }

    func testAddingAndRemovingABookmarkChangesSpotlight() async {
        let index = FakeSpotlightIndex()
        let app = makeApp(index)
        await app.addBookmark(url: one, title: "First page")
        await app.addBookmark(url: two, title: "Second page")
        await settle(app)
        XCTAssertEqual(titles(index), ["First page", "Second page"])

        await app.homeBookmarks.remove(one.absoluteString)
        await settle(app)
        XCTAssertEqual(titles(index), ["Second page"])

        // As the Bookmarks list does it.
        _ = await app.bookmarkStore().removeAll()
        await app.homeBookmarks.refresh()
        await settle(app)
        XCTAssertEqual(titles(index), [])
    }

    func testTheSwitchAndResetCoverBookmarks() async {
        let index = FakeSpotlightIndex()
        let app = makeApp(index)
        await app.addBookmark(url: one, title: "First page")
        await settle(app)

        app.settings.spotlightEnabled = false
        await settle(app)
        XCTAssertEqual(titles(index), [])
        await app.addBookmark(url: two, title: "Second page")
        await settle(app)
        XCTAssertEqual(titles(index), [], "nothing is indexed while the switch is off")

        app.settings.spotlightEnabled = true
        app.spotlightDataDidChange()
        await settle(app)
        XCTAssertEqual(titles(index), ["First page", "Second page"])

        app.resetSpotlightIndex()
        await settle(app)
        XCTAssertEqual(titles(index), ["First page", "Second page"], "reset deletes the whole index and builds it again")
    }

    func testLaunchIndexesOldBookmarksOnceAndSendsNothingAfterThat() async {
        let store = BookmarkStore(url: directory.appendingPathComponent("bookmarks.json"))
        for number in 0..<250 {
            _ = await store.add(url: URL(string: "https://host\(number).example.test/")!, title: "Page \(number)")
        }
        let index = FakeSpotlightIndex()
        await run(.launch, index, store)
        XCTAssertEqual(index.items.count, 250)
        XCTAssertEqual(index.indexCalls, 3, "in batches")
        await run(.launch, index, store)
        await run(.change, index, store)
        XCTAssertEqual(index.indexCalls, 3, "nothing changed, nothing sent")
    }

    func testAFailedDeleteIsMadeUpForAtTheNextLaunch() async {
        let store = BookmarkStore(url: directory.appendingPathComponent("bookmarks.json"))
        _ = await store.add(url: one, title: "First page")
        let index = FakeSpotlightIndex()
        await run(.change, index, store)
        _ = await store.remove(url: one.absoluteString)
        index.failsDeletes = true
        await run(.change, index, store)
        XCTAssertEqual(titles(index), ["First page"])
        index.failsDeletes = false
        await run(.launch, index, store)
        XCTAssertEqual(titles(index), [])
    }

    func testARebuildThatWasCutOffIsFinishedAtTheNextLaunch() async throws {
        let store = BookmarkStore(url: directory.appendingPathComponent("bookmarks.json"))
        for number in 0..<250 {
            _ = await store.add(url: URL(string: "https://host\(number).example.test/")!, title: "Page \(number)")
        }
        let index = FakeSpotlightIndex()
        await run(.launch, index, store)
        try await index.deleteAll()

        // The file and the index as they are when the app is ended after the first batch.
        var cut: (file: Data?, items: [CSSearchableItem]) = (nil, [])
        index.willIndex = { [file] in
            if index.items.count == 100 { cut = (try? Data(contentsOf: file), Array(index.items.values)) }
        }
        await run(.rebuild, index, store)
        XCTAssertEqual(cut.items.count, 100)
        try XCTUnwrap(cut.file).write(to: file)
        let afterwards = FakeSpotlightIndex()
        try await afterwards.index(cut.items)

        await run(.launch, afterwards, store)
        XCTAssertEqual(afterwards.items.count, 250)
    }

    func testAnEmptiedIndexIsFilledAtTheNextLaunch() async throws {
        let index = FakeSpotlightIndex()
        let app = makeApp(index)
        await app.addBookmark(url: one, title: "First page")
        await settle(app)
        // As it is when the app is ended right after the whole index was deleted.
        var cut: Data?
        index.didDeleteAll = { [file] in cut = try? Data(contentsOf: file) }
        app.resetSpotlightIndex()
        await settle(app)
        try XCTUnwrap(cut).write(to: file)

        let afterwards = FakeSpotlightIndex()
        await run(.launch, afterwards, app.bookmarkStore())
        XCTAssertEqual(titles(afterwards), ["First page"])
    }

    func testAnUnreadableFileLeavesSpotlightAsItIs() async throws {
        let bookmarks = directory.appendingPathComponent("bookmarks.json")
        let store = BookmarkStore(url: bookmarks)
        _ = await store.add(url: one, title: "First page")
        let index = FakeSpotlightIndex()
        await run(.change, index, store)
        try FileManager.default.removeItem(at: bookmarks)
        try FileManager.default.createDirectory(at: bookmarks, withIntermediateDirectories: true)
        await run(.change, index, BookmarkStore(url: bookmarks))
        XCTAssertEqual(titles(index), ["First page"])
    }

    func testATappedResultOpensThePageAndADeletedOneNothing() async {
        let index = FakeSpotlightIndex()
        let app = makeApp(index)
        await app.addBookmark(url: one, title: "First page")
        let identifier = SpotlightCatalog.identifier(for: Bookmark(url: one.absoluteString, title: "", addedAt: Date()))
        app.tabs.currentTab.browser.load(two)
        await app.openBookmark(spotlightIdentifier: identifier)
        XCTAssertEqual(app.tabs.tabs.count, 2, "the page in front stays")
        XCTAssertEqual(app.tabs.currentTab.browser.currentURL, one)

        await app.homeBookmarks.remove(one.absoluteString)
        await app.openBookmark(spotlightIdentifier: identifier)
        XCTAssertEqual(app.tabs.tabs.count, 2)
    }

    // MARK: Helpers

    private func run(_ pass: BookmarkSpotlight.Pass, _ index: FakeSpotlightIndex, _ store: BookmarkStore) async {
        let bookmarks = BookmarkSpotlight(index: index, file: file, store: { store })
        bookmarks.update(pass)
        await bookmarks.settle()
    }

    /// The topics' jobs first: one that empties the index queues a pass for the bookmarks.
    private func settle(_ app: AppModel) async {
        await app.spotlight.settle()
        await app.spotlight.bookmarks?.settle()
    }

    private func titles(_ index: FakeSpotlightIndex) -> [String] {
        index.items.values.compactMap(\.attributeSet.title).sorted()
    }

    private func makeApp(_ index: FakeSpotlightIndex) -> AppModel {
        let app = AppModel(
            store: PersistentStore(fileURL: directory.appendingPathComponent("state.json"), keys: InMemoryProviderKeyStore()),
            cloudSync: CloudSyncController(transport: nil, files: nil, defaults: nil, schedulesAutomatically: false),
            spotlightIndex: index,
            topicActivityDonor: FakeTopicActivityDonor()
        )
        app.spotlight.delay = .zero
        app.settings.hasCompletedOnboarding = true
        return app
    }
}
