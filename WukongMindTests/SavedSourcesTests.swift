import XCTest
@testable import WukongMind

/// An answer from ordinary pages keeps the links it cites as its sources: shown, shared and continued with them.
@MainActor
final class SavedSourcesTests: XCTestCase {
    private let page = "https://news.invalid/story/42"
    private let cited = """
    It opens in spring, says [the operator](https://ferry.invalid/plan?year=2027), and costs 4 euros \
    ([budget](https://city.invalid/budget)). The [plan again](https://ferry.invalid/plan?year=2027) has the map. \
    Not cited: https://plain.invalid/ and `[code](https://code.invalid/)`.
    """

    private func makeApp() -> AppModel {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("wukong-sources-\(UUID().uuidString)", isDirectory: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: dir) }
        return AppModel(
            store: PersistentStore(fileURL: dir.appendingPathComponent("state.json"), keys: InMemoryProviderKeyStore()),
            workspaceDirectory: dir.appendingPathComponent("ws", isDirectory: true)
        )
    }

    private func answer(_ text: String) -> BrowserAgentAnswer {
        BrowserAgentAnswer(question: "When?", text: text, shapes: [], provider: .ollama, model: "m", origin: .typed, pageURL: page, startedAt: Date())
    }

    /// Rows: filed at the end of its turn, and filed when the chat is left.
    func testTheLinksAnOrdinaryPageAnswerCitesAreItsSources() throws {
        let app = makeApp()
        let atTheEnd = try XCTUnwrap(app.saveAgentAnswer(answer(cited)))
        app.deleteAgentRun(id: atTheEnd.id)
        let turn = BrowserAgentRun(
            id: UUID(), prompt: "When?", toolCalls: [], assistantText: cited, state: .stopped(step: 1), tokenUsage: .zero, startedAt: Date(timeIntervalSince1970: 10)
        )
        app.browserAgent.restoreConversation(SavedAgentConversation(messages: [], runs: [turn], tokenUsage: .zero, history: []))
        app.browserAgent.resetConversation()
        let onLeaving = try XCTUnwrap(app.agentRuns.first)

        for run in [atTheEnd, onLeaving] {
            XCTAssertEqual(run.sources.map(\.title), ["the operator", "budget"])
            XCTAssertEqual(run.sources.map(\.url), ["https://ferry.invalid/plan?year=2027", "https://city.invalid/budget"])
            XCTAssertEqual(run.sources.map(\.number), [1, 2])
            XCTAssertTrue(run.sources.allSatisfy(\.cited))
        }
    }

    /// An answer saved before its links were kept shows them too, and hands them to the chat it is continued in.
    func testAnOlderAnswerTakesItsSourcesFromItsText() async throws {
        let app = makeApp()
        var run = try XCTUnwrap(app.saveAgentAnswer(answer(cited)))
        run.sources = []
        let shown = SavedAnswerView.sources(of: run, sessions: [:], parse: app.linkParser(for: run))
        XCTAssertEqual(shown.map(\.title), ["the operator", "budget"])

        await app.continueSavedAnswer(run)
        let restored = try XCTUnwrap(app.tabs.currentTab.agentSession.runs.first)
        XCTAssertEqual(restored.continuedFrom?.sources.map(\.url), ["https://ferry.invalid/plan?year=2027", "https://city.invalid/budget"])
    }

    func testACopiedOrSharedAnswerEndsWithItsCitedSources() {
        func source(_ number: Int, _ title: String, cited: Bool = true) -> AgentSources.Source {
            .init(number: number, title: title, url: URL(string: "https://a.invalid/\(number)")!, topicID: nil, postNumber: nil, cited: cited)
        }
        let list = AgentSources.list(of: [source(1, "The plan"), source(2, "2"), source(3, "S3"), source(4, "https://a.invalid/4"), source(5, "Only read", cited: false)])
        XCTAssertEqual(list.components(separatedBy: "\n").suffix(4), [
            "1. The plan: https://a.invalid/1", "2. https://a.invalid/2", "3. https://a.invalid/3", "4. https://a.invalid/4"
        ])
        XCTAssertEqual(AgentSources.list(of: [source(1, "Only read", cited: false)]), "")
    }

    /// Ordinary pages make no result cards: opening one must not take away the cards on screen.
    func testOpeningAnOrdinarySourceLeavesTheListOnScreen() {
        let app = makeApp()
        let item = BrowseItem(kind: .searchHit, siteURL: "https://forum.invalid", topicID: "7", slug: "t", postNumber: nil, title: "A thread")
        app.browseCursor.replace(with: [item], origin: .search("ferry"))
        let source = AgentSources.Source(number: 1, title: "Plan", url: URL(string: "https://ferry.invalid/plan")!, topicID: nil, postNumber: nil, cited: true)
        app.followSources([source], selecting: source, siteURL: "https://news.invalid")
        XCTAssertEqual(app.browseCursor.items.map(\.topicID), ["7"])
        XCTAssertEqual(app.browseCursor.origin, .search("ferry"))
    }
}
