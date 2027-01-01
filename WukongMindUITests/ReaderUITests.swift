import UIKit
import XCTest

/// Reader from the page menu, on an article of a loopback site. What it takes from a page and that a hostile page runs
/// nothing: `PageReaderTests`. Ask in the Reader: `SelectedTextUITests`.
final class ReaderUITests: DCUITestCase {
    private func open(_ server: FixtureWordPressServer) throws -> XCUIApplication {
        try server.start()
        let app = launch(["-dc-open", server.storyURL] + ReaderFixture.look)
        openReader(in: app)
        return app
    }

    func testReaderShowsTheArticleAloneAndClosesToThePageWithoutALoad() throws {
        let server = FixtureWordPressServer()
        defer { server.stop() }
        let app = try open(server)
        let text = readerText(ReaderFixture.lastLine, in: app)
        XCTAssertTrue(waitOrDump(text, timeout: Self.webKitLimit, in: app), "The article is not in the Reader.")
        let around = app.webViews.staticTexts[ReaderFixture.siteLine].firstMatch
        XCTAssertTrue(waitForGone(around, timeout: 10), "The page around the article is still there.")
        capture("reader")

        let height = text.frame.height
        any(app, "readerStyle").tap()
        let larger = app.buttons["Larger text"]
        XCTAssertTrue(waitOrDump(larger, timeout: 10, in: app), "The Reader menu has no text size.")
        XCTAssertTrue(app.buttons["Sepia"].exists && app.buttons["Georgia"].exists, "The Reader menu lacks backgrounds or fonts.")
        capture("reader-look")
        larger.tap()
        // Beside the menu, which stays open for more taps.
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.1, dy: 0.8)).tap()
        XCTAssertTrue(waitForGone(larger, timeout: 10), "The Reader menu did not close.")
        XCTAssertTrue(wait(timeout: 15) { text.frame.height > height }, "The text did not grow.")

        any(app, "readerClose").tap()
        XCTAssertTrue(waitForGone(any(app, "readerControls"), timeout: 10), "The Reader did not close.")
        XCTAssertTrue(waitOrDump(around, timeout: 15, in: app), "The page is not back.")
        let asked = server.requests.map(\.path)
        XCTAssertEqual(asked.filter { $0 == ReaderFixture.path }.count, 1, "The page was asked for again.")
        XCTAssertEqual(asked.filter { $0 == ReaderFixture.pixelPath }.count, 1, "The Reader asked for the page's pixel.")
    }

    func testFindLooksInTheReaderAlone() throws {
        let server = FixtureWordPressServer()
        defer { server.stop() }
        let app = try open(server)
        openForumMenu(in: app)
        let find = app.buttons["forumMenuFind"]
        XCTAssertTrue(waitOrDump(find, timeout: 15, in: app))
        find.tap()
        let field = app.searchFields.firstMatch
        XCTAssertTrue(waitOrDump(field, timeout: Self.webKitLimit, in: app), "The find bar did not open.")
        // On the page it stands twice: in the article and around it.
        field.typeText(ReaderFixture.repeatedWord)
        let found = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "1 of 1")).firstMatch
        XCTAssertTrue(waitOrDump(found, timeout: Self.webKitLimit, in: app), "Find did not look in the Reader alone.")
    }

    func testASwipeFromTheEdgeClosesTheReaderAndALinkOpensItsPage() throws {
        let server = FixtureWordPressServer()
        defer { server.stop() }
        let app = try open(server)
        app.coordinate(withNormalizedOffset: CGVector(dx: 0, dy: 0.5)).press(
            forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.8, dy: 0.5)),
            withVelocity: .fast, thenHoldForDuration: 0
        )
        XCTAssertTrue(waitForGone(any(app, "readerControls"), timeout: 10), "The swipe did not close the Reader.")
        openReader(in: app)
        let link = app.webViews["readerPage"].links[ReaderFixture.link].firstMatch
        XCTAssertTrue(waitForHittable(link, timeout: 15), "The link is not in the Reader.")
        link.tap()
        XCTAssertTrue(waitOrDump(app.webViews.staticTexts[ReaderFixture.nextLine].firstMatch, timeout: Self.webKitLimit, in: app), "The link did not open.")
        XCTAssertFalse(any(app, "readerControls").exists, "The Reader stayed over another page.")
    }

    func testAPictureInALinkOpensItsAddress() throws {
        let server = FixtureWordPressServer()
        defer { server.stop() }
        let app = try open(server)
        let picture = app.webViews["readerPage"].images[ReaderFixture.pictureName].firstMatch
        XCTAssertTrue(waitForHittable(picture, timeout: Self.webKitLimit), "The picture is not in the Reader.")
        picture.tap()
        XCTAssertTrue(waitOrDump(app.webViews.staticTexts[ReaderFixture.nextLine].firstMatch, timeout: Self.webKitLimit, in: app), "The picture's address did not open.")
    }
}

extension DCUITestCase {
    /// On `ReaderFixture`'s story: Show Reader in the page menu.
    func openReader(in app: XCUIApplication) {
        XCTAssertTrue(waitOrDump(app.webViews.staticTexts[ReaderFixture.siteLine].firstMatch, timeout: Self.webKitLimit, in: app), "The page did not show.")
        openForumMenu(in: app)
        let row = app.buttons["forumMenuReader"]
        XCTAssertTrue(waitOrDump(row, timeout: 15, in: app), "The menu has no Reader row on an article.")
        row.tap()
        XCTAssertTrue(waitOrDump(any(app, "readerControls"), timeout: 15, in: app), "The Reader did not open.")
    }

    /// A text of the Reader, not the same text in the page under it.
    func readerText(_ text: String, in app: XCUIApplication) -> XCUIElement {
        app.webViews["readerPage"].staticTexts[text].firstMatch
    }
}

/// An article with a page around it, a picture, a tracking pixel and a link.
enum ReaderFixture {
    static let path = "/story/", nextPath = "/story/next/", picturePath = "/story/harbour.png", pixelPath = "/story/pixel.png"
    static let siteLine = "Site menu", link = "the harbour map", pictureName = "The harbour wall", nextLine = "This is the harbour map.", repeatedWord = "lighthouse"
    /// The look of a new install, whatever an earlier test has chosen.
    static let look = ["-reader.background", "automatic", "-reader.font", "system", "-reader.size", "2"]
    /// On the first screen of the Reader in that look.
    static let heading = "What the wall remembers"
    static let lastLine = "When the water comes back, nobody looks up. It was always going to."

    static let page = """
    <!doctype html><html lang="en"><head><meta charset="utf-8"><title>The harbour at low tide | Fixture News</title>
    <meta name="viewport" content="width=device-width, initial-scale=1"><meta name="author" content="Ada Stone">
    <meta property="article:published_time" content="2026-12-30T08:00:00Z">
    <style>body{font:16px -apple-system;margin:0}nav,footer{background:#234;color:#fff;padding:14px}aside{background:#fd6;padding:18px;margin:12px}article{padding:12px}img{max-width:100%;height:auto}</style></head>
    <body><nav><p>Site menu</p></nav><aside>Subscribe today and see the lighthouse for free!</aside><article>
    <h1>The harbour at low tide</h1><figure><a href="\(nextPath)"><img src="\(picturePath)" width="720" height="400" alt="\(pictureName)"></a><figcaption>The wall, built in 1892.</figcaption></figure>
    <p>Twice a day the water leaves, and the boats lie down on their sides in the mud as if they had been told to rest. Nobody in the town finds this strange.</p>
    <p>On <a href="\(nextPath)">\(link)</a> the channel is a thin blue line. At low tide it is thinner still, and the pilots know every bend of it by the color of the sand.</p>
    <h2>\(heading)</h2>
    <p>The marks on the wall go back to the year it was built. The highest one is from a January storm, two hands above the door of the old lighthouse, and the children are still shown it on their first day of school.</p>
    <blockquote>The sea does not hurry. It only comes back.</blockquote>
    <p>Before noon the first ropes tighten, the hulls lift one after the other, and the harbour begins to sound like a harbour again, with engines, gulls and somebody calling for a lost glove.</p>
    <p>\(lastLine)</p><img src="\(pixelPath)" width="1" height="1" alt=""></article><footer>Fixture News, all rights reserved</footer></body></html>
    """

    static let nextPage = """
    <!doctype html><html lang="en"><head><meta charset="utf-8"><title>Map</title><meta name="viewport" content="width=device-width, initial-scale=1"></head>
    <body style="font: 17px -apple-system"><p>\(nextLine)</p></body></html>
    """

    /// Sky, sea and a wall; one pixel for the tracking pixel.
    static func picture(isPixel: Bool) -> Data {
        let size = isPixel ? CGSize(width: 1, height: 1) : CGSize(width: 720, height: 400)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        return UIGraphicsImageRenderer(size: size, format: format).pngData { context in
            for (color, top) in [(UIColor.systemTeal, 0.0), (.systemBlue, 0.55), (.brown, 0.8)] {
                color.setFill()
                context.fill(CGRect(x: 0, y: size.height * top, width: size.width, height: size.height))
            }
        }
    }
}
