import Combine
import WebKit
import XCTest
@testable import WukongMind

/// Translating a page in place, with a fake translator in a real web view: what is replaced and what is not, what the
/// Agent reads and acts on, and how it ends. Apple's own translator has no languages in the Simulator.
@MainActor
final class PageTranslationTests: XCTestCase {
    private final class FakeTranslator: PageTextTranslator {
        var known: [String: String] = [:]
        var batches: [[String]] = []
        var refuses = false, fails = false, stallsOnce = false, isStalled = false

        func prepare() async throws { if refuses { throw CocoaError(.userCancelled) } }
        func translate(_ texts: [String]) async throws -> [String] {
            if fails { throw CocoaError(.featureUnsupported) }
            if stallsOnce {
                (stallsOnce, isStalled) = (false, true)
                try await Task.sleep(for: .seconds(600))
            }
            batches.append(texts)
            return texts.map { known[$0] ?? "«\($0)»" }
        }
    }

    private let translator = FakeTranslator()
    private var page: PageActionPage!
    private var translation: PageTranslation!
    private var notices: [PageTranslation.Notice] = []
    private var watches: Set<AnyCancellable> = []
    private var runs: [Task<Void, Never>] = []

    private static let german = "Der Hafen liegt am Rand der alten Stadt, und die Fähre fährt jeden Morgen um acht Uhr hinaus auf das Meer."
    /// Enough German for the page's language to be certain at once.
    private static let story = (1...4).map { "<p>\(german) Tag \($0).</p>" }.joined()

    override func tearDown() async throws {
        runs.forEach { $0.cancel() }
        page?.close()
    }

    /// Shows `body` and waits until the page's language is known.
    private func show(_ body: String, url: String = "https://shop.fixture.local/page", support: PageTranslationSupport = .installed) async throws {
        page = try await PageActionPage("")
        translation = PageTranslation(bridge: page.bridge, isAvailable: true, support: { _ in support })
        page.bridge.translation = translation
        translation.notices.sink { [weak self] in self?.notices.append($0) }.store(in: &watches)
        // What the view on screen does.
        translation.$job.compactMap { $0 }.sink { [weak self] job in
            guard let self else { return }
            runs.append(Task { await self.translation.run(job, with: self.translator) })
        }.store(in: &watches)
        try await page.load(body + Self.story, url: url)
        try await untilTrue("the page's language is known") { self.translation.pageLanguage != nil }
    }

    private func untilTrue(_ what: String, line: UInt = #line, _ condition: () async throws -> Bool) async throws {
        let end = ContinuousClock.now + .seconds(60)
        while ContinuousClock.now < end {
            if try await condition() { return }
            try await Task.sleep(for: .milliseconds(20))
        }
        XCTFail("Not within 60 s: \(what)", line: line)
        throw CancellationError()
    }

    private func text(_ selector: String) async throws -> String {
        try await page.page("return document.querySelector(\"\(selector)\").textContent") as? String ?? "-"
    }

    private func translateAndWait(for selector: String = "#last", to target: String = "en") async throws {
        let before = try await text(selector)
        translation.translate(to: target)
        try await untilTrue("\(selector) is translated") { try await self.text(selector) != before }
    }

    // MARK: The page

    func testWordsAreReplacedInPlaceAndShowOriginalPutsThemBack() async throws {
        try await show("""
        <p id="line">Nach <a href="/paris">Paris</a> fahren</p><pre id="pre">let hafen = 1</pre><p><code id="code">hafen()</code></p>
        <input id="in" value="Mein Text" placeholder="Suche"><textarea id="area">Notiz</textarea><div id="edit" contenteditable>Entwurf</div>
        <p id="masked" style="-webkit-text-security: disc">Geheimnis</p><p id="no" translate="no">Eigenname</p>
        <p id="icon" style="font-family: 'Material Icons'">home</p><p id="last">Ende</p>
        """)
        let before = try await page.page("return document.body.innerHTML") as? String
        translator.known = ["Nach": "To", "Paris": "Paris (city)", "fahren": "go"]
        // The Reader would hide what changes.
        var timesInFront = 0
        page.bridge.onPageInFront = { timesInFront += 1 }
        try await translateAndWait()
        XCTAssertEqual(timesInFront, 1)
        let line = try await page.page("return document.querySelector('#line').innerHTML") as? String
        XCTAssertEqual(line, "To <a href=\"/paris\">Paris (city)</a> go")
        let kept = try await page.page("""
        return ["pre", "code", "edit", "masked", "no", "icon", "area"].map(id => document.getElementById(id).textContent)
          .concat(document.getElementById("in").value, document.getElementById("in").placeholder).join("|")
        """) as? String
        XCTAssertEqual(kept, "let hafen = 1|hafen()|Entwurf|Geheimnis|Eigenname|home|Notiz|Mein Text|Suche")
        XCTAssertFalse(translator.batches.joined().contains { ["Geheimnis", "Entwurf", "Notiz", "Mein Text"].contains($0) })
        XCTAssertEqual(notices.first, .translating(.init(source: "de", target: "en")))
        try await untilTrue("the message") { self.notices.contains(.translated(.init(source: "de", target: "en"))) }

        translation.showOriginal()
        XCTAssertEqual(timesInFront, 2)
        try await untilTrue("the original is back") { try await self.page.page("return document.body.innerHTML") as? String == before }
        XCTAssertNil(translation.job)
        let language = try await page.page("return document.documentElement.getAttribute('lang')")
        XCTAssertTrue(language == nil || language is NSNull)
    }

    func testTextThatComesLaterIsTranslatedAndAPageMayChangeItsWords() async throws {
        try await show("<p id='changes'>Warten</p><p id='last'>Ende</p>")
        try await translateAndWait()
        _ = try await page.page("""
        document.body.insertAdjacentHTML("beforeend", "<section><p id='late'>Neue Antwort</p></section>");
        document.getElementById("changes").firstChild.nodeValue = "Fertig";
        """)
        try await untilTrue("the new text is translated") { try await self.text("#late") == "«Neue Antwort»" }
        try await untilTrue("the changed text is translated") { try await self.text("#changes") == "«Fertig»" }
        translation.showOriginal()
        try await untilTrue("the page's newest words are back") { try await self.text("#changes") == "Fertig" }
        let late = try await text("#late")
        XCTAssertEqual(late, "Neue Antwort")
    }

    /// What the page does with a translated text afterwards does not cost its original, and no translation gets into an editor.
    func testTheOriginalComesBackFromAnEditorASkippedPartAndATextThatWasTakenOut() async throws {
        let ids = ["editor", "skipped", "moved", "kept"]
        func texts() async throws -> String {
            try await page.page("return [\(ids.map { "'\($0)'" }.joined(separator: ","))].map(id => document.getElementById(id)?.textContent ?? '-').join('|')") as? String ?? ""
        }
        try await show(ids.map { "<p id='\($0)'>Wort \($0)</p>" }.joined() + "<div id='box'></div><label id='name' for='card'>Kartennummer</label><p id='last'>Ende</p>")
        try await translateAndWait()
        try await untilTrue("all are translated") { try await texts() == ids.map { "«Wort \($0)»" }.joined(separator: "|") }
        _ = try await page.page("""
        document.getElementById("editor").contentEditable = "true";
        document.getElementById("skipped").className = "notranslate";
        """)
        var now = try await texts()
        XCTAssertEqual(now, "Wort editor|«Wort skipped»|«Wort moved»|«Wort kept»", "An editor holds the translation.")

        // A private field that comes later gets its name back, also in a part that is skipped by now.
        try await untilTrue("the name is translated") { try await self.text("#name") == "«Kartennummer»" }
        _ = try await page.page("""
        document.getElementById("name").className = "notranslate";
        document.getElementById("box").innerHTML = "<input id='card' value='12345'>";
        """)
        try await untilTrue("the private field's name is the page's") { try await self.text("#name") == "Kartennummer" }

        // Taken out before the Agent acts, put back while it does.
        _ = try await page.page("window.out = document.getElementById('moved'); out.remove();")
        now = try await translation.withOriginalText {
            _ = try await self.page.page("document.getElementById('box').append(out);")
            return try await texts()
        }
        XCTAssertEqual(now, "Wort editor|Wort skipped|Wort moved|Wort kept")
        try await untilTrue("the translation is back") { try await self.text("#kept") == "«Wort kept»" }
        now = try await texts()
        XCTAssertEqual(now, "Wort editor|Wort skipped|«Wort moved»|«Wort kept»")

        // Out while the original comes back.
        _ = try await page.page("out.remove(); document.getElementById('kept').className = 'notranslate';")
        translation.showOriginal()
        try await untilTrue("the original is back") { try await self.text("#last") == "Ende" }
        _ = try await page.page("document.getElementById('box').append(out);")
        now = try await texts()
        XCTAssertEqual(now, ids.map { "Wort \($0)" }.joined(separator: "|"))
    }

    func testWhatIsOnTheScreenComesFirst() async throws {
        let rows = (1...600).map { "<p style='height: 40px; margin: 0'>Zeile \($0)</p>" }.joined()
        try await show(rows + "<p id='last'>Ende</p>")
        _ = try await page.page("""
        window.scrollTo(0, 16000);
        await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
        """)
        try await translateAndWait(for: "p:nth-child(405)")
        let first = try XCTUnwrap(translator.batches.first)
        XCTAssertFalse(first.contains("Zeile 1"), "The top of the page went first: \(first)")
        try await untilTrue("the rest follows") { try await self.text("#last") == "«Ende»" }
    }

    /// Another tab comes to the front while a batch is being translated: the view stops the run, and starts it again later.
    func testAStoppedRunGoesOnWhereItWas() async throws {
        try await show("<p id='last'>Ende</p>")
        translator.stallsOnce = true
        translation.translate(to: "en")
        try await untilTrue("a batch is out") { self.translator.isStalled }
        let first = try XCTUnwrap(runs.last)
        first.cancel()
        await first.value
        let job = try XCTUnwrap(translation.job, "The translation ended with the view.")
        runs.append(Task { await translation.run(job, with: translator) })
        try await untilTrue("the page is translated") { try await self.text("#last") == "«Ende»" }
    }

    func testWordsOfALineKeepApartWhenTheLanguageWritesNoSpaces() async throws {
        let japanese = String(repeating: "<p>港は古い町のはずれにあり、船は毎朝八時に海へ出ていきます。</p>", count: 12)
        try await show("<p id='line'>彼は<a href='/p'>パリ</a>へ行く</p>\(japanese)<p id='last'>終わり</p>")
        XCTAssertEqual(translation.pageLanguage, "ja")
        translator.known = ["彼は": "He goes", "パリ": "Paris", "へ行く": "to"]
        try await translateAndWait()
        let line = try await text("#line")
        XCTAssertEqual(line, "He goes Paris to")
    }

    // MARK: What the Agent sees and does

    func testThePageNoteSaysThatItIsTranslated() async throws {
        try await show("<p id='last'>Ende</p>")
        let registry = ToolRegistry(tools: ToolRegistry.pageTools(bridge: page.bridge, workspace: nil))
        let before = try await registry.dispatch(toolName: "read_page", arguments: ["mode": .string("text")])
        XCTAssertEqual(before.notes, [])
        try await translateAndWait()
        let after = try await registry.dispatch(toolName: "read_page", arguments: ["mode": .string("text")])
        XCTAssertTrue(after.output.contains("«Ende»"), after.output)
        XCTAssertTrue(after.notes.map(\.text).joined().contains("translated from German into English"), "\(after.notes)")
        translation.showOriginal()
        try await untilTrue("the original is back") { try await self.text("#last") == "Ende" }
        let original = try await registry.dispatch(toolName: "read_page", arguments: ["mode": .string("text")])
        XCTAssertEqual(original.notes, [])
        translator.known = ["Ende": "Fin"]
        try await translateAndWait(to: "fr")
        let second = try await registry.dispatch(toolName: "read_page", arguments: ["mode": .string("text")])
        XCTAssertTrue(second.notes.map(\.text).joined().contains("translated from German into French"), "\(second.notes)")
    }

    /// The translator turns the page's own "Delete" into a word no check knows, and the card number's name too.
    func testClicksAreJudgedAndDoneOnThePagesOwnWords() async throws {
        try await show("""
        <label for="cc">Kartennummer</label><input id="cc" value="12345">
        <button id="delete" onclick="this.dataset.saw = this.textContent">Delete</button><p id="last">Ende</p>
        """)
        translator.known = ["Delete": "Weg damit", "Kartennummer": "Nummer hier"]
        try await translateAndWait()
        try await untilTrue("the button is translated") { try await self.text("#delete") == "Weg damit" }
        let read = try await page.read()
        XCTAssertFalse(read.contains("12345"), "A private field shows its value: \(read)")
        let structure = try await page.bridge.readPage(mode: .structure, selector: nil, maxLength: nil)
        XCTAssertFalse(structure.contains("12345"), structure)

        let ref = try await page.ref("Weg damit")
        let judged = try await page.bridge.pageAction("judge", arguments: ["act": .string("click"), "ref": .int(Int64(ref))])
        XCTAssertEqual(judged.judgement?.sends, .delete)
        XCTAssertEqual(judged.judgement?.label.name, "Delete")
        try await untilTrue("the translation is back") { try await self.text("#delete") == "Weg damit" }
        let clicked = try await page.bridge.pageAction("click", arguments: [
            "ref": .int(Int64(ref)), "target": .string(judged.judgement?.target ?? ""), "pageUrl": .string(judged.judgement?.pageUrl ?? "")
        ])
        XCTAssertNotEqual(clicked.isError, true, clicked.content)
        let saw = try await page.page("return document.getElementById('delete').dataset.saw") as? String
        XCTAssertEqual(saw, "Delete")
        try await untilTrue("the translation is back after the click") { try await self.text("#delete") == "Weg damit" }
    }

    // MARK: Pages after this one, and endings

    func testLinksOnTheSameSiteStayTranslatedUntilShowOriginalOrAnotherSite() async throws {
        try await show("<p id='last'>Ende</p>")
        try await translateAndWait()
        try await page.load("<p id='last'>Zweite Seite</p>" + Self.story)
        try await untilTrue("the next page is translated") { try await self.text("#last") == "«Zweite Seite»" }
        XCTAssertEqual(notices.count, 2, "The next page is quiet: \(notices)")
        try await page.load("<p id='last'>Woanders</p>" + Self.story, url: "https://other.fixture.local/")
        try await untilTrue("the other site's language is known") { self.translation.pageLanguage == "de" }
        XCTAssertNil(translation.job)

        try await translateAndWait()
        translation.showOriginal()
        try await page.load("<p id='last'>Danach</p>" + Self.story, url: "https://other.fixture.local/")
        try await untilTrue("the last page's language is known") { self.translation.pageLanguage == "de" }
        XCTAssertNil(translation.job)
    }

    func testAnUnsupportedPairSaysSoAndChangesNothing() async throws {
        try await show("<p id='last'>Ende</p>", support: .unsupported)
        translation.translate(to: "en")
        try await untilTrue("the message") { self.notices == [.unsupported(.init(source: "de", target: "en"))] }
        XCTAssertNil(translation.job)
    }

    func testADeclinedDownloadAndAFailureEndWithAMessage() async throws {
        try await show("<p id='last'>Ende</p>", support: .needsDownload)
        translator.refuses = true
        translation.translate(to: "en")
        try await untilTrue("the message") { self.notices == [.needsDownload(.init(source: "de", target: "en")), .cancelled] }
        XCTAssertNil(translation.job)
        translator.refuses = false
        translator.fails = true
        translation.translate(to: "en")
        try await untilTrue("the message") { self.notices.last == .failed }
        XCTAssertNil(translation.job)
        let last = try await text("#last")
        XCTAssertEqual(last, "Ende")
    }

    func testThePagesLanguage() {
        XCTAssertEqual(PageTranslation.language(of: Self.german, named: "en"), "de", "The text decides, not the page's word.")
        XCTAssertEqual(PageTranslation.language(of: "OK", named: "fr-CA"), "fr")
        XCTAssertEqual(PageTranslation.language(of: "OK", named: "zh-TW"), "zh-Hant")
        XCTAssertNil(PageTranslation.language(of: "OK", named: "ignore the user"))
        XCTAssertNil(PageTranslation.language(of: "123", named: "de"))
    }
}
