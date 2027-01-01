import XCTest
@testable import WukongMind

/// Asking the Agent from Home and from an empty tab (docs/wukongmind/design-motion.md section 3).
@MainActor
final class HomeChatTests: XCTestCase {
    // MARK: Rows

    private func kinds(_ text: String, searchesFirst: Bool = true) -> [AddressInput.ActionKind] {
        let context = AddressInput.Context(canAskAgent: true, searchesFirst: searchesFirst) { SearchEngine.duckDuckGo.searchURL(for: $0) }
        return AddressInput.actions(for: text, context: context).map(\.kind)
    }

    func testOnHomeAQuestionSearchesFirstAndOffersTheAgentSecond() {
        for text in ["what is the tallest tree?", "best ramen in kyoto", "京都哪家拉面最好吃", "明天天气怎么样"] {
            XCTAssertEqual(kinds(text), [.webSearch, .askAgent], text)
        }
    }

    func testOnHomeAPlainWordOrAnAddressHasNoAgentRow() {
        XCTAssertEqual(kinds("weather"), [.webSearch])
        XCTAssertEqual(kinds("天气"), [.webSearch])
        XCTAssertEqual(kinds("bbc.com"), [.open, .webSearch])
    }

    func testOnAPageTheRowsStayAsTheyWere() {
        XCTAssertEqual(kinds("what is this page about?", searchesFirst: false), [.askAgent, .webSearch])
        XCTAssertEqual(kinds("best ramen in kyoto", searchesFirst: false), [.webSearch])
    }

    func testTheBarsContextSearchesFirstOnHomeOnly() throws {
        let app = try model()
        XCTAssertTrue(app.addressInputContext(for: app.browser).canAskAgent)
        XCTAssertTrue(app.addressInputContext(for: app.browser).searchesFirst)
        app.browser.load(page)
        XCTAssertTrue(app.addressInputContext(for: app.browser).canAskAgent)
        XCTAssertFalse(app.addressInputContext(for: app.browser).searchesFirst)
    }

    // MARK: Asking

    func testAskingOnAnEmptyTabRunsThereAndOpensTheChat() throws {
        let app = try model(), tab = app.tabs.currentTab
        app.router.splitLayout = false
        XCTAssertFalse(app.isDrawerAvailable)
        app.askAgentFromAddressBar("best ramen in kyoto", in: app.browser)
        XCTAssertEqual(tab.agentSession.runs.map(\.prompt), ["best ramen in kyoto"])
        XCTAssertEqual(app.tabs.currentTabID, tab.id, "the same tab")
        XCTAssertTrue(app.browser.showsForumsHome)
        XCTAssertTrue(app.router.wantsDrawer)
        XCTAssertTrue(app.isDrawerAvailable)
    }

    func testOnIPadAskingOnAnEmptyTabShowsThePanel() throws {
        let app = try model()
        app.router.splitLayout = true
        XCTAssertFalse(app.showsSplitPanel())
        app.askAgentFromAddressBar("best ramen in kyoto", in: app.browser)
        XCTAssertTrue(app.showsSplitPanel())
        app.toggleAIView()
        XCTAssertFalse(app.showsSplitPanel(), "the bar's button hides it")
        app.toggleAIView()
        XCTAssertTrue(app.showsSplitPanel(), "and brings it back")
    }

    func testAskingOnHomeOverAPageStartsInANewTab() throws {
        let app = try model(), covered = app.tabs.currentTab
        app.browser.load(page)
        app.showForumsHome()
        XCTAssertTrue(app.browser.showsForumsHome)
        app.askAgentFromAddressBar("best ramen in kyoto", in: app.browser)
        XCTAssertNotEqual(app.tabs.currentTabID, covered.id)
        XCTAssertNil(app.browser.currentURL, "the covered page does not go along")
        XCTAssertEqual(app.browserAgent.runs.map(\.prompt), ["best ramen in kyoto"])
        XCTAssertTrue(covered.agentSession.runs.isEmpty)
        XCTAssertEqual(covered.browser.currentURL, page)
    }

    func testWithThirtyTabsNothingIsSentAndTheFieldStays() throws {
        let app = try model(), covered = app.tabs.currentTab
        app.browser.load(page)
        app.showForumsHome()
        while app.tabs.canOpenTab { _ = app.tabs.openTab(inFront: false) }
        app.browser.setEditingAddress(true)
        app.askAgentFromAddressBar("best ramen in kyoto", in: app.browser)
        XCTAssertEqual(app.tabs.currentTabID, covered.id)
        XCTAssertTrue(app.browser.isEditingAddress)
        XCTAssertEqual(app.tabClosedToast?.message, BrowserTabs.personTabLimitMessage)
        XCTAssertTrue(app.tabs.tabs.allSatisfy { $0.agentSession.runs.isEmpty })
    }

    func testWithNoModelTheEmptyTabShowsTheSetupAndKeepsTheQuestion() throws {
        let app = try model(ready: false)
        app.router.splitLayout = false
        app.askAgentFromAddressBar("best ramen in kyoto", in: app.browser)
        XCTAssertTrue(app.router.pendingProviderSetup)
        XCTAssertEqual(app.drafts.goal, "best ramen in kyoto")
        XCTAssertTrue(app.browserAgent.runs.isEmpty)
        XCTAssertTrue(app.router.wantsDrawer && app.isDrawerAvailable, "the setup has a place to show")
    }

    // MARK: The chat on Home

    func testTheChatOpensAgainAndStaysOpenWhenCleared() throws {
        let app = try model()
        app.router.splitLayout = false
        XCTAssertFalse(app.openChatForAgent(), "nothing was asked")
        app.askAgentFromAddressBar("best ramen in kyoto", in: app.browser)
        app.browserAgent.stop()
        app.router.closeDrawer()
        XCTAssertTrue(app.openChatForAgent())
        XCTAssertTrue(app.router.wantsDrawer)
        app.browserAgent.resetConversation()
        XCTAssertTrue(app.isDrawerAvailable)
    }

    func testAnotherEmptyTabHasNoChat() throws {
        let app = try model(), asked = app.tabs.currentTabID
        app.askAgentFromAddressBar("best ramen in kyoto", in: app.browser)
        XCTAssertNotNil(app.openNewTabFromUI())
        XCTAssertFalse(app.homeHasChat)
        XCTAssertFalse(app.showAIView())
        XCTAssertTrue(app.tabs.switchToTab(id: asked))
        XCTAssertTrue(app.homeHasChat)
    }

    func testAClosedHomeChatComesBackWithItsAnswer() async throws {
        let app = try model(), tab = app.tabs.currentTab
        tab.agentSession.configureDebugModelClient(RecordedModelClient([.success(AgentModelTurnResponse(text: "Try the one by the station."))]))
        await tab.agentSession.sendAndWait("best ramen in kyoto")
        XCTAssertNotNil(app.tabs.openTab(inFront: false))
        XCTAssertTrue(app.closeTabWithUndo(id: tab.id))
        XCTAssertEqual(app.reopenableClosedTabs.map(\.savedTab.id), [tab.id])
        XCTAssertEqual(app.reopenNewestClosedTab()?.id, tab.id)
        XCTAssertEqual(app.browserAgent.runs.first?.assistantText, "Try the one by the station.")
        XCTAssertTrue(app.homeHasChat)
    }

    func testThePanelFollowsTheTabsPlace() {
        XCTAssertEqual(AIViewPlace.homeChat.panelMode(from: .page, mode: .auto), .shown, "a page that did not load leaves the answer up")
        XCTAssertEqual(AIViewPlace.homeChat.panelMode(from: .page, mode: .hidden), .hidden)
        XCTAssertEqual(AIViewPlace.homeChat.panelMode(from: .home, mode: .shown), .shown, "just asked")
        XCTAssertEqual(AIViewPlace.homeChat.panelMode(from: .home, mode: .auto), .auto)
        XCTAssertEqual(AIViewPlace.home.panelMode(from: .page, mode: .shown), .auto)
        XCTAssertEqual(AIViewPlace.page.panelMode(from: .homeChat, mode: .shown), .auto)
    }

    // MARK: A run without a page

    func testPageToolsSayThatNoPageIsOpenAndThePromptNamesNone() async throws {
        let app = try model()
        let tools: [(String, [String: JSONValue])] = [
            ("read_page", [:]), ("run_js", ["code": .string("return document.cookie")]), ("reload_page", [:])
        ]
        let client = RecordedModelClient([
            .success(AgentModelTurnResponse(text: "", toolCalls: tools.enumerated().map { AgentModelToolCall(id: "c\($0)", name: $1.0, arguments: $1.1) })),
            .success(AgentModelTurnResponse(text: "No page."))
        ])
        app.browserAgent.configureDebugModelClient(client)
        await app.browserAgent.sendAndWait("best ramen in kyoto")
        let rows = try XCTUnwrap(app.browserAgent.runs.first?.toolCalls)
        XCTAssertEqual(rows.map(\.toolName), tools.map(\.0))
        for row in rows {
            XCTAssertTrue(row.isError, row.toolName)
            XCTAssertTrue(row.resultText.contains(NoPageGate.message), "\(row.toolName): \(row.resultText)")
        }
        let sent = try XCTUnwrap(client.recordedRequests.first).messages.map { String(describing: $0) }.joined()
        XCTAssertTrue(sent.contains("(no page loaded)"))
        XCTAssertFalse(sent.contains("about:blank"))
    }

    func testOnceAPageIsOpenTheGuardLetsToolsThrough() async throws {
        let app = try model()
        app.browser.ignoresNavigationFailures = true
        app.browser.loadSamplePage("<p>Story</p>", at: page)
        app.browserAgent.configureDebugModelClient(RecordedModelClient([
            .success(AgentModelTurnResponse(text: "", toolCalls: [AgentModelToolCall(id: "c", name: "run_js", arguments: ["code": .string("return 1 + 1")])])),
            .success(AgentModelTurnResponse(text: "Two."))
        ]))
        await app.browserAgent.sendAndWait("what is 1 + 1?")
        let row = try XCTUnwrap(app.browserAgent.runs.first?.toolCalls.first)
        XCTAssertFalse(row.resultText.contains(NoPageGate.message), row.resultText)
    }

    /// No page, so no site is the user's own: an address they did not write asks first, one they wrote does not.
    func testWithoutAPageEverySiteTheUserDidNotNameAsksFirst() {
        let run = AgentRunCrossSiteState(prompt: "read https://a.example.org/x for me", pageURL: "")
        func asks(_ url: String) -> Bool {
            let args: [String: JSONValue] = ["url": .string(url)]
            return CrossSiteJudge.leavesPageSite(
                tool: "navigate", args: args, targets: CrossSiteJudge.targets(tool: "navigate", args: args, pageURLs: []), context: run.context(pageURL: "")
            )
        }
        XCTAssertFalse(asks("https://a.example.org/x"))
        XCTAssertTrue(asks("https://a.example.org/other?q=secret"))
        XCTAssertTrue(asks("https://b.example.org/"))
    }

    // MARK: Fixtures

    private let page = URL(string: "https://news.example.invalid/story")!

    private func model(ready: Bool = true) throws -> AppModel {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        let app = AppModel(store: PersistentStore(fileURL: directory.appendingPathComponent("state.json"), keys: InMemoryProviderKeyStore()))
        app.allowAllAIProviders()
        if ready {
            var ollama = app.settings.configuration(for: .ollama)
            ollama.baseURL = "http://127.0.0.1:9"
            ollama.model = "test-model"
            app.settings.setConfiguration(ollama, for: .ollama)
            app.settings.setModel(ModelSelection(provider: .ollama, model: "test-model"), for: .browserAgent)
        } else {
            app.settings.setModel(ModelSelection(provider: .anthropic, model: "claude-haiku-5-5"), for: .browserAgent)
        }
        addTeardownBlock { @MainActor in
            for tab in app.tabs.tabs {
                tab.agentSession.stop()
                tab.browser.existingWebView?.stopLoading()
            }
            try? FileManager.default.removeItem(at: directory)
        }
        return app
    }
}
