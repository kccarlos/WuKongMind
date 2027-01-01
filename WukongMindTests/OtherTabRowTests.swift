import XCTest
@testable import WukongMind

/// The rows about Agent runs that the person does not see (OtherTabRow.swift, Dock.swift).
@MainActor
final class OtherTabRowTests: XCTestCase {
    private func news(_ state: AgentRingState, _ tab: String = "t2", host: String? = "shop.example") -> OtherTabNews {
        OtherTabNews(tabID: tab, state: state, host: host)
    }

    func testATabThatWaitsComesFirst() {
        XCTAssertNil(OtherTabNews.first(of: [news(.idle), news(.working)]))
        XCTAssertEqual(OtherTabNews.first(of: [news(.working, "a"), news(.failed, "b"), news(.done, "c")])?.tabID, "b")
        XCTAssertEqual(OtherTabNews.first(of: [news(.done, "a"), news(.needsYou, "b")])?.tabID, "b")
    }

    func testTheRowsPlace() {
        func layer(drawer: Bool = false, voice: Bool = false, needsYou: Bool = false, answer: Bool = false, problem: Bool = false, other: OtherTabNews?) -> BottomLayer {
            .resolve(drawerOpen: drawer, voiceShowing: voice, needsYou: needsYou, answerReady: answer, problem: problem, otherTab: other, ringTip: true)
        }
        let waits = news(.needsYou), done = news(.done)
        XCTAssertEqual(layer(other: done), .barWithOtherTab(done))
        XCTAssertEqual(layer(answer: true, problem: true, other: done), .barWithAnswerReady)
        XCTAssertEqual(layer(problem: true, other: done), .barWithProblem)
        XCTAssertEqual(layer(answer: true, problem: true, other: waits), .barWithOtherTab(waits))
        XCTAssertEqual(layer(needsYou: true, other: waits), .barWithNeedsYou)
        XCTAssertEqual(layer(voice: true, other: waits), .barWithVoice)
        XCTAssertEqual(layer(drawer: true, other: waits), .drawer)
    }

    func testItSaysWhereAndWhat() {
        XCTAssertEqual(news(.done).text, "shop.example · \(AgentRingState.done.accessibilityValue ?? "-")")
        XCTAssertFalse(news(.failed, host: nil).place.isEmpty)
        XCTAssertTrue(news(.needsYou).spoken.contains("shop.example"))
    }

    func testARunInAnotherTabIsToldUntilItsChatIsOpen() async throws {
        let app = makeApp(store())
        let tab = app.tabs.currentTab, session = tab.agentSession
        tab.browser.setPageContext(PageContext(url: URL(string: "https://www.shop.example/cart")!))
        session.configureDebugModelClient(BrowserAgentDemoClient(mode: .running))
        session.send("Look")
        XCTAssertTrue(session.isRunning)
        XCTAssertNotNil(app.tabs.openTab(inFront: true))
        XCTAssertNil(app.otherTabNews, "still working")

        let asked = Task { try await tab.confirmations.ask(tool: "http_request", question: "Send?") }
        while tab.confirmations.pending.isEmpty { await Task.yield() }
        XCTAssertEqual(app.otherTabNews, OtherTabNews(tabID: tab.id, state: .needsYou, host: "shop.example"))
        tab.confirmations.cancelAll()
        _ = try? await asked.value

        session.finish(run: try XCTUnwrap(session.runs.last?.id), as: .completed(steps: 1, duration: 3))
        let news = try XCTUnwrap(app.otherTabNews)
        XCTAssertEqual(news.state, .done)

        let request = app.assistantRequest
        app.openOtherTab(news)
        XCTAssertEqual(app.tabs.currentTabID, tab.id)
        XCTAssertEqual(app.assistantRequest, request + 1)
        XCTAssertNil(app.otherTabNews)
        session.markCurrentRunSeen()
        XCTAssertNotNil(app.tabs.openTab(inFront: true))
        XCTAssertNil(app.otherTabNews, "the answer was seen")
    }

    /// An empty tab with a chat has no page and no site: the tap goes there and the chat opens over Home.
    func testARunInAnEmptyTabOpensOverHome() async throws {
        let app = makeApp(store()), tab = app.tabs.currentTab
        app.router.splitLayout = false
        app.showForumsHome()
        let home = tab.browser.isForumsHomeRequested
        XCTAssertTrue(home)
        tab.agentSession.configureDebugModelClient(RecordedModelClient([.success(AgentModelTurnResponse(text: "By the station."))]))
        app.askAgentFromAddressBar("best ramen in kyoto", in: app.browser)
        app.router.closeDrawer()
        let other = try XCTUnwrap(app.openNewTabFromUI())
        other.browser.load(URL(string: "https://news.example.invalid/story")!)
        other.browser.stopLoading()
        try await waitUntil { !tab.agentSession.isRunning }

        let news = try XCTUnwrap(app.otherTabNews)
        XCTAssertEqual(news, OtherTabNews(tabID: tab.id, state: .done, host: nil))
        XCTAssertEqual(app.bottomLayer, .barWithOtherTab(news))
        XCTAssertTrue(news.text.hasPrefix(String(localized: "Another tab")))

        let request = app.assistantRequest
        app.openOtherTab(news)
        XCTAssertEqual(app.tabs.currentTabID, tab.id)
        XCTAssertTrue(tab.browser.isForumsHomeRequested, "Home stays: there is no page under it")
        XCTAssertTrue(app.homeHasChat)
        XCTAssertTrue(app.isDrawerAvailable)
        // ContentView answers the request with this.
        XCTAssertEqual(app.assistantRequest, request + 1)
        XCTAssertTrue(app.showAIView())
        XCTAssertTrue(app.router.wantsDrawer)
    }

    /// An answer nobody looked at before the app was quit is old news after the next start, as it is for the ring.
    func testAfterAQuitAndStartAnOldRunIsNotTold() async throws {
        let store = store()
        let first = makeApp(store), tab = first.tabs.currentTab
        tab.agentSession.configureDebugModelClient(RecordedModelClient([.success(AgentModelTurnResponse(text: "By the station."))]))
        await tab.agentSession.sendAndWait("best ramen in kyoto")
        XCTAssertNotNil(first.tabs.openTab(inFront: true))
        XCTAssertEqual(first.otherTabNews?.tabID, tab.id)
        first.flushPendingSaves()

        let second = makeApp(store)
        XCTAssertNotEqual(second.tabs.currentTabID, tab.id)
        let restored = try XCTUnwrap(second.tabs.tab(id: tab.id)).agentSession
        XCTAssertNil(second.otherTabNews)
        // Also once its chat has been read from the disk.
        restored.loadConversationIfNeeded()
        XCTAssertEqual(restored.runs.map(\.prompt), ["best ramen in kyoto"])
        XCTAssertNil(second.otherTabNews)
    }

    // MARK: Helpers

    private func store() -> PersistentStore {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: directory) }
        return PersistentStore(fileURL: directory.appendingPathComponent("state.json"), keys: InMemoryProviderKeyStore())
    }

    private func makeApp(_ store: PersistentStore) -> AppModel {
        let app = AppModel(store: store, backgroundGrace: FakeBackgroundGrace())
        app.usesDirectForumRequests = true
        app.settings.hasCompletedOnboarding = true
        app.settings.acceptedTermsVersion = TermsOfUse.currentVersion
        var configuration = app.settings.configuration(for: .anthropic)
        configuration.apiKey = "k"
        app.setConfiguration(configuration, for: .anthropic)
        app.selectModel(ModelSelection(provider: .anthropic, model: "claude-haiku-5-5"), for: .role(.browserAgent))
        app.allowAllAIProviders()
        addTeardownBlock { @MainActor in
            for tab in app.tabs.tabs {
                tab.agentSession.stop()
                tab.browser.existingWebView?.stopLoading()
            }
        }
        return app
    }

    private func waitUntil(_ condition: () -> Bool) async throws {
        let deadline = ContinuousClock.now + .seconds(30)
        while !condition() {
            guard ContinuousClock.now < deadline else { return XCTFail("The condition did not come.") }
            try await Task.sleep(for: .milliseconds(10))
        }
    }
}
