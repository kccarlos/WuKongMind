import PDFKit
import WebKit
import XCTest
@testable import WukongMind

@MainActor
final class PagePDFTests: XCTestCase {
    private var base: URL!

    override func setUpWithError() throws {
        base = FileManager.default.temporaryDirectory.appendingPathComponent("PagePDFTests-\(UUID().uuidString)", isDirectory: true)
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: base)
    }

    // MARK: File name

    func testFileNameTable() {
        let cases: [(String?, String?, String)] = [
            ("Recipe", "example.com", "Recipe.pdf"),
            ("a/b:c", "example.com", "a b c.pdf"),
            ("  many   spaces\there ", "h", "many spaces here.pdf"),
            ("line\nbreak\u{7}bell", "h", "line break bell.pdf"),
            ("🍲 Dal 🍋", "h", "🍲 Dal 🍋.pdf"),
            ("", "example.com", "example.com.pdf"),
            (nil, "example.com", "example.com.pdf"),
            ("  ", "example.com", "example.com.pdf"),
            ("///", "example.com", "example.com.pdf"),
            ("..", "example.com", "example.com.pdf"),
            (".hidden", "h", "hidden.pdf"),
            (nil, nil, "Page.pdf"),
            (String(repeating: "x", count: 300), "h", String(repeating: "x", count: 80) + ".pdf")
        ]
        for (title, host, expected) in cases {
            XCTAssertEqual(PagePDFFile.fileName(title: title, host: host), expected, "\(title ?? "nil") / \(host ?? "nil")")
        }
    }

    // MARK: Temp file

    func testSecondSaveDoesNotFindTheFirstFile() throws {
        let first = try PagePDFFile.write(Data("one".utf8), name: "a.pdf", in: base)
        let second = try PagePDFFile.write(Data("two".utf8), name: "b.pdf", in: base)
        XCTAssertFalse(FileManager.default.fileExists(atPath: first.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: second.path))
    }

    func testCleanRemovesTheFolder() throws {
        _ = try PagePDFFile.write(Data("one".utf8), name: "a.pdf", in: base)
        PagePDFFile.clean(in: base)
        XCTAssertFalse(FileManager.default.fileExists(atPath: PagePDFFile.folder(in: base).path))
    }

    // MARK: Export state

    private struct FakeRenderer: PagePDFRenderer {
        var result: Result<Data, Error>
        var held: AsyncStream<Void>?
        func pdfData() async throws -> Data {
            // A task of its own, so cancelling the export does not end the wait.
            if let held { await Task.detached { for await _ in held {} }.value }
            return try result.get()
        }
    }

    private func wait(_ condition: @autoclosure () -> Bool, timeout: TimeInterval = 5) async {
        let end = Date().addingTimeInterval(timeout)
        while !condition(), Date() < end { try? await Task.sleep(for: .milliseconds(10)) }
    }

    func testSuccessSharesTheFileNamedAfterThePage() async {
        let export = PagePDFExport()
        export.start(renderer: FakeRenderer(result: .success(Data("%PDF".utf8))), title: "Dal", host: "h", base: base)
        await wait(export.shareURL != nil)
        XCTAssertEqual(export.shareURL?.lastPathComponent, "Dal.pdf")
        XCTAssertFalse(export.failed)
        XCTAssertFalse(export.showsPill)
    }

    func testFailureShowsTheAlertAndLeavesNoFile() async {
        struct Boom: Error {}
        let export = PagePDFExport()
        export.start(renderer: FakeRenderer(result: .failure(Boom())), title: "Dal", host: "h", base: base)
        await wait(export.failed)
        XCTAssertTrue(export.failed)
        XCTAssertNil(export.shareURL)
        XCTAssertFalse(FileManager.default.fileExists(atPath: PagePDFFile.folder(in: base).path))
    }

    func testPillAppearsOnlyAfterTheDelayAndCancelHidesItAndLeavesNoFile() async {
        let export = PagePDFExport()
        // Held until after Cancel, and deaf to cancellation, so the data really does arrive late.
        let (held, release) = AsyncStream<Void>.makeStream()
        let renderer = FakeRenderer(result: .success(Data("%PDF".utf8)), held: held)
        export.start(renderer: renderer, title: "Dal", host: "h", pillDelay: .milliseconds(200), base: base)
        let work = export.task
        XCTAssertFalse(export.showsPill)
        await wait(export.showsPill)
        XCTAssertTrue(export.showsPill)
        export.cancel()
        XCTAssertFalse(export.showsPill)
        release.finish()
        await work?.value
        XCTAssertNil(export.shareURL)
        XCTAssertFalse(export.failed)
        XCTAssertFalse(FileManager.default.fileExists(atPath: PagePDFFile.folder(in: base).path))
    }

    func testFastExportNeverShowsThePill() async {
        let export = PagePDFExport()
        var sawPill = false
        let watcher = export.$showsPill.sink { sawPill = sawPill || $0 }
        export.start(renderer: FakeRenderer(result: .success(Data("%PDF".utf8))), title: "Dal", host: "h", pillDelay: .milliseconds(300), base: base)
        await wait(export.shareURL != nil)
        try? await Task.sleep(for: .milliseconds(400))
        XCTAssertFalse(sawPill)
        watcher.cancel()
    }

    // MARK: The real thing

    private final class Loader: NSObject, WKNavigationDelegate {
        var done: CheckedContinuation<Void, Never>?
        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { done?.resume(); done = nil }
    }

    func testRealWebViewMakesOneValidPageWithTheFixtureText() async throws {
        let webView = WKWebView(frame: CGRect(x: 0, y: 0, width: 390, height: 844))
        let loader = Loader()
        webView.navigationDelegate = loader
        let body = (1...200).map { "<p>Line \($0) of the fixture page</p>" }.joined()
        await withCheckedContinuation { continuation in
            loader.done = continuation
            webView.loadHTMLString("<html><body><h1>Red lentil dal fixture</h1>\(body)</body></html>", baseURL: nil)
        }
        let data = try await webView.pdfData()
        let url = try PagePDFFile.write(data, name: "fixture.pdf", in: base)
        let written = try Data(contentsOf: url)
        XCTAssertEqual(written.prefix(4), Data("%PDF".utf8))
        let document = try XCTUnwrap(PDFDocument(url: url))
        XCTAssertEqual(document.pageCount, 1, "One tall page, not paginated.")
        let text = document.string ?? ""
        XCTAssertTrue(text.contains("Red lentil dal fixture"))
        XCTAssertTrue(text.contains("Line 200 of the fixture page"))
    }
}
