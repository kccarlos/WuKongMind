import XCTest

/// Settings › Data & privacy › Import Bookmarks, with a ZIP as Safari exports it. The system's file picker is left out.
final class BookmarkImportUITests: DCUITestCase {
    func testImportsASafariZipAfterAPreviewAndAsksToDeleteIt() throws {
        try requireSharedFileSystem()
        let work = URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("import-\(UUID().uuidString)", isDirectory: true)
        let folder = work.appendingPathComponent("Safari Export", isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: work) }
        try Data("""
        <!DOCTYPE NETSCAPE-Bookmark-file-1>
        <DT><H3>Favorites</H3><DL><p><DT><A HREF="https://a.example/soup">Soup</A><DT><A HREF="https://a.example/cake">Cake</A></DL><p>
        <DT><A HREF="https://own.example/page">Known</A><DT><A HREF="javascript:alert(1)">Script</A>
        """.utf8).write(to: folder.appendingPathComponent("Bookmarks.html"))
        try Data("Title,URL,Username,Password".utf8).write(to: folder.appendingPathComponent("Passwords.csv"))
        let zip = work.appendingPathComponent("export.zip"), file = work.appendingPathComponent("bookmarks.json")
        var problem: NSError?
        NSFileCoordinator().coordinate(readingItemAt: folder, options: .forUploading, error: &problem) { try? FileManager.default.copyItem(at: $0, to: zip) }
        try JSONSerialization.data(withJSONObject: [["url": "https://own.example/page", "title": "Own", "addedAt": 1.0] as [String: Any]]).write(to: file)

        let app = launch(["-dc-sample", "-dc-panel-settings", "-dc-no-forum-icons", "-dc-bookmarks-file", file.path, "-dc-import-bookmarks", zip.path])
        XCTAssertTrue(any(app, "settingsRoot").waitForExistence(timeout: 20), "Settings did not open.")
        let data = app.buttons["settingsRow-data"]
        XCTAssertTrue(reveal(data, in: app))
        data.tap()
        let row = app.buttons["importBookmarksRow"]
        XCTAssertTrue(app.navigationBars["Data & privacy"].waitForExistence(timeout: 10))
        XCTAssertTrue(reveal(row, in: app))
        row.tap()
        let choose = app.buttons["bookmarkImportChoose"]
        XCTAssertTrue(app.navigationBars["Import Bookmarks"].waitForExistence(timeout: 10))
        XCTAssertTrue(reveal(choose, in: app))
        choose.tap()

        let confirm = app.buttons["bookmarkImportConfirm"]
        XCTAssertTrue(confirm.waitForExistence(timeout: 10), "No preview.")
        XCTAssertEqual(confirm.label, "Import 2 Bookmarks")
        XCTAssertTrue(any(app, "bookmarkImport-known").exists, "The preview does not say what is skipped.")
        XCTAssertTrue(any(app, "bookmarkImport-notPages").exists)
        let before = try Data(contentsOf: file)
        XCTAssertFalse(String(decoding: before, as: UTF8.self).contains("soup"), "Written before the person agreed.")
        confirm.tap()

        XCTAssertTrue(any(app, "bookmarkImportDone").waitForExistence(timeout: 10))
        XCTAssertTrue(any(app, "bookmarkImportZipWarning").exists, "Nothing says to delete the ZIP.")
        app.buttons["bookmarkImportShow"].tap()
        XCTAssertTrue(app.buttons["bookmarkFolder-Favorites"].waitForExistence(timeout: 10), "The list does not show the imported folder.")
        XCTAssertTrue(app.buttons["bookmarkRow-https://own.example/page"].exists)
    }

    func testExportOpensTheShareSheet() throws {
        let app = launch(["-dc-sample", "-dc-panel-settings", "-dc-no-forum-icons", "-dc-seed-bookmarks", "3"])
        XCTAssertTrue(any(app, "settingsRoot").waitForExistence(timeout: 20), "Settings did not open.")
        let data = app.buttons["settingsRow-data"]
        XCTAssertTrue(reveal(data, in: app))
        data.tap()
        XCTAssertTrue(app.navigationBars["Data & privacy"].waitForExistence(timeout: 10))
        let export = app.buttons["exportBookmarksRow"]
        XCTAssertTrue(reveal(export, in: app))
        XCTAssertTrue(wait(timeout: 10) { export.isEnabled }, "Export is off although there are bookmarks.")
        export.tap()
        XCTAssertTrue(app.otherElements["ActivityListView"].waitForExistence(timeout: 20), "No share sheet.")
    }
}
