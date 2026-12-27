import XCTest
#if canImport(WukongMind)
@testable import WukongMind
#endif

/// BM2 (docs/wukongmind/design-bookmarks.md sections 4.3 and 9): Add Bookmark and the one toast slot.
@MainActor
final class BookmarkToastTests: XCTestCase {
    private var directory: URL!
    private var app: AppModel!
    private let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 400, height: 800))
    private let page = URL(string: "https://news.example.com/story")!

    override func setUpWithError() throws {
        try super.setUpWithError()
        directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("BookmarkToastTests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        app = AppModel(
            store: PersistentStore(fileURL: directory.appendingPathComponent("state.json"), keys: InMemoryProviderKeyStore()),
            cloudSync: CloudSyncController(transport: nil, files: nil, defaults: nil, schedulesAutomatically: false),
            spotlightIndex: FakeSpotlightIndex(),
            topicActivityDonor: FakeTopicActivityDonor()
        )
    }

    override func tearDownWithError() throws {
        app = nil
        try? FileManager.default.removeItem(at: directory)
        try super.tearDownWithError()
    }

    private var bookmarksFile: URL { directory.appendingPathComponent("bookmarks.json") }

    func testANewPageIsSavedAndTheToastHasNoAction() async throws {
        await app.addBookmark(url: page, title: "Harbour towns")
        XCTAssertEqual(app.tabClosedToast?.message, "Bookmark added.")
        XCTAssertEqual(app.tabClosedToast?.action?.title, "View")
        let list = await app.bookmarkStore().list()
        XCTAssertEqual(list?.map(\.title), ["Harbour towns"])
    }

    /// A place on the bar for Wukong, in a window.
    private func perch() -> WukongSpriteView {
        let view = WukongSpriteView(spot: .composer, stage: app.voice.wukong)
        view.frame = CGRect(x: 100, y: 600, width: 72, height: 70)
        window.addSubview(view)
        return view
    }

    func testTheToastWaitsUntilWukongHasLeftTheBar() async throws {
        _ = perch()
        var conditions = WukongStage.Conditions(reduceMotion: true)
        conditions.scene.voice = .listening
        app.voice.wukong.update(conditions)
        XCTAssertTrue(app.voice.wukong.isStanding)
        await app.addBookmark(url: page, title: "Harbour towns")
        XCTAssertNotNil(app.tabClosedToast)
        XCTAssertNil(app.noticeToShow, "He still stands there.")
        conditions.isAway = true
        app.voice.wukong.update(conditions)
        XCTAssertEqual(app.noticeToShow?.message, "Bookmark added.")
    }

    /// The bar is on top and its address is edited while voice runs: the words go, and his place with them.
    func testNoToastWaitsForAWukongWhosePlaceIsGone() async throws {
        for reduceMotion in [true, false] {
            let motion = reduceMotion ? "reduced motion" : "normal motion"
            let view = perch()
            var conditions = WukongStage.Conditions(reduceMotion: reduceMotion)
            conditions.scene.voice = .listening
            app.voice.wukong.update(conditions)
            await app.addBookmark(url: page, title: "Harbour towns")
            XCTAssertNotNil(app.tabClosedToast, motion)
            XCTAssertNil(app.noticeToShow, "He still stands there, \(motion).")
            view.removeFromSuperview()
            XCTAssertNotNil(app.noticeToShow, "The toast that waited, \(motion).")
            // Voice ends with nothing on screen to tell the stage.
            app.dismissTabClosedToast()
            await app.addBookmark(url: page, title: "Harbour towns")
            XCTAssertEqual(app.noticeToShow?.message, "Already in Bookmarks.", motion)
        }
    }

    func testViewOpensTheListAndDismissesTheToast() async throws {
        await app.addBookmark(url: page, title: "Harbour towns")
        let view = try XCTUnwrap(app.tabClosedToast?.action)
        view.run()
        XCTAssertEqual(app.router.item, .bookmarks)
        XCTAssertNil(app.tabClosedToast)
    }

    func testTheOtherResultsHaveNoView() async throws {
        await app.addBookmark(url: page, title: "First")
        await app.addBookmark(url: page, title: "Second")
        XCTAssertNil(app.tabClosedToast?.action)
    }

    func testOpeningABookmarkClosesTheSheetInTheCurrentTab() async throws {
        app.openBookmarks()
        XCTAssertEqual(app.router.item, .bookmarks)
        let tabID = app.tabs.currentTab.id
        app.openBookmark(Bookmark(url: page.absoluteString, title: "Harbour towns", addedAt: Date()))
        XCTAssertNil(app.router.item)
        XCTAssertEqual(app.tabs.currentTab.id, tabID)
        XCTAssertEqual(app.browser.currentURL, page, "The bookmark's page was loaded.")
    }

    func testAnAlreadySavedPageChangesNothing() async throws {
        await app.addBookmark(url: page, title: "First")
        await app.addBookmark(url: page, title: "Second")
        XCTAssertEqual(app.tabClosedToast?.message, "Already in Bookmarks.")
        let list = await app.bookmarkStore().list()
        XCTAssertEqual(list?.map(\.title), ["First"])
    }

    func testAFullListRefusesWithItsToast() async throws {
        let rows = (0..<BookmarkStore.capacity).map {
            Bookmark(url: "https://a.example/\($0)", title: "", addedAt: Date(timeIntervalSince1970: Double($0)))
        }
        try JSONEncoder().encode(rows).write(to: bookmarksFile)
        await app.addBookmark(url: page, title: "One too many")
        XCTAssertEqual(app.tabClosedToast?.message, "Bookmarks are full. Delete one to add another.")
        let list = await app.bookmarkStore().list()
        XCTAssertEqual(list?.count, BookmarkStore.capacity)
    }

    func testAFailedWriteSaysSo() async throws {
        // A directory where the file belongs: it cannot be read, so nothing is saved or overwritten.
        try FileManager.default.createDirectory(at: bookmarksFile, withIntermediateDirectories: true)
        await app.addBookmark(url: page, title: "Lost")
        XCTAssertEqual(app.tabClosedToast?.message, "Couldn't save the bookmark.")
    }

    func testOnlyHttpPagesAreSavable() {
        XCTAssertTrue(Bookmark.isSavable(page))
        XCTAssertTrue(Bookmark.isSavable(URL(string: "http://a.example")!))
        XCTAssertFalse(Bookmark.isSavable(URL(string: "about:blank")!))
        XCTAssertFalse(Bookmark.isSavable(URL(string: "file:///tmp/a.html")!))
    }

    func testTheToastEndsAfterItsDuration() async throws {
        await app.addBookmark(url: page, title: "Short", toastDuration: .milliseconds(100))
        XCTAssertNotNil(app.tabClosedToast)
        // A busy runner is late, so wait; but less than the default 5 s, so a toast that ignores its duration fails.
        let deadline = Date().addingTimeInterval(4)
        while app.tabClosedToast != nil, Date() < deadline { try await Task.sleep(for: .milliseconds(50)) }
        XCTAssertNil(app.tabClosedToast, "The toast outlived its 100 ms duration")
    }

    func testTheTabClosedToastKeepsItsUndoAction() throws {
        let tabID = try XCTUnwrap(app.tabs.tabs.first?.id)
        let second = try XCTUnwrap(app.tabs.openTab(inFront: true))
        XCTAssertTrue(app.closeTabWithUndo(id: second.id))
        let action = try XCTUnwrap(app.tabClosedToast?.action)
        XCTAssertEqual(action.title, "Undo")
        action.run()
        XCTAssertNil(app.tabClosedToast)
        XCTAssertEqual(app.tabs.tabs.map(\.id), [tabID, second.id])
    }

    func testABookmarkToastReplacesTheUndoToastAndNeverRunsUndo() async throws {
        let second = try XCTUnwrap(app.tabs.openTab(inFront: true))
        XCTAssertTrue(app.closeTabWithUndo(id: second.id))
        let closed = app.recentlyClosed.map(\.savedTab.id)
        await app.addBookmark(url: page, title: "Newest")
        XCTAssertEqual(app.tabClosedToast?.message, "Bookmark added.")
        let action = try XCTUnwrap(app.tabClosedToast?.action)
        XCTAssertEqual(action.title, "View", "The overview's copy runs View, never undoCloseTab.")
        action.run()
        XCTAssertEqual(app.recentlyClosed.map(\.savedTab.id), closed, "The closed tab stays closed.")
        XCTAssertNil(app.tabs.tab(id: second.id))
    }
}
