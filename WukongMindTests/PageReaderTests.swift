import Combine
import UIKit
import WebKit
import XCTest
@testable import WukongMind

/// The Reader: what it takes from a page, what a hostile page can not do in it, and how it lives over the page.
@MainActor
final class PageReaderTests: XCTestCase {
    private let address = URL(string: "https://news.example.org/harbour/tides")!

    private func makeApp() -> AppModel {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: directory) }
        return AppModel(
            store: PersistentStore(fileURL: directory.appendingPathComponent("state.json"), keys: InMemoryProviderKeyStore()),
            cloudSync: CloudSyncController(transport: nil, files: nil, defaults: nil, schedulesAutomatically: false),
            spotlightIndex: FakeSpotlightIndex(),
            topicActivityDonor: FakeTopicActivityDonor()
        )
    }

    /// Puts a web view on a screen of ordinary size.
    private func put(_ webView: WKWebView) {
        guard webView.window == nil else { return }
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 390, height: 800))
        window.isHidden = false
        webView.frame = window.bounds
        window.addSubview(webView)
        addTeardownBlock { @MainActor in
            webView.removeFromSuperview()
            window.isHidden = true
        }
    }

    /// Loads `html` in the tab.
    private func open(_ html: String, in browser: ForumBrowserModel, at url: URL? = nil) async {
        put(browser.webView)
        let loaded = expectation(description: "loaded")
        browser.onDidFinishPageLoad = { loaded.fulfill() }
        browser.loadSamplePage("<!doctype html><meta name=viewport content='width=device-width, initial-scale=1'>" + html, at: url ?? address)
        await fulfillment(of: [loaded], timeout: 60)
        browser.onDidFinishPageLoad = nil
    }

    /// What the page answers to the check in the menu: nil for "no article".
    private func check(_ browser: ForumBrowserModel, full: Bool = false) async throws -> String? {
        try await browser.webView.callAsyncJavaScript(
            ReaderArticle.script, arguments: ["full": full], contentWorld: BrowseScript.world
        ) as? String
    }

    private func html(of browser: ForumBrowserModel) async throws -> String {
        let answer = try await check(browser, full: true)
        let article = try XCTUnwrap(answer.flatMap(ReaderArticle.parse), "No article.")
        return article.html(host: "news.example.org", style: ReaderStyle(), bodySize: 17, locale: Locale(identifier: "en_US"))
    }

    /// Opens the Reader and waits for its page.
    private func show(_ browser: ForumBrowserModel) async throws -> WKWebView {
        let shown = await browser.reader.show()
        XCTAssertTrue(shown)
        return try await loaded(browser.reader)
    }

    private func loaded(_ reader: PageReader) async throws -> WKWebView {
        let webView = try XCTUnwrap(reader.webView)
        put(webView)
        await wait(webView.publisher(for: \.isLoading)) { !$0 }
        return webView
    }

    private func wait<Value>(_ values: some Publisher<Value, Never>, until isRight: @escaping (Value) -> Bool) async {
        let reached = expectation(description: "reached")
        let watch = values.first(where: isRight).sink { _ in reached.fulfill() }
        await fulfillment(of: [reached], timeout: 60)
        watch.cancel()
    }

    private static let paragraph = "The tide turns twice a day, and the boats in the harbour wait for it, as they did a hundred years ago when the first wall was built of stone from the hill. "
    private static func text(_ count: Int) -> String { (1...count).map { "<p>Part \($0). \(paragraph)</p>" }.joined() }

    private static func picture(_ size: CGFloat) -> String {
        let image = UIGraphicsImageRenderer(size: CGSize(width: size, height: size)).image { context in
            UIColor.systemTeal.setFill()
            context.fill(CGRect(x: 0, y: 0, width: size, height: size))
        }
        return "data:image/png;base64," + image.pngData()!.base64EncodedString()
    }

    // MARK: What is taken

    func testTheArticleComesWithItsPartsAndWithoutThePageAroundIt() async throws {
        let browser = makeApp().browser
        await open("""
        <html lang="en"><head><title>Tides of the harbour | Example News</title><meta name="author" content="Ada Stone">
        <meta property="article:published_time" content="2026-12-30T08:00:00Z"></head><body>
        <header><nav><a href="/">Front page</a></nav></header><aside>Weather today</aside>
        <article><h1>Tides of the harbour</h1><img width="360" height="240" src="\(Self.picture(200))" alt="The wall">
        <div class="share-bar">Share on all networks</div>
        <div>\(Self.text(3))<h2 id="wall">The wall</h2><p>See <a href="/harbour/map">the <b>map</b></a> and <a href="#wall">above</a>.</p>
        <ol start="3"><li>First</li><li>Second<ul><li>Inner</li></ul></li></ol><blockquote>Old words</blockquote>
        <figure><a href="/full.png"><img width="360" height="240" src="\(Self.picture(120))" alt="Boats"></a></figure>
        <a href="/more" style="display:block">More boats</a><a href="/box"><h3>Box</h3><p>Words in it</p></a>
        <h3><a href="/part" style="display:block">A part</a></h3>
        <pre>a = 1\n  b = 2</pre><table><tr><th>Day</th><th>High</th></tr><tr><td>Mon</td><td>4 m</td></tr></table>
        <p hidden>Not for eyes</p><div hidden="until-found"><p>A folded part of the article.</p></div><p style="-webkit-text-security: disc">masked-1234</p>\(Self.text(2))</div>
        <div id="comments">\(Self.text(1)) a reader's comment</div></article><footer>Imprint</footer></body></html>
        """, in: browser)
        await wait(browser.reader.$isOffered) { $0 }
        let html = try await html(of: browser)
        for part in [
            "<h1>Tides of the harbour</h1>", "Ada Stone · December 30, 2026", "<html lang=\"en\"", "alt=\"The wall\"",
            "<h2 id=\"a-wall\">The wall</h2>", "<a href=\"https://news.example.org/harbour/map\">the <b>map</b></a>", "<a href=\"#a-wall\">above</a>",
            "<ol start=\"3\"><li>First</li><li><p>Second</p><ul><li>Inner</li></ul></li></ol>", "<blockquote>Old words</blockquote>",
            "a = 1\n  b = 2", "<tr><th>Day</th><th>High</th></tr><tr><td>Mon</td><td>4 m</td></tr>", "Part 3. ", "A folded part",
            "<figure><a href=\"https://news.example.org/full.png\"><img alt=\"Boats\"",
            "<p><a href=\"https://news.example.org/more\">More boats</a></p>",
            "<a href=\"https://news.example.org/box\"><h3>Box</h3><p>Words in it</p></a>",
            "<h3><a href=\"https://news.example.org/part\">A part</a></h3>"
        ] { XCTAssertTrue(html.contains(part), "\(part) is missing in \(html)") }
        XCTAssertEqual(html.components(separatedBy: "Tides of the harbour").count, 3, "The headline: in the title and once on the page.")
        for other in ["Front page", "Weather", "Share on", "reader's comment", "Imprint", "Not for eyes", "masked-1234"] {
            XCTAssertFalse(html.contains(other), other)
        }
    }

    func testOnlyPicturesThePageShowsOrWillShowAreTaken() async throws {
        let browser = makeApp().browser
        await open("""
        <title>Boats</title><article><h1>Boats</h1>\(Self.text(6))
        <p><img src="\(Self.picture(4))" alt="pixel"></p>
        <p><img data-src="/late.jpg" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" alt="late"></p>
        <p><img data-src="https://tracker.example.net/big.jpg" alt="foreign"></p>
        <p><img data-src="/dot.gif" width="1" height="1" alt="dot"></p></article>
        """, in: browser)
        let html = try await html(of: browser)
        XCTAssertTrue(html.contains("src=\"https://news.example.org/late.jpg\""), "A picture that waits for scrolling, from the page's own site.")
        for other in ["pixel", "foreign", "tracker.example.net", "dot.gif"] { XCTAssertFalse(html.contains(other), other) }
    }

    func testAPageThatIsNoArticleIsNotOffered() async throws {
        let browser = makeApp().browser
        let story = "<title>Tides</title><div>\(Self.text(6))</div>"
        let stories = "<title>News</title><main>" + (1...6).map { "<div><h2><a href='/\($0)'>Story \($0)</a></h2><p>\(Self.paragraph)</p></div>" }.joined() + "</main>"
        let cards = "<title>News</title><main>" + (1...6).map { "<a href='/\($0)'><div><b>Story \($0)</b><p>\(Self.paragraph)</p></div></a>" }.joined() + "</main>"
        let sections = "<title>Harbours</title><main>" + (1...6).map { "<section><h2>Part \($0)</h2><div>\(Self.text(2))</div></section>" }.joined() + "</main>"
        // Like an encyclopedia's main page: its title is hidden, short texts between lists of links.
        let links = "<ul>" + (1...8).map { "<li><a href='/\($0)'>Another harbour worth a visit, number \($0)</a> and its tides</li>" }.joined() + "</ul>"
        let index = "<title>Harbours, the free guide</title><main><h1 style='display:none'>Main page</h1><h1>Welcome</h1>"
            + (1...4).map { "<section><h2>Part \($0)</h2><div>\(Self.text(2))\(links)</div></section>" }.joined() + "</main>"
        let stub = "<title>Muckle Harbour - Guide</title><main><h1>Muckle Harbour</h1>\(Self.text(5))\(links)\(links)</main>"
        let listing = "<title>Missions</title><meta property='og:type' content='article'><main>"
            + (1...6).map { "<div><h3><a href='/\($0)'>Mission \($0)</a></h3><p>\(Self.paragraph)</p></div>" }.joined() + "</main>"
        let anchored = "<title>Tides</title><main><h1>Tides</h1>"
            + (1...6).map { "<h2 id='p\($0)'><a href='#p\($0)'>Part \($0)</a></h2><p>\(Self.paragraph)</p>" }.joined() + "</main>"
        let pages: [(String, URL, Bool, String)] = [
            (index, address, false, "an index page"),
            (stub, address, true, "an article of few paragraphs and many links"),
            (listing, address, false, "a list that calls itself an article"),
            (anchored, address, true, "headings that link to themselves"),
            (story, address, true, "running text"),
            (story, URL(string: "https://news.example.org/")!, false, "a front page"),
            (stories, address, false, "a list of stories"),
            (cards, address, false, "cards"),
            (sections, address, true, "paragraphs in many sections"),
            ("<title>Short</title><p>\(Self.paragraph)</p>", address, false, "a few lines"),
            ("<title>Links</title>" + (1...20).map { _ in "<p><a href='/x'>\(Self.paragraph)</a></p>" }.joined(), address, false, "links only"),
            ("<title>潮汐</title><div>" + String(repeating: "<p>" + String(repeating: "潮水每天涨落两次，港口的船都在等它。", count: 6) + "</p>", count: 4) + "</div>", address, true, "Chinese text")
        ]
        for (html, url, isArticle, name) in pages {
            await open(html, in: browser, at: url)
            let answer = try await check(browser)
            XCTAssertEqual(answer != nil, isArticle, name)
        }
        // The doubt is the menu's alone.
        await open(index, in: browser)
        let article = try await check(browser, full: true)
        XCTAssertNotNil(article)
    }

    // MARK: A hostile page

    func testAHostilePageBringsNoCodeAndNoForeignAddressIntoTheReader() async throws {
        let browser = makeApp().browser
        await open(#"""
        <html lang='en"><script>ran=1</script>'><title>&lt;/title>&lt;script>ran=1&lt;/script></title><article>
        <form><input name="tagName"><input name="childNodes"><input name="getAttribute"></form>
        """# + Self.text(6) + #"""
        <script>document.body.dataset.page = 1</script>
        <p onclick="ran=1" style="background:url(https://tracker.example.net/css)">&lt;img src=x onerror=ran=1></p>
        <p><a href="javascript:ran=1">code link</a> <a href="data:text/html,<script>ran=1</script>">data link</a> <a href="app://open">app link</a></p>
        <iframe src="https://tracker.example.net/frame"></iframe><object data="https://tracker.example.net/object"></object>
        <svg onload="ran=1"><script>ran=1</script><a href="https://tracker.example.net/svg">svg</a></svg>
        <video src="https://tracker.example.net/v.mp4" poster="https://tracker.example.net/p.jpg"></video>
        <p><img src="https://tracker.example.net/a.gif" width="1" height="1"><img data-src='https://news.example.org/q.jpg" onerror="ran=1' alt='" onload="ran=1'></p>
        <link rel="prefetch" href="https://tracker.example.net/pre"><meta http-equiv="refresh" content="999;url=https://tracker.example.net/">
        </article>
        """#, in: browser)
        let html = try await html(of: browser)
        XCTAssertFalse(html.contains("tracker.example.net"), html)
        XCTAssertTrue(html.contains("&lt;img src=x onerror=ran=1&gt;"), "Text that looks like code stays text.")
        XCTAssertTrue(html.contains("code link"))

        let reader = try await show(browser)
        // Its elements, as WebKit read them: only known tags, no handler, no address but the web's.
        let found = try await reader.callAsyncJavaScript(#"""
        const all = [...document.querySelectorAll("*")];
        return {
          tags: all.map((el) => el.localName).filter((name) => /script|iframe|object|embed|form|input|svg|video|link|base/.test(name)),
          handlers: all.flatMap((el) => el.getAttributeNames()).filter((name) => name.startsWith("on")),
          links: [...document.links].map((el) => el.protocol).filter((name) => !/^https?:$/.test(name)),
          requests: performance.getEntriesByType("resource").map((entry) => entry.name).filter((name) => name.includes("tracker"))
        };
        """#, contentWorld: BrowseScript.world) as? [String: [String]]
        XCTAssertEqual(found, ["tags": [], "handlers": [], "links": [], "requests": []])
    }

    /// The second wall: code that did get in would not run.
    func testScriptsAreOffInTheReadersWebView() async throws {
        let browser = makeApp().browser
        await open("<title>Tides</title><article>\(Self.text(6))</article>", in: browser)
        let reader = try await show(browser)
        XCTAssertFalse(reader.configuration.defaultWebpagePreferences.allowsContentJavaScript)
        let title = try await reader.callAsyncJavaScript(#"""
        const script = document.createElement("script");
        script.textContent = "document.title = 'ran'";
        document.body.append(script);
        const box = document.createElement("div");
        box.innerHTML = "<button onclick=\"document.title = 'ran'\">x</button>";
        document.body.append(box);
        box.firstChild.click();
        return document.title;
        """#, contentWorld: BrowseScript.world) as? String
        XCTAssertEqual(title, "Tides")
    }

    func testAnAnswerWithUnknownPartsKeepsOnlyItsWords() throws {
        let json = #"""
        {"title":"<b>T</b>","byline":"","date":"yesterday","lang":"en\" onload=\"x","dir":"ltr","nodes":[
          {"t":"script","c":["words"]},{"t":"p","a":{"onclick":"x","id":"q\"x"},"c":["ok"]},
          {"t":"a","a":{"href":"javascript:x"},"c":["link"]},{"t":"a","a":{"href":"https://h/1"},"c":[{"t":"a","a":{"href":"https://h/2"},"c":["in"]}]},{"t":"img","a":{"src":"file:///etc/hosts"}},
          {"t":"img","a":{"src":"data:image/svg+xml;base64,AAAA"}}]}
        """#
        let html = try XCTUnwrap(ReaderArticle.parse(json)).html(host: "h", style: ReaderStyle(), bodySize: 17)
        XCTAssertTrue(html.contains("<main>words<p id=\"a-q&quot;x\">ok</p><a>link</a><a href=\"https://h/1\">in</a></main>"), html)
        XCTAssertTrue(html.contains("<h1>&lt;b&gt;T&lt;/b&gt;</h1>"))
        XCTAssertFalse(html.contains("onload") || html.contains("class=\"by\""))
        XCTAssertNil(ReaderArticle.parse("[]"))
    }

    // MARK: Over the page

    func testBackClosesTheReaderAndThePageHasNotMoved() async throws {
        let app = makeApp(), browser = app.browser
        await open("<title>Tides</title><article>\(Self.text(40))</article>", in: browser)
        let page = browser.webView
        _ = try await page.callAsyncJavaScript("window.scrollTo(0, 900)", contentWorld: BrowseScript.world)
        await wait(page.scrollView.publisher(for: \.contentOffset)) { abs($0.y - 900) < 1 }
        let loads = browser.loadCount
        let reader = try await show(browser)
        XCTAssertTrue(browser.shownWebView === reader && reader !== page)
        XCTAssertTrue(reader.scrollView.delegate === browser.barMorph, "The bar follows the Reader.")
        XCTAssertNil(page.scrollView.delegate)
        XCTAssertTrue(browser.canNavigateBack)
        await wait(reader.scrollView.publisher(for: \.contentSize)) { $0.height > 2000 }
        let moved = await app.scrollPage(.down)
        XCTAssertEqual(moved.status, .moved)
        XCTAssertGreaterThan(reader.scrollView.contentOffset.y, 100, "Scrolling by voice moves what is on screen.")

        browser.navigateBack()
        XCTAssertNil(browser.reader.webView)
        XCTAssertTrue(browser.shownWebView === page && page.scrollView.delegate === browser.barMorph)
        XCTAssertEqual(page.scrollView.contentOffset.y, 900, accuracy: 1)
        XCTAssertEqual(browser.loadCount, loads)
        await wait(browser.reader.$isOffered) { $0 }
    }

    func testAnotherPageAndTheAgentsHandsCloseTheReader() async throws {
        let browser = makeApp().browser
        let story = "<title>Tides</title><article>\(Self.text(6))</article>"
        await open(story, in: browser)
        _ = try await show(browser)
        _ = try await browser.agentBridge.injectCSS(css: "p { color: red }")
        XCTAssertNil(browser.reader.webView, "A change to the page must be seen.")

        _ = try await show(browser)
        _ = try await browser.agentBridge.runJS(code: "return 1")
        XCTAssertNotNil(browser.reader.webView, "The app's own look at the page.")
        _ = try await browser.agentBridge.runAgentJS(code: "document.body.append('new')")
        XCTAssertNil(browser.reader.webView, "A script of the Agent may have changed the page.")

        _ = try await show(browser)
        await open("<title>Short</title><p>Nothing here.</p>", in: browser, at: URL(string: "https://news.example.org/short")!)
        XCTAssertNil(browser.reader.webView)
        XCTAssertFalse(browser.reader.isOffered)
        let shown = await browser.reader.show()
        XCTAssertFalse(shown, "No article, no Reader.")
    }

    /// With no reload to check it, a saved script runs on the page as it is.
    func testASavedScriptOnTheOpenPageClosesTheReader() async throws {
        let browser = makeApp().browser
        await open("<title>Tides</title><article>\(Self.text(6))</article>", in: browser)
        _ = try await show(browser)
        browser.agentBridge.navigator = nil
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: directory) }
        let registry = ToolRegistry.m2(
            bridge: browser.agentBridge, scriptStore: ScriptStore(directoryURL: directory),
            currentUserPrompt: { "Always mark this page" }, saveScriptsWithoutAsking: true
        )
        let saved = try await registry.dispatch(toolName: "script_save", arguments: [
            "name": .string("Mark"), "match_rules": .array([.string("*://news.example.org/*")]),
            "js": .string("document.body.dataset.marked = 'yes'")
        ])
        XCTAssertFalse(saved.isError, saved.output)
        let mark = try await browser.agentBridge.runJS(code: "return document.body.dataset.marked")
        XCTAssertEqual(mark.valueJSON, "\"yes\"")
        XCTAssertNil(browser.reader.webView, "What the script did must be seen.")
    }

    // MARK: Look

    func testResetSettingsResetsTheLook() {
        let styles = ReaderStyleStore.shared, before = styles.style
        addTeardownBlock { @MainActor in styles.style = before }
        styles.style = ReaderStyle(size: 5, font: .georgia, background: .sepia)
        makeApp().resetSettings()
        XCTAssertEqual(styles.style, ReaderStyle())
        XCTAssertEqual(ReaderStyleStore().style, ReaderStyle(), "Also after the next start.")
    }

    func testTheLookIsKeptAndChangesTheOpenArticle() async throws {
        let name = "reader-\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: name))
        addTeardownBlock { defaults.removePersistentDomain(forName: name) }
        let styles = ReaderStyleStore(defaults: defaults)
        XCTAssertEqual(styles.style, ReaderStyle(), "Body size, the system's font, light or dark like the system.")
        let browser = makeApp().browser
        await open("<title>Tides</title><article>\(Self.text(6))</article>", in: browser)
        let reader = PageReader(browser: browser, styles: styles)
        let shown = await reader.show()
        XCTAssertTrue(shown)
        let webView = try await loaded(reader)
        styles.style.size = 99
        styles.style.font = .georgia
        styles.style.background = .sepia
        XCTAssertEqual(webView.overrideUserInterfaceStyle, .light)
        let look = try await webView.callAsyncJavaScript("return document.documentElement.className", contentWorld: BrowseScript.world) as? String
        XCTAssertEqual(look, "georgia sepia")

        let kept = ReaderStyleStore(defaults: defaults).style
        XCTAssertEqual(kept.size, ReaderStyle.scales.count - 1)
        XCTAssertEqual(kept.font, .georgia)
        XCTAssertEqual(kept.background, .sepia)
        reader.hide()
    }
}
