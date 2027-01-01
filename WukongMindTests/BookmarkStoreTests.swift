import Foundation
import XCTest
#if canImport(WukongMind)
@testable import WukongMind
#endif

/// BM1 (docs/wukongmind/design-bookmarks.md sections 8 and 9): the store, on a temp file.
final class BookmarkStoreTests: XCTestCase {
    private var directory: URL!
    private var fileURL: URL { directory.appendingPathComponent("bookmarks.json") }

    override func setUpWithError() throws {
        try super.setUpWithError()
        directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("BookmarkStoreTests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: directory.path)
        try? FileManager.default.removeItem(at: directory)
        try super.tearDownWithError()
    }

    private func page(_ string: String) -> URL { URL(string: string)! }
    private func at(_ seconds: Double) -> Date { Date(timeIntervalSince1970: seconds) }

    func testNoFileYetIsEmptyAndWritesNothing() async {
        let store = BookmarkStore(url: fileURL)
        let list = await store.list()
        XCTAssertEqual(list, [])
        XCTAssertFalse(FileManager.default.fileExists(atPath: fileURL.path))
    }

    func testAddThenReloadGivesTheSameListNewestFirst() async {
        let store = BookmarkStore(url: fileURL)
        let first = await store.add(url: page("https://a.example/one"), title: "One", at: at(1))
        let second = await store.add(url: page("https://b.example/two"), title: "Two", at: at(2))
        XCTAssertEqual([first, second], [.added, .added])
        let live = await store.list()
        let reloaded = await BookmarkStore(url: fileURL).list()
        XCTAssertEqual(reloaded, live)
        XCTAssertEqual(reloaded?.map(\.title), ["Two", "One"])
        XCTAssertEqual(reloaded?.first?.addedAt, at(2))
    }

    func testSamePageTwiceAlsoWithAFragmentIsOneRow() async {
        let store = BookmarkStore(url: fileURL)
        let added = await store.add(url: page("https://a.example/p?x=1"), title: "First", at: at(1))
        let again = await store.add(url: page("https://a.example/p?x=1"), title: "Other", at: at(2))
        let fragment = await store.add(url: page("https://a.example/p?x=1#section"), title: "Frag", at: at(3))
        XCTAssertEqual([added, again, fragment], [.added, .exists, .exists])
        let list = await store.list()
        XCTAssertEqual(list?.count, 1)
        XCTAssertEqual(list?.first?.title, "First")
        XCTAssertEqual(list?.first?.addedAt, at(1))
    }

    func testTheRowAfterTheCapIsRefused() async throws {
        let saved = (1..<BookmarkStore.capacity).map { Bookmark(url: "https://a.example/\($0)", title: "", addedAt: at(1)) }
        try JSONEncoder().encode(saved).write(to: fileURL)
        let store = BookmarkStore(url: fileURL)
        let last = await store.add(url: page("https://a.example/0"), title: "", at: at(2))
        XCTAssertEqual(last, .added)
        let over = await store.add(url: page("https://a.example/over"), title: "Over")
        let known = await store.add(url: page("https://a.example/0"), title: "Again")
        let list = await store.list()
        XCTAssertEqual(over, .full)
        XCTAssertEqual(known, .exists)
        XCTAssertEqual(list?.count, BookmarkStore.capacity)
    }

    func testRemoveDeletesOnePageAndKeepsTheRest() async {
        let store = BookmarkStore(url: fileURL)
        _ = await store.add(url: page("https://a.example/one"), title: "One", at: at(1))
        _ = await store.add(url: page("https://a.example/two"), title: "Two", at: at(2))
        let removed = await store.remove(url: "https://a.example/one")
        let missing = await store.remove(url: "https://a.example/never")
        XCTAssertTrue(removed)
        XCTAssertTrue(missing)
        let reloaded = await BookmarkStore(url: fileURL).list()
        XCTAssertEqual(reloaded?.map(\.title), ["Two"])
    }

    func testCorruptFileIsMovedAsideAndTheStoreStartsEmpty() async throws {
        try Data("not json".utf8).write(to: fileURL)
        let store = BookmarkStore(url: fileURL)
        let list = await store.list()
        XCTAssertEqual(list, [])
        XCTAssertFalse(FileManager.default.fileExists(atPath: fileURL.path))
        XCTAssertEqual(try Data(contentsOf: fileURL.appendingPathExtension("corrupt")), Data("not json".utf8))
        let added = await store.add(url: page("https://a.example/"), title: "A")
        XCTAssertEqual(added, .added)
    }

    func testUnreadableFileIsNeverOverwritten() async throws {
        // A directory where the file should be: it exists and cannot be read as data.
        try FileManager.default.createDirectory(at: fileURL, withIntermediateDirectories: false)
        let store = BookmarkStore(url: fileURL)
        let list = await store.list()
        let added = await store.add(url: page("https://a.example/"), title: "A")
        let removed = await store.remove(url: "https://a.example/")
        XCTAssertNil(list)
        XCTAssertEqual(added, .failed)
        XCTAssertFalse(removed)
        var isDirectory: ObjCBool = false
        XCTAssertTrue(FileManager.default.fileExists(atPath: fileURL.path, isDirectory: &isDirectory))
        XCTAssertTrue(isDirectory.boolValue)
        // Once the file reads, the next call recovers.
        try FileManager.default.removeItem(at: fileURL)
        let recovered = await store.list()
        XCTAssertEqual(recovered, [])
    }

    func testRemoveAllEmptiesTheFileAndSurvivesAReload() async {
        let store = BookmarkStore(url: fileURL)
        _ = await store.add(url: page("https://a.example/one"), title: "One", at: at(1))
        _ = await store.add(url: page("https://a.example/two"), title: "Two", at: at(2))
        let removed = await store.removeAll()
        XCTAssertTrue(removed)
        let live = await store.list()
        let reloaded = await BookmarkStore(url: fileURL).list()
        XCTAssertEqual(live, [])
        XCTAssertEqual(reloaded, [])
    }

    func testRemoveAllOnAnUnreadableFileOrAFailedWriteChangesNothing() async throws {
        let store = BookmarkStore(url: fileURL)
        _ = await store.add(url: page("https://a.example/one"), title: "One", at: at(1))
        let before = try Data(contentsOf: fileURL)
        try FileManager.default.setAttributes([.posixPermissions: 0o500], ofItemAtPath: directory.path)
        let removed = await store.removeAll()
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: directory.path)
        XCTAssertFalse(removed)
        XCTAssertEqual(try Data(contentsOf: fileURL), before)
        let list = await store.list()
        XCTAssertEqual(list?.map(\.title), ["One"])

        let blocked = directory.appendingPathComponent("blocked.json")
        try FileManager.default.createDirectory(at: blocked, withIntermediateDirectories: true)
        let unreadableRemoved = await BookmarkStore(url: blocked).removeAll()
        XCTAssertFalse(unreadableRemoved)
    }

    func testAFailedWriteLeavesTheOldFileAndTheStoredList() async throws {
        let store = BookmarkStore(url: fileURL)
        _ = await store.add(url: page("https://a.example/one"), title: "One", at: at(1))
        let before = try Data(contentsOf: fileURL)
        try FileManager.default.setAttributes([.posixPermissions: 0o500], ofItemAtPath: directory.path)
        let result = await store.add(url: page("https://a.example/two"), title: "Two", at: at(2))
        let removed = await store.remove(url: "https://a.example/one")
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: directory.path)
        XCTAssertEqual(result, .failed)
        XCTAssertFalse(removed)
        XCTAssertEqual(try Data(contentsOf: fileURL), before)
        let list = await store.list()
        XCTAssertEqual(list?.map(\.title), ["One"])
    }

    func testNonWebAddressesAreRefused() async {
        let store = BookmarkStore(url: fileURL)
        var results: [BookmarkAddResult] = []
        for address in ["about:blank", "file:///etc/hosts", "javascript:alert(1)", "https:///nohost"] {
            results.append(await store.add(url: page(address), title: "x"))
        }
        XCTAssertEqual(results, Array(repeating: .failed, count: 4))
        let list = await store.list()
        XCTAssertEqual(list, [])
    }

    func testTitleIsTrimmedCutAtThreeHundredAndMayBeEmpty() async {
        let store = BookmarkStore(url: fileURL)
        _ = await store.add(url: page("https://a.example/long"), title: "  " + String(repeating: "é", count: 400) + "\n", at: at(1))
        _ = await store.add(url: page("https://a.example/empty"), title: "  ", at: at(2))
        let list = await store.list()
        XCTAssertEqual(list?.first?.title, "")
        XCTAssertEqual(list?.last?.title.count, BookmarkStore.maximumTitleLength)
    }

    func testLookupMatchesTitleWordHostAndAddressPrefixCaseInsensitivelyNewestFirst() async {
        let store = BookmarkStore(url: fileURL)
        _ = await store.add(url: page("https://www.Swift.org/blog"), title: "Blog", at: at(1))
        _ = await store.add(url: page("https://example.com/swift-notes"), title: "Notes", at: at(2))
        _ = await store.add(url: page("https://other.net/a"), title: "Learning SWIFT the hard way", at: at(3))
        _ = await store.add(url: page("https://other.net/b"), title: "Unrelated", at: at(4))
        let byWord = await store.matches(prefix: "swi", limit: 10)
        XCTAssertEqual(byWord.map(\.title), ["Learning SWIFT the hard way", "Blog"])
        // A word inside the path is not a prefix of the address, so it does not match.
        let byHost = await store.matches(prefix: "SWIFT.org", limit: 10)
        XCTAssertEqual(byHost.map(\.title), ["Blog"])
        let byAddress = await store.matches(prefix: "example.com/sw", limit: 10)
        XCTAssertEqual(byAddress.map(\.title), ["Notes"])
        let limited = await store.matches(prefix: "swi", limit: 1)
        XCTAssertEqual(limited.map(\.title), ["Learning SWIFT the hard way"])
        let inMiddle = await store.matches(prefix: "ift", limit: 10)
        XCTAssertEqual(inMiddle, [])
        let blank = await store.matches(prefix: "  ", limit: 10)
        XCTAssertEqual(blank, [])
    }

    func testALookupAfterAnAddOrARemoveSeesTheNewList() async {
        let store = BookmarkStore(url: fileURL)
        _ = await store.add(url: page("https://swift.org/"), title: "Swift", at: at(1))
        await store.warmUp()
        _ = await store.add(url: page("https://swiftui.example/"), title: "Views", at: at(2))
        let added = await store.matches(prefix: "swi", limit: 10)
        XCTAssertEqual(added.map(\.title), ["Views", "Swift"])
        _ = await store.remove(url: added[0].url)
        let removed = await store.matches(prefix: "swi", limit: 10)
        XCTAssertEqual(removed.map(\.title), ["Swift"])
    }

    func testConcurrentAddsKeepBoth() async {
        let store = BookmarkStore(url: fileURL)
        await withTaskGroup(of: BookmarkAddResult.self) { group in
            for index in 0..<20 {
                group.addTask { await store.add(url: URL(string: "https://a.example/\(index)")!, title: "\(index)") }
            }
            for await result in group { XCTAssertEqual(result, .added) }
        }
        let list = await store.list()
        let reloaded = await BookmarkStore(url: fileURL).list()
        XCTAssertEqual(list?.count, 20)
        XCTAssertEqual(reloaded?.count, 20)
    }
}
