import WebKit
import XCTest
@testable import WukongMind

@MainActor
final class PageShareItemsTests: XCTestCase {
    private let url = URL(string: "https://example.com/a")!

    func testItemsCarryURLTitleAndWebView() throws {
        let webView = WKWebView()
        let items = PageShareItems.make(url: url, title: "  Example  ", webView: webView)
        XCTAssertEqual(items.count, 2)
        let link = try XCTUnwrap(items[0] as? PageShareLink)
        XCTAssertEqual(link.url, url)
        XCTAssertEqual(link.title, "Example")
        XCTAssertTrue(items[1] as AnyObject === webView)
        let controller = UIActivityViewController(activityItems: items, applicationActivities: nil)
        XCTAssertEqual(link.activityViewController(controller, itemForActivityType: nil) as? URL, url)
        XCTAssertEqual(link.activityViewController(controller, subjectForActivityType: nil), "Example")
        XCTAssertEqual(link.activityViewControllerLinkMetadata(controller)?.title, "Example")
    }

    func testAppNamePlaceholderTitleIsDropped() {
        let items = PageShareItems.make(url: url, title: ForumBrowserModel.defaultPageTitle, webView: nil)
        XCTAssertNil((items[0] as? PageShareLink)?.title)
    }

    func testNoWebViewAndBlankTitle() throws {
        let items = PageShareItems.make(url: url, title: "   ", webView: nil)
        XCTAssertEqual(items.count, 1)
        XCTAssertNil((items[0] as? PageShareLink)?.title)
    }

    func testPDFShareSheetExcludesPrintAndReportsFinish() {
        var finished = false
        let controller = PageShareSheet.controller(items: [URL(fileURLWithPath: "/tmp/a.pdf")], excluded: [.print], onFinish: { finished = true })
        XCTAssertEqual(controller.excludedActivityTypes, [.print])
        controller.completionWithItemsHandler?(nil, false, nil, nil)
        XCTAssertTrue(finished)
    }
}
