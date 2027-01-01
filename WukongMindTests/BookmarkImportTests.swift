import XCTest
#if canImport(WukongMind)
@testable import WukongMind
#endif

/// Import of bookmark files: the HTML of each browser, Safari's ZIP, hostile files, and what the store makes of them.
final class BookmarkImportTests: XCTestCase {
    private var directory: URL!
    private var fileURL: URL { directory.appendingPathComponent("bookmarks.json") }
    private static let head = "<!DOCTYPE NETSCAPE-Bookmark-file-1>\n"

    override func setUpWithError() throws {
        directory = FileManager.default.temporaryDirectory.appendingPathComponent("BookmarkImportTests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    }

    override func tearDownWithError() throws {
        try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: directory.path)
        try? FileManager.default.removeItem(at: directory)
    }

    private func read(_ html: String) throws -> BookmarkFileContent {
        try XCTUnwrap(BookmarkHTMLReader.read(Data((Self.head + html).utf8)))
    }

    /// "Folder/Inner: title" for each page.
    private func lines(_ content: BookmarkFileContent) -> [String] {
        content.pages.map { page in
            var path: [String] = [], next = page.folder
            while let index = next { path.insert(content.folders[index].name, at: 0); next = content.folders[index].parent }
            return path.joined(separator: "/") + ": " + page.title
        }
    }

    // MARK: The HTML file

    func testReadsSafarisFile() throws {
        let content = try read("""
        \t<HTML>
        \t<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">
        \t<Title>Bookmarks</Title>
        \t<H1>Bookmarks</H1>
        \t<DT><H3 FOLDED>Favorites</H3>
        \t<DL><p>
        \t\t<DT><A HREF="https://www.apple.com/">Apple</A>
        \t\t<DT><H3 FOLDED>食谱</H3>
        \t\t<DL><p>
        \t\t\t<DT><A HREF="https://example.com/soup?a=1&amp;b=2#top">Soup &amp; &quot;bread&quot; &#39;&#x6c64;&#39; &unknown; &</A>
        \t\t</DL><p>
        \t</DL><p>
        \t<DT><A HREF="https://example.org/loose">Loose</A>
        \t<DT><H3 id="com.apple.ReadingList">Reading List</H3>
        \t<DL><p>
        \t\t<DT><A HREF="https://example.org/later">Later</A>
        \t</DL><p>
        \t</HTML>
        """)
        XCTAssertEqual(lines(content), ["Favorites: Apple", "Favorites/食谱: Soup & \"bread\" '汤' &unknown; &", ": Loose", "Reading List: Later"])
        XCTAssertEqual(content.pages[1].url, "https://example.com/soup?a=1&b=2")
        XCTAssertNil(content.pages[0].addedAt)
    }

    func testReadsChromesAndFirefoxsFile() throws {
        let content = try read("""
        <!-- This is an automatically generated file. <DT><A HREF="https://comment.example/">no</A> -->
        <TITLE>Bookmarks</TITLE>
        <H1>Bookmarks</H1>
        <DL><p>
            <DT><H3 ADD_DATE="1700000000" PERSONAL_TOOLBAR_FOLDER="true">Bookmarks bar</H3>
            <DL><p>
                <DT><A HREF="https://a.example/x" ADD_DATE="1700000000" ICON="data:image/png;base64,AA>BB=">A</A>
                <DT><A ICON_URI='https://b.example/i' ADD_DATE='1700000001000000' href=https://b.example/y>B</A>
                <DD>A description with a <b>tag</b>
            </DL><p>
            <HR>
            <DT><H3>Other bookmarks</H3>
            <DL><p>
            </DL><p>
            <DT><A HREF="https://c.example/">C</A>
        </DL>
        """)
        XCTAssertEqual(lines(content), ["Bookmarks bar: A", "Bookmarks bar: B", ": C"])
        XCTAssertEqual(content.pages.map(\.addedAt), [Date(timeIntervalSince1970: 1_700_000_000), Date(timeIntervalSince1970: 1_700_000_001), nil])
    }

    func testTakesOnlyWebPagesAndRunsNothing() throws {
        let addresses = ["javascript:alert(1)", "JavaScript://x.example/%0aalert(1)", "file:///etc/passwd", "data:text/html,x", "about:blank",
                         "place:sort=8", "https://", "", "https://" + String(repeating: "a", count: 9_000)]
        let html = "<script>'<A HREF=\"https://script.example/\">no</A>'</script>"
            + addresses.map { "<DT><A HREF=\"\($0)\">x</A>" }.joined() + "<DT><A HREF=\" HTTP://ok.example/p \"><script>x</script>ok</A>"
        let content = try read(html)
        XCTAssertEqual(content.pages.map(\.url).map { $0.lowercased() }, ["http://ok.example/p"])
        XCTAssertEqual(content.notPages, addresses.count)
    }

    func testABrokenOrHostileFileEndsAndKeepsWhatItCan() throws {
        for tail in ["<", "<A", "<A HREF", "<A HREF=", "<A HREF=\"https://x", "<H3>open", "<!--", "<script>", "</DL></DL></DL>", "&#xFFFFFFFF;", "&#"] {
            let content = try read("<DT><A HREF=\"https://a.example/\">A</A>" + tail)
            XCTAssertEqual(content.pages.first?.title, "A", tail)
        }
        for date in ["inf", "-inf", "nan", "1e999", "1e5", "-5", "0", "", "x"] {
            let content = try read("<A HREF=\"https://a.example/\" ADD_DATE=\"\(date)\">A</A>")
            XCTAssertEqual(content.pages.count, 1, date)
            XCTAssertNil(content.pages.first?.addedAt, date)
        }
        XCTAssertNotNil(try read("<A HREF=\"https://a.example/\" ADD_DATE=\"\(String(repeating: "9", count: 400))\">A</A>").pages.first?.addedAt)
        // Far deeper than is kept: the pages land in the deepest folder, and what follows is at the top again.
        let levels = 20_000
        let deep = try read(String(repeating: "<H3>f</H3><DL>", count: levels) + "<A HREF=\"https://deep.example/\">deep</A>"
            + String(repeating: "</DL>", count: levels) + "<A HREF=\"https://top.example/\">top</A>")
        XCTAssertEqual(lines(deep), [Array(repeating: "f", count: BookmarkFolder.maximumDepth).joined(separator: "/") + ": deep", ": top"])
        let many = try read((0..<(BookmarkFolder.capacity + 5)).map { "<H3>\($0)</H3><DL><A HREF=\"https://a.example/\($0)\">x</A></DL>" }.joined())
        XCTAssertEqual(many.folders.count, BookmarkFolder.capacity)
        XCTAssertEqual(many.pages.count, BookmarkFolder.capacity + 5)
        XCTAssertNil(BookmarkHTMLReader.read(Data("<html><a href=\"https://a.example\">A page</a></html>".utf8)), "Any other web page is not a bookmark file.")
    }

    // MARK: Safari's ZIP

    private struct Packed {
        var name: String
        var content: Data
        var deflates = true
        /// What the list at the end says, when it lies.
        var statedSize: Int?
        var listedName: String?
        var flags = 0
    }

    private func number(_ value: Int, _ count: Int) -> Data { Data((0..<count).map { UInt8(truncatingIfNeeded: value >> (8 * $0)) }) }

    private func zip(_ files: [Packed]) throws -> (data: Data, ranges: [String: Range<Int>]) {
        var data = Data(), list = Data(), ranges: [String: Range<Int>] = [:]
        for file in files {
            let packed = file.deflates ? try (file.content as NSData).compressed(using: .zlib) as Data : file.content
            let offset = data.count, size = file.statedSize ?? file.content.count
            let common = number(file.flags, 2) + number(file.deflates ? 8 : 0, 2) + number(0, 8) + number(packed.count, 4) + number(size, 4)
            let name = Data(file.name.utf8), listed = Data((file.listedName ?? file.name).utf8)
            data += number(0x0403_4b50, 4) + number(20, 2) + common + number(name.count, 2) + number(0, 2) + name + packed
            ranges[file.name] = offset..<data.count
            list += number(0x0201_4b50, 4) + number(20, 2) + number(20, 2) + common + number(listed.count, 2) + number(0, 12) + number(offset, 4) + listed
        }
        let end = number(0x0605_4b50, 4) + number(0, 4) + number(files.count, 2) + number(files.count, 2) + number(list.count, 4) + number(data.count, 4) + number(0, 2)
        return (data + list + end, ranges)
    }

    private func bookmarkPage(_ name: String) -> Data { Data((Self.head + "<DT><A HREF=\"https://\(name).example/\">\(name)</A>").utf8) }

    private func read(_ archive: Data, log: ((Range<Int>) -> Void)? = nil) throws -> BookmarkImportFile.Picked {
        try BookmarkImportFile.read(size: archive.count) { offset, count in
            guard offset >= 0, count >= 0, offset <= archive.count else { throw CocoaError(.fileReadUnknown) }
            let range = offset..<min(offset + count, archive.count)
            log?(range)
            return archive.subdata(in: range)
        }
    }

    func testReadsTheBookmarksOfASafariZipAndNoByteOfTheSecrets() throws {
        let page = bookmarkPage("mine"), name = "Bookmarks.html"
        for deflates in [true, false] {
            // As small as an export can be: a wide read at the end of the archive would take in the secrets.
            let (archive, ranges) = try zip([
                Packed(name: "Passwords.csv", content: Data("secret".utf8)), Packed(name: name, content: page, deflates: deflates),
                Packed(name: "PaymentCards.json", content: Data("secret".utf8)),
            ])
            var reads: [Range<Int>] = []
            let picked = try read(archive) { reads.append($0) }
            XCTAssertEqual(picked.content.pages.map(\.title), ["mine"])
            XCTAssertTrue(picked.isZip)
            let html = try XCTUnwrap(ranges[name]), content = html.lowerBound + 30 + name.utf8.count
            let list = try XCTUnwrap(ranges["PaymentCards.json"]).upperBound, end = archive.count - 22
            XCTAssertEqual(reads, [0..<2, end..<archive.count, list..<end, html.lowerBound..<content, content..<html.upperBound],
                           "The mark of a ZIP, the end record, the list of files, then the HTML file's header and content.")

            // A comment hides the end record. The archive is refused, not searched.
            reads = []
            let commented = archive.dropLast(2) + number(5, 2) + Data("hello".utf8)
            XCTAssertThrowsError(try read(commented) { reads.append($0) }) { XCTAssertEqual($0 as? BookmarkImportFile.Failure, .unreadable) }
            XCTAssertEqual(reads, [0..<2, (commented.count - 22)..<commented.count])
        }
    }

    func testRefusesHostileZips() throws {
        func failure(_ archive: Data) -> BookmarkImportFile.Failure? {
            do { _ = try read(archive); return nil } catch { return error as? BookmarkImportFile.Failure }
        }
        let zeros = Data(count: BookmarkImportFile.maximumSize + 1)
        XCTAssertEqual(failure(try zip([Packed(name: "b.html", content: zeros)]).data), .tooLarge)
        XCTAssertEqual(failure(try zip([Packed(name: "b.html", content: zeros, statedSize: 100)]).data), .tooLarge, "A bomb that states a small size.")
        XCTAssertEqual(failure(try zip([Packed(name: "b.html", content: bookmarkPage("a"), statedSize: 5)]).data), .unreadable)
        XCTAssertEqual(failure(try zip([Packed(name: "Passwords.csv", content: bookmarkPage("a"), listedName: "b.html")]).data), .unreadable,
                       "The list points a harmless name at the passwords.")
        XCTAssertEqual(failure(try zip([Packed(name: "b.html", content: bookmarkPage("a"), flags: 1)]).data), .unreadable, "Encrypted.")
        XCTAssertEqual(failure(try zip([Packed(name: "Passwords.csv", content: bookmarkPage("a"))]).data), .noBookmarks)
        let good = try zip([Packed(name: "../../b.html", content: bookmarkPage("a"))]).data
        XCTAssertNil(failure(good), "A path in a name has no effect: nothing is unpacked to disk.")
        for length in stride(from: 2, to: good.count, by: 7) {
            XCTAssertNotNil(failure(good.prefix(length)), "Cut at \(length).")
        }
        // Any one byte changed may fail or not, but never crashes.
        for index in good.indices { var broken = good; broken[index] ^= 0xFF; _ = failure(broken) }
    }

    func testReadsAPickedFileFromDisk() throws {
        let html = directory.appendingPathComponent("b.html"), archive = directory.appendingPathComponent("s.zip")
        try bookmarkPage("disk").write(to: html)
        try zip([Packed(name: "Bookmarks.html", content: bookmarkPage("zipped"))]).data.write(to: archive)
        XCTAssertEqual(try BookmarkImportFile.read(html).content.pages.map(\.title), ["disk"])
        XCTAssertEqual(try BookmarkImportFile.read(archive).content.pages.map(\.title), ["zipped"])
        // A ZIP that iOS makes, which states its sizes after each file's content.
        let folder = directory.appendingPathComponent("Safari Export", isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        try bookmarkPage("system").write(to: folder.appendingPathComponent("书签.html"))
        try Data("secret".utf8).write(to: folder.appendingPathComponent("密码.csv"))
        var problem: NSError?, title: String?
        NSFileCoordinator().coordinate(readingItemAt: folder, options: .forUploading, error: &problem) {
            title = try? BookmarkImportFile.read($0).content.pages.first?.title
        }
        XCTAssertNil(problem)
        XCTAssertEqual(title, "system")
        XCTAssertThrowsError(try BookmarkImportFile.read(directory.appendingPathComponent("none.html"))) {
            XCTAssertEqual($0 as? BookmarkImportFile.Failure, .unreadable)
        }
    }

    // MARK: The store

    private let file = """
    <H3>Recipes</H3><DL><A HREF="https://a.example/soup" ADD_DATE="100">Soup</A><A HREF="https://a.example/soup#2">Soup again</A>
    <H3>Sweet</H3><DL><A HREF="https://a.example/cake" ADD_DATE="200">Cake</A></DL><H3>Empty</H3><DL></DL></DL>
    <A HREF="https://a.example/loose1">Loose 1</A><A HREF="https://a.example/loose2">Loose 2</A><A HREF="https://own.example/">Theirs</A>
    <A HREF="javascript:x">x</A>
    """

    func testThePreviewCountsWithoutWritingAndTheImportDoesWhatItSaid() async throws {
        let store = BookmarkStore(url: fileURL)
        for (index, name) in ["own", "own2", "own3"].enumerated() {
            _ = await store.add(url: URL(string: "https://\(name).example/")!, title: name, at: Date(timeIntervalSince1970: Double(index)))
        }
        let before = try Data(contentsOf: fileURL), content = try read(file)
        let preview = await store.importCounts(content)
        XCTAssertEqual(preview, BookmarkImportCounts(added: 4, folders: 2, known: 2, notPages: 1, leftOut: 0))
        XCTAssertEqual(try Data(contentsOf: fileURL), before)

        let counts = await store.importBookmarks(content)
        XCTAssertEqual(counts, preview)
        let loaded = await BookmarkStore(url: fileURL).tree()
        let tree = try XCTUnwrap(loaded)
        XCTAssertEqual(tree.bookmarks.prefix(3).map(\.title), ["own3", "own2", "own"], "Home goes on showing the person's own.")
        XCTAssertEqual(tree.bookmarks(in: BookmarkFolder.top).map(\.title), ["own3", "own2", "own", "Loose 1", "Loose 2"])
        let recipes = try XCTUnwrap(tree.folders(in: BookmarkFolder.top).first)
        XCTAssertEqual(tree.bookmarks(in: recipes.id).map(\.title), ["Soup"])
        XCTAssertEqual(tree.folders(in: recipes.id).map(\.name), ["Sweet"], "An empty folder is not made.")

        let again = await store.importBookmarks(content)
        XCTAssertEqual(again, BookmarkImportCounts(added: 0, folders: 0, known: 6, notPages: 1, leftOut: 0))
    }

    func testAnImportStopsAtTheLimitAndSaysWhatWasLeftOut() async throws {
        let saved = (0..<(BookmarkStore.capacity - 2)).map { Bookmark(url: "https://own.example/\($0)", title: "", addedAt: Date(timeIntervalSince1970: 1)) }
        try JSONEncoder().encode(saved).write(to: fileURL)
        let store = BookmarkStore(url: fileURL)
        let counts = await store.importBookmarks(try read(file))
        XCTAssertEqual(counts?.added, 2)
        XCTAssertEqual(counts?.leftOut, 3)
        let list = await store.list()
        XCTAssertEqual(list?.count, BookmarkStore.capacity)
    }

    /// Export, then import into an empty app: nothing is lost, also with the characters that HTML uses.
    func testAnExportedFileBringsEverythingBack() async throws {
        let store = BookmarkStore(url: fileURL)
        _ = await store.addFolder(name: "A & <b>", in: BookmarkFolder.top, id: "a")
        _ = await store.addFolder(name: "食谱", in: "a", id: "b")
        let pages = [("https://a.example/?q=1&amp;x=%22", "\"Soup\" &amp; <script>", "b"), ("https://b.example/", "", "a"), ("https://c.example/", "Two\nlines", BookmarkFolder.top)]
        for (index, page) in pages.enumerated() {
            _ = await store.add(url: URL(string: page.0)!, title: page.1, at: Date(timeIntervalSince1970: 100 + Double(index)))
            _ = await store.edit(url: page.0, address: page.0, title: page.1, folder: page.2)
        }
        let data = try await BookmarkExport(store: store).data()
        XCTAssertFalse(String(decoding: data, as: UTF8.self).contains("<script>"))
        let content = try XCTUnwrap(BookmarkHTMLReader.read(data))
        XCTAssertEqual(lines(content), ["A & <b>/食谱: \"Soup\" &amp; <script>", "A & <b>: ", ": Two lines"])
        XCTAssertEqual(content.pages.map(\.url), pages.map(\.0))
        XCTAssertEqual(content.pages.map { $0.addedAt?.timeIntervalSince1970 }, [100, 101, 102])
    }

    func testAnImportThatCannotBeWrittenAddsNothing() async throws {
        let store = BookmarkStore(url: fileURL)
        _ = await store.add(url: URL(string: "https://own.example/")!, title: "own")
        try FileManager.default.setAttributes([.posixPermissions: 0o500], ofItemAtPath: directory.path)
        let counts = await store.importBookmarks(try read(file))
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: directory.path)
        XCTAssertNil(counts)
        let tree = await store.tree()
        XCTAssertEqual(tree?.bookmarks.map(\.title), ["own"])
        XCTAssertEqual(tree?.folders, [])
    }
}
