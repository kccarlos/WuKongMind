import UserNotifications
import XCTest
@testable import WukongMind

/// Notices about Agent runs (RunNotices.swift).
@MainActor
final class RunNoticesTests: XCTestCase {
    private let page = URL(string: "https://www.shop.example/cart?item=secret")!

    override func setUp() async throws { SystemEntry.reset() }
    override func tearDown() async throws { SystemEntry.reset() }

    func testARunThatEndsWhileAwaySaysSoOnceWithoutItsWords() async throws {
        let box = NoticeCenter(), grace = FakeBackgroundGrace(), noticeGrace = FakeBackgroundGrace()
        let app = makeApp(box, grace: grace)
        app.runNotices.grace = noticeGrace
        let session = startRun(in: app)
        let run = try XCTUnwrap(session.runs.last?.id)

        app.handleScenePhase(.background)
        session.finish(run: run, as: .completed(steps: 2, duration: 3))
        // The end of the run gives back the app's time; the notice holds its own until it is out.
        XCTAssertEqual([grace.ended, noticeGrace.begun, noticeGrace.ended], [1, 1, 0])
        await app.runNotices.posting?.value
        XCTAssertEqual(noticeGrace.ended, 1)

        let content = try XCTUnwrap(box.added.first).content
        XCTAssertEqual(box.added.count, 1)
        XCTAssertEqual(content.title, "shop.example")
        XCTAssertEqual(content.body, RunNotice.done.text)
        XCTAssertFalse("\(content.title) \(content.subtitle) \(content.body) \(content.userInfo)".contains("secret"))

        app.handleScenePhase(.active)
        XCTAssertEqual(box.removals, [RunNotices.identifierPrefix], "gone when the app opens")
    }

    func testFailureStepLimitAndStop() async throws {
        let box = NoticeCenter()
        let app = makeApp(box)
        for state in [BrowserAgentRunState.failed(message: "secret detail"), .stepLimitReached(limit: 30), .stopped(step: 1)] {
            app.handleScenePhase(.active)
            let session = startRun(in: app)
            app.handleScenePhase(.background)
            session.finish(run: try XCTUnwrap(session.runs.last?.id), as: state)
        }
        await app.runNotices.posting?.value
        XCTAssertEqual(box.added.map(\.content.body), [RunNotice.failed.text, RunNotice.stepLimit(30).text], "a stop is the person's own")
    }

    func testNothingInFrontWithTheSwitchOffOrWithoutPermission() async throws {
        let box = NoticeCenter()
        let app = makeApp(box)
        let front = startRun(in: app)
        front.finish(run: try XCTUnwrap(front.runs.last?.id), as: .completed(steps: 1, duration: 1))

        app.settings.agentRunNotices = false
        let off = startRun(in: app)
        app.handleScenePhase(.background)
        off.finish(run: try XCTUnwrap(off.runs.last?.id), as: .completed(steps: 1, duration: 1))

        app.handleScenePhase(.active)
        app.settings.agentRunNotices = true
        box.status = .denied
        let denied = startRun(in: app)
        app.handleScenePhase(.background)
        denied.finish(run: try XCTUnwrap(denied.runs.last?.id), as: .completed(steps: 1, duration: 1))
        await app.runNotices.posting?.value
        XCTAssertEqual(box.added, [])
        XCTAssertEqual(box.prompts, 0)
    }

    /// The time iOS gives is over: one notice, in the place of which the run's next state comes; a second absence repeats nothing.
    func testAPausedRunSaysItWaitsOnce() async throws {
        let box = NoticeCenter(), grace = FakeBackgroundGrace()
        let app = makeApp(box, grace: grace)
        let session = startRun(in: app)
        for _ in 0..<2 {
            app.handleScenePhase(.background)
            grace.expire()
            await app.runNotices.posting?.value
            app.handleScenePhase(.active)
        }
        XCTAssertEqual(box.added.map(\.content.body), [RunNotice.paused.text])
        app.handleScenePhase(.background)
        session.finish(run: try XCTUnwrap(session.runs.last?.id), as: .completed(steps: 1, duration: 1))
        await app.runNotices.posting?.value
        XCTAssertEqual(box.added.map(\.content.body), [RunNotice.paused.text, RunNotice.done.text])
        XCTAssertEqual(Set(box.added.map(\.identifier)).count, 1, "one run, one notice on the screen")
    }

    /// A card that comes up while the person is away, in any tab, is told, and the pause after it is not. One that was up
    /// when they left is no news.
    func testACardThatComesWhileAwayIsToldAndOneTheySawIsNot() async throws {
        let box = NoticeCenter(), grace = FakeBackgroundGrace()
        let app = makeApp(box, grace: grace)
        startRun(in: app)
        let other = try XCTUnwrap(app.tabs.openTab(inFront: true))
        XCTAssertNotEqual(app.tabs.tabs[0].id, other.id)
        let gate = app.tabs.tabs[0].confirmations

        app.handleScenePhase(.background)
        let asked = Task { try await gate.ask(tool: "http_request", question: "Send secret?") }
        try await waitUntil { gate.current != nil }
        grace.expire()
        await app.runNotices.posting?.value
        XCTAssertEqual(box.added.map(\.content.body), [RunNotice.needsYou.text])

        app.handleScenePhase(.active)
        gate.cancelAll()
        _ = try? await asked.value
        app.tabs.tabs[0].agentSession.stop()
        startRun(in: app, tab: app.tabs.tabs[0])
        let seen = Task { try await gate.ask(tool: "http_request", question: "Send secret?") }
        try await waitUntil { gate.current != nil }
        app.handleScenePhase(.background)
        grace.expire()
        await app.runNotices.posting?.value
        XCTAssertEqual(box.added.count, 1)
        gate.cancelAll()
        _ = try? await seen.value
    }

    /// The same for a script review, which belongs to one tab: the run in the other tab is paused and told.
    func testAScriptReviewTheySawIsNotToldAsAPause() async throws {
        let box = NoticeCenter(), grace = FakeBackgroundGrace()
        let app = makeApp(box, grace: grace)
        let tab = app.tabs.currentTab
        tab.browser.setPageContext(PageContext(url: page))
        tab.agentSession.configureDebugModelClient(RecordedModelClient([
            .success(AgentModelTurnResponse(text: "", toolCalls: [
                AgentModelToolCall(id: "s1", name: "script_save", arguments: [
                    "name": .string("Dark"), "match_rules": .array([.string("*://shop.example/*")]),
                    "js": .string("document.body.dataset.dark = '1';"), "environment": .string("page")
                ])
            ]))
        ]))
        tab.agentSession.send("Make it dark")
        try await waitUntil { app.scriptImporter.agentApprovalID != nil }
        XCTAssertEqual(app.scriptImporter.agentApprovalTabID, tab.id)
        let other = try XCTUnwrap(app.tabs.openTab(inFront: true))
        startRun(in: app, tab: other)

        app.handleScenePhase(.background)
        grace.expire()
        await app.runNotices.posting?.value
        XCTAssertEqual(box.added.map(\.content.body), [RunNotice.paused.text])
        XCTAssertEqual(box.added.first?.content.userInfo[RunNotices.tabKey] as? String, other.id)
    }

    /// Back before the system took the notice: it does not stay.
    func testANoticeThatArrivesAfterTheReturnIsTakenBack() async throws {
        let box = NoticeCenter()
        let app = makeApp(box)
        let session = startRun(in: app)
        app.handleScenePhase(.background)
        box.onAdd = { await MainActor.run { app.handleScenePhase(.active) } }
        session.finish(run: try XCTUnwrap(session.runs.last?.id), as: .completed(steps: 1, duration: 1))
        await app.runNotices.posting?.value
        XCTAssertEqual(box.log, ["add", "remove", "remove"])
    }

    /// The question comes once, on the return to a run that was going; iOS asks only after Turn on.
    func testTheOfferComesOnceAndAsksIOSOnlyAfterAYes() async throws {
        let defaults = try XCTUnwrap(UserDefaults(suiteName: "run-notices-\(UUID().uuidString)"))
        let box = NoticeCenter()
        box.status = .notDetermined
        let app = makeApp(box)
        app.settings.agentRunNotices = false

        box.status = .denied
        await app.offerRunNotices(defaults: defaults)
        XCTAssertNil(app.rootAlert, "iOS would not ask any more")
        box.status = .notDetermined
        await app.offerRunNotices(defaults: defaults)
        XCTAssertEqual(app.rootAlert, .runNotices)
        XCTAssertEqual(box.prompts, 0)
        app.dismissRootAlert()
        XCTAssertNil(app.rootAlert)
        await app.offerRunNotices(defaults: defaults)
        XCTAssertNil(app.rootAlert, "asked once")

        await app.turnOnRunNotices()
        XCTAssertTrue(app.settings.agentRunNotices)
        XCTAssertEqual(box.prompts, 1)
        await app.turnOnRunNotices()
        XCTAssertEqual(box.prompts, 1)
    }

    func testATapOpensTheTabAndItsChat() async throws {
        let app = makeApp(NoticeCenter())
        startRun(in: app)
        let tab = app.tabs.tabs[0].id
        XCTAssertNotNil(app.tabs.openTab(inFront: true))
        app.router.isTabOverviewPresented = true
        app.requestedSettingsPage = .voice
        let request = app.assistantRequest

        // The tap launched the app: it waits for the UI.
        let done = expectation(description: "completion handler")
        WatchNotifier.open(userInfo: [RunNotices.tabKey: tab]) { done.fulfill() }
        await fulfillment(of: [done], timeout: 5)
        XCTAssertEqual(SystemEntry.pending, [.openRun(tabID: tab)])
        SystemEntry.attach(app)

        XCTAssertEqual(app.tabs.currentTabID, tab)
        XCTAssertFalse(app.router.isTabOverviewPresented)
        XCTAssertNil(app.requestedSettingsPage)
        XCTAssertEqual(app.panelRoute, .topic)
        XCTAssertEqual(app.assistantRequest, request + 1)

        app.perform(.openRun(tabID: "gone"))
        XCTAssertEqual(app.tabs.currentTabID, tab)
    }

    func testATapOnARunWithoutAPageOpensItsChatOverHome() {
        let app = makeApp(NoticeCenter())
        let tab = app.tabs.currentTab
        app.showForumsHome()
        tab.agentSession.configureDebugModelClient(BrowserAgentDemoClient(mode: .running))
        app.askAgentFromAddressBar("best ramen in kyoto", in: tab.browser)
        XCTAssertTrue(tab.agentSession.isRunning)
        XCTAssertNotNil(app.openNewTabFromUI())
        let request = app.assistantRequest

        app.perform(.openRun(tabID: tab.id))
        XCTAssertEqual(app.tabs.currentTabID, tab.id)
        XCTAssertTrue(tab.browser.isForumsHomeRequested, "Home stays: there is no page under it")
        XCTAssertTrue(app.homeHasChat)
        XCTAssertEqual(app.assistantRequest, request + 1)
    }

    func testTheSwitchIsOffOnEveryInstallAndStaysOnThisDevice() throws {
        XCTAssertFalse(try JSONDecoder().decode(AppSettings.self, from: Data("{}".utf8)).agentRunNotices)
        var settings = AppSettings()
        settings.agentRunNotices = true
        XCTAssertTrue(try JSONDecoder().decode(AppSettings.self, from: JSONEncoder().encode(settings)).agentRunNotices)
        XCTAssertTrue(SyncSettings.deviceLocalKeys.contains("agentRunNotices"))
    }

    // MARK: Helpers

    private func makeApp(_ box: NoticeCenter, grace: FakeBackgroundGrace? = nil) -> AppModel {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        let app = AppModel(
            store: PersistentStore(fileURL: directory.appendingPathComponent("state.json"), keys: InMemoryProviderKeyStore()),
            notifier: WatchNotifier(backend: box.backend),
            backgroundGrace: grace ?? FakeBackgroundGrace()
        )
        app.runNotices.grace = FakeBackgroundGrace()
        app.usesDirectForumRequests = true
        app.settings.hasCompletedOnboarding = true
        app.settings.acceptedTermsVersion = TermsOfUse.currentVersion
        app.settings.agentRunNotices = true
        var configuration = app.settings.configuration(for: .anthropic)
        configuration.apiKey = "k"
        app.setConfiguration(configuration, for: .anthropic)
        app.selectModel(ModelSelection(provider: .anthropic, model: "claude-haiku-5-5"), for: .role(.browserAgent))
        app.allowAllAIProviders()
        addTeardownBlock { @MainActor in
            for tab in app.tabs.tabs {
                tab.agentSession.stop()
                tab.browser.stopLoading()
            }
            try? FileManager.default.removeItem(at: directory)
        }
        return app
    }

    /// A run that goes on until the test ends it.
    @discardableResult
    private func startRun(in app: AppModel, tab: BrowserTab? = nil) -> BrowserAgentSession {
        let tab = tab ?? app.tabs.currentTab
        tab.browser.setPageContext(PageContext(url: page))
        let session = tab.agentSession
        session.configureDebugModelClient(BrowserAgentDemoClient(mode: .running))
        session.send("Buy the secret thing")
        XCTAssertTrue(session.isRunning)
        return session
    }

    private func waitUntil(_ condition: () -> Bool) async throws {
        let deadline = ContinuousClock.now + .seconds(10)
        while !condition() {
            guard ContinuousClock.now < deadline else { return XCTFail("The condition did not come.") }
            try await Task.sleep(for: .milliseconds(10))
        }
    }
}

/// The system's notification center, in memory.
private final class NoticeCenter: @unchecked Sendable {
    var status = UNAuthorizationStatus.authorized
    var onAdd: () async -> Void = {}
    private(set) var prompts = 0
    private(set) var added: [UNNotificationRequest] = []
    private(set) var removals: [String] = []
    private(set) var log: [String] = []

    var backend: WatchNotifier.NotificationBackend {
        .init(
            authorizationStatus: { self.status },
            requestAuthorization: {
                self.prompts += 1
                self.status = .authorized
                return true
            },
            add: {
                self.added.append($0)
                self.log.append("add")
                await self.onAdd()
            },
            removeDelivered: {
                self.removals.append($0)
                self.log.append("remove")
            }
        )
    }
}
