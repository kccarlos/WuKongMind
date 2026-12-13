import XCTest
@testable import WukongMind

/// The browser menu's site row: the page's host, or no row.
final class ForumMenuHeaderTests: XCTestCase {
    func testPlainHostIsTheNormalizedHostOrNothing() {
        XCTAssertEqual(ForumMenuHeader.plainHost(URL(string: "https://www.bbc.com/news")), "bbc.com")
        XCTAssertNil(ForumMenuHeader.plainHost(nil))
        // A host the submenu's rows can't use (an IPv6 literal) gets no site row, so no empty submenu.
        XCTAssertNil(ForumMenuHeader.plainHost(URL(string: "http://[::1]:8000/")))
    }
}
