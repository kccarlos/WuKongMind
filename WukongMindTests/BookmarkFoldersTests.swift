import XCTest
#if canImport(WukongMind)
@testable import WukongMind
#endif

/// Folders, order, editing and search of the bookmark store, and the two files against a build without folders.
final class BookmarkFoldersTests: XCTestCase {
    private var directory: URL!
    private var fileURL: URL { directory.appendingPathComponent("bookmarks.json") }
    private var layoutURL: URL { directory.appendingPathComponent("bookmarks.folders.json") }
    private let top = BookmarkFolder.top

    override func setUpWithError() throws {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent("BookmarkFoldersTests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: directory.path)
        try? FileManager.default.removeItem(at: directory)
    }

    /// The bookmark as a build without folders knows it, and its file: an array, newest first.
    private struct OldBookmark: Codable { let url: String; let title: String; let addedAt: Date }

    private func key(_ name: String) -> String { "https://\(name).example/page" }

    /// A file with these pages, the first one newest, as the old build wrote it.
    private func seed(_ names: [String]) throws {
        let rows = names.enumerated().map { OldBookmark(url: key($1), title: $1, addedAt: Date(timeIntervalSinceReferenceDate: Double(names.count - $0))) }
        try JSONEncoder().encode(rows).write(to: fileURL)
    }

    /// `names` saved, with folder "f" holding `inFolder` in that order.
    private func store(_ names: [String], inFolder: [String] = []) async throws -> BookmarkStore {
        try seed(names)
        let store = BookmarkStore(url: fileURL)
        let made = await store.addFolder(name: "F", in: top, id: "f")
        XCTAssertEqual(made, .saved)
        for name in inFolder.reversed() {
            let moved = await store.edit(url: key(name), address: key(name), title: name, folder: "f")
            XCTAssertEqual(moved, .saved)
        }
        return store
    }

    private func titles(_ store: BookmarkStore, in folder: String) async -> [String]? {
        await store.tree()?.bookmarks(in: folder).map(\.title)
    }

    // MARK: The old file

    func testAnOldFileLoadsAsItWasAndIsNotRewritten() async throws {
        try seed(["a", "b", "c"])
        let before = try Data(contentsOf: fileURL)
        let store = BookmarkStore(url: fileURL)
        let shown = await titles(store, in: top)
        XCTAssertEqual(shown, ["a", "b", "c"])
        XCTAssertEqual(try Data(contentsOf: fileURL), before)
        XCTAssertFalse(FileManager.default.fileExists(atPath: layoutURL.path))
    }

    func testAnOlderBuildReadsAndWritesTheFileWithoutLosingBookmarksOrFolders() async throws {
        _ = try await store(["a", "b", "c", "d"], inFolder: ["c", "a"])
        // What the older build does: decode all, drop one, add one on top, write the file.
        var old = try JSONDecoder().decode([OldBookmark].self, from: Data(contentsOf: fileURL))
        XCTAssertEqual(old.map(\.title), ["a", "b", "c", "d"], "The older build sees every bookmark, newest first.")
        old.removeAll { $0.title == "c" }
        old.insert(OldBookmark(url: key("new"), title: "new", addedAt: Date(timeIntervalSinceReferenceDate: 9)), at: 0)
        try JSONEncoder().encode(old).write(to: fileURL)

        let updated = BookmarkStore(url: fileURL)
        let atTop = await titles(updated, in: top)
        let inFolder = await titles(updated, in: "f")
        XCTAssertEqual(atTop, ["new", "b", "d"])
        XCTAssertEqual(inFolder, ["a"])
    }

    // MARK: Folders and order

    func testHomeKeepsTheNewestWhateverTheFolderAndOrder() async throws {
        let store = try await store(["a", "b", "c", "d"], inFolder: ["a", "b"])
        let ordered = await store.order(pages: [key("d"), key("c")], in: top)
        XCTAssertTrue(ordered)
        XCTAssertEqual(store.homeSnapshot()?.map(\.title), ["a", "b", "c", "d"])
    }

    func testAnOrderByHandIsKeptAndANewBookmarkComesOnTop() async throws {
        let store = try await store(["a", "b", "c", "d"], inFolder: ["a", "b"])
        let atTop = await store.order(pages: [key("d"), key("c")], in: top)
        let inFolder = await store.order(pages: [key("b"), key("a")], in: "f")
        XCTAssertTrue(atTop && inFolder)
        _ = await store.add(url: URL(string: key("new"))!, title: "new")
        let reloaded = BookmarkStore(url: fileURL)
        let topRows = await titles(reloaded, in: top)
        let folderRows = await titles(reloaded, in: "f")
        XCTAssertEqual(topRows, ["new", "d", "c"])
        XCTAssertEqual(folderRows, ["b", "a"])

        // A list drawn before "new" was saved does not name it: it stays above.
        _ = await store.order(pages: [key("c"), key("d")], in: top)
        let afterwards = await titles(store, in: top)
        XCTAssertEqual(afterwards, ["new", "c", "d"])
    }

    func testFoldersNestMoveAndKeepTheirOrder() async throws {
        let store = try await store(["a", "b"], inFolder: ["a"])
        _ = await store.addFolder(name: " G\n2 ", in: top, id: "g")
        _ = await store.addFolder(name: "Inner", in: "f", id: "inner")
        _ = await store.edit(url: key("b"), address: key("b"), title: "b", folder: "inner")
        let ordered = await store.order(folders: ["g", "f"], in: top)
        XCTAssertTrue(ordered)
        var loaded = await BookmarkStore(url: fileURL).tree()
        var tree = try XCTUnwrap(loaded)
        XCTAssertEqual(tree.folders(in: top).map(\.name), ["G 2", "F"])
        XCTAssertEqual(tree.outline().map(\.id), ["g", "f", "inner"])
        XCTAssertEqual(tree.outline(excluding: "f").map(\.id), ["g"])
        XCTAssertEqual(tree.count(in: "f"), 2, "The count includes the folders inside.")
        XCTAssertEqual(tree.depth(of: "inner"), 2)

        let moved = await store.editFolder("inner", name: "Moved", parent: "g")
        XCTAssertEqual(moved, .saved)
        loaded = await store.tree()
        tree = try XCTUnwrap(loaded)
        XCTAssertEqual(tree.folders(in: "g").map(\.name), ["Moved"])
        XCTAssertEqual(tree.bookmarks(in: "inner").map(\.title), ["b"])
    }

    func testAFolderIsRefusedInsideItselfWithoutANameAndTooDeep() async throws {
        let store = try await store([])
        _ = await store.addFolder(name: "Inner", in: "f", id: "2")
        let loop = await store.editFolder("f", name: "F", parent: "2")
        let blank = await store.addFolder(name: " \n ", in: top)
        XCTAssertEqual([loop, blank], [.invalid, .invalid])
        for depth in 3...BookmarkFolder.maximumDepth {
            let made = await store.addFolder(name: "\(depth)", in: "\(depth - 1)", id: "\(depth)")
            XCTAssertEqual(made, .saved)
        }
        let tooDeep = await store.addFolder(name: "x", in: "\(BookmarkFolder.maximumDepth)")
        _ = await store.addFolder(name: "Other", in: top, id: "other")
        let pushedDown = await store.editFolder("f", name: "F", parent: "other")
        XCTAssertEqual([tooDeep, pushedDown], [.full, .full])
        let tree = await store.tree()
        XCTAssertEqual(tree?.folder("f")?.parent, top)
    }

    func testDeletingAFolderDeletesWhatIsInItAndNothingElse() async throws {
        let store = try await store(["a", "b", "c", "d"], inFolder: ["a"])
        _ = await store.addFolder(name: "Inner", in: "f", id: "inner")
        _ = await store.edit(url: key("b"), address: key("b"), title: "b", folder: "inner")
        let removed = await store.removeFolder("f")
        XCTAssertTrue(removed)
        let reloaded = await BookmarkStore(url: fileURL).tree()
        XCTAssertEqual(reloaded?.bookmarks.map(\.title), ["c", "d"])
        XCTAssertEqual(reloaded?.folders, [])
    }

    func testAFailedWriteChangesNothing() async throws {
        let store = try await store(["a", "b"], inFolder: ["a"])
        let before = await store.tree()
        try FileManager.default.setAttributes([.posixPermissions: 0o500], ofItemAtPath: directory.path)
        let removed = await store.removeFolder("f")
        let edited = await store.edit(url: key("a"), address: "https://x.example/", title: "x", folder: top)
        let ordered = await store.order(pages: [key("a")], in: top)
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: directory.path)
        XCTAssertFalse(removed || ordered)
        XCTAssertEqual(edited, .failed)
        let live = await store.tree()
        let reloaded = await BookmarkStore(url: fileURL).tree()
        XCTAssertEqual(live, before)
        XCTAssertEqual(reloaded, before)
    }

    /// The folders are written and the bookmarks are not (a folder stands where that file should go): the folders go back.
    func testAFailedSecondWritePutsTheFoldersBack() async throws {
        let store = try await store(["a", "b"], inFolder: ["a"])
        let before = await store.tree()
        try FileManager.default.removeItem(at: fileURL)
        try FileManager.default.createDirectory(at: fileURL.appendingPathComponent("x"), withIntermediateDirectories: true)
        let removed = await store.removeFolder("f")
        XCTAssertFalse(removed)
        let live = await store.tree()
        XCTAssertEqual(live, before)
        let written = try JSONDecoder().decode(BookmarkLayout.self, from: Data(contentsOf: layoutURL))
        XCTAssertEqual(written.folders.map(\.id), ["f"])
        XCTAssertEqual(written.pages["f"], [key("a")])
    }

    func testABrokenFolderFileKeepsEveryBookmarkAndAnUnreadableOneIsLeftAlone() async throws {
        try seed(["a", "b"])
        try Data("not json".utf8).write(to: layoutURL)
        let shown = await titles(BookmarkStore(url: fileURL), in: top)
        XCTAssertEqual(shown, ["a", "b"])
        XCTAssertEqual(try Data(contentsOf: layoutURL.appendingPathExtension("corrupt")), Data("not json".utf8))

        try FileManager.default.createDirectory(at: layoutURL, withIntermediateDirectories: false)
        let store = BookmarkStore(url: fileURL)
        let tree = await store.tree()
        let made = await store.addFolder(name: "x", in: top)
        XCTAssertNil(tree)
        XCTAssertEqual(made, .failed)
    }

    func testAnUnsoundFolderFileIsRepaired() async throws {
        try seed(["a", "b", "c", "d"])
        let folders = [("1", "gone"), ("2", "3"), ("3", "2"), ("1", ""), ("", "1")]
        try JSONSerialization.data(withJSONObject: [
            "version": 1,
            "folders": folders.map { ["id": $0.0, "name": "n\($0.0)", "parent": $0.1] },
            "pages": ["1": [key("a"), key("a"), key("none")], "2": [key("a"), key("b")], "gone": [key("c")]],
        ] as [String: Any]).write(to: layoutURL)
        let loaded = await BookmarkStore(url: fileURL).tree()
        let tree = try XCTUnwrap(loaded)
        XCTAssertEqual(Set(tree.outline().map(\.id)), ["1", "2", "3"], "Each folder once, and all can be reached.")
        XCTAssertEqual(tree.bookmarks(in: "1").map(\.title), ["a"])
        XCTAssertEqual(tree.bookmarks(in: "2").map(\.title), ["b"])
        XCTAssertEqual(tree.bookmarks(in: top).map(\.title), ["c", "d"])
    }

    // MARK: Editing and search

    func testEditChangesAddressAndTitleAndKeepsPlaceAndDate() async throws {
        let store = try await store(["a", "b", "c"], inFolder: ["a", "b"])
        let dates = await store.list()?.map(\.addedAt)
        let saved = await store.edit(url: key("b"), address: " other.example/x#part ", title: "  New ", folder: "f")
        XCTAssertEqual(saved, .saved)
        let reloaded = await BookmarkStore(url: fileURL).tree()
        XCTAssertEqual(reloaded?.bookmarks.map(\.url), [key("a"), "https://other.example/x", key("c")])
        XCTAssertEqual(reloaded?.bookmarks.map(\.addedAt), dates)
        XCTAssertEqual(reloaded?.bookmarks(in: "f").map(\.title), ["a", "New"])
    }

    func testEditRefusesATakenAddressAndWhatIsNoWebPage() async throws {
        let store = try await store(["a", "b"])
        let taken = await store.edit(url: key("a"), address: key("b"), title: "a", folder: top)
        XCTAssertEqual(taken, .exists)
        for address in ["", "two words", "javascript:alert(1)", "javascript://x/%0aalert(1)", "file:///etc/hosts", "about:blank", "mailto:a@b.example", "https://"] {
            let result = await store.edit(url: key("a"), address: address, title: "a", folder: top)
            XCTAssertEqual(result, .invalid, address)
        }
        let shown = await titles(store, in: top)
        XCTAssertEqual(shown, ["a", "b"])
    }

    func testSearchFindsEveryWordInTitleOrAddressAndFoldersByName() async throws {
        let store = try await store(["bread", "soup"], inFolder: ["soup"])
        _ = await store.edit(url: key("bread"), address: key("bread"), title: "Crème Brûlée, 食譜", folder: "f")
        _ = await store.editFolder("f", name: "Recipes", parent: top)
        let byWords = await store.search("BRULEE bread.ex")
        XCTAssertEqual(byWords.bookmarks.map(\.url), [key("bread")])
        let chinese = await store.search("食譜")
        XCTAssertEqual(chinese.bookmarks.count, 1)
        let folder = await store.search("recip")
        XCTAssertEqual(folder.folders.map(\.id), ["f"])
        let nothing = await store.search("  ")
        XCTAssertTrue(nothing.bookmarks.isEmpty && nothing.folders.isEmpty)
    }

    // MARK: The list model

    @MainActor
    func testAMoveShowsAtOnceIsSavedAndIsTakenBackWhenItFails() async throws {
        try seed(["a", "b", "c"])
        var changes = 0
        let model = BookmarkListModel(store: BookmarkStore(url: fileURL), onChange: { changes += 1 })
        await model.load()
        await model.moveBookmarks(in: top, from: IndexSet(integer: 0), to: 3)
        XCTAssertEqual(model.bookmarks(in: top).map(\.title), ["b", "c", "a"])
        XCTAssertEqual(changes, 1)
        try FileManager.default.setAttributes([.posixPermissions: 0o500], ofItemAtPath: directory.path)
        await model.moveBookmarks(in: top, from: IndexSet(integer: 0), to: 3)
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: directory.path)
        XCTAssertEqual(model.bookmarks(in: top).map(\.title), ["b", "c", "a"])
        XCTAssertTrue(model.changeFailed)
        let saved = await titles(BookmarkStore(url: fileURL), in: top)
        XCTAssertEqual(saved, ["b", "c", "a"])
    }
}
