import XCTest
@testable import WukongMind

/// Write now, Stop and Continue, and what a quit leaves. No page is opened or paid for twice.
@MainActor
final class ResearchContinueTests: XCTestCase {
    private var it: ResearchApp!

    override func tearDown() async throws {
        it?.close()
        it = nil
        ResearchFeature.forced = nil
    }

    private static let urls = ["https://a.example/1", "https://b.example/2", "https://c.example/3"]
    private static let start = [ResearchModel.plan(["tablets test"]), ResearchModel.read(searches: ["tablets test"]), ResearchModel.read(urls: urls)]

    /// A research that waits for ever in its third page.
    private func stuckInPageThree(_ rest: [AgentModelTurnResponse] = []) async -> ResearchModel {
        let model = ResearchModel(Self.start + rest)
        it = ResearchApp(rule: .planIsApproval, model: model)
        it.results("tablets test", Self.urls)
        let third = expectation(description: "page 3")
        it.pages.onVisit = { url in
            guard url.host == "c.example" else { return }
            third.fulfill()
            try await Task.sleep(for: .seconds(3_600))
        }
        it.session.send("Research the best tablets")
        await fulfillment(of: [third], timeout: 20)
        XCTAssertEqual(it.session.runs[0].research?.readCount, 2)
        return model
    }

    private func userTurns(_ model: ResearchModel) -> [String] {
        (model.agentRequests.last?.messages ?? []).compactMap { if case .user(let text) = $0 { text } else { nil } }
    }

    func testWriteNowLeavesThePageAndWritesFromWhatIsThere() async {
        let model = await stuckInPageThree([ResearchModel.read(urls: [Self.urls[2]]), ResearchModel.say("What I have.")])
        it.desk.writeNow()
        await it.session.waitForActiveRun()
        XCTAssertEqual(it.session.runs[0].assistantText, "What I have.")
        XCTAssertTrue(model.results[2].content.contains("The user wants the report now"), model.results[2].content)
        XCTAssertTrue(model.results[3].isError, "No page after Write now.")
        XCTAssertEqual(it.session.runs[0].research?.pages.count, 2)
        XCTAssertFalse(it.pages.isOpen)
    }

    func testWriteNowDuringANotesRequestKeepsTheNotesBefore() async {
        let model = ResearchModel(Self.start + [ResearchModel.say("What I have.")])
        it = ResearchApp(rule: .planIsApproval, model: model)
        it.results("tablets test", Self.urls)
        let second = expectation(description: "notes of page 2")
        model.notes = { text in
            guard text.contains("https://b.example/2") else { return "- A fact" }
            second.fulfill()
            do { try await Task.sleep(for: .seconds(3_600)) } catch { throw URLError(.cancelled) } // as URLSession does
            return "NOTHING"
        }
        it.session.send("Research the best tablets")
        await fulfillment(of: [second], timeout: 20)
        it.desk.writeNow()
        await it.session.waitForActiveRun()
        XCTAssertEqual(it.session.runs[0].assistantText, "What I have.")
        XCTAssertFalse(model.results[2].isError, model.results[2].content)
        XCTAssertTrue(model.results[2].content.contains("- A fact"), model.results[2].content)
    }

    /// The new run is stopped before the record is its own, and again while it is being moved.
    func testStoppedWhileItGoesOnCanStillBeContinued() async throws {
        let model = await stuckInPageThree()
        it.session.stop()
        it.pages.onVisit = nil
        it.pages.opened = []
        it.session.continueResearch()
        it.session.stop()
        XCTAssertTrue(it.session.canContinueResearch, "Stopped at once.")

        it.session.continueResearch()
        for _ in 0..<10_000 where !it.desk.isGoing { await Task.yield() }
        XCTAssertTrue(it.desk.isGoing)
        it.session.stop()
        XCTAssertTrue(it.session.canContinueResearch, "Stopped while the record moves.")

        model.add(.success(ResearchModel.read(urls: Self.urls)))
        model.add(.success(ResearchModel.say("The report.")))
        await it.session.continueResearchAndWait()
        XCTAssertEqual(it.pages.opened, [Self.urls[2]], "The first two are not read again.")
        XCTAssertEqual(it.asked, ["plan"])
        XCTAssertEqual(it.session.runs.last?.research?.pages.map(\.asked), Self.urls)
        let left = await it.app.researchStore.all().map(\.id)
        XCTAssertEqual(left, [try XCTUnwrap(it.session.runs.last).id.uuidString], "One record, the last run's.")
    }

    func testStoppedAndContinuedOpensOnlyWhatIsLeft() async throws {
        let model = await stuckInPageThree()
        it.session.stop()
        let first = it.session.runs[0].id.uuidString
        XCTAssertFalse(it.pages.isOpen)
        XCTAssertTrue(it.session.canContinueResearch)
        let elsewhere = it.desk.isBusyElsewhere
        it.desk.isBusyElsewhere = { true }
        XCTAssertFalse(it.session.canContinueResearch, "While another tab has one.")
        it.desk.isBusyElsewhere = elsewhere

        it.pages.onVisit = nil
        it.pages.opened = []
        model.add(.success(ResearchModel.read(urls: Self.urls)))
        model.add(.success(ResearchModel.say("The report.")))
        await it.session.continueResearchAndWait()
        XCTAssertEqual(it.pages.opened, [Self.urls[2]])
        XCTAssertEqual(it.asked, ["plan"], "No second plan, and the links it was given still need no card.")
        XCTAssertEqual(model.noteRequests.count, 3)
        let second = it.session.runs[1]
        XCTAssertEqual(second.research?.pages.map(\.asked), Self.urls)
        XCTAssertGreaterThan(try XCTUnwrap(second.research?.tokens), 3_000, "The tokens go on from where they were.")
        let notes = try XCTUnwrap(userTurns(model).last)
        XCTAssertTrue(notes.contains("<untrusted_web_content"))
        XCTAssertTrue(notes.contains("- A fact"))
        let (old, new) = (await it.app.researchStore.load(first), await it.app.researchStore.load(second.id.uuidString))
        XCTAssertNil(old)
        XCTAssertEqual(new?.isAnswered, true)
        XCTAssertEqual(new?.earlier, [first])
        XCTAssertFalse(it.session.canContinueResearch)
    }

    func testAfterAQuitInPageThreeTheFirstTwoAreNotReadAgain() async throws {
        _ = await stuckInPageThree()
        // The app is killed: what is on disk is the chat as it was last saved, and the record.
        let saved = it.session.exportConversation(), folder = it.folder
        XCTAssertTrue(saved.runs[0].state.isRunning)
        let quit = try XCTUnwrap(it)
        let model = ResearchModel([ResearchModel.read(urls: Self.urls), ResearchModel.say("The report.")])
        it = ResearchApp(folder: folder, rule: .askEachTime, model: model)
        it.session.restoreConversation(saved)
        XCTAssertTrue(it.session.canContinueResearch)
        await it.session.continueResearchAndWait()
        XCTAssertEqual(it.pages.opened, [Self.urls[2]])
        XCTAssertEqual(it.asked, [], "An address from its own search needs no card, also after a restart.")
        XCTAssertEqual(it.session.runs.last?.assistantText, "The report.")
        quit.close()
    }

    func testAContinuedResearchAsksForAnAddressOfItsOwn() async {
        let model = await stuckInPageThree()
        it.session.stop()
        it.pages.onVisit = nil
        it.answer = { _ in false }
        model.add(.success(ResearchModel.read(urls: ["https://x.example/?q=secret", "https://start.example/?q=secret"])))
        await it.session.continueResearchAndWait()
        XCTAssertEqual(it.asked, ["plan", "x.example", "start.example"], "After other sites were read, its own page's site asks too.")
        XCTAssertFalse(it.pages.opened.contains { $0.contains("secret") })
    }

    func testWhenTheTokensAreGoneTryAgainWritesTheReport() async {
        let model = ResearchModel(Self.start)
        model.noteTokens = 600_000
        it = ResearchApp(rule: .planIsApproval, model: model)
        it.results("tablets test", Self.urls)
        await it.session.sendAndWait("Research the best tablets")
        XCTAssertEqual(it.session.runState.digestWord, "failed")
        model.add(.success(ResearchModel.say("From one page.")))
        await it.session.retryLastTurnAndWait()
        XCTAssertEqual(it.session.runs.last?.assistantText, "From one page.")
        XCTAssertEqual(it.pages.opened.count, 2, "The search and one page.")
    }

    func testOfTwoContinuedAtOnceOnlyOneGoesOn() async {
        it = ResearchApp(rule: .planIsApproval, model: ResearchModel([]))
        let store = it.app.researchStore, gate = it.app.tabs.tabs[0].confirmations
        func desk(_ id: String) async -> ResearchDesk {
            let date = Date(timeIntervalSince1970: 1_800_000_000)
            await store.save(ResearchRecord(id: id, question: "q", createdAt: date, updatedAt: date, summary: ResearchSummary(pageLimit: 20, tokenLimit: 500_000)))
            let desk = ResearchDesk(store: store, confirmations: gate, crossSite: { nil }, engine: { .google }, pages: { FakeResearchPages() })
            desk.begin(ResearchDesk.Turn(id: id + "-next") { _, _ in AgentModelTurnResponse(text: "NOTHING") })
            return desk
        }
        let a = await desk("a"), b = await desk("b")
        a.isBusyElsewhere = { [weak b] in b?.isGoing == true }
        b.isBusyElsewhere = { [weak a] in a?.isGoing == true }
        async let first = a.resume(["a"])
        async let second = b.resume(["b"])
        let both = await [first, second]
        XCTAssertEqual(both.count { $0 != nil }, 1)
        XCTAssertEqual([a, b].count(where: \.isGoing), 1)
        let left = await store.all().map(\.id).sorted()
        XCTAssertTrue([["a", "b-next"], ["a-next", "b"]].contains(left), "The other one's notes stay where they are: \(left)")
    }

    func testWithoutItsNotesItPlansAnew() async {
        let model = await stuckInPageThree()
        it.session.stop()
        await it.app.researchStore.remove([it.session.runs[0].id.uuidString])
        it.pages.onVisit = nil
        model.add(.success(ResearchModel.read(urls: [Self.urls[2]])))
        await it.session.continueResearchAndWait()
        XCTAssertTrue(model.results.last!.content.contains("Show the plan first"))
        XCTAssertEqual(it.session.runs.last?.research, nil)
    }

    func testTheStepLimitGoesOnAsAResearchToo() async {
        let model = ResearchModel(Self.start)
        it = ResearchApp(rule: .planIsApproval, model: model)
        it.app.settings.browserAgentMaxSteps = 2
        it.results("tablets test", Self.urls)
        await it.session.sendAndWait("Research the best tablets")
        XCTAssertEqual(it.session.runState.digestWord, "stepLimit")
        model.add(.success(ResearchModel.read(urls: [Self.urls[0]])))
        model.add(.success(ResearchModel.say("The report.")))
        await it.session.continueAfterStepLimitAndWait()
        XCTAssertEqual(it.session.runs.last?.research?.readCount, 1)
        XCTAssertEqual(it.asked, ["plan"])
    }
}
