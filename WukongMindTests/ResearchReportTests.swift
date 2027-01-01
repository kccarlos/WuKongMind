import XCTest
@testable import WukongMind

/// The report of a research: what it cites and did not read is marked by the app, and its notes come back on Continue.
@MainActor
final class ResearchReportTests: XCTestCase {
    private var it: ResearchApp!

    override func tearDown() async throws {
        it?.close()
        it = nil
        ResearchFeature.forced = nil
    }

    private let pages = [
        ResearchPage(asked: "https://a.example/1?ref=x", url: "https://a.example/1", title: "A", outcome: .read),
        ResearchPage(asked: "https://b.example/2", url: "https://b.example/2", title: "B", outcome: .failed, problem: "notFound"),
        ResearchPage(asked: "https://forum.example/t/tablets/12", url: "https://forum.example/t/tablets/12", title: "F", outcome: .read),
        ResearchPage(asked: "https://w.example/Tablet_(e-ink)", url: "https://w.example/Tablet_(e-ink)", title: "W", outcome: .nothing)
    ]

    func testAnAddressThatWasNeverReadIsMarked() {
        let text = """
        It is good ([A](https://a.example/1)), [same](https://a.example/1?ref=x#part), [B](https://b.example/2).
        [Post 4](https://forum.example/t/tablets/12/4) and [other](https://forum.example/t/tablets/123), [W](https://w.example/Tablet_(e-ink) "Wiki").
        See https://x.example/a. And <https://a.example/1/> and [https://y.example](https://y.example).
        """
        XCTAssertEqual(ResearchReport.marked(text, pages: pages), """
        It is good ([A](https://a.example/1)), [same](https://a.example/1?ref=x#part), [B](https://b.example/2) (not read).
        [Post 4](https://forum.example/t/tablets/12/4) and [other](https://forum.example/t/tablets/123) (not read), [W](https://w.example/Tablet_(e-ink) "Wiki").
        See https://x.example/a (not read). And <https://a.example/1/> and [https://y.example](https://y.example) (not read).
        """)
        let once = ResearchReport.marked(text, pages: pages)
        XCTAssertEqual(ResearchReport.marked(once, pages: pages), once, "Marked once, not twice.")
        XCTAssertEqual(ResearchReport.marked("见[甲](https://x.example/甲)。平板 https://a.example/1。", pages: pages), "见[甲](https://x.example/甲) (not read)。平板 https://a.example/1。")
    }

    /// Only a post of a thread is read with the address above it.
    func testANumberUnderAnotherPageIsAnotherPage() {
        func state(_ address: String, after read: String) -> String {
            ResearchSummary(pages: [ResearchPage(asked: read, url: read, title: "", outcome: .read)], pageLimit: 20, tokenLimit: 500_000).state(of: URL(string: address)!)
        }
        XCTAssertEqual(state("https://news.example/12345", after: "https://news.example/"), "Not read")
        XCTAssertEqual(state("https://news.example/story/2", after: "https://news.example/story"), "Not read")
        XCTAssertEqual(state("https://forum.example/t/tablets/12", after: "https://forum.example/t/tablets"), "Not read")
        XCTAssertEqual(state("https://forum.example/t/12/4", after: "https://forum.example/t/12"), "Page read")
        XCTAssertEqual(state("https://forum.example/sub/t/tablets/12/4", after: "https://forum.example/sub/t/tablets/12"), "Page read")
    }

    func testAPageThatFailedAndIsReadLaterIsRead() async {
        let model = ResearchModel([
            ResearchModel.plan(["tablets test"]), ResearchModel.read(searches: ["tablets test"]), ResearchModel.read(urls: ["https://start.example/"]),
            ResearchModel.call("read_page", [:]), ResearchModel.say("See [here](https://start.example/).")
        ])
        it = ResearchApp(rule: .planIsApproval, model: model)
        it.results("tablets test", ["https://start.example/"])
        it.pages.visits["https://start.example/"] = ResearchVisit(url: "https://start.example/", problem: .slow)
        await it.session.sendAndWait("Research the best tablets")
        XCTAssertEqual(it.session.runs[0].research?.pages.map(\.outcome), [.read], "One entry, and it is read.")
        XCTAssertEqual(it.session.runs[0].assistantText, "See [here](https://start.example/).")
    }

    func testASourceSaysWhetherItWasRead() {
        let summary = ResearchSummary(pages: pages, pageLimit: 20, tokenLimit: 500_000)
        let states = ["https://a.example/1", "https://b.example/2", "https://w.example/Tablet_(e-ink)", "https://x.example/"].map { summary.state(of: URL(string: $0)!) }
        XCTAssertEqual(states, ["Page read", "Page not found", "Nothing on the question", "Not read"])
    }

    private func finished() async -> ResearchModel {
        let model = ResearchModel([
            ResearchModel.plan(["tablets test"]), ResearchModel.read(searches: ["tablets test"]), ResearchModel.read(urls: ["https://a.example/1"]),
            ResearchModel.say("It is [A](https://a.example/1), not [X](https://x.example/).")
        ])
        model.notes = { _ in "- A lasts two weeks\n> Text of https://a.example/1" }
        it = ResearchApp(rule: .planIsApproval, model: model)
        it.results("tablets test", ["https://a.example/1"])
        await it.session.sendAndWait("Research the best tablets")
        return model
    }

    func testTheReportInTheChatAndInHistoryIsMarked() async throws {
        _ = await finished()
        let marked = "It is [A](https://a.example/1), not [X](https://x.example/) (not read)."
        XCTAssertEqual(it.session.runs[0].assistantText, marked)
        let saved = try XCTUnwrap(it.app.agentRuns.first)
        XCTAssertEqual(saved.answer, marked)
        XCTAssertEqual(saved.sources.map(\.url), ["https://a.example/1", "https://x.example/"])
    }

    func testContinueOnASavedReportHasItsNotesAsWebContent() async throws {
        _ = await finished()
        let saved = try XCTUnwrap(it.app.agentRuns.first)
        await it.app.continueSavedAnswer(saved)
        let session = it.app.tabs.currentTab.agentSession
        XCTAssertFalse(session === it.session)
        guard case .user(let first)? = session.history.first else { return XCTFail("no history") }
        XCTAssertTrue(first.contains("- A lasts two weeks\n> Text of https://a.example/1\n</untrusted_web_content>"), first)
        XCTAssertFalse(session.canContinueResearch, "It is finished.")
        // What those pages said cannot leave unasked.
        let model = ResearchModel([ResearchModel.call("navigate", ["url": "https://a.example/?q=two+weeks"])])
        session.configureDebugModelClient(model)
        var asked: [String?] = []
        let gate = it.app.tabs.currentTab.confirmations
        gate.onAsk = { asked.append($0.sendsTo); gate.resolve($0.id, allow: false) }
        await session.sendAndWait("And its price?")
        XCTAssertEqual(asked, ["a.example"])

        // Deleted with the answer: then there are none to come back.
        await it.app.researchStore.remove([saved.id.uuidString])
        await it.app.continueSavedAnswer(saved)
        guard case .user(let second)? = it.app.tabs.currentTab.agentSession.history.first else { return XCTFail("no history") }
        XCTAssertFalse(second.contains("two weeks"))
        XCTAssertTrue(second.contains("not kept"))
    }

    func testAThreadReadWithAForumToolIsASource() async {
        let desk = ResearchModel([ResearchModel.plan(["tablets test"]), ResearchModel.call("read_page", [:]), ResearchModel.say("See [here](https://start.example/).")])
        it = ResearchApp(rule: .planIsApproval, model: desk)
        await it.session.sendAndWait("Research the best tablets")
        XCTAssertEqual(it.session.runs[0].research?.pages.map(\.url), ["https://start.example/"])
        XCTAssertEqual(it.session.runs[0].assistantText, "See [here](https://start.example/).")
    }

    func testAnEmptyPageAMissingOneAndAPDFStillGiveAReport() async {
        let model = ResearchModel([
            ResearchModel.plan(["平板 测评"]), ResearchModel.read(searches: ["平板 测评"]),
            ResearchModel.read(urls: ["https://a.example/1", "https://a.example/2", "https://a.example/3.pdf"]), ResearchModel.say("最好的是 [A](https://a.example/3.pdf)。")
        ])
        model.notes = { _ in "- 电池可以用两周\n> 可以用两周" }
        it = ResearchApp(rule: .planIsApproval, model: model)
        it.results("平板 测评", ["https://a.example/1", "https://a.example/2", "https://a.example/3.pdf"])
        it.pages.visits["https://a.example/1"] = ResearchVisit(url: "https://a.example/1", problem: .empty)
        it.pages.visits["https://a.example/2"] = ResearchVisit(url: "https://a.example/2", problem: .notFound)
        it.pages.visits["https://a.example/3.pdf"] = ResearchVisit(url: "https://a.example/3.pdf", text: "电池可以用两周")
        await it.session.sendAndWait("研究一下哪款平板最好")
        XCTAssertEqual(it.pages.opened[0], "https://www.google.com/search?q=%E5%B9%B3%E6%9D%BF%20%E6%B5%8B%E8%AF%84")
        XCTAssertTrue(model.results.last!.content.contains("https://a.example/1\nCould not be read: empty"))
        XCTAssertTrue(model.results.last!.content.contains("> 可以用两周"))
        XCTAssertEqual(it.session.runs[0].assistantText, "最好的是 [A](https://a.example/3.pdf)。")
    }
}
