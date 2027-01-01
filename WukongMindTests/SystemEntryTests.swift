import AppIntents
import XCTest
@testable import WukongMind

/// App Intents and Siri suggestions: each intent's perform hands the right
/// action to the app (through a fake router), actions that arrive during
/// launch wait for the UI, the forum entity's query lists pinned forums
/// first, the AppModel carries each action out (summarize, ask, Today,
/// podcast, voice), and topics are donated only while the switch is on.
@MainActor
final class SystemEntryTests: XCTestCase {
    private let site = "https://forum.example.com"
    private let topicURL = URL(string: "https://forum.example.com/t/topic/42")!

    override func setUp() async throws {
        SystemEntry.reset()
        SystemEntry.clipboard = { nil }
        SystemEntry.storedForums = { [] }
        SystemEntry.storedTopics = { [] }
    }

    override func tearDown() async throws {
        SystemEntry.reset()
    }

    // MARK: Intents

    func testSummarizeLinkUsesTheLinkOrTheClipboard() async throws {
        let router = FakeSystemRouter()
        SystemEntry.attach(router)

        _ = try await SummarizeLinkIntent(url: topicURL).perform()
        XCTAssertEqual(router.actions, [.summarize(topicURL)])

        SystemEntry.clipboard = { "Look at this\nhttps://forum.example.com/t/other/7 thanks" }
        _ = try await SummarizeLinkIntent(url: nil).perform()
        XCTAssertEqual(router.actions.last, .summarize(URL(string: "https://forum.example.com/t/other/7")!))

        SystemEntry.clipboard = { "no link here" }
        do {
            _ = try await SummarizeLinkIntent(url: nil).perform()
            XCTFail("expected an error")
        } catch {
            XCTAssertEqual(error as? SystemEntryError, .noLink)
        }
        XCTAssertThrowsError(try SystemEntry.summaryLink(URL(string: "mailto:someone@example.com")))
        XCTAssertEqual(router.actions.count, 2)
    }

    func testAskForumNeedsAQuestionAndNamesTheForum() async throws {
        let router = FakeSystemRouter()
        SystemEntry.attach(router)
        let forum = ForumEntity(id: site, name: "Example", host: "forum.example.com")

        _ = try await AskForumIntent(forum: forum, question: "  Did anyone fix the layer shifts?  ").perform()
        XCTAssertEqual(router.actions, [.ask(siteURL: site, question: "Did anyone fix the layer shifts?")])

        do {
            _ = try await AskForumIntent(forum: forum, question: "   ").perform()
            XCTFail("expected an error")
        } catch {
            XCTAssertEqual(error as? SystemEntryError, .emptyQuestion)
        }
    }

    func testTheOtherIntentsSendTheirActions() async throws {
        let router = FakeSystemRouter()
        SystemEntry.attach(router)
        _ = try await StartVoiceChatIntent().perform()
        _ = try await OpenTopicIntent(target: TopicEntity(id: "forum.example.com/t/3", title: "T", forumName: "F")).perform()
        // What the widgets and the controls run.
        _ = try await NewSearchIntent().perform()
        _ = try await NewQuestionIntent().perform()
        XCTAssertEqual(router.actions, [.startVoice, .openTopic(topicKey: "forum.example.com/t/3"), .newSearch, .newQuestion])
    }

    func testBrowserIntentsTakeWordsAndWebLinksOnly() async throws {
        let router = FakeSystemRouter()
        SystemEntry.attach(router)
        let bare = try XCTUnwrap(URL(string: "example.com/a"))
        _ = try await AskAgentIntent(question: " What is this? ", url: topicURL).perform()
        _ = try await AskAgentIntent(question: "What is new?").perform()
        _ = try await SearchWebIntent(words: " tea & cake ").perform()
        _ = try await OpenLinkIntent(url: bare).perform()
        let sent: [SystemEntryAction] = [
            .askAgent(question: "What is this?", url: topicURL),
            .askAgent(question: "What is new?", url: nil),
            .search("tea & cake"),
            .openLink(URL(string: "https://example.com/a")!)
        ]
        XCTAssertEqual(router.actions, sent)

        for refused in ["javascript:alert(1)", "file:///etc/hosts", "mailto:a@example.com", "wukongmind://open?url=x", "word"] {
            let url = try XCTUnwrap(URL(string: refused))
            for intent in [OpenLinkIntent(url: url), AskAgentIntent(question: "Q", url: url)] as [any AppIntent] {
                do {
                    _ = try await intent.perform()
                    XCTFail("\(refused) was taken")
                } catch {
                    XCTAssertEqual(error as? SystemEntryError, .notAWebLink)
                }
            }
        }
        do {
            _ = try await AskAgentIntent(question: " ").perform()
            XCTFail("no question")
        } catch { XCTAssertEqual(error as? SystemEntryError, .emptyQuestion) }
        do {
            _ = try await SearchWebIntent(words: " ").perform()
            XCTFail("no words")
        } catch { XCTAssertEqual(error as? SystemEntryError, .emptySearch) }
        XCTAssertEqual(router.actions, sent)
    }

    func testActionsBeforeTheUIIsUpWaitForIt() async throws {
        _ = try await StartVoiceChatIntent().perform()
        _ = try await OpenTopicIntent(target: TopicEntity(id: "forum.example.com/t/3", title: "T", forumName: "F")).perform()
        XCTAssertEqual(SystemEntry.pending, [.startVoice, .openTopic(topicKey: "forum.example.com/t/3")])

        let router = FakeSystemRouter()
        SystemEntry.attach(router)
        XCTAssertEqual(router.actions, [.startVoice, .openTopic(topicKey: "forum.example.com/t/3")])
        XCTAssertEqual(SystemEntry.pending, [])
    }

    // MARK: Forum entity

    func testForumQueryListsPinnedForumsFirstAndMatchesNames() async throws {
        let router = FakeSystemRouter()
        router.forums = [
            Forum(siteURL: "https://recent.example.com", kind: .discourse, name: "Recent Café", lastVisitedAt: Date(timeIntervalSince1970: 50)),
            Forum(siteURL: "https://second.example.com", kind: .discourse, name: "Second", isPinned: true, pinOrder: 1),
            Forum(siteURL: "https://first.example.com", kind: .discourse, name: "First", isPinned: true, pinOrder: 0),
            Forum(siteURL: "https://newer.example.com", kind: .discourse, name: "Newer", lastVisitedAt: Date(timeIntervalSince1970: 90))
        ]
        SystemEntry.attach(router)
        let query = ForumEntityQuery()

        let suggested = try await query.suggestedEntities()
        XCTAssertEqual(suggested.map(\.name), ["First", "Second", "Newer", "Recent Café"])
        XCTAssertEqual(suggested.first?.host, "first.example.com")

        let matched = try await query.entities(matching: "cafe")
        XCTAssertEqual(matched.map(\.id), ["https://recent.example.com"], "accents and case are ignored")
        let byHost = try await query.entities(matching: "second.example")
        XCTAssertEqual(byHost.map(\.name), ["Second"])

        let found = try await query.entities(for: ["https://second.example.com", "https://gone.example.com"])
        XCTAssertEqual(found.map(\.name), ["Second"])
    }

    func testWithoutTheAppTheQueryReadsTheSavedForums() async throws {
        SystemEntry.storedForums = { [Forum(siteURL: "https://stored.example.com", kind: .discourse, name: "Stored", isPinned: true)] }
        let suggested = try await ForumEntityQuery().suggestedEntities()
        XCTAssertEqual(suggested.map(\.name), ["Stored"])
    }

    func testTheStoredSnapshotIsReadWithoutTheApp() throws {
        let fileURL = FileManager.default.temporaryDirectory
            .appendingPathComponent(UUID().uuidString, isDirectory: true)
            .appendingPathComponent("state.json")
        var session = TopicSession(siteURL: site, topicID: "5", url: URL(string: "\(site)/t/five/5")!, title: "Five")
        session.rawPages = [RawForumPage(page: 1, content: "long text")]
        session.openedByUserAt = Date()
        let agentRead = TopicSession(siteURL: site, topicID: "6", url: URL(string: "\(site)/t/six/6")!, title: "Six")
        try PersistentStore(fileURL: fileURL).save(AppSnapshot(
            sessions: [session, agentRead],
            forums: [
                Forum(siteURL: "https://recent.example.com", kind: .discourse, name: "Recent", lastVisitedAt: Date()),
                Forum(siteURL: site, kind: .discourse, name: "Pinned", isPinned: true)
            ]
        ))
        StoredSnapshot.fileURLOverride = fileURL
        defer { StoredSnapshot.fileURLOverride = nil }
        SystemEntry.storedForums = { StoredSnapshot.forums() }

        XCTAssertEqual(SystemEntry.forumChoices().map(\.name), ["Pinned", "Recent"])
        XCTAssertEqual(StoredSnapshot.topics().map { "\($0.id)|\($0.title)|\($0.forumName)" }, ["forum.example.com/t/5|Five|Pinned"])
    }

    // MARK: The app carries them out

    func testSummarizeOpensTheTopicAndSummarizesItOnceReady() throws {
        let app = makeApp(ready: true)
        app.perform(.summarize(topicURL))
        deliverTopicPage(to: app)
        XCTAssertGreaterThan(app.assistantRequest, 0)
        XCTAssertEqual(app.assistantMode, .summary)
        XCTAssertTrue(app.activities.contains { $0.type == .summary && $0.topicKey == "forum.example.com/t/42" })
        for record in app.activities where !record.status.isTerminal { app.cancel(record: record) }
    }

    /// Ask a Site opens the site and, once its page is up, sends the
    /// question to the Agent with that site's tools (One loop 13).
    func testAskSendsTheQuestionToTheAgentOnceTheForumPageIsUp() async throws {
        let app = makeApp(ready: true)
        app.recordVisit(siteURL: site, kind: .discourse, name: "Example", iconURL: nil)
        let client = RecordedModelClient([.success(AgentModelTurnResponse(text: "People pinned the firmware."))])
        app.browserAgent.configureDebugModelClient(client)
        app.perform(.ask(siteURL: site, question: "Did anyone fix it?"))
        XCTAssertEqual(app.assistantMode, .browserAgent)
        XCTAssertGreaterThan(app.assistantRequest, 0)
        XCTAssertTrue(app.agentRuns.isEmpty, "no Research run")

        // The forum's page "loads": no real navigation, only its page context.
        app.browser.stopLoading()
        deliverTopicPage(to: app)
        let deadline = Date().addingTimeInterval(60)
        while client.recordedRequests.isEmpty, Date() < deadline { try await Task.sleep(for: .milliseconds(50)) }
        let request = try XCTUnwrap(client.recordedRequests.first, "the question never reached the Agent")
        XCTAssertTrue(request.tools.map(\.name).contains("search_forum"), "the run has the forum's tools")
        XCTAssertEqual(app.browserAgent.runs.first?.origin, .shortcut)
        app.browserAgent.stop()
    }

    func testAskWithoutAModelKeepsTheQuestionAndAsksForSetup() {
        let app = makeApp(ready: false)
        app.perform(.ask(siteURL: site, question: "Did anyone fix it?"))
        XCTAssertTrue(app.agentRuns.isEmpty)
        XCTAssertFalse(app.browserAgent.isRunning)
        XCTAssertEqual(app.drafts.goal, "Did anyone fix it?")
        XCTAssertEqual(app.needsProviderSetup, .browserAgent)
    }

    /// Home's Ask the forum opens the forum and the Agent with "Search this
    /// forum…" started in the composer.
    func testHomesAskTheForumOpensTheAgentWithASearchStarted() throws {
        let app = makeApp(ready: true)
        app.recordVisit(siteURL: site, kind: .discourse, name: "Example", iconURL: nil)
        app.askForum(try XCTUnwrap(app.forum(for: site)))
        XCTAssertEqual(app.assistantMode, .browserAgent)
        XCTAssertGreaterThan(app.assistantRequest, 0)
        XCTAssertEqual(app.drafts.goal, PageSuggestion.searchForum.composerText)
        XCTAssertNil(app.needsProviderSetup)
    }

    /// The link opens in a tab of its own, and the Agent there gets the question once the page is up.
    func testAskTheAgentAboutALinkLeavesTheOpenTabAlone() async throws {
        let server = try await LocalHTTPServer.start()
        defer { server.stop() }
        let app = makeApp(ready: true)
        app.perform(.openLink(topicURL))
        let first = app.tabs.currentTab
        XCTAssertEqual(app.tabs.tabs.count, 1, "an empty tab is used")
        first.browser.stopLoading()

        let page = URL(string: "http://127.0.0.1:\(server.port)/offer")!
        app.router.isTabOverviewPresented = true
        app.requestedSettingsPage = .voice
        app.perform(.askAgent(question: "Is it a good price?", url: page))
        let tab = app.tabs.currentTab
        XCTAssertNotEqual(tab.id, first.id)
        XCTAssertEqual(first.browser.currentURL, topicURL)
        XCTAssertEqual(tab.browser.currentURL, page)
        XCTAssertFalse(app.router.isTabOverviewPresented)
        XCTAssertNil(app.requestedSettingsPage)
        XCTAssertGreaterThan(app.assistantRequest, 0)

        tab.agentSession.configureDebugModelClient(RecordedModelClient([.success(AgentModelTurnResponse(text: "Yes."))]))
        try await waitUntil { !tab.agentSession.runs.isEmpty }
        XCTAssertEqual(tab.agentSession.runs.first?.prompt, "Is it a good price?")
        XCTAssertEqual(tab.agentSession.runs.first?.origin, .shortcut)
        XCTAssertEqual(tab.agentSession.returnedText, "")
        XCTAssertTrue(first.agentSession.runs.isEmpty)
        tab.agentSession.stop()
    }

    /// The question is about the page that was asked for. When that one does not load, or another takes its place, it is not
    /// sent but waits in the box of its own tab, also when the person has gone to another tab.
    func testAQuestionWhosePageDoesNotComeWaitsInItsOwnTab() async throws {
        let server = try await LocalHTTPServer.start()
        defer { server.stop() }
        let gone = URL(string: "http://127.0.0.1:1/offer")!
        let page = URL(string: "http://127.0.0.1:\(server.port)/offer")!
        let other = URL(string: "http://127.0.0.1:\(server.port)/other")!

        for isReplaced in [false, true] {
            let app = makeApp(ready: true)
            app.perform(.askAgent(question: "Is it a good price?", url: isReplaced ? page : gone))
            let tab = app.tabs.currentTab
            tab.agentSession.configureDebugModelClient(RecordedModelClient([.success(AgentModelTurnResponse(text: "Yes."))]))
            if isReplaced { tab.browser.load(other) }
            XCTAssertNotNil(app.tabs.openTab(inFront: true))
            try await waitUntil { !tab.agentSession.returnedText.isEmpty || !tab.agentSession.runs.isEmpty }
            XCTAssertEqual(tab.agentSession.returnedText, "Is it a good price?")
            XCTAssertTrue(tab.agentSession.runs.isEmpty)
            XCTAssertEqual(app.drafts.goal, "", "not in the box of the tab in front")
            XCTAssertEqual(app.browserAgent.returnedText, "")
            tab.browser.stopLoading()
        }
    }

    func testWithAllTabsOpenARunKeepsItsPage() throws {
        let app = makeApp(ready: true)
        while app.tabs.canOpenTab { XCTAssertNotNil(app.tabs.openTab(inFront: true)) }
        let tab = app.tabs.currentTab
        app.perform(.openLink(topicURL))
        XCTAssertEqual(tab.browser.currentURL, topicURL, "no run: the tab in front is used")
        tab.browser.stopLoading()
        XCTAssertNil(app.tabClosedToast)

        tab.agentSession.configureDebugModelClient(BrowserAgentDemoClient(mode: .running))
        tab.agentSession.send("Look")
        XCTAssertTrue(tab.agentSession.isRunning)
        app.perform(.askAgent(question: "Is it a good price?", url: URL(string: "https://shop.example/offer")!))
        XCTAssertEqual(tab.browser.currentURL, topicURL)
        XCTAssertEqual(app.tabs.currentTabID, tab.id)
        XCTAssertEqual(app.tabClosedToast?.message, BrowserTabs.personTabLimitMessage)
        XCTAssertEqual(app.drafts.goal, "Is it a good price?", "the question is not lost")

        for action in [SystemEntryAction.newSearch, .newQuestion] {
            let toast = app.tabClosedToast?.id
            app.perform(action)
            XCTAssertNotEqual(app.tabClosedToast?.id, toast, "says why nothing opened")
            XCTAssertEqual(app.tabs.currentTabID, tab.id)
            XCTAssertFalse(tab.browser.isEditingAddress)
            XCTAssertFalse(app.drafts.wantsFocus)
        }
        tab.agentSession.stop()
    }

    func testASearchOpensTheSearchPage() {
        let app = makeApp(ready: false)
        app.settings.searchEngine = .duckDuckGo
        app.perform(.search("tea & cake"))
        XCTAssertEqual(app.browser.currentURL, app.webSearchURL(query: "tea & cake"))
        XCTAssertEqual(app.assistantRequest, 0, "a search does not ask the Agent")
        app.browser.stopLoading()
    }

    func testAQuestionWithoutALinkStartsInAnEmptyTab() async throws {
        let app = makeApp(ready: true)
        app.perform(.openLink(topicURL))
        let page = app.tabs.currentTab
        page.browser.stopLoading()

        var asked = [page.id]
        for question in ["Which tea is best?", "And which cake?"] {
            app.perform(.askAgent(question: question, url: nil))
            let tab = app.tabs.currentTab
            XCTAssertFalse(asked.contains(tab.id), "neither over the page nor in the chat of the question before")
            asked.append(tab.id)
            XCTAssertTrue(app.homeHasChat, "the chat opens over Home")
            tab.agentSession.configureDebugModelClient(RecordedModelClient([.success(AgentModelTurnResponse(text: "Green."))]))
            try await waitUntil { !tab.agentSession.runs.isEmpty }
            XCTAssertEqual(tab.agentSession.runs.first?.prompt, question)
            XCTAssertEqual(tab.agentSession.runs.first?.origin, .shortcut)
            XCTAssertNil(tab.browser.currentURL, "nothing is loaded for it")
            tab.agentSession.stop()
        }
        XCTAssertEqual(page.browser.currentURL, topicURL)
        XCTAssertTrue(page.agentSession.runs.isEmpty)
    }

    func testAQuestionWithoutAModelWaitsInTheBox() {
        let app = makeApp(ready: false)
        let tab = app.tabs.currentTabID
        app.perform(.askAgent(question: "Which tea is best?", url: nil))
        XCTAssertEqual(app.tabs.currentTabID, tab, "an empty tab is used")
        XCTAssertTrue(app.homeHasChat)
        XCTAssertEqual(app.drafts.goal, "Which tea is best?")
        XCTAssertEqual(app.needsProviderSetup, .browserAgent)
        XCTAssertFalse(app.browserAgent.isRunning)
    }

    /// The widgets' Search and Ask leave the page alone, use one empty tab however often they are tapped, and send nothing.
    func testSearchAndAskFromAWidgetOpenOneEmptyTab() {
        let app = makeApp(ready: true)
        app.perform(.openLink(topicURL))
        let page = app.tabs.currentTab
        page.browser.stopLoading()

        app.router.isTabOverviewPresented = true
        app.perform(.newSearch)
        let tab = app.tabs.currentTab
        XCTAssertNotEqual(tab.id, page.id)
        XCTAssertFalse(app.router.isTabOverviewPresented)
        XCTAssertTrue(tab.browser.isEditingAddress)
        XCTAssertFalse(app.homeHasChat)
        XCTAssertEqual(app.assistantRequest, 0)

        app.requestedSettingsPage = .voice
        app.perform(.newQuestion)
        XCTAssertEqual(app.tabs.currentTabID, tab.id)
        XCTAssertNil(app.requestedSettingsPage)
        XCTAssertFalse(tab.browser.isEditingAddress)
        XCTAssertTrue(app.homeHasChat)
        XCTAssertEqual(app.assistantRequest, 1)
        XCTAssertTrue(app.drafts.wantsFocus)

        app.perform(.newSearch)
        XCTAssertEqual(app.tabs.currentTabID, tab.id)
        XCTAssertFalse(app.homeHasChat, "the empty chat gives way to the address bar")
        XCTAssertTrue(tab.browser.isEditingAddress)
        XCTAssertFalse(app.drafts.wantsFocus)

        XCTAssertEqual(app.tabs.tabs.count, 2)
        XCTAssertEqual(page.browser.currentURL, topicURL)
        XCTAssertNil(tab.browser.currentURL)
        XCTAssertTrue(tab.agentSession.runs.isEmpty)
    }

    func testAskFromAWidgetWithoutAModelAsksForSetup() {
        let app = makeApp(ready: false)
        app.perform(.newQuestion)
        XCTAssertEqual(app.needsProviderSetup, .browserAgent)
        XCTAssertFalse(app.drafts.wantsFocus)
    }

    /// Only the app opens: no tab, no keyboard and no microphone behind the walkthrough or the terms.
    func testWidgetsOnlyOpenTheAppBeforeItIsSetUp() {
        for waitsForTerms in [false, true] {
            let app = makeApp(ready: true, voiceKey: true)
            if waitsForTerms { app.settings.acceptedTermsVersion = 0 } else { app.settings.hasCompletedOnboarding = false }
            for action in [SystemEntryAction.newSearch, .newQuestion, .startVoice] { app.perform(action) }
            XCTAssertFalse(app.browser.isEditingAddress)
            XCTAssertFalse(app.homeHasChat)
            XCTAssertEqual(app.assistantRequest, 0)
            XCTAssertFalse(app.voice.isActive)
            app.voice.end()
            app.voice.dismiss()
        }
    }

    func testNothingStartsDuringTheWalkthrough() {
        let app = makeApp(ready: true)
        app.settings.hasCompletedOnboarding = false
        app.perform(.askAgent(question: "Which tea is best?", url: nil))
        XCTAssertNil(app.browser.currentURL, "the question goes nowhere yet")
        XCTAssertEqual(app.drafts.goal, "Which tea is best?")
        XCTAssertFalse(app.browserAgent.isRunning)
    }

    func testVoiceWithoutAKeyOpensVoiceSettings() {
        let app = makeApp(ready: true)
        app.perform(.startVoice)
        XCTAssertEqual(app.requestedSettingsPage, .voice)
        XCTAssertFalse(app.voice.isActive)
    }

    func testVoiceWithAKeyStartsDirectly() {
        let app = makeApp(ready: true, voiceKey: true)
        let consent = app.settings.voiceConsent
        app.settings.voiceConsent = [:]
        app.perform(.startVoice)
        XCTAssertEqual(app.voice.consentProvider, .aiStudio, "the same consent page as the button in the app")
        XCTAssertFalse(app.voice.isActive)
        app.voice.declineConsent()

        app.settings.voiceConsent = consent
        app.perform(.startVoice)
        XCTAssertNil(app.requestedSettingsPage)
        XCTAssertTrue(app.voice.isActive)
        app.voice.end()
        app.voice.dismiss()
    }

    // MARK: Siri suggestions

    func testTopicsAreDonatedOncePerVisitAndOnlyWithTheSwitchOn() {
        let donor = FakeTopicActivityDonor()
        let app = makeApp(ready: true, donor: donor)
        let topic = ForumTopic(siteURL: site, topicID: "42", url: topicURL, title: "Topic")

        app.select(topic: topic)
        app.select(topic: topic)
        XCTAssertEqual(donor.donated, ["forum.example.com/t/42"])
        app.select(topic: nil)
        XCTAssertEqual(donor.resignCount, 1)

        app.settings.donatesTopicActivity = false
        XCTAssertEqual(donor.deleteAllCount, 1, "off: every donation is forgotten")
        app.select(topic: topic)
        XCTAssertEqual(donor.donated.count, 1)

        app.settings.donatesTopicActivity = true
        XCTAssertEqual(donor.donated.count, 2, "on again: the open topic is offered")
    }

    // MARK: Helpers

    private func makeApp(ready: Bool, voiceKey: Bool = false, donor: FakeTopicActivityDonor? = nil) -> AppModel {
        let app = AppModel(
            store: PersistentStore(
                fileURL: FileManager.default.temporaryDirectory
                    .appendingPathComponent(UUID().uuidString, isDirectory: true)
                    .appendingPathComponent("state.json")
            ),
            spotlightIndex: FakeSpotlightIndex(),
            topicActivityDonor: donor ?? FakeTopicActivityDonor()
        )
        app.usesDirectForumRequests = true
        app.allowAllAIProviders()
        app.settings.hasCompletedOnboarding = true
        app.settings.acceptedTermsVersion = TermsOfUse.currentVersion
        if voiceKey {
            app.voice.useScriptedSession = true
            var gemini = app.settings.configuration(for: VoiceProvider.aiStudio.keyProvider)
            gemini.apiKey = "test-key"
            app.settings.setConfiguration(gemini, for: VoiceProvider.aiStudio.keyProvider)
        }
        if ready {
            app.selectModel(ModelSelection(provider: .ollama, model: "llama3.2"), for: .role(.assistant))
            app.selectModel(ModelSelection(provider: .ollama, model: "llama3.2"), for: .role(.browserAgent))
        }
        return app
    }

    private func waitUntil(_ condition: () -> Bool) async throws {
        let deadline = ContinuousClock.now + .seconds(60)
        while !condition() {
            guard ContinuousClock.now < deadline else { return XCTFail("The condition did not come.") }
            try await Task.sleep(for: .milliseconds(20))
        }
    }

    private func deliverTopicPage(to app: AppModel) {
        let topic = ForumTopic(siteURL: site, topicID: "42", url: topicURL, title: "Topic")
        let context = PageContext(url: topicURL, site: .discourse, siteURL: site, forumName: "Example", topic: topic, state: .topic)
        app.browser.setPageContext(context)
        app.browser.onPageContextChanged?(context)
    }
}

@MainActor
final class FakeSystemRouter: SystemEntryRouting {
    var forums: [Forum] = []
    var topicEntities: [TopicEntity] = []
    private(set) var actions: [SystemEntryAction] = []

    func perform(_ action: SystemEntryAction) { actions.append(action) }
}
