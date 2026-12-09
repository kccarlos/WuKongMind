import XCTest
#if canImport(WukongMind)
@testable import WukongMind
#endif

/// BM3 (docs/wukongmind/design-bookmarks.md sections 4.2 and 9): the list model behind the Bookmarks sheet, on a temp file.
@MainActor
final class BookmarkListModelTests: XCTestCase {
    private var directory: URL!
    private var fileURL: URL { directory.appendingPathComponent("bookmarks.json") }

    override func setUpWithError() throws {
        try super.setUpWithError()
        directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("BookmarkListModelTests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: directory.path)
        try? FileManager.default.removeItem(at: directory)
        try super.tearDownWithError()
    }

    private func seeded(_ count: Int) async -> BookmarkListModel {
        let store = BookmarkStore(url: fileURL)
        for index in 1...max(count, 1) where count > 0 {
            _ = await store.add(
                url: URL(string: "https://site\(index).example/page")!,
                title: "Page \(index)",
                at: Date(timeIntervalSince1970: Double(index))
            )
        }
        return BookmarkListModel(store: store)
    }

    func testLoadShowsNewestFirst() async {
        let model = await seeded(3)
        XCTAssertEqual(model.phase, .loading)
        await model.load()
        XCTAssertEqual(model.phase, .list)
        XCTAssertEqual(model.bookmarks.map(\.title), ["Page 3", "Page 2", "Page 1"])
    }

    func testNoFileYetIsAnEmptyList() async {
        let model = await seeded(0)
        await model.load()
        XCTAssertEqual(model.phase, .list)
        XCTAssertTrue(model.bookmarks.isEmpty)
    }

    func testDeleteRemovesTheRowAndTheFileEntry() async {
        let model = await seeded(3)
        await model.load()
        await model.delete("https://site2.example/page")
        XCTAssertEqual(model.bookmarks.map(\.title), ["Page 3", "Page 1"])
        XCTAssertNil(model.failedDelete)
        let saved = await BookmarkStore(url: fileURL).list()
        XCTAssertEqual(saved?.map(\.title), ["Page 3", "Page 1"])
    }

    func testAFailedDeleteRestoresTheRowInPlaceAndMarksIt() async throws {
        let model = await seeded(3)
        await model.load()
        try FileManager.default.setAttributes([.posixPermissions: 0o500], ofItemAtPath: directory.path)
        await model.delete("https://site2.example/page")
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: directory.path)
        XCTAssertEqual(model.bookmarks.map(\.title), ["Page 3", "Page 2", "Page 1"], "The row stays where it was.")
        XCTAssertEqual(model.failedDelete, "https://site2.example/page")

        await model.delete("https://site1.example/page")
        XCTAssertNil(model.failedDelete, "The next delete clears the old error.")
        XCTAssertEqual(model.bookmarks.map(\.title), ["Page 3", "Page 2"])
    }

    func testDeleteAllEmptiesTheListAndTheFile() async {
        let model = await seeded(3)
        await model.load()
        await model.deleteAll()
        XCTAssertTrue(model.bookmarks.isEmpty)
        XCTAssertFalse(model.deleteAllFailed)
        let saved = await BookmarkStore(url: fileURL).list()
        XCTAssertEqual(saved, [])
    }

    func testAFailedDeleteAllKeepsEveryRow() async throws {
        let model = await seeded(2)
        await model.load()
        try FileManager.default.setAttributes([.posixPermissions: 0o500], ofItemAtPath: directory.path)
        await model.deleteAll()
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: directory.path)
        XCTAssertEqual(model.bookmarks.count, 2)
        XCTAssertTrue(model.deleteAllFailed)
    }

    func testAnUnreadableFileShowsTheUnreadableStateAndTryAgainRecovers() async throws {
        try FileManager.default.createDirectory(at: fileURL, withIntermediateDirectories: true)
        let model = BookmarkListModel(store: BookmarkStore(url: fileURL))
        await model.load()
        XCTAssertEqual(model.phase, .unreadable)
        XCTAssertTrue(model.bookmarks.isEmpty)

        try FileManager.default.removeItem(at: fileURL)
        await model.load()
        XCTAssertEqual(model.phase, .list)
    }

    func testAnUnreadableFileIsLeftAloneByDeleteAll() async throws {
        try FileManager.default.createDirectory(at: fileURL, withIntermediateDirectories: true)
        let model = BookmarkListModel(store: BookmarkStore(url: fileURL))
        await model.load()
        await model.deleteAll()
        var isDirectory: ObjCBool = false
        XCTAssertTrue(FileManager.default.fileExists(atPath: fileURL.path, isDirectory: &isDirectory))
        XCTAssertTrue(isDirectory.boolValue)
    }
}
