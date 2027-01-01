import Combine
import UIKit
import WebKit
import XCTest
@testable import WukongMind

/// The items a long press on a link adds, and what each does. That the system's preview and menu stay:
/// `PageLinkMenuUITests`.
@MainActor
final class PageLinkMenuTests: XCTestCase {
    private let link = URL(string: "https://news.example.org/tides?id=7")!

    private func makeApp() -> AppModel {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: directory) }
        return AppModel(
            store: PersistentStore(fileURL: directory.appendingPathComponent("state.json"), keys: InMemoryProviderKeyStore()),
            cloudSync: CloudSyncController(transport: nil, files: nil, defaults: nil, schedulesAutomatically: false),
            spotlightIndex: FakeSpotlightIndex(),
            topicActivityDonor: FakeTopicActivityDonor()
        )
    }

    func testOnlyWebPagesGetTheItems() throws {
        for allowed in ["https://example.org/a", "http://example.org", "HTTPS://Example.org/b.html"] {
            XCTAssertTrue(PageLinkMenu.isOffered(for: URL(string: allowed)), allowed)
        }
        XCTAssertFalse(PageLinkMenu.isOffered(for: nil))
        for refused in [
            "javascript:alert(1)", "data:text/html,hi", "blob:https://example.org/1", "about:blank", "file:///etc/hosts",
            "mailto:a@example.org", "tel:123", "twitter://timeline", "x-safari-https://example.org", "https:///nohost",
            "https://example.org/tool.user.js"
        ] {
            XCTAssertFalse(PageLinkMenu.isOffered(for: try XCTUnwrap(URL(string: refused), refused)), refused)
        }
    }

    func testAtThirtyTabsOpenInBackgroundIsOffAndSaysWhy() {
        let free = PageLinkMenu.elements(canOpenTab: true) { _ in }.children.compactMap { $0 as? UIAction }
        XCTAssertEqual(free.map(\.title), ["Open in Background Tab", "Bookmark Link", "Summarize Link"])
        XCTAssertTrue(free.allSatisfy { $0.attributes.isEmpty && $0.subtitle == nil })
        let full = PageLinkMenu.elements(canOpenTab: false) { _ in }.children.compactMap { $0 as? UIAction }
        XCTAssertEqual(full.map { $0.attributes.contains(.disabled) }, [true, false, false])
        XCTAssertEqual(full.first?.subtitle, BrowserTabs.personTabLimitMessage)
    }

    func testOpensBehindThePageNextToItsTabUntilTheLimit() async throws {
        let app = makeApp()
        let source = app.tabs.currentTab
        _ = app.tabs.openTab(inFront: false)
        await app.performLinkAction(.openInBackground, url: link, in: source.browser)
        XCTAssertEqual(app.tabs.currentTabID, source.id, "The page stays in front.")
        XCTAssertEqual(app.tabs.tabs.count, 3)
        let opened = app.tabs.tabs[1]
        XCTAssertEqual(opened.browser.currentURL, link)
        XCTAssertEqual(app.tabClosedToast?.message, "Opened in a background tab.")
        app.tabClosedToast?.action?.run()
        XCTAssertEqual(app.tabs.currentTabID, opened.id)
        XCTAssertNil(app.tabClosedToast)

        // The menu was open while the last tabs came.
        while app.tabs.canOpenTab { _ = app.tabs.openTab(inFront: false) }
        await app.performLinkAction(.openInBackground, url: link, in: source.browser)
        XCTAssertEqual(app.tabs.tabs.count, BrowserTabs.maxTabs)
        XCTAssertEqual(app.tabClosedToast?.message, BrowserTabs.personTabLimitMessage)
    }

    func testBookmarkTakesTheLinksWordsAsTitle() async throws {
        let app = makeApp()
        let loaded = expectation(description: "loaded")
        app.browser.onDidFinishPageLoad = { loaded.fulfill() }
        app.browser.webView.loadHTMLString(
            "<a href='/tides?id=7'><img alt=''></a><a href='/tides?id=7'>How\n <b>tides</b> turn</a>", baseURL: URL(string: "https://news.example.org/")!
        )
        await fulfillment(of: [loaded], timeout: 60)
        app.browser.onDidFinishPageLoad = nil
        await app.performLinkAction(.bookmark, url: link, in: app.browser)
        let saved = await app.bookmarkStore().list()
        XCTAssertEqual(saved?.map(\.title), ["How tides turn"])
        XCTAssertEqual(saved?.map(\.url), [link.absoluteString])
        XCTAssertEqual(app.tabClosedToast?.message, "Bookmark added.")
    }

    /// The pages load from memory in place of the network, at the addresses the app asked for.
    func testSummarizeOpensTheLinkAndAsksTheAgentOnAnOrdinaryPage() async throws {
        let app = makeApp()
        app.settings.setModel(ModelSelection(provider: .ollama, model: "test-model"), for: .browserAgent)
        app.settings.hasCompletedOnboarding = true
        let client = RecordedModelClient([.success(AgentModelTurnResponse(text: "Tides, in short."))])
        app.browserAgent.configureDebugModelClient(client)
        app.browser.loadSamplePage("<p>News</p>", at: URL(string: "https://news.example.org/")!)
        await settle(app, at: "https://news.example.org/")

        await app.performLinkAction(.summarize, url: link, in: app.browser)
        XCTAssertTrue(app.browserAgent.runs.isEmpty, "Nothing is sent before the page is there.")
        app.browser.loadSamplePage("<p>Tides turn twice a day.</p>", at: link)
        await settle(app, at: link.absoluteString)
        await app.browserAgent.waitForActiveRun()
        XCTAssertEqual(app.browserAgent.runs.map(\.prompt), ["Summarize this page"])
        XCTAssertNil(app.linkToSummarize)
    }

    /// Summarize Link in tab A, then tab B comes to the front and its page loads first.
    func testAnotherTabsPageIsNeverSummarizedInPlaceOfTheLink() async throws {
        let app = makeApp()
        app.settings.setModel(ModelSelection(provider: .ollama, model: "test-model"), for: .browserAgent)
        app.settings.hasCompletedOnboarding = true
        app.browser.loadSamplePage("<p>News</p>", at: URL(string: "https://news.example.org/")!)
        await settle(app, at: "https://news.example.org/")
        let first = app.tabs.currentTab
        let second = try XCTUnwrap(app.tabs.openTab(inFront: false))
        for tab in [first, second] {
            tab.agentSession.configureDebugModelClient(RecordedModelClient([.success(AgentModelTurnResponse(text: "Done."))]))
        }

        await app.performLinkAction(.summarize, url: link, in: first.browser)
        // The link's page has begun to load: its tab has reported the address.
        let begun = expectation(description: "begun")
        begun.assertForOverFulfill = false
        let watch = first.browser.objectWillChange.receive(on: DispatchQueue.main).prepend(()).sink {
            guard first.browser.pageContext.url == self.link else { return }
            app.tabs.switchToTab(id: second.id)
            begun.fulfill()
        }
        first.browser.loadSamplePage("<p>Tides turn twice a day.</p>", at: link)
        await fulfillment(of: [begun], timeout: 60)
        watch.cancel()
        XCTAssertTrue(first.agentSession.runs.isEmpty, "The link's page was done before the tab changed.")

        let other = "https://bank.example.net/account"
        second.browser.loadSamplePage("<p>My account</p>", at: URL(string: other)!)
        await settle(app, at: other)
        XCTAssertTrue(second.agentSession.runs.isEmpty, "Another tab's page was sent.")
        XCTAssertNil(app.linkToSummarize)

        // Nor the link's own page later: the person went on to something else.
        app.tabs.switchToTab(id: first.id)
        await settle(app, at: link.absoluteString)
        XCTAssertTrue(first.agentSession.runs.isEmpty && second.agentSession.runs.isEmpty)
    }

    func testALinkThatDoesNotOpenIsNotSummarizedLater() {
        let app = makeApp()
        let from = URL(string: "https://news.example.org/")!
        app.linkToSummarize = (link, from, app.tabs.currentTabID)
        XCTAssertTrue(app.continueLinkSummary(link, sawLink: false, at: from), "A late report of the page before.")
        XCTAssertNotNil(app.linkToSummarize)
        XCTAssertFalse(app.continueLinkSummary(link, sawLink: true, at: from), "Back on the page before.")
        XCTAssertNil(app.linkToSummarize)
        XCTAssertFalse(app.continueLinkSummary(link, sawLink: true, at: link))
        XCTAssertTrue(app.browserAgent.runs.isEmpty && app.drafts.goal.isEmpty)
    }

    /// Waits until the page at `address` has loaded and the app knows it is no forum.
    private func settle(_ app: AppModel, at address: String) async {
        let settled = expectation(description: address)
        settled.assertForOverFulfill = false
        let watch = app.browser.objectWillChange.receive(on: DispatchQueue.main).prepend(()).sink { [weak app] in
            guard let browser = app?.browser else { return }
            if !browser.isLoading, browser.pageContext.state == .notForum, browser.pageContext.url?.absoluteString == address { settled.fulfill() }
        }
        await fulfillment(of: [settled], timeout: 60)
        watch.cancel()
    }
}
