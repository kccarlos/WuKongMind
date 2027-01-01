import Combine
import Foundation
import Network
import SwiftUI
import UIKit
import UIKit.UIGestureRecognizerSubclass
import WebKit
import XCTest
@testable import WukongMind

/// Unit tests for T1 (`design-browser-bar-tabs-models.md`, row T1):
/// - Opening, switching, and closing tabs, each with its own `BrowserAgentSession`
///   and `ForumBrowserModel`, while `AppModel.browser` and its observers re-subscribe.
/// - Logins / cookies carry over across tabs via the shared `WKWebsiteDataStore`.
/// - An Agent run started in tab A keeps driving tab A (its `AgentBridge`, page tools,
///   and navigation) after switching the active tab to tab B.
/// - Tapping a `target="_blank"` link opens a new front tab right after the current
///   tab, while non-gesture `window.open` stays blocked.
/// A keyboard "select" press (Return or Space on a focused item).
private final class SelectPress: UIPress {
    override var type: UIPress.PressType { .select }
}

@MainActor
final class BrowserTabsTests: XCTestCase {
    // MARK: - Loopback HTTP Server

    private final class LoopbackTabsServer: @unchecked Sendable {
        private let listener: NWListener
        private let queue = DispatchQueue(label: "BrowserTabsTests.LoopbackServer")
        private let logLock = NSLock()
        private var loggedPaths: [String] = []
        private var offline = false
        private var held: [NWConnection] = []
        /// Drops every request unanswered, as a lost network does.
        var isOffline: Bool {
            get { logLock.withLock { offline } }
            set { logLock.withLock { offline = newValue } }
        }
        private(set) var port: UInt16 = 0

        init() throws {
            let parameters = NWParameters.tcp
            parameters.requiredLocalEndpoint = NWEndpoint.hostPort(host: "127.0.0.1", port: .any)
            listener = try NWListener(using: parameters)
        }

        var baseURL: URL { URL(string: "http://127.0.0.1:\(port)")! }

        var requestedPaths: [String] {
            logLock.withLock { loggedPaths }
        }

        func resetRequestLog() {
            logLock.withLock { loggedPaths.removeAll() }
        }

        func url(_ path: String) -> URL {
            URL(string: path, relativeTo: baseURL)!.absoluteURL
        }

        func start() async throws {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                nonisolated(unsafe) var resumed = false
                listener.stateUpdateHandler = { [weak self] state in
                    guard !resumed, let self else { return }
                    switch state {
                    case .ready:
                        resumed = true
                        self.port = self.listener.port?.rawValue ?? 0
                        continuation.resume()
                    case .failed(let error):
                        resumed = true
                        continuation.resume(throwing: error)
                    default:
                        break
                    }
                }
                listener.newConnectionHandler = { [weak self] connection in
                    self?.handle(connection)
                }
                listener.start(queue: queue)
            }
        }

        func stop() {
            listener.cancel()
        }

        /// Answers the held `/hold` image, so its page's load event fires.
        func releaseHeld() {
            let connections = logLock.withLock { defer { held = [] }; return held }
            connections.forEach { respond(path: "/hold-released", cookieHeader: "", on: $0) }
        }

        private func handle(_ connection: NWConnection) {
            connection.start(queue: queue)
            connection.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { [weak self] data, _, _, _ in
                guard let self, let data, let raw = String(data: data, encoding: .utf8) else {
                    connection.cancel()
                    return
                }
                let lines = raw.components(separatedBy: "\r\n")
                let requestLine = lines.first ?? ""
                let parts = requestLine.split(separator: " ")
                let path = parts.count > 1 ? String(parts[1]) : "/"
                let cookieHeader = lines
                    .first { $0.lowercased().hasPrefix("cookie:") }
                    .map { String($0.dropFirst("cookie:".count)).trimmingCharacters(in: .whitespaces) }
                    ?? ""
                if path != "/favicon.ico" {
                    self.logLock.withLock { self.loggedPaths.append(path) }
                }
                if self.isOffline {
                    connection.cancel()
                } else if path == "/hold" {
                    self.logLock.withLock { self.held.append(connection) }
                } else {
                    self.respond(path: path, cookieHeader: cookieHeader, on: connection)
                }
            }
        }

        private func respond(path: String, cookieHeader: String, on connection: NWConnection) {
            var status = "200 OK"
            var extraHeaders = ""
            let body: String

            switch path {
            case "/t/alpha-topic/101":
                body = """
                <!doctype html>
                <html>
                <head>
                  <meta charset="utf-8">
                  <meta name="generator" content="Discourse 3.3.0">
                  <title>Alpha Forum Topic</title>
                </head>
                <body>
                  <h1>Alpha Forum Topic</h1>
                  <article data-post-id="1" id="post_1"><p>First post on Alpha.</p></article>
                </body>
                </html>
                """
            case "/asks":
                body = """
                <!doctype html>
                <html>
                <head><meta charset="utf-8"><title>Asking Page</title></head>
                <body><h1>Asking Page</h1><script>alert("Asked while loading");</script></body>
                </html>
                """
            case "/tab-a":
                body = """
                <!doctype html>
                <html>
                <head><meta charset="utf-8"><title>Alpha Page</title></head>
                <body>
                  <h1>Alpha Page</h1>
                  <div id="target">before</div>
                </body>
                </html>
                """
            case "/tab-a-step2":
                body = """
                <!doctype html>
                <html>
                <head><meta charset="utf-8"><title>Alpha Step Two</title></head>
                <body>
                  <h1>Alpha Step Two</h1>
                  <div id="step2">arrived</div>
                </body>
                </html>
                """
            case "/tab-b":
                body = """
                <!doctype html>
                <html>
                <head><meta charset="utf-8"><title>Beta Page</title></head>
                <body>
                  <h1>Beta Page</h1>
                  <div id="target">untouched</div>
                </body>
                </html>
                """
            case "/login":
                extraHeaders = "Set-Cookie: forum_session=signed-in-token-42; Path=/; HttpOnly\r\n"
                    + "Set-Cookie: reader_theme=sepia; Path=/\r\n"
                body = """
                <!doctype html>
                <html>
                <head><meta charset="utf-8"><title>Signed In</title></head>
                <body><p id="status">ok</p></body>
                </html>
                """
            case "/whoami":
                body = """
                <!doctype html>
                <html>
                <head><meta charset="utf-8"><title>Who Am I</title></head>
                <body><p id="cookies">\(cookieHeader)</p></body>
                </html>
                """
            case "/opener":
                body = """
                <!doctype html>
                <html>
                <head><meta charset="utf-8"><title>Opener Page</title></head>
                <body>
                  <h1>Opener Page</h1>
                  <a id="blank-link" href="/opened-blank" target="_blank" style="display:block;padding:24px;font-size:24px;">Open in New Tab</a>
                  <button id="popup-btn" onclick="window.lastPopup = window.open('/opened-popup');" style="display:block;padding:24px;font-size:24px;">Open Popup</button>
                  <script>
                    window.autoPopupResult = window.open('/auto-popup');
                  </script>
                </body>
                </html>
                """
            case "/opened-blank":
                body = """
                <!doctype html>
                <html>
                <head><meta charset="utf-8"><title>Opened Blank Tab</title></head>
                <body><h1 id="heading">Opened Blank Tab</h1></body>
                </html>
                """
            case "/opened-popup":
                body = """
                <!doctype html>
                <html>
                <head><meta charset="utf-8"><title>Opened Popup Tab</title></head>
                <body><h1 id="heading">Opened Popup Tab</h1></body>
                </html>
                """
            case "/auto-popup":
                body = """
                <!doctype html>
                <html>
                <head><meta charset="utf-8"><title>Auto Popup</title></head>
                <body><h1>Should Be Blocked</h1></body>
                </html>
                """
            case "/timers":
                body = """
                <!doctype html>
                <html>
                <head><meta charset="utf-8"><title>Timer Page</title></head>
                <body>
                  <h1>Timer Page</h1>
                  <div id="ticks">0</div>
                  <script>
                    window.__intervalTicks = 0;
                    window.__timeoutTicks = 0;
                    setInterval(() => {
                      window.__intervalTicks += 1;
                      document.getElementById('ticks').textContent = String(window.__intervalTicks);
                    }, 40);
                    function scheduleNext() {
                      setTimeout(() => {
                        window.__timeoutTicks += 1;
                        scheduleNext();
                      }, 40);
                    }
                    scheduleNext();
                  </script>
                </body>
                </html>
                """
            case let p where p.hasPrefix("/tall/"):
                let suffix = String(p.dropFirst("/tall/".count))
                body = """
                <!doctype html>
                <html>
                <head>
                  <meta charset="utf-8">
                  <meta name="viewport" content="width=device-width, initial-scale=1">
                  <title>Tall Tab \(suffix)</title>
                </head>
                <body style="margin:0;">
                  <div style="height:3600px;background:linear-gradient(#e2e8f0,#94a3b8);padding:24px;">
                    <h1 id="heading">Tall Tab \(suffix)</h1>
                    <div id="target">content-\(suffix)</div>
                    \(suffix == "held" ? "<p>\(String(repeating: "Words to read. ", count: 40))</p><img src='/hold'>" : "")
                  </div>
                </body>
                </html>
                """
            default:
                status = "404 Not Found"
                body = "<!doctype html><html><head><title>404</title></head><body>Not found</body></html>"
            }

            let bodyData = Data(body.utf8)
            let header = "HTTP/1.1 \(status)\r\n"
                + "Content-Type: text/html; charset=utf-8\r\n"
                + "Content-Length: \(bodyData.count)\r\n"
                + extraHeaders
                + "Cache-Control: no-store\r\n"
                + "Connection: close\r\n\r\n"
            var payload = Data(header.utf8)
            payload.append(bodyData)
            let closeQueue = queue
            connection.send(content: payload, contentContext: .finalMessage, isComplete: true, completion: .contentProcessed { _ in
                closeQueue.asyncAfter(deadline: .now() + .milliseconds(200)) {
                    connection.cancel()
                }
            })
        }
    }

    // MARK: - Gated Model Client for Cross-Tab Concurrency

    private actor AsyncGate {
        private var isOpen = false
        private var waiters: [CheckedContinuation<Void, Never>] = []

        func open() {
            isOpen = true
            let pending = waiters
            waiters.removeAll()
            pending.forEach { $0.resume() }
        }

        func wait() async {
            if isOpen { return }
            // Like a real model request, a stopped run does not stay waiting: it would keep its tabs alive.
            await withTaskCancellationHandler {
                await withCheckedContinuation { continuation in
                    if isOpen {
                        continuation.resume()
                    } else {
                        waiters.append(continuation)
                    }
                }
            } onCancel: {
                Task { await self.open() }
            }
        }
    }

    private final class TabBoundAgentClient: AgentModelClient, @unchecked Sendable {
        let step1Started = AsyncGate()
        let allowStep2 = AsyncGate()
        private let step2DestinationURL: String
        private var turn = 0

        init(step2DestinationURL: String) {
            self.step2DestinationURL = step2DestinationURL
        }

        func completeToolTurn(
            system: String,
            messages: [AgentModelTurn],
            tools: [AgentToolDefinition],
            configuration: ProviderConfiguration,
            provider: AIProvider,
            maxTokens: Int
        ) async throws -> AgentModelTurnResponse {
            turn += 1
            switch turn {
            case 1:
                await step1Started.open()
                return AgentModelTurnResponse(
                    text: "",
                    toolCalls: [
                        AgentModelToolCall(id: "c1", name: "read_page", arguments: [:])
                    ],
                    stopReason: "tool_use"
                )
            case 2:
                await allowStep2.wait()
                try Task.checkCancellation()
                return AgentModelTurnResponse(
                    text: "",
                    toolCalls: [
                        AgentModelToolCall(
                            id: "c2",
                            name: "run_js",
                            arguments: [
                                "code": .string("document.getElementById('target').textContent = 'mutated-in-tab-a'; return document.title;")
                            ]
                        )
                    ],
                    stopReason: "tool_use"
                )
            case 3:
                return AgentModelTurnResponse(
                    text: "",
                    toolCalls: [
                        AgentModelToolCall(
                            id: "c3",
                            name: "navigate",
                            arguments: ["url": .string(step2DestinationURL)]
                        )
                    ],
                    stopReason: "tool_use"
                )
            default:
                return AgentModelTurnResponse(text: "Completed work on Tab A.")
            }
        }
    }

    // MARK: - Fixture Setup

    private struct NoOpBackgroundGrace: BackgroundGracing {
        func begin(name: String, expiration: @escaping () -> Void) -> UIBackgroundTaskIdentifier { .invalid }
        func end(_ id: UIBackgroundTaskIdentifier) {}
    }

    private static let sharedDataStore = WKWebsiteDataStore.nonPersistent()
    private var server: LoopbackTabsServer!
    private var tempDir: URL!
    private var hostWindow: UIWindow!
    private var webHostView: BrowserTabsWebHostView!
    private var app: AppModel!
    private var cancellables: Set<AnyCancellable> = []

    override func setUp() async throws {
        try await super.setUp()
        cancellables.removeAll()
        let existingCookies = await Self.sharedDataStore.httpCookieStore.allCookies()
        for cookie in existingCookies {
            await Self.sharedDataStore.httpCookieStore.deleteCookie(cookie)
        }

        server = try LoopbackTabsServer()
        try await server.start()

        tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("BrowserTabsTests-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)

        let dataStore = Self.sharedDataStore
        let contentRules = ContentRuleLibrary(store: nil, directory: nil)
        let initialBrowser = ForumBrowserModel(contentRules: contentRules, websiteDataStore: dataStore)

        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
        let window = scene.map(UIWindow.init(windowScene:))
            ?? UIWindow(frame: CGRect(x: 0, y: 0, width: 390, height: 844))
        window.frame = CGRect(x: 0, y: 0, width: 390, height: 844)
        let rootVC = UIViewController()
        rootVC.view.frame = window.bounds
        window.rootViewController = rootVC
        window.makeKeyAndVisible()
        self.hostWindow = window

        let store = PersistentStore(
            fileURL: tempDir.appendingPathComponent("state.json"),
            keys: InMemoryProviderKeyStore()
        )
        app = AppModel(
            store: store,
            browser: initialBrowser,
            websiteDataStore: dataStore,
            cloudSync: CloudSyncController(transport: nil, files: nil, defaults: nil, schedulesAutomatically: false),
            podcastDirectory: tempDir.appendingPathComponent("Podcasts", isDirectory: true),
            workspaceDirectory: tempDir.appendingPathComponent("Workspace", isDirectory: true),
            spotlightIndex: FakeSpotlightIndex(),
            topicActivityDonor: FakeTopicActivityDonor(),
            backgroundGrace: NoOpBackgroundGrace()
        )
        app.usesDirectForumRequests = true
        app.allowAllAIProviders()

        var anthropic = app.settings.configuration(for: .anthropic)
        anthropic.apiKey = "test-key"
        anthropic.model = "claude-haiku-5-5"
        app.settings.setConfiguration(anthropic, for: .anthropic)
        app.settings.setModel(ModelSelection(provider: .anthropic, model: "claude-haiku-5-5"), for: .browserAgent)

        mountTabsWebHost(for: app)
    }

    override func tearDown() async throws {
        cancellables.removeAll()
        if let app {
            tearDownApp(app)
        }
        app = nil
        webHostView?.removeFromSuperview()
        webHostView = nil
        if let hostWindow {
            hostWindow.isHidden = true
            hostWindow.rootViewController = nil
            hostWindow.windowScene = nil
        }
        hostWindow = nil
        server?.stop()
        server = nil
        if let tempDir {
            try? FileManager.default.removeItem(at: tempDir)
        }
        tempDir = nil
        try await super.tearDown()
    }

    private func tearDownApp(_ targetApp: AppModel) {
        for tab in targetApp.tabs.tabs {
            tab.agentSession.stop()
            tab.confirmations.cancelAll()
            tab.browser.stopLoading()
            tab.browser.detachCallbacks()
            tab.scriptWebController.detach()
            tab.browser.existingWebView?.removeFromSuperview()
        }
        targetApp.podcast.cancelReadAloud()
    }

    private func mountTabsWebHost(for targetApp: AppModel) {
        guard let rootView = hostWindow?.rootViewController?.view else { return }
        rootView.subviews.forEach { $0.removeFromSuperview() }
        let host = BrowserTabsWebHostView(tabs: targetApp.tabs, frame: rootView.bounds)
        host.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        rootView.addSubview(host)
        rootView.layoutIfNeeded()
        webHostView = host
    }

    private func waitUntil(
        timeout: TimeInterval = 60, // WebKit on an overloaded CI runner
        description: @autoclosure () -> String = "condition",
        condition: () async throws -> Bool
    ) async throws {
        let deadline = Date().addingTimeInterval(timeout)
        while true {
            let isLast = Date() >= deadline
            // A starved main thread can sleep past the deadline: look once more before failing.
            if try await condition() { return }
            if isLast { break }
            try await Task.sleep(for: .milliseconds(50))
        }
        XCTFail("Timed out waiting for \(description()); \(dialogState)")
    }

    // MARK: - Tests

    func testOpenSwitchAndCloseTabsWithIndependentSessionsAndReSubscribedObservers() async throws {
        XCTAssertEqual(app.tabs.tabs.map(\.id), ["t1"])
        let tab1 = app.tabs.currentTab
        XCTAssertTrue(app.browser === tab1.browser)
        XCTAssertTrue(app.browserAgent === tab1.agentSession)

        var observedPageURLs: [URL?] = []
        app.pageUpdates
            .sink { context in observedPageURLs.append(context.url) }
            .store(in: &cancellables)

        // Load a recognized Discourse topic in t1 and run a turn in t1's session.
        let alphaTopicURL = server.url("/t/alpha-topic/101")
        app.browser.load(alphaTopicURL)
        try await waitUntil(description: "t1 forum topic detected") {
            self.app.currentTopic?.topicID == "101" && !self.app.browser.isLoading
        }

        tab1.agentSession.configureDebugModelClient(
            RecordedModelClient([.success(AgentModelTurnResponse(text: "Tab 1 answer."))])
        )
        await app.browserAgent.sendAndWait("Hello from tab 1")
        XCTAssertEqual(tab1.agentSession.runs.count, 1)
        XCTAssertEqual(app.browserAgent.runs.first?.assistantText, "Tab 1 answer.")

        // Open t2 in front on a plain web page: AppModel.browser, AppModel.browserAgent,
        // currentTopic, and pageUpdates all switch to t2 while t1 keeps its state.
        let betaURL = server.url("/tab-b")
        let tab2 = try XCTUnwrap(app.tabs.openTab(url: betaURL))
        XCTAssertEqual(app.tabs.tabs.map(\.id), ["t1", "t2"])
        XCTAssertEqual(app.tabs.currentTabID, "t2")
        XCTAssertTrue(app.browser === tab2.browser)
        XCTAssertTrue(app.browserAgent === tab2.agentSession)
        XCTAssertFalse(app.browserAgent === tab1.agentSession)
        XCTAssertTrue(app.browserAgent.runs.isEmpty, "New tab starts with an empty BrowserAgentSession")

        try await waitUntil(description: "t2 loaded /tab-b") {
            tab2.browser.pageTitle == "Beta Page" && !tab2.browser.isLoading
        }
        XCTAssertNil(app.currentTopic, "Plain page in t2 clears active currentTopic")
        XCTAssertEqual(observedPageURLs.last ?? nil, betaURL)

        // Switch back to t1: active browser, session, currentTopic, and pageUpdates restore t1.
        XCTAssertTrue(app.tabs.switchToTab(id: "t1"))
        XCTAssertTrue(app.browser === tab1.browser)
        XCTAssertTrue(app.browserAgent === tab1.agentSession)
        XCTAssertEqual(app.browserAgent.runs.count, 1)
        XCTAssertEqual(app.currentTopic?.topicID, "101")
        XCTAssertEqual(observedPageURLs.last ?? nil, alphaTopicURL)

        // Close active tab t1: t2 becomes active.
        XCTAssertTrue(app.tabs.closeTab(id: "t1"))
        XCTAssertEqual(app.tabs.tabs.map(\.id), ["t2"])
        XCTAssertEqual(app.tabs.currentTabID, "t2")
        XCTAssertTrue(app.browser === tab2.browser)
        XCTAssertNil(app.currentTopic)

        // Close the last remaining tab t2: a fresh Home tab t3 replaces it so currentTab stays valid.
        XCTAssertTrue(app.tabs.closeTab(id: "t2"))
        XCTAssertEqual(app.tabs.tabs.map(\.id), ["t3"])
        XCTAssertTrue(app.browser.showsForumsHome)
        XCTAssertNil(app.browser.currentURL)
        XCTAssertTrue(app.browserAgent.runs.isEmpty)
    }

    func testLoginsAndCookiesCarryOverAcrossTabs() async throws {
        // Sign in on tab 1 (/login sets both an HttpOnly session cookie and a JS cookie).
        app.browser.load(server.url("/login"))
        try await waitUntil(description: "t1 /login finished") {
            self.app.browser.pageTitle == "Signed In" && !self.app.browser.isLoading
        }

        // Open tab 2 to /whoami: both HttpOnly request cookies and document.cookie carry over.
        let tab2 = try XCTUnwrap(app.tabs.openTab(url: server.url("/whoami")))
        try await waitUntil(description: "t2 /whoami finished") {
            tab2.browser.pageTitle == "Who Am I" && !tab2.browser.isLoading
        }

        let echoedCookies = try await tab2.browser.agentBridge.runJS(
            code: "return { serverCookies: document.getElementById('cookies').textContent, jsCookies: document.cookie };",
            environment: .isolated
        )
        let parsed = try JSONValue.parseObjectJSON(try XCTUnwrap(echoedCookies.valueJSON))
        let serverCookies = parsed["serverCookies"]?.stringValue ?? ""
        let jsCookies = parsed["jsCookies"]?.stringValue ?? ""
        XCTAssertTrue(serverCookies.contains("forum_session=signed-in-token-42"), "Server received session cookie in tab 2: \(serverCookies)")
        XCTAssertTrue(serverCookies.contains("reader_theme=sepia"), "Server received theme cookie in tab 2: \(serverCookies)")
        XCTAssertTrue(jsCookies.contains("reader_theme=sepia"), "JS cookie carried over to tab 2: \(jsCookies)")
    }

    func testRunStartedInTabAKeepsDrivingTabAAfterSwitchingToTabB() async throws {
        let tabA = app.tabs.currentTab
        tabA.browser.load(server.url("/tab-a"))
        try await waitUntil(description: "tab A loaded") {
            tabA.browser.pageTitle == "Alpha Page" && !tabA.browser.isLoading
        }

        let tabB = try XCTUnwrap(app.tabs.openTab(url: server.url("/tab-b"), inFront: false))
        try await waitUntil(description: "tab B loaded in background") {
            tabB.browser.pageTitle == "Beta Page" && !tabB.browser.isLoading
        }
        XCTAssertEqual(app.tabs.currentTabID, tabA.id)

        let step2URL = server.url("/tab-a-step2")
        let client = TabBoundAgentClient(step2DestinationURL: step2URL.absoluteString)
        tabA.agentSession.configureDebugModelClient(client)

        // Start the Agent run in tab A, wait until turn 1 begins, then switch active tab to tab B.
        tabA.agentSession.send("Update Alpha and navigate to step 2")
        await client.step1Started.wait()

        XCTAssertTrue(app.tabs.switchToTab(id: tabB.id))
        XCTAssertEqual(app.tabs.currentTabID, tabB.id)
        XCTAssertTrue(app.browser === tabB.browser)
        XCTAssertTrue(app.browserAgent === tabB.agentSession)
        XCTAssertFalse(app.browserAgent.isRunning, "Tab B's own session is idle while Tab A runs")

        // Let Tab A's run continue (run_js DOM mutation + navigate) while Tab B stays active in front.
        await client.allowStep2.open()
        await tabA.agentSession.waitForActiveRun()

        // Tab A's run completed against Tab A's page and navigated Tab A to /tab-a-step2.
        XCTAssertEqual(tabA.agentSession.runs.last?.assistantText, "Completed work on Tab A.")
        let toolResults = tabA.agentSession.toolCalls
        XCTAssertEqual(toolResults.map(\.toolName), ["read_page", "run_js", "navigate"])
        XCTAssertTrue(toolResults[0].resultText.contains("Alpha Page"), "read_page read Tab A: \(toolResults[0].resultText)")
        XCTAssertTrue(toolResults[1].resultText.contains("Alpha Page"), "run_js ran in Tab A: \(toolResults[1].resultText)")
        XCTAssertEqual(tabA.browser.currentURL, step2URL)
        XCTAssertEqual(tabA.browser.pageTitle, "Alpha Step Two")

        // Meanwhile Tab B (still active) was never touched by Tab A's tools or background navigation.
        XCTAssertEqual(app.tabs.currentTabID, tabB.id)
        XCTAssertEqual(app.browser.currentURL, server.url("/tab-b"))
        let tabBTarget = try await tabB.browser.agentBridge.runJS(
            code: "return document.getElementById('target').textContent;",
            environment: .isolated
        )
        XCTAssertEqual(tabBTarget.valueJSON, #""untouched""#)
    }

    func testClosingTabWithRunningAgentStopsItsRun() async throws {
        let tab1 = app.tabs.currentTab
        tab1.browser.load(server.url("/tab-a"))
        try await waitUntil(description: "tab 1 loaded") {
            tab1.browser.pageTitle == "Alpha Page" && !tab1.browser.isLoading
        }

        let client = TabBoundAgentClient(step2DestinationURL: server.url("/tab-a-step2").absoluteString)
        tab1.agentSession.configureDebugModelClient(client)
        tab1.agentSession.send("Long running task")
        await client.step1Started.wait()
        XCTAssertTrue(tab1.agentSession.isRunning)

        XCTAssertTrue(app.tabs.closeTab(id: tab1.id))
        XCTAssertFalse(tab1.agentSession.isRunning, "Closing a tab stops its in-flight Agent run")
    }

    func testTargetBlankOpensNewFrontTabAfterCurrentTabAndBlocksAutoWindowOpen() async throws {
        let tab1 = app.tabs.currentTab
        let trailingTab = try XCTUnwrap(app.tabs.openTab(url: server.url("/tab-b"), inFront: false))
        XCTAssertEqual(app.tabs.tabs.map(\.id), [tab1.id, trailingTab.id])
        XCTAssertEqual(app.tabs.currentTabID, tab1.id)

        // /opener runs an automatic window.open('/auto-popup') on load (no user gesture).
        tab1.browser.load(server.url("/opener"))
        try await waitUntil(description: "opener page loaded") {
            tab1.browser.pageTitle == "Opener Page" && !tab1.browser.isLoading
        }

        // Non-gesture window.open must be blocked by WKWebView and open no tab.
        let autoPopupCheck = try await tab1.browser.agentBridge.runJS(
            code: "return window.autoPopupResult === null;",
            environment: .page
        )
        XCTAssertEqual(autoPopupCheck.valueJSON, "true")
        XCTAssertEqual(app.tabs.tabs.map(\.id), [tab1.id, trailingTab.id])

        // Clicking <a target="_blank"> opens a new front tab right after tab1 (before trailingTab).
        _ = try await tab1.browser.webView.evaluateJavaScript("document.getElementById('blank-link').click();")

        try await waitUntil(description: "target=_blank opened new front tab") {
            self.app.tabs.tabs.count == 3
                && self.app.tabs.currentTabID != tab1.id
                && self.app.browser.pageTitle == "Opened Blank Tab"
                && !self.app.browser.isLoading
        }

        let blankTab = app.tabs.currentTab
        XCTAssertEqual(
            app.tabs.tabs.map(\.id),
            [tab1.id, blankTab.id, trailingTab.id],
            "New tab from target=_blank opens immediately after the source tab, in front"
        )
        XCTAssertEqual(blankTab.browser.currentURL, server.url("/opened-blank"))
        XCTAssertEqual(tab1.browser.currentURL, server.url("/opener"), "Opener tab stayed on /opener")
    }

    func testVoiceHandOffTargetsActiveTabAndTracksInFlightSessionAcrossTabSwitch() async throws {
        let tab1 = app.tabs.currentTab
        tab1.browser.load(server.url("/tab-a"))
        try await waitUntil(description: "tab 1 loaded") {
            tab1.browser.pageTitle == "Alpha Page" && !tab1.browser.isLoading
        }

        let tab2 = try XCTUnwrap(app.tabs.openTab(url: server.url("/tab-b")))
        try await waitUntil(description: "tab 2 loaded") {
            tab2.browser.pageTitle == "Beta Page" && !tab2.browser.isLoading
        }
        XCTAssertEqual(app.tabs.currentTabID, tab2.id)

        let client = TabBoundAgentClient(step2DestinationURL: server.url("/tab-a-step2").absoluteString)
        tab2.agentSession.configureDebugModelClient(client)

        // Start a voice hand-off while tab 2 is active, then switch to tab 1 mid-run.
        XCTAssertNil(app.startHandOff("Inspect Beta from voice"))
        await client.step1Started.wait()
        XCTAssertTrue(app.isHandingOff)
        XCTAssertTrue(tab2.agentSession.isRunning)
        XCTAssertFalse(tab1.agentSession.isRunning)

        XCTAssertTrue(app.tabs.switchToTab(id: tab1.id))
        XCTAssertTrue(app.isHandingOff, "In-flight voice hand-off tracks the tab session it started in")

        await client.allowStep2.open()
        let outcome = await app.handOffOutcome()
        if case .answered(let answer) = outcome {
            XCTAssertEqual(answer, "Completed work on Tab A.")
        } else {
            XCTFail("Expected .answered outcome, got \(outcome)")
        }
        XCTAssertFalse(app.isHandingOff)
        XCTAssertEqual(tab2.agentSession.runs.count, 1)
        XCTAssertTrue(tab1.agentSession.runs.isEmpty)
    }

    // MARK: - T2: Saved Tabs, Limits, Memory Unload, and Window Host

    private func makeSolidImage(color: UIColor) -> UIImage {
        let renderer = UIGraphicsImageRenderer(size: CGSize(width: 48, height: 64))
        return renderer.image { ctx in
            color.setFill()
            ctx.fill(CGRect(x: 0, y: 0, width: 48, height: 64))
        }
    }

    /// A full-screen picture of noise: a flat colour encodes too fast to show what encoding costs.
    private func makeNoiseImage(width: Int, height: Int) throws -> UIImage {
        var generator = SystemRandomNumberGenerator()
        let bytes = (0..<(width * height)).map { _ in UInt32.random(in: .min ... .max, using: &generator) }
        let provider = try XCTUnwrap(CGDataProvider(data: bytes.withUnsafeBufferPointer { Data(buffer: $0) } as CFData))
        let image = try XCTUnwrap(CGImage(
            width: width, height: height, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: width * 4,
            space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.noneSkipLast.rawValue),
            provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent
        ))
        return UIImage(cgImage: image)
    }

    func testSavingATabPictureDoesNotEncodeOnTheMainThread() throws {
        let queue = DispatchQueue(label: "test.tab-pictures")
        let store = TabStateStore(baseDirectory: tempDir.appendingPathComponent("Pictures"), writeQueue: queue)
        let image = try makeNoiseImage(width: 1080, height: 2340)
        queue.suspend()
        // The fastest of five: the cost of the call itself, whatever else the machine is doing.
        let fastest = (0..<5).map { index in
            ContinuousClock().measure { store.saveSnapshot(image, tabID: "t\(index)") }
        }.min()!
        queue.resume()
        print("SAVE-SNAPSHOT 1080x2340 on main: \(fastest)")
        XCTAssertLessThan(fastest, .milliseconds(2))
        XCTAssertEqual(store.loadSnapshot(tabID: "t0")?.cgImage?.width, 1080)

        // A later removal still wins over the save queued before it.
        store.saveSnapshot(image, tabID: "t0")
        store.saveSnapshot(nil, tabID: "t0")
        XCTAssertNil(store.loadSnapshot(tabID: "t0"))
    }

    func testATabPictureIsAsWideAsItsOverviewCard() async throws {
        let tab = app.tabs.currentTab
        tab.browser.load(server.url("/tall/1"))
        try await waitUntil(description: "page loaded") {
            tab.browser.pageTitle == "Tall Tab 1" && !tab.browser.isLoading
        }
        let host = try XCTUnwrap(webHostView)
        let isPad = UIDevice.current.userInterfaceIdiom == .pad
        // The device's portrait screen (the test window is narrower than an iPad).
        let screen = try XCTUnwrap(host.window).screen.bounds.size
        let width = min(screen.width, screen.height)
        host.autoresizingMask = []
        host.frame = CGRect(x: 0, y: 0, width: width, height: max(screen.width, screen.height))
        host.layoutIfNeeded()
        try await waitUntil(description: "web view fills the screen") { tab.browser.webView.bounds.width == width }
        // The grid's own padding and spacing (TabOverviewView).
        let card = isPad ? (width - 80 - 3 * 24) / 4 : (width - 32 - 14) / 2

        let picture = await tab.browser.captureTabSnapshot()
        let captured = try XCTUnwrap(picture).size.width
        print("SNAPSHOT-WIDTH card \(card) captured \(captured)")
        XCTAssertGreaterThanOrEqual(captured, card)
        XCTAssertEqual(captured, isPad ? 360 : 200, accuracy: 1)

        // A landscape page keeps the wider picture: its cards are wider.
        host.frame = CGRect(x: 0, y: 0, width: 700, height: 350)
        host.layoutIfNeeded()
        try await waitUntil(description: "web view is landscape") {
            tab.browser.webView.bounds.width > tab.browser.webView.bounds.height
        }
        let landscape = await tab.browser.captureTabSnapshot()
        XCTAssertEqual(try XCTUnwrap(landscape).size.width, 360, accuracy: 1)
    }

    private func makeRestorableApp(store: PersistentStore) -> AppModel {
        let created = AppModel(
            store: store,
            browser: nil,
            websiteDataStore: Self.sharedDataStore,
            cloudSync: CloudSyncController(transport: nil, files: nil, defaults: nil, schedulesAutomatically: false),
            podcastDirectory: tempDir.appendingPathComponent("Podcasts", isDirectory: true),
            workspaceDirectory: tempDir.appendingPathComponent("Workspace", isDirectory: true),
            spotlightIndex: FakeSpotlightIndex(),
            topicActivityDonor: FakeTopicActivityDonor(),
            backgroundGrace: NoOpBackgroundGrace()
        )
        created.usesDirectForumRequests = true
        created.allowAllAIProviders()
        var anthropic = created.settings.configuration(for: .anthropic)
        anthropic.apiKey = "test-key"
        anthropic.model = "claude-haiku-5-5"
        created.settings.setConfiguration(anthropic, for: .anthropic)
        created.settings.setModel(ModelSelection(provider: .anthropic, model: "claude-haiku-5-5"), for: .browserAgent)
        return created
    }

    func testSavedSetOfFiveTabsRestoresOrderCurrentTabAndLoadsOnlyCurrentTabLazily() async throws {
        let persistenceDir = tempDir.appendingPathComponent("RestoreSuite", isDirectory: true)
        try FileManager.default.createDirectory(at: persistenceDir, withIntermediateDirectories: true)
        let sharedStore = PersistentStore(
            fileURL: persistenceDir.appendingPathComponent("state.json"),
            keys: InMemoryProviderKeyStore()
        )

        var app1: AppModel? = makeRestorableApp(store: sharedStore)
        let first = try XCTUnwrap(app1)
        mountTabsWebHost(for: first)

        // Tab 1: tall page 1, scrolled to y=320, snapshot + finished conversation.
        let t1 = first.tabs.currentTab
        t1.browser.load(server.url("/tall/1"))
        try await waitUntil(description: "t1 loaded /tall/1") {
            t1.browser.pageTitle == "Tall Tab 1" && !t1.browser.isLoading
        }
        _ = try await t1.browser.webView.evaluateJavaScript("window.scrollTo(0, 320);")
        t1.browser.setSavedScrollPosition(CGPoint(x: 0, y: 320))
        t1.snapshot = makeSolidImage(color: .systemBlue)
        t1.agentSession.configureDebugModelClient(
            RecordedModelClient([.success(AgentModelTurnResponse(text: "Reply on Tab 1."))])
        )
        await t1.agentSession.sendAndWait("Question on Tab 1")

        // Tab 2: Home tab (nil URL), voice turn in conversation.
        let t2 = try XCTUnwrap(first.tabs.openTab(url: nil, inFront: true))
        XCTAssertTrue(t2.showsHome)
        t2.agentSession.appendVoiceTurn(.voiceUser, text: "Hello from Home tab")

        // Tab 3: tall page 3, scrolled to y=460, active run in flight when the app quits.
        let t3 = try XCTUnwrap(first.tabs.openTab(url: server.url("/tall/3"), inFront: true))
        try await waitUntil(description: "t3 loaded /tall/3") {
            t3.browser.pageTitle == "Tall Tab 3" && !t3.browser.isLoading
        }
        _ = try await t3.browser.webView.evaluateJavaScript("window.scrollTo(0, 460);")
        t3.browser.setSavedScrollPosition(CGPoint(x: 0, y: 460))
        t3.snapshot = makeSolidImage(color: .systemGreen)

        // Tab 4: tall page 4, scrolled to y=610, snapshot + finished conversation.
        let t4 = try XCTUnwrap(first.tabs.openTab(url: server.url("/tall/4"), inFront: true))
        try await waitUntil(description: "t4 loaded /tall/4") {
            t4.browser.pageTitle == "Tall Tab 4" && !t4.browser.isLoading
        }
        _ = try await t4.browser.webView.evaluateJavaScript("window.scrollTo(0, 610);")
        t4.browser.setSavedScrollPosition(CGPoint(x: 0, y: 610))
        t4.snapshot = makeSolidImage(color: .systemOrange)
        t4.agentSession.configureDebugModelClient(
            RecordedModelClient([.success(AgentModelTurnResponse(text: "Reply on Tab 4."))])
        )
        await t4.agentSession.sendAndWait("Question on Tab 4")

        // Tab 5: tall page 5, snapshot + finished conversation.
        let t5 = try XCTUnwrap(first.tabs.openTab(url: server.url("/tall/5"), inFront: true))
        try await waitUntil(description: "t5 loaded /tall/5") {
            t5.browser.pageTitle == "Tall Tab 5" && !t5.browser.isLoading
        }
        t5.snapshot = makeSolidImage(color: .systemPurple)
        t5.agentSession.configureDebugModelClient(
            RecordedModelClient([.success(AgentModelTurnResponse(text: "Reply on Tab 5."))])
        )
        await t5.agentSession.sendAndWait("Question on Tab 5")

        // Switch back to Tab 3 so Tab 3 is the current tab, and start a run that stays running at quit.
        XCTAssertTrue(first.tabs.switchToTab(id: t3.id))
        t3.browser.setSavedScrollPosition(CGPoint(x: 0, y: 460))
        let inFlightClient = TabBoundAgentClient(step2DestinationURL: server.url("/tab-a-step2").absoluteString)
        t3.agentSession.configureDebugModelClient(inFlightClient)
        t3.agentSession.send("Keep running across quit")
        await inFlightClient.step1Started.wait()
        try await waitUntil(description: "t3 step 1 tool row recorded") {
            !t3.agentSession.toolCalls.isEmpty && t3.agentSession.isRunning
        }

        let expectedIDs = [t1.id, t2.id, t3.id, t4.id, t5.id]
        let expectedConversationIDs = first.tabs.tabs.map(\.conversationID)
        first.flushPendingSaves()

        // Simulate app termination without calling user stop() before saving: tear down old instance
        // after detaching persistence so the on-disk state keeps the in-flight `.running` state!
        first.suppressesPersistence = true
        tearDownApp(first)
        app1 = nil
        server.resetRequestLog()

        // Relaunch from the same store.
        let app2 = makeRestorableApp(store: sharedStore)
        addTeardownBlock { @MainActor [weak self] in
            self?.tearDownApp(app2)
        }
        mountTabsWebHost(for: app2)

        XCTAssertEqual(app2.tabs.tabs.map(\.id), expectedIDs, "All 5 tabs restore in exact saved order")
        XCTAssertEqual(app2.tabs.currentTabID, "t3", "Saved front tab restores as currentTab")
        XCTAssertEqual(app2.tabs.tabs.map(\.conversationID), expectedConversationIDs, "Conversation IDs restore 1:1")

        let r1 = try XCTUnwrap(app2.tabs.tab(id: "t1"))
        let r2 = try XCTUnwrap(app2.tabs.tab(id: "t2"))
        let r3 = try XCTUnwrap(app2.tabs.tab(id: "t3"))
        let r4 = try XCTUnwrap(app2.tabs.tab(id: "t4"))
        let r5 = try XCTUnwrap(app2.tabs.tab(id: "t5"))

        // Only the current tab (r3) allocated a WKWebView and loaded over the network.
        XCTAssertTrue(r3.isWebViewLoaded)
        XCTAssertFalse(r1.isWebViewLoaded)
        XCTAssertNil(r1.browser.existingWebView)
        XCTAssertFalse(r2.isWebViewLoaded)
        XCTAssertNil(r2.browser.existingWebView)
        XCTAssertFalse(r4.isWebViewLoaded)
        XCTAssertNil(r4.browser.existingWebView)
        XCTAssertFalse(r5.isWebViewLoaded)
        XCTAssertNil(r5.browser.existingWebView)

        try await waitUntil(description: "restored current tab r3 finished loading /tall/3") {
            r3.browser.pageTitle == "Tall Tab 3" && !r3.browser.isLoading
        }
        try await waitUntil(description: "restored current tab r3 restored scroll y=460") {
            let y = (try? await r3.browser.webView.evaluateJavaScript("window.scrollY")) as? Double ?? 0
            return abs(y - 460) < 5
        }
        XCTAssertEqual(
            Set(server.requestedPaths),
            ["/tall/3"],
            "Only the restored current tab loaded over HTTP; background tabs made zero requests"
        )

        // Unloaded background tabs still expose their saved URL, title, snapshot, scroll, and conversation.
        XCTAssertEqual(r1.url, server.url("/tall/1"))
        XCTAssertEqual(r1.title, "Tall Tab 1")
        XCTAssertEqual(r1.scrollPosition.y, 320, accuracy: 1)
        XCTAssertNotNil(r1.snapshot)
        // Their conversations are read on first use, not at launch.
        for tab in [r1, r2, r4, r5] {
            XCTAssertFalse(tab.agentSession.hasConversation)
            tab.agentSession.loadConversationIfNeeded()
        }
        XCTAssertEqual(r1.agentSession.runs.first?.assistantText, "Reply on Tab 1.")

        XCTAssertNil(r2.url)
        XCTAssertTrue(r2.showsHome)
        XCTAssertEqual(r2.agentSession.voiceTurns.first?.text, "Hello from Home tab")

        XCTAssertEqual(r4.url, server.url("/tall/4"))
        XCTAssertEqual(r4.title, "Tall Tab 4")
        XCTAssertEqual(r4.scrollPosition.y, 610, accuracy: 1)
        XCTAssertNotNil(r4.snapshot)
        XCTAssertEqual(r4.agentSession.runs.first?.assistantText, "Reply on Tab 4.")

        XCTAssertEqual(r5.url, server.url("/tall/5"))
        XCTAssertEqual(r5.title, "Tall Tab 5")
        XCTAssertNotNil(r5.snapshot)
        XCTAssertEqual(r5.agentSession.runs.first?.assistantText, "Reply on Tab 5.")

        // The run that was going in r3 when the app quit came back stopped.
        XCTAssertFalse(r3.agentSession.isRunning)
        if case .stopped = r3.agentSession.runState {
            // expected
        } else {
            XCTFail("Expected in-flight run to restore as .stopped, got \(r3.agentSession.runState)")
        }
        if case .stopped = r3.agentSession.runs.last?.state {
            // expected
        } else {
            XCTFail("Expected last run record to restore as .stopped, got \(String(describing: r3.agentSession.runs.last?.state))")
        }
        XCTAssertTrue(r3.agentSession.toolCalls.allSatisfy { !$0.isRunning })

        // Switching to unloaded r4 loads its page lazily and restores its saved scroll position.
        XCTAssertTrue(app2.tabs.switchToTab(id: "t4"))
        XCTAssertTrue(r4.isWebViewLoaded)
        XCTAssertFalse(r1.isWebViewLoaded, "Other background tabs stay unloaded")
        XCTAssertFalse(r5.isWebViewLoaded, "Other background tabs stay unloaded")
        try await waitUntil(description: "r4 lazily loaded /tall/4 and restored scroll y=610") {
            guard r4.browser.pageTitle == "Tall Tab 4", !r4.browser.isLoading else { return false }
            let y = (try? await r4.browser.webView.evaluateJavaScript("window.scrollY")) as? Double ?? 0
            return abs(y - 610) < 5
        }

        // Starting a "New conversation" in r4 rotates its conversationID and clears saved turns.
        let oldConvID = r4.conversationID
        r4.agentSession.resetConversation()
        XCTAssertNotEqual(r4.conversationID, oldConvID)
        app2.flushPendingSaves()
        XCTAssertNil(try app2.tabStateStore.loadConversation(id: oldConvID))
    }

    func testThirtyFirstOpenIsRefusedForBothPersonAndTool() async throws {
        XCTAssertEqual(app.tabs.tabs.count, 1)
        let openerTab = app.tabs.currentTab
        openerTab.browser.load(server.url("/opener"))
        try await waitUntil(description: "opener loaded") {
            openerTab.browser.pageTitle == "Opener Page" && !openerTab.browser.isLoading
        }

        for _ in 2...BrowserTabs.maxTabs {
            XCTAssertNotNil(app.tabs.openTab(inFront: false))
        }
        XCTAssertEqual(app.tabs.tabs.count, 30)
        XCTAssertFalse(app.tabs.canOpenTab)
        XCTAssertEqual(BrowserTabs.personTabLimitMessage, "30 tabs open. Close one to open another")

        server.resetRequestLog()

        // 1. Person open via New Tab (`openTab`): refused at 30 tabs.
        XCTAssertNil(app.tabs.openTab(url: server.url("/tab-b"), inFront: true))
        XCTAssertEqual(app.tabs.tabs.count, 30)
        XCTAssertTrue(server.requestedPaths.isEmpty)

        // 2. Person open via `<a target="_blank">` in the active opener tab: refused at 30 tabs.
        XCTAssertEqual(app.tabs.currentTabID, openerTab.id)
        _ = try await openerTab.browser.webView.evaluateJavaScript("document.getElementById('blank-link').click();")
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertEqual(app.tabs.tabs.count, 30, "target=_blank opens nothing at 30 tabs")
        XCTAssertFalse(server.requestedPaths.contains("/opened-blank"))

        // 3. Tool open (`openTabForTool`): fails with exact error "Tab limit reached: 30 open".
        let toolAttempt = app.tabs.openTabForTool(url: server.url("/tab-b"))
        switch toolAttempt {
        case .success(let unexpected):
            XCTFail("Expected 31st tool open to fail, got tab \(unexpected.id)")
        case .failure(let error):
            XCTAssertEqual(error.localizedDescription, "Tab limit reached: 30 open")
        }
        XCTAssertEqual(app.tabs.tabs.count, 30)
        XCTAssertTrue(server.requestedPaths.isEmpty)

        // Closing one tab frees a slot so the tool can open a 30th tab in the background.
        let closedID = app.tabs.tabs.last!.id
        XCTAssertTrue(app.tabs.closeTab(id: closedID))
        XCTAssertEqual(app.tabs.tabs.count, 29)
        XCTAssertTrue(app.tabs.canOpenTab)

        let reopened = try app.tabs.openTabForTool(url: server.url("/tab-b")).get()
        XCTAssertEqual(app.tabs.tabs.count, 30)
        XCTAssertEqual(app.tabs.currentTabID, openerTab.id, "Tool-opened tab opens in background by default")
        try await waitUntil(description: "tool-opened 30th tab loaded /tab-b") {
            reopened.browser.pageTitle == "Beta Page" && !reopened.browser.isLoading
        }
    }

    func testSimulatedMemoryWarningUnloadsIdleBackgroundTabsButNotRunningAgentTab() async throws {
        // Tab 1: idle background tab with scroll position, snapshot, and conversation.
        let tab1 = app.tabs.currentTab
        tab1.browser.load(server.url("/tall/1"))
        try await waitUntil(description: "tab 1 loaded") {
            tab1.browser.pageTitle == "Tall Tab 1" && !tab1.browser.isLoading
        }
        _ = try await tab1.browser.webView.evaluateJavaScript("window.scrollTo(0, 380);")
        tab1.browser.setSavedScrollPosition(CGPoint(x: 0, y: 380))
        tab1.snapshot = makeSolidImage(color: .systemTeal)
        tab1.agentSession.configureDebugModelClient(
            RecordedModelClient([.success(AgentModelTurnResponse(text: "Tab 1 memory reply."))])
        )
        await tab1.agentSession.sendAndWait("Remember Tab 1")

        // Tab 2: background tab with an active Agent run.
        let tab2 = try XCTUnwrap(app.tabs.openTab(url: server.url("/tab-a"), inFront: true))
        try await waitUntil(description: "tab 2 loaded") {
            tab2.browser.pageTitle == "Alpha Page" && !tab2.browser.isLoading
        }

        // Tab 3: another idle background tab.
        let tab3 = try XCTUnwrap(app.tabs.openTab(url: server.url("/tall/3"), inFront: true))
        try await waitUntil(description: "tab 3 loaded") {
            tab3.browser.pageTitle == "Tall Tab 3" && !tab3.browser.isLoading
        }

        // Tab 4: current front tab.
        let tab4 = try XCTUnwrap(app.tabs.openTab(url: server.url("/tab-b"), inFront: true))
        try await waitUntil(description: "tab 4 loaded") {
            tab4.browser.pageTitle == "Beta Page" && !tab4.browser.isLoading
        }
        XCTAssertEqual(app.tabs.currentTabID, tab4.id)

        // Start an Agent run in background Tab 2.
        let runningClient = TabBoundAgentClient(step2DestinationURL: server.url("/tab-a-step2").absoluteString)
        tab2.agentSession.configureDebugModelClient(runningClient)
        tab2.agentSession.send("Modify Alpha while in background")
        await runningClient.step1Started.wait()
        XCTAssertTrue(tab2.agentSession.isRunning)

        // Post UIKit's real memory warning notification.
        NotificationCenter.default.post(
            name: UIApplication.didReceiveMemoryWarningNotification,
            object: UIApplication.shared
        )

        // Idle background tabs (tab1, tab3) dropped their WKWebView while keeping metadata & conversation.
        XCTAssertFalse(tab1.isWebViewLoaded)
        XCTAssertNil(tab1.browser.existingWebView)
        XCTAssertEqual(tab1.url, server.url("/tall/1"))
        XCTAssertEqual(tab1.title, "Tall Tab 1")
        XCTAssertEqual(tab1.scrollPosition.y, 380, accuracy: 1)
        XCTAssertNotNil(tab1.snapshot)
        XCTAssertEqual(tab1.agentSession.runs.first?.assistantText, "Tab 1 memory reply.")

        XCTAssertFalse(tab3.isWebViewLoaded)
        XCTAssertNil(tab3.browser.existingWebView)
        XCTAssertEqual(tab3.url, server.url("/tall/3"))
        XCTAssertEqual(tab3.title, "Tall Tab 3")

        // Running background tab (tab2) and current tab (tab4) were NOT unloaded!
        XCTAssertTrue(tab2.isWebViewLoaded, "Running background tab must never unload under memory pressure")
        XCTAssertNotNil(tab2.browser.existingWebView)
        XCTAssertTrue(tab2.agentSession.isRunning)
        XCTAssertTrue(tab4.isWebViewLoaded, "Current front tab must not unload")

        // Let tab2 finish its background Agent run and verify its DOM/navigation succeeded.
        await runningClient.allowStep2.open()
        await tab2.agentSession.waitForActiveRun()
        XCTAssertEqual(tab2.agentSession.runs.last?.assistantText, "Completed work on Tab A.")
        XCTAssertEqual(tab2.browser.currentURL, server.url("/tab-a-step2"))

        // Switching back to unloaded tab1 reloads its page, restores scroll, and reattaches AgentBridge.
        XCTAssertTrue(app.tabs.switchToTab(id: tab1.id))
        XCTAssertTrue(tab1.isWebViewLoaded)
        try await waitUntil(description: "tab1 reloaded /tall/1 and restored scroll y=380") {
            guard tab1.browser.pageTitle == "Tall Tab 1", !tab1.browser.isLoading else { return false }
            let y = (try? await tab1.browser.webView.evaluateJavaScript("window.scrollY")) as? Double ?? 0
            return abs(y - 380) < 5
        }
        let bridgeCheck = try await tab1.browser.agentBridge.runJS(
            code: "return document.getElementById('target').textContent;",
            environment: .isolated
        )
        XCTAssertEqual(bridgeCheck.valueJSON, #""content-1""#)
    }

    func testFourthConcurrentRunIsRefusedUntilARunningTabStopsOrCompletes() async throws {
        let tab1 = app.tabs.currentTab
        let tab2 = try XCTUnwrap(app.tabs.openTab(url: server.url("/tab-a"), inFront: false))
        let tab3 = try XCTUnwrap(app.tabs.openTab(url: server.url("/tab-b"), inFront: false))
        let tab4 = try XCTUnwrap(app.tabs.openTab(url: server.url("/tall/4"), inFront: true))

        tab1.browser.load(server.url("/tall/1"))
        try await waitUntil(description: "all 4 tabs settled") {
            !tab1.browser.isLoading && !tab2.browser.isLoading && !tab3.browser.isLoading && !tab4.browser.isLoading
        }

        let client1 = TabBoundAgentClient(step2DestinationURL: server.url("/tab-a-step2").absoluteString)
        let client2 = TabBoundAgentClient(step2DestinationURL: server.url("/tab-a-step2").absoluteString)
        let client3 = TabBoundAgentClient(step2DestinationURL: server.url("/tab-a-step2").absoluteString)
        tab1.agentSession.configureDebugModelClient(client1)
        tab2.agentSession.configureDebugModelClient(client2)
        tab3.agentSession.configureDebugModelClient(client3)
        tab4.agentSession.configureDebugModelClient(
            RecordedModelClient([.success(AgentModelTurnResponse(text: "Tab 4 ran once a slot freed."))])
        )

        tab1.agentSession.send("Run 1")
        tab2.agentSession.send("Run 2")
        tab3.agentSession.send("Run 3")
        await client1.step1Started.wait()
        await client2.step1Started.wait()
        await client3.step1Started.wait()

        XCTAssertEqual(app.tabs.runningTabCount, 3)
        XCTAssertFalse(app.tabs.canStartRun(forTabID: tab4.id))

        // Attempt a 4th run in tab4 (both typed send and voice hand-off): refused!
        tab4.agentSession.send("Run 4 should be refused")
        XCTAssertFalse(tab4.agentSession.isRunning)
        XCTAssertTrue(tab4.agentSession.runs.isEmpty)
        XCTAssertTrue(tab4.agentSession.messages.isEmpty)
        XCTAssertEqual(tab4.agentSession.runLimitNotice, "3 runs are going. Wait for one or stop it")

        let voiceRefusal = app.startHandOff("Voice run 4")
        XCTAssertEqual(voiceRefusal, "3 runs are going. Wait for one or stop it")
        XCTAssertFalse(tab4.agentSession.isRunning)

        // Stop tab1's run: runningTabCount drops to 2, tab4's notice clears, and tab4 can now run.
        tab1.agentSession.stop()
        XCTAssertEqual(app.tabs.runningTabCount, 2)
        XCTAssertNil(tab4.agentSession.runLimitNotice)

        await tab4.agentSession.sendAndWait("Run 4 after slot opened")
        XCTAssertEqual(tab4.agentSession.runs.first?.assistantText, "Tab 4 ran once a slot freed.")

        tab2.agentSession.stop()
        tab3.agentSession.stop()
    }

    func testAlphaZeroBackgroundRunningTabKeepsTimersAndJSRunningInWindow() async throws {
        let tab1 = app.tabs.currentTab
        tab1.browser.load(server.url("/timers"))
        try await waitUntil(description: "timer page loaded in tab 1") {
            tab1.browser.pageTitle == "Timer Page" && !tab1.browser.isLoading
        }

        let tab2 = try XCTUnwrap(app.tabs.openTab(url: server.url("/tab-b"), inFront: false))
        try await waitUntil(description: "tab 2 loaded") {
            tab2.browser.pageTitle == "Beta Page" && !tab2.browser.isLoading
        }

        // Start a run in tab1 so BrowserTabsWebHostView keeps tab1's WKWebView in the UIWindow
        // with alpha = 0, isHidden = false, isUserInteractionEnabled = false when tab2 is in front.
        let client1 = TabBoundAgentClient(step2DestinationURL: server.url("/tab-a-step2").absoluteString)
        tab1.agentSession.configureDebugModelClient(client1)
        tab1.agentSession.send("Keep tab 1 running while tab 2 is in front")
        await client1.step1Started.wait()

        XCTAssertTrue(app.tabs.switchToTab(id: tab2.id))
        XCTAssertEqual(app.tabs.currentTabID, tab2.id)

        // Verify window attachment & styling of both web views.
        let bgWebView = try XCTUnwrap(tab1.browser.existingWebView)
        let frontWebView = try XCTUnwrap(tab2.browser.existingWebView)
        XCTAssertNotNil(bgWebView.window, "Running background tab's WKWebView must remain attached to UIWindow")
        XCTAssertFalse(bgWebView.isHidden, "Running background tab's WKWebView must keep isHidden = false")
        XCTAssertEqual(bgWebView.alpha, 0, accuracy: 0.001, "Running background tab's WKWebView must have alpha = 0")
        XCTAssertFalse(bgWebView.isUserInteractionEnabled, "Running background tab's WKWebView must disable user interaction")
        XCTAssertNotNil(frontWebView.window)
        XCTAssertEqual(frontWebView.alpha, 1, accuracy: 0.001)
        XCTAssertEqual(webHostView.subviews.last, frontWebView, "Current tab's WKWebView stays in front")

        let baselineRaw = try await bgWebView.evaluateJavaScript("({ i: window.__intervalTicks, t: window.__timeoutTicks })") as? [String: Int]
        let startInterval = try XCTUnwrap(baselineRaw?["i"])
        let startTimeout = try XCTUnwrap(baselineRaw?["t"])

        // Keep tab2 in front for 1.5s and verify setInterval, setTimeout, and async JS keep running unthrottled in tab1.
        try await Task.sleep(for: .milliseconds(1500))

        let afterRaw = try await bgWebView.evaluateJavaScript("({ i: window.__intervalTicks, t: window.__timeoutTicks })") as? [String: Int]
        let endInterval = try XCTUnwrap(afterRaw?["i"])
        let endTimeout = try XCTUnwrap(afterRaw?["t"])
        XCTAssertGreaterThanOrEqual(
            endInterval - startInterval,
            12,
            "alpha=0 windowed background tab kept setInterval ticking (\(startInterval) -> \(endInterval))"
        )
        XCTAssertGreaterThanOrEqual(
            endTimeout - startTimeout,
            12,
            "alpha=0 windowed background tab kept setTimeout ticking (\(startTimeout) -> \(endTimeout))"
        )

        let jsTimerProbe = try await tab1.browser.agentBridge.runJS(
            code: "await new Promise(r => setTimeout(r, 80)); return window.__intervalTicks;",
            environment: .page
        )
        XCTAssertNotNil(jsTimerProbe.valueJSON)

        // Once tab1's run ends, BrowserTabsWebHostView detaches tab1's WKWebView from the window.
        tab1.agentSession.stop()
        XCTAssertNil(bgWebView.window, "Once the background run stops, its WKWebView is removed from the window")
    }

    func testScrollingUpdatesScrollPositionWithoutRepublishingBrowserModelEveryTick() async throws {
        let tab1 = app.tabs.currentTab
        tab1.browser.load(server.url("/tall/1"))
        try await waitUntil(description: "tall page loaded and probed") {
            tab1.browser.pageTitle == "Tall Tab 1"
                && !tab1.browser.isLoading
                && tab1.browser.pageContext.url == self.server.url("/tall/1")
        }
        let webView = try XCTUnwrap(tab1.browser.existingWebView)
        try? await Task.sleep(for: .milliseconds(100))

        var publishCount = 0
        let sub = tab1.browser.objectWillChange.sink { _ in
            publishCount += 1
        }
        defer { sub.cancel() }

        // Scroll through several sub-threshold offsets (< chromeToggleTravel = 36):
        // scrollPosition updates continuously, while objectWillChange stays silent.
        for y in [4, 8, 12, 16, 20] {
            _ = try await webView.evaluateJavaScript("window.scrollTo(0, \(y));")
            try await Task.sleep(for: .milliseconds(20))
        }
        try await waitUntil(description: "scrollPosition updated to 20") {
            abs(tab1.browser.scrollPosition.y - 20) <= 2
        }
        XCTAssertEqual(
            publishCount,
            0,
            "Sub-threshold scroll ticks must not fire ForumBrowserModel.objectWillChange"
        )
    }

    func testRestoredTabsStillHonorAutomaticLaunchRuleAndPruneOrphanSidecars() async throws {
        let defaults = UserDefaults.standard
        let previousDayValue = defaults.object(forKey: LaunchRule.lastHomeAutoShownDayKey)
        defer {
            if let previousDayValue {
                defaults.set(previousDayValue, forKey: LaunchRule.lastHomeAutoShownDayKey)
            } else {
                defaults.removeObject(forKey: LaunchRule.lastHomeAutoShownDayKey)
            }
        }

        let tab1 = app.tabs.currentTab
        tab1.browser.load(server.url("/tall/1"))
        try await waitUntil(description: "tab 1 loaded") {
            tab1.browser.pageTitle == "Tall Tab 1" && !tab1.browser.isLoading
        }
        let tab2 = try XCTUnwrap(app.tabs.openTab(url: server.url("/tall/2"), inFront: true))
        try await waitUntil(description: "tab 2 loaded") {
            tab2.browser.pageTitle == "Tall Tab 2" && !tab2.browser.isLoading
        }

        app.settings.hasCompletedOnboarding = true
        app.settings.launchDestination = .automatic

        // Seed orphan sidecar files alongside the live tabs before relaunch.
        let orphanConvID = UUID()
        var orphanConv = tab1.agentSession.exportConversation()
        orphanConv.messages = [BrowserAgentMessage(role: .user, text: "Orphan message")]
        app.tabStateStore.saveConversation(orphanConv, id: orphanConvID)
        let renderer = UIGraphicsImageRenderer(size: CGSize(width: 20, height: 20))
        let orphanImage = renderer.image { ctx in
            UIColor.systemRed.setFill()
            ctx.fill(CGRect(x: 0, y: 0, width: 20, height: 20))
        }
        app.tabStateStore.saveSnapshot(orphanImage, tabID: "t99")

        await app.flushPendingSaves()
        XCTAssertNotNil(try app.tabStateStore.loadConversation(id: orphanConvID))
        XCTAssertNotNil(app.tabStateStore.loadSnapshot(tabID: "t99"))

        tearDownApp(app)
        app = nil

        defaults.set("2020-01-01", forKey: LaunchRule.lastHomeAutoShownDayKey)

        let relaunchStore = PersistentStore(
            fileURL: tempDir.appendingPathComponent("state.json"),
            keys: InMemoryProviderKeyStore([.anthropic: "test-key"])
        )
        let relaunched = AppModel(
            store: relaunchStore,
            websiteDataStore: Self.sharedDataStore,
            cloudSync: CloudSyncController(transport: nil, files: nil, defaults: nil, schedulesAutomatically: false),
            podcastDirectory: tempDir.appendingPathComponent("Podcasts", isDirectory: true),
            workspaceDirectory: tempDir.appendingPathComponent("Workspace", isDirectory: true),
            spotlightIndex: FakeSpotlightIndex(),
            topicActivityDonor: FakeTopicActivityDonor(),
            backgroundGrace: NoOpBackgroundGrace()
        )
        relaunched.usesDirectForumRequests = true
        self.app = relaunched
        mountTabsWebHost(for: relaunched)

        // Orphan sidecar files were pruned on launch restore (queued on the writer).
        relaunched.tabStateStore.flush()
        XCTAssertNil(try relaunched.tabStateStore.loadConversation(id: orphanConvID))
        XCTAssertNil(relaunched.tabStateStore.loadSnapshot(tabID: "t99"))

        // Automatic launch rule still shows Home on the day's first launch over the restored current tab.
        XCTAssertEqual(relaunched.tabs.tabs.map(\.id), ["t1", "t2"])
        XCTAssertEqual(relaunched.tabs.currentTabID, "t2")
        relaunched.applyLaunchRuleIfNeeded(now: Date())
        XCTAssertTrue(
            relaunched.browser.showsForumsHome,
            "Automatic launch rule must still present Home on the day's first launch when tabs were restored"
        )

        // Saving while the launch Home overlay is up preserves t2's underlying page URL.
        let exportedT2 = try XCTUnwrap(relaunched.tabs.exportState().tabs.first(where: { $0.id == "t2" }))
        XCTAssertEqual(exportedT2.url, server.url("/tall/2"))
    }

    // MARK: - T3: Reorder, Shortcuts, Long-Press Menu, Close-to-History + Undo, VoiceOver

    func testReorderMoveEarlierMoveLaterAndCtrlTabCycle() throws {
        let t1 = app.tabs.currentTab
        let t2 = try XCTUnwrap(app.tabs.openTab(url: server.url("/tall/2"), inFront: false))
        let t3 = try XCTUnwrap(app.tabs.openTab(url: server.url("/tall/3"), inFront: false))
        let t4 = try XCTUnwrap(app.tabs.openTab(url: server.url("/tall/4"), inFront: false))
        XCTAssertEqual(app.tabs.tabs.map(\.id), [t1.id, t2.id, t3.id, t4.id])

        // Boundary no-ops.
        XCTAssertFalse(app.tabs.moveTabEarlier(id: t1.id))
        XCTAssertFalse(app.tabs.moveTabLater(id: t4.id))

        // Move later and move earlier.
        XCTAssertTrue(app.tabs.moveTabLater(id: t1.id))
        XCTAssertEqual(app.tabs.tabs.map(\.id), [t2.id, t1.id, t3.id, t4.id])
        XCTAssertTrue(app.tabs.moveTabEarlier(id: t4.id))
        XCTAssertEqual(app.tabs.tabs.map(\.id), [t2.id, t1.id, t4.id, t3.id])

        // Arbitrary drag reorder (`moveTab(id:to:)`).
        XCTAssertTrue(app.tabs.moveTab(id: t3.id, to: 0))
        XCTAssertEqual(app.tabs.tabs.map(\.id), [t3.id, t2.id, t1.id, t4.id])
        XCTAssertEqual(app.tabs.exportState().tabs.map(\.id), [t3.id, t2.id, t1.id, t4.id])

        // ⌃Tab (`switchToNextTab`) and ⌃⇧Tab (`switchToPreviousTab`) wrap around.
        XCTAssertEqual(app.tabs.currentTabID, t1.id)
        XCTAssertTrue(app.switchNextTab())
        XCTAssertEqual(app.tabs.currentTabID, t4.id)
        XCTAssertTrue(app.switchNextTab())
        XCTAssertEqual(app.tabs.currentTabID, t3.id)
        XCTAssertTrue(app.switchPreviousTab())
        XCTAssertEqual(app.tabs.currentTabID, t4.id)
    }

    func testCloseTabSavesConversationToHistoryShowsToastAndUndoRestoresStoppedRunWithoutResuming() async throws {
        var anthropicConfig = app.settings.configuration(for: .anthropic)
        anthropicConfig.apiKey = "test-key"
        anthropicConfig.model = "claude-haiku-5-5"
        app.settings.setConfiguration(anthropicConfig, for: .anthropic)
        app.settings.setModel(ModelSelection(provider: .anthropic, model: "claude-haiku-5-5"), for: .browserAgent)

        // 1. Tab 1 has a finished short conversation (< 200 chars); closing saves it to History and Undo restores it.
        let tab1 = app.tabs.currentTab
        tab1.browser.load(server.url("/tall/1"))
        try await waitUntil(description: "tab 1 loaded") {
            tab1.browser.pageTitle == "Tall Tab 1" && !tab1.browser.isLoading
        }
        let shortReplyClient = RecordedModelClient([
            .success(AgentModelTurnResponse(text: "Short summary of Tall Tab 1."))
        ])
        tab1.agentSession.configureDebugModelClient(shortReplyClient)
        await tab1.agentSession.sendAndWait("Summarize Tall Tab 1")
        XCTAssertEqual(tab1.agentSession.runs.count, 1)
        XCTAssertTrue(app.agentRuns.isEmpty, "Short <200-char reply is not in History until New conversation or tab close.")

        let tab2 = try XCTUnwrap(app.tabs.openTab(url: server.url("/tall/2"), inFront: true))
        try await waitUntil(description: "tab 2 loaded") {
            tab2.browser.pageTitle == "Tall Tab 2" && !tab2.browser.isLoading
        }

        XCTAssertTrue(app.closeTabWithUndo(id: tab1.id, toastDuration: .seconds(5)))
        XCTAssertEqual(app.tabs.tabs.map(\.id), [tab2.id])
        XCTAssertEqual(app.tabClosedToast?.message, "Tab closed. Its conversation is in History.")
        XCTAssertEqual(app.agentRuns.count, 1, "Closing a tab with a conversation saves it to History.")
        XCTAssertEqual(app.agentRuns.first?.goal, "Summarize Tall Tab 1")
        XCTAssertEqual(app.agentRuns.first?.answer, "Short summary of Tall Tab 1.")

        let restoredTab1 = try XCTUnwrap(app.undoCloseTab())
        XCTAssertNil(app.tabClosedToast)
        XCTAssertEqual(app.tabs.tabs.map(\.id), [tab1.id, tab2.id], "Undo restores tab 1 at its original index.")
        XCTAssertEqual(restoredTab1.url, server.url("/tall/1"))
        XCTAssertEqual(restoredTab1.agentSession.runs.first?.assistantText, "Short summary of Tall Tab 1.")
        XCTAssertTrue(app.agentRuns.isEmpty, "Undoing the close removes the close-archived duplicate from History.")

        // 2. Tab 2 has an actively running Agent; closing stops it first, saves to History, and Undo keeps it stopped.
        let stalledClient = TabBoundAgentClient(step2DestinationURL: server.url("/tab-a-step2").absoluteString)
        tab2.agentSession.configureDebugModelClient(stalledClient)
        tab2.agentSession.send("Inspect Tall Tab 2 while open")
        await stalledClient.step1Started.wait()
        XCTAssertTrue(tab2.agentSession.isRunning)
        XCTAssertTrue(app.tabs.runningTabIDs.contains(tab2.id))

        XCTAssertTrue(app.closeTabWithUndo(id: tab2.id, toastDuration: .seconds(5)))
        XCTAssertFalse(app.tabs.runningTabIDs.contains(tab2.id))
        XCTAssertEqual(app.tabClosedToast?.message, "Tab closed. Its conversation is in History.")
        XCTAssertEqual(app.agentRuns.first?.goal, "Inspect Tall Tab 2 while open")
        XCTAssertEqual(app.agentRuns.first?.result, .cancelled)
        XCTAssertEqual(app.agentRuns.first?.error, "Stopped")

        let restoredTab2 = try XCTUnwrap(app.undoCloseTab())
        XCTAssertEqual(app.tabs.currentTabID, restoredTab2.id)
        XCTAssertFalse(restoredTab2.agentSession.isRunning, "Undo must NOT resume a run that closing stopped.")
        if case .stopped = restoredTab2.agentSession.runState {
            // expected
        } else {
            XCTFail("Expected restored runState to be .stopped, got \(restoredTab2.agentSession.runState)")
        }
        if case .stopped = restoredTab2.agentSession.runs.last?.state {
            // expected
        } else {
            XCTFail("Expected last turn state to be .stopped, got \(String(describing: restoredTab2.agentSession.runs.last?.state))")
        }

        // 3. Closing an empty tab shows "Tab closed." and auto-expires after toastDuration.
        let emptyTab = try XCTUnwrap(app.tabs.openTab(inFront: false))
        XCTAssertTrue(app.closeTabWithUndo(id: emptyTab.id, toastDuration: .milliseconds(120)))
        XCTAssertEqual(app.tabClosedToast?.message, "Tab closed.")
        try await Task.sleep(for: .milliseconds(250))
        XCTAssertNil(app.tabClosedToast)
        XCTAssertEqual(app.recentlyClosed.first?.savedTab.id, emptyTab.id, "The toast ending keeps the entry in the list.")
    }

    func testTabsButtonLongPressMenuActionsAndThirtyTabLimit() throws {
        let t1 = app.tabs.currentTab
        let t2 = try XCTUnwrap(app.tabs.openTab(url: server.url("/tall/2"), inFront: true))

        let menuSections = BrowserTabsButton.buildMenuElements(for: app).compactMap { $0 as? UIMenu }
        XCTAssertEqual(menuSections.count, 2)
        let commandActions = menuSections[0].children.compactMap { $0 as? UIAction }
        XCTAssertEqual(commandActions.map(\.title), ["New Tab", "Close This Tab"])
        XCTAssertFalse(commandActions[0].attributes.contains(.disabled))
        XCTAssertTrue(commandActions[1].attributes.contains(.destructive))

        let openTabActions = menuSections[1].children.compactMap { $0 as? UIAction }
        XCTAssertEqual(openTabActions.count, 2)
        XCTAssertEqual(openTabActions[0].state, .off)
        XCTAssertEqual(openTabActions[1].state, .on)
        XCTAssertEqual(t1.id, "t1")
        XCTAssertEqual(t2.id, "t2")

        // Fill up to 30 tabs: New Tab disables and shows the 30-tab limit subtitle.
        while app.tabs.canOpenTab {
            XCTAssertNotNil(app.tabs.openTab(inFront: false))
        }
        XCTAssertEqual(app.tabs.tabs.count, 30)
        XCTAssertNil(app.openNewTabFromUI())

        let fullSections = BrowserTabsButton.buildMenuElements(for: app).compactMap { $0 as? UIMenu }
        let fullNewTab = try XCTUnwrap(fullSections.first?.children.first as? UIAction)
        XCTAssertTrue(fullNewTab.attributes.contains(.disabled))
        XCTAssertEqual(fullNewTab.subtitle, "30 tabs open. Close one to open another")
    }

    /// Also covers the iPad pointer and keyboard wiring of the Back and Tabs buttons and the tab cards.
    func testOverviewTransitionMetricsAndHostedVoiceOverCardCustomActions() throws {
        // Transition & grid column rules.
        XCTAssertTrue(TabOverviewTransitionMetrics.usesZoom(reduceMotion: false))
        XCTAssertFalse(TabOverviewTransitionMetrics.usesZoom(reduceMotion: true))
        XCTAssertEqual(TabOverviewTransitionMetrics.columnCount(isPadOverview: false, isAccessibilitySize: false), 2)
        XCTAssertEqual(TabOverviewTransitionMetrics.columnCount(isPadOverview: false, isAccessibilitySize: true), 1)
        XCTAssertEqual(TabOverviewTransitionMetrics.columnCount(isPadOverview: true, isAccessibilitySize: false), 4)
        XCTAssertEqual(TabOverviewTransitionMetrics.columnCount(isPadOverview: true, isAccessibilitySize: true), 2)

        // The zoom lands the page on the current card's preview, whatever the tab count and scroll position:
        // first card, a card the grid centres, the last card clamped at the bottom, and iPad's four columns.
        let phone = TabOverviewGridLayout(containerWidth: 390, isPadOverview: false, columnCount: 2, isLandscapePhone: false, safeAreaBottom: 34, hasNotice: false, hasLimitBanner: false)
        let pad = TabOverviewGridLayout(containerWidth: 1024, isPadOverview: true, columnCount: 4, isLandscapePhone: false, safeAreaBottom: 20, hasNotice: false, hasLimitBanner: false)
        let padAtLimit = TabOverviewGridLayout(containerWidth: 1024, isPadOverview: true, columnCount: 4, isLandscapePhone: false, safeAreaBottom: 20, hasNotice: false, hasLimitBanner: true)
        let zoomRows: [(name: String, index: Int, count: Int, size: CGSize, grid: TabOverviewGridLayout, scale: CGFloat, center: CGPoint)] = [
            ("one tab", 0, 1, CGSize(width: 390, height: 844), phone, 172.0 / 390, CGPoint(x: 102, y: 119)),
            ("centred row", 8, 12, CGSize(width: 390, height: 844), phone, 172.0 / 390, CGPoint(x: 102, y: 402)),
            ("last card, scroll clamped", 11, 12, CGSize(width: 390, height: 844), phone, 172.0 / 390, CGPoint(x: 288, y: 587)),
            ("iPad first row", 2, 3, CGSize(width: 1024, height: 1366), pad, 218.0 / 1024, CGPoint(x: 633, y: 190)),
            ("iPad at the 30-tab limit, banner pushes the grid down", 0, 30, CGSize(width: 1024, height: 1366), padAtLimit, 218.0 / 1024, CGPoint(x: 149, y: 234)),
        ]
        for row in zoomRows {
            let target = TabOverviewTransitionMetrics.cardZoomTarget(index: row.index, tabCount: row.count, pageSize: row.size, grid: row.grid)
            XCTAssertEqual(target.scale, row.scale, accuracy: 0.001, row.name)
            // Where the page's middle ends up when scaled by `scale` about `anchor`.
            let anchor = CGPoint(x: target.anchor.x * row.size.width, y: target.anchor.y * row.size.height)
            let landedX = anchor.x + target.scale * (row.size.width / 2 - anchor.x)
            let landedY = anchor.y + target.scale * (row.size.height / 2 - anchor.y)
            XCTAssertEqual(landedX, row.center.x, accuracy: 0.5, row.name)
            XCTAssertEqual(landedY, row.center.y, accuracy: 0.5, row.name)
        }

        // Exact VoiceOver label format from spec §2 ("Accessibility (tabs)").
        let label = TabOverviewTransitionMetrics.cardAccessibilityLabel(
            title: "Night ferries ease the summer rush",
            host: "news.example.com",
            isHome: false,
            isCurrent: true,
            isAgentWorking: true
        )
        XCTAssertEqual(label, "Night ferries ease the summer rush, news.example.com, current tab, Agent working")

        // Mount TabOverviewView in a UIWindow and invoke real UIAccessibilityCustomActions.
        let t1 = app.tabs.currentTab
        let t2 = try XCTUnwrap(app.tabs.openTab(inFront: false))
        let t3 = try XCTUnwrap(app.tabs.openTab(inFront: false))

        let hostController = UIHostingController(
            rootView: TabOverviewView(
                app: app,
                tabs: app.tabs,
                containerWidth: 390,
                safeAreaBottom: 34
            )
        )
        let activeScene = UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .first
        let overviewWindow: UIWindow
        if let activeScene {
            overviewWindow = UIWindow(windowScene: activeScene)
        } else {
            overviewWindow = UIWindow(frame: CGRect(x: 0, y: 0, width: 390, height: 844))
        }
        overviewWindow.frame = CGRect(x: 0, y: 0, width: 390, height: 844)
        overviewWindow.rootViewController = hostController
        overviewWindow.makeKeyAndVisible()
        defer {
            overviewWindow.isHidden = true
            overviewWindow.rootViewController = nil
        }
        hostController.view.frame = overviewWindow.bounds
        hostController.view.layoutIfNeeded()
        CATransaction.flush()
        RunLoop.main.run(until: Date().addingTimeInterval(0.15))
        hostController.view.layoutIfNeeded()
        CATransaction.flush()

        let hostedRoot: UIView = hostController.view!
        XCTAssertFalse(app.router.isTabOverviewPresented)
        app.presentTabOverview(reduceMotion: true)
        XCTAssertTrue(app.router.isTabOverviewPresented)
        XCTAssertEqual(
            TabCardAccessibilityInspector.customActionNames(forCardID: t1.id, in: hostedRoot),
            ["Close", "Move later"]
        )
        // iPad pointer and keyboard: a card reacts to hover and takes focus; the Tabs button gets the pointer effect and focus.
        let card = try XCTUnwrap(TabCardAccessibilityInspector.findElement(withIdentifier: "tabOverviewCard-\(t1.id)", in: hostedRoot) as? UIView)
        XCTAssertTrue(card.gestureRecognizers?.contains { $0 is UIHoverGestureRecognizer } == true, "A card must react to the pointer.")
        XCTAssertTrue(card.canBecomeFocused, "A card must take keyboard focus.")
        // Return or Space on a focused card opens that tab.
        let card2 = try XCTUnwrap(TabCardAccessibilityInspector.findElement(withIdentifier: "tabOverviewCard-\(t2.id)", in: hostedRoot) as? UIView)
        XCTAssertEqual(app.tabs.currentTab.id, t1.id)
        card2.pressesEnded([SelectPress()], with: nil)
        XCTAssertEqual(app.tabs.currentTab.id, t2.id, "Return on a focused card must open that tab.")
        let tabsButton = BrowserTabsButton.ControlView()
        var tabsOpened = 0
        tabsButton.onTap = { tabsOpened += 1 }
        tabsButton.pressesEnded([SelectPress()], with: nil)
        tabsButton.canActivate = false
        tabsButton.pressesEnded([SelectPress()], with: nil)
        tabsButton.canActivate = true
        XCTAssertEqual(tabsOpened, 1, "Return opens the overview from the Tabs button only while it can.")
        XCTAssertTrue(tabsButton.interactions.contains { $0 is UIPointerInteraction }, "The Tabs button must react to the pointer.")
        XCTAssertTrue(tabsButton.canBecomeFocused, "The Tabs button takes keyboard focus while it can open the overview.")
        tabsButton.canActivate = false
        XCTAssertFalse(tabsButton.canBecomeFocused, "A disabled Tabs button takes no keyboard focus.")
        let backButton = PhoneBackButton.ControlView()
        XCTAssertTrue(backButton.interactions.contains { $0 is UIPointerInteraction }, "The Back button must react to the pointer.")
        XCTAssertFalse(backButton.canBecomeFocused, "Back takes no keyboard focus with no page to go back to.")
        var wentBack = 0
        backButton.onBack = { wentBack += 1 }
        backButton.pressesEnded([SelectPress()], with: nil)
        backButton.canNavigateBack = true
        XCTAssertTrue(backButton.canBecomeFocused, "Back takes keyboard focus once it can go back.")
        backButton.pressesEnded([SelectPress()], with: nil)
        XCTAssertEqual(wentBack, 1, "Return goes back only while Back can.")
        XCTAssertEqual(
            TabCardAccessibilityInspector.customActionNames(forCardID: t2.id, in: hostedRoot),
            ["Close", "Move earlier", "Move later"]
        )
        XCTAssertEqual(
            TabCardAccessibilityInspector.customActionNames(forCardID: t3.id, in: hostedRoot),
            ["Close", "Move earlier"]
        )

        XCTAssertTrue(
            TabCardAccessibilityInspector.invokeCustomAction(named: "Move later", forCardID: t1.id, in: hostedRoot)
        )
        XCTAssertEqual(app.tabs.tabs.map(\.id), [t2.id, t1.id, t3.id])

        hostController.view.layoutIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(0.05))
        XCTAssertTrue(
            TabCardAccessibilityInspector.invokeCustomAction(named: "Move earlier", forCardID: t1.id, in: hostedRoot)
        )
        XCTAssertEqual(app.tabs.tabs.map(\.id), [t1.id, t2.id, t3.id])

        hostController.view.layoutIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(0.05))
        XCTAssertTrue(
            TabCardAccessibilityInspector.invokeCustomAction(named: "Close", forCardID: t2.id, in: hostedRoot)
        )
        XCTAssertEqual(app.tabs.tabs.map(\.id), [t1.id, t3.id])

        // With a group there is one action for each place to go.
        let work = try XCTUnwrap(app.tabs.addGroup(named: "Work"))
        // Until SwiftUI has shown the group on the card; the time only ends a test that fails.
        let expected = ["Close", "Move earlier", "Move to Work"]
        let deadline = Date().addingTimeInterval(60)
        while TabCardAccessibilityInspector.customActionNames(forCardID: t3.id, in: hostedRoot) != expected, Date() < deadline {
            hostController.view.layoutIfNeeded()
            RunLoop.main.run(until: Date().addingTimeInterval(0.02))
        }
        XCTAssertEqual(TabCardAccessibilityInspector.customActionNames(forCardID: t3.id, in: hostedRoot), expected)
        XCTAssertTrue(
            TabCardAccessibilityInspector.invokeCustomAction(named: "Move to Work", forCardID: t3.id, in: hostedRoot)
        )
        XCTAssertEqual(app.tabs.tabs(in: work.id).map(\.id), [t3.id])
        XCTAssertEqual(app.tabs.shownTabs.map(\.id), [t1.id])
    }

    // MARK: - Swipe to close

    func testSwipedAwayCardNeverReturnsAndUndoBringsItBackInPlace() async throws {
        try await assertSwipeClose(direction: 1, otherTabs: 2)
    }

    func testSwipingTheLastTabAwayNeverShowsItsCardAgain() async throws {
        try await assertSwipeClose(direction: -1, otherTabs: 0)
    }

    func testSwipedAwayCardInRightToLeftAndReduceMotionNeverReturns() async throws {
        try await assertSwipeClose(direction: 1, otherTabs: 2, layoutDirection: .rightToLeft)
        try await assertSwipeClose(direction: -1, otherTabs: 2, reduceMotion: true)
    }

    func testUndoRightAfterASwipeCloseShowsTheCard() async throws {
        try await assertSwipeClose(direction: 1, otherTabs: 2, undoAfter: .zero)
    }

    func testUndoDuringTheRemovalAnimationShowsTheCard() async throws {
        try await assertSwipeClose(direction: 1, otherTabs: 2, undoAfter: .milliseconds(60))
    }

    func testSwipeClosesTheTabWhenTheOverviewIsDismissedAtOnce() async throws {
        try await assertSwipeClose(direction: 1, otherTabs: 2, leave: { $0.rootViewController = nil })
    }

    /// Mounts the real overview, swipes the one card with a red snapshot through its own pan handler, and
    /// measures the red on screen frame by frame: it follows the finger, then only ever goes away.
    private func assertSwipeClose(
        direction: CGFloat,
        otherTabs: Int,
        layoutDirection: LayoutDirection = .leftToRight,
        reduceMotion: Bool = false,
        /// Undo this long after the close instead of watching the card leave first.
        undoAfter: Duration? = nil,
        /// Stops the overview drawing right after the swipe; the tab must close all the same.
        leave: ((UIWindow) -> Void)? = nil,
        file: StaticString = #filePath,
        line: UInt = #line
    ) async throws {
        let tag = "swipe-\(otherTabs)-\(direction > 0 ? "right" : "left")"
            + (layoutDirection == .rightToLeft ? "-rtl" : "") + (reduceMotion ? "-reducemotion" : "")
        let first = app.tabs.currentTab
        let card = try openBackgroundTab()
        for _ in 1..<max(1, otherTabs) { _ = app.tabs.openTab(inFront: false) }
        // Leave only the red card, or the red card between Home tabs.
        if otherTabs == 0 {
            XCTAssertTrue(app.tabs.closeTab(id: first.id))
            // Now current, so it loads; the capture that follows a load must not replace the red snapshot mid-test.
            try await waitUntil(timeout: 60, description: "the loaded tab's own snapshot") { card.snapshot != nil }
        }
        card.snapshot = makeSolidImage(color: .red)

        let host = UIHostingController(
            rootView: TabOverviewView(app: app, tabs: app.tabs, containerWidth: 390, safeAreaBottom: 34)
                .environment(\.layoutDirection, layoutDirection)
                .environment(\._accessibilityReduceMotion, reduceMotion)
        )
        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
        let window = UIWindow(windowScene: try XCTUnwrap(scene))
        window.frame = CGRect(x: 0, y: 0, width: 390, height: 844)
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer {
            window.isHidden = true
            window.rootViewController = nil
        }
        try await Task.sleep(for: .milliseconds(500))

        func redOnScreen(_ label: String? = nil) -> (amount: Double, centerX: Double) {
            let format = UIGraphicsImageRendererFormat()
            format.scale = 1
            let image = UIGraphicsImageRenderer(bounds: window.bounds, format: format).image { _ in
                window.drawHierarchy(in: window.bounds, afterScreenUpdates: false)
            }
            if let label {
                let attachment = XCTAttachment(image: image)
                attachment.name = "\(tag)-\(label)"
                attachment.lifetime = .keepAlways
                add(attachment)
            }
            let width = Int(window.bounds.width), height = Int(window.bounds.height)
            var pixels = [UInt8](repeating: 0, count: width * height * 4)
            let context = CGContext(
                data: &pixels, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
                space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
            )
            context?.draw(image.cgImage!, in: CGRect(x: 0, y: 0, width: width, height: height))
            var amount = 0.0, weightedX = 0.0
            for index in stride(from: 0, to: pixels.count, by: 4) {
                // More red than green than paper, ink or gold have (even faded to the swipe's 0.25 floor), so
                // only the snapshot counts.
                let red = Double(max(0, Int(pixels[index]) - Int(pixels[index + 1]) - 50)) / 205
                amount += red
                weightedX += red * Double((index / 4) % width)
            }
            return (amount, amount > 0 ? weightedX / amount : 0)
        }

        // A slow machine also draws the first frame late: wait until the card is there and stays put, then assert.
        var last = redOnScreen()
        try await waitUntil(timeout: 20, description: "the red card on screen, at rest") {
            let now = redOnScreen()
            defer { last = now }
            return now.amount > 5_000 && abs(now.amount - last.amount) <= 1 && abs(now.centerX - last.centerX) <= 0.1
        }
        let resting = redOnScreen("0-resting")
        XCTAssertGreaterThan(resting.amount, 5_000, "The red card is not on screen.", file: file, line: line)

        let touch = try XCTUnwrap(Self.cardTouchView(card.id, in: host.view), file: file, line: line)
        let pan = try XCTUnwrap(touch.gestureRecognizers?.compactMap { $0 as? UIPanGestureRecognizer }.first)
        let handler = try XCTUnwrap(pan.delegate as? NSObject)
        // The pan reports screen directions, even in a right-to-left layout.
        XCTAssertGreaterThan(touch.convert(CGPoint(x: 1, y: 0), to: nil).x, touch.convert(CGPoint.zero, to: nil).x, file: file, line: line)
        let finger = FakePan(view: touch)
        func send(_ state: UIGestureRecognizer.State, dx: CGFloat) {
            finger.fakeState = state
            finger.dx = dx
            handler.perform(NSSelectorFromString("handlePan:"), with: finger)
        }

        send(.changed, dx: direction * 120)
        // A slow machine draws late: wait for the moved frame, then assert.
        try await waitUntil(timeout: 20, description: "the card to move with the finger") {
            (redOnScreen().centerX - resting.centerX) * Double(direction) > 10
        }
        let dragged = redOnScreen("1-dragged")
        // A card pushed past the screen edge loses red on that side, which moves the center only that way.
        XCTAssertGreaterThan(
            (dragged.centerX - resting.centerX) * Double(direction), 10,
            "The card does not follow the finger.", file: file, line: line
        )
        // Queued from inside the close itself, so an immediate Undo does not depend on how fast the machine is.
        var restoredEarly: BrowserTab?
        let closed = app.tabs.$tabs.first { !$0.contains { $0.id == card.id } }.sink { [app] _ in
            guard let undoAfter else { return }
            DispatchQueue.main.asyncAfter(deadline: .now() + undoAfter / .seconds(1)) { restoredEarly = app!.undoCloseTab() }
        }
        defer { closed.cancel() }
        send(.ended, dx: direction * 120)
        if let leave {
            leave(window)
            try await Task.sleep(for: .seconds(1))
            XCTAssertNil(app.tabs.tab(id: card.id), "The swiped tab never closed.", file: file, line: line)
            return
        }
        // A second swipe while the card is leaving, the other way: neither brings it back nor closes twice.
        try await Task.sleep(for: .milliseconds(30))
        send(.changed, dx: -direction * 20)
        send(.ended, dx: -direction * 120)

        func watchItLeaveThenUndo() async throws -> BrowserTab {
            var amounts = [dragged.amount]
            let clock = ContinuousClock()
            let deadline = clock.now + .milliseconds(1_200)
            var frame = 2
            while clock.now < deadline {
                try await Task.sleep(for: .milliseconds(8))
                amounts.append(redOnScreen(frame < 40 ? String(format: "%02d", frame) : nil).amount)
                frame += 1
            }
            // A slow machine draws late (CI showed the dragged frame for over a second): wait, then assert.
            try await waitUntil(timeout: 20, description: "the swiped card to leave the screen") {
                amounts.append(redOnScreen().amount)
                return amounts[amounts.count - 1] <= 50 && app.tabs.tab(id: card.id) == nil
            }
            let rise = zip(amounts, amounts.dropFirst()).map { $1 - $0 }.max() ?? 0
            XCTAssertLessThan(
                rise, resting.amount * 0.02,
                "The swiped card came back: \(amounts.map { Int($0) })", file: file, line: line
            )
            XCTAssertEqual(amounts.last ?? .infinity, 0, accuracy: 50, "The card is still there.", file: file, line: line)
            XCTAssertNil(app.tabs.tab(id: card.id), file: file, line: line)

            XCTAssertEqual(app.recentlyClosed.map(\.savedTab.id), [card.id], file: file, line: line)
            return try XCTUnwrap(app.undoCloseTab(), file: file, line: line)
        }
        let restored: BrowserTab
        if undoAfter == nil {
            restored = try await watchItLeaveThenUndo()
        } else {
            try await waitUntil(description: "undone") { restoredEarly != nil }
            restored = try XCTUnwrap(restoredEarly)
        }
        try await Task.sleep(for: .milliseconds(800))
        // A tab restored as current reloads and takes a new snapshot; paint it red again to find the card.
        if app.tabs.currentTab === restored {
            try await waitUntil(timeout: 60, description: "the restored tab's new snapshot") { restored.snapshot !== card.snapshot }
        }
        restored.snapshot = makeSolidImage(color: .red)
        try await waitUntil(timeout: 20, description: "the red card back in place") {
            let now = redOnScreen()
            return abs(now.amount - resting.amount) <= resting.amount * 0.02 && abs(now.centerX - resting.centerX) <= 1
        }
        let undone = redOnScreen("undone")
        XCTAssertEqual(undone.amount, resting.amount, accuracy: resting.amount * 0.02, "Undo: not at full opacity.", file: file, line: line)
        XCTAssertEqual(undone.centerX, resting.centerX, accuracy: 1, "Undo: not back in place.", file: file, line: line)

        for tab in app.tabs.tabs { _ = app.tabs.closeTab(id: tab.id) }
        app.clearRecentlyClosed()
    }

    private static func cardTouchView(_ id: String, in view: UIView) -> UIView? {
        if view.accessibilityIdentifier == "tabOverviewCard-\(id)", view.gestureRecognizers?.isEmpty == false {
            return view
        }
        return view.subviews.lazy.compactMap { cardTouchView(id, in: $0) }.first
    }

    /// A pan the test can move: `TabCardTouchLayer` reads only its view, state, translation and velocity.
    private final class FakePan: UIPanGestureRecognizer {
        private let target: UIView
        var fakeState = UIGestureRecognizer.State.possible
        var dx: CGFloat = 0

        init(view: UIView) {
            target = view
            super.init(target: nil, action: nil)
        }

        override var view: UIView? { target }
        override var state: UIGestureRecognizer.State {
            get { fakeState }
            set { fakeState = newValue }
        }

        override func translation(in view: UIView?) -> CGPoint { CGPoint(x: dx, y: 0) }
        override func velocity(in view: UIView?) -> CGPoint { .zero }
    }

    // MARK: - Recently closed list (RC1)

    private func openBackgroundTab(_ path: String = "/tall/1") throws -> BrowserTab {
        try XCTUnwrap(app.tabs.openTab(url: server.url(path), inFront: false))
    }

    /// Opens a loaded tab with one finished conversation turn, ready to close.
    private func openTabWithConversation(_ path: String, reply: String) async throws -> BrowserTab {
        let tab = try XCTUnwrap(app.tabs.openTab(url: server.url(path), inFront: true))
        let title = "Tall Tab \(path.split(separator: "/").last ?? "")"
        try await waitUntil(description: "tab loaded") { tab.browser.pageTitle == title && !tab.browser.isLoading }
        tab.agentSession.configureDebugModelClient(
            RecordedModelClient([.success(AgentModelTurnResponse(text: reply))])
        )
        await tab.agentSession.sendAndWait("Summarize \(path)")
        return tab
    }

    func testRecentlyClosedKeepsTenNewestFirstAndEleventhDropsOldest() throws {
        let tabs = try (1...11).map { try openBackgroundTab("/tall/\($0)") }
        for tab in tabs {
            XCTAssertTrue(app.closeTabWithUndo(id: tab.id))
        }
        XCTAssertEqual(app.recentlyClosed.count, 10)
        XCTAssertEqual(app.recentlyClosed.map(\.savedTab.id), tabs.dropFirst().reversed().map(\.id),
                       "Newest first; the first closed tab fell off the end.")
    }

    func testToastExpiryKeepsTheEntryAndUndoStillReopensIt() async throws {
        let tab = try openBackgroundTab()
        XCTAssertTrue(app.closeTabWithUndo(id: tab.id, toastDuration: .milliseconds(100)))
        try await waitUntil(timeout: 20, description: "the toast to end") { app.tabClosedToast == nil }
        XCTAssertEqual(app.recentlyClosed.map(\.savedTab.id), [tab.id], "The toast ending must not clear the list.")
        XCTAssertEqual(app.undoCloseTab()?.id, tab.id)
        XCTAssertTrue(app.recentlyClosed.isEmpty, "Reopening removes the entry.")
    }

    func testReopenCommandReopensNewestReopenableAndIsNoOpWhenEmpty() throws {
        XCTAssertFalse(app.canReopenClosedTab)
        XCTAssertNil(app.reopenNewestClosedTab(), "⌘⇧T on an empty list does nothing.")
        let first = try XCTUnwrap(app.tabs.openTab(url: URL(string: "https://example.com/a"), inFront: false))
        let second = try XCTUnwrap(app.tabs.openTab(url: URL(string: "https://example.com/b"), inFront: false))
        let home = try XCTUnwrap(app.tabs.openTab(inFront: false))
        XCTAssertTrue(app.closeTabWithUndo(id: first.id))
        XCTAssertTrue(app.closeTabWithUndo(id: second.id))
        XCTAssertTrue(app.closeTabWithUndo(id: home.id))
        XCTAssertTrue(app.canReopenClosedTab)
        XCTAssertTrue(app.reopenAvailability.canReopen)
        XCTAssertEqual(app.reopenNewestClosedTab()?.id, second.id, "Skips the blank Home tab; newest reopenable wins.")
        XCTAssertEqual(app.reopenNewestClosedTab()?.id, first.id)
        XCTAssertFalse(app.canReopenClosedTab, "Only the blank Home entry is left.")
        XCTAssertFalse(app.reopenAvailability.canReopen)
        XCTAssertNil(app.reopenNewestClosedTab())
        XCTAssertEqual(app.recentlyClosed.count, 1)
    }

    func testHomeTabWithoutConversationIsNotListedAsReopenableButUndoStillWorks() throws {
        let home = try XCTUnwrap(app.tabs.openTab(inFront: false))
        XCTAssertTrue(app.closeTabWithUndo(id: home.id))
        XCTAssertEqual(app.recentlyClosed.count, 1)
        XCTAssertTrue(app.reopenableClosedTabs.isEmpty)
        XCTAssertEqual(app.undoCloseTab()?.id, home.id)
    }

    func testReopenAfterToastRemovesArchivedHistoryRunsAndIgnoresRunsTheUserAlreadyDeleted() async throws {
        let first = try await openTabWithConversation("/tall/1", reply: "Summary one.")
        let second = try await openTabWithConversation("/tall/2", reply: "Summary two.")
        XCTAssertTrue(app.closeTabWithUndo(id: first.id, toastDuration: .milliseconds(50)))
        XCTAssertTrue(app.closeTabWithUndo(id: second.id, toastDuration: .milliseconds(50)))
        try await Task.sleep(for: .milliseconds(200))
        XCTAssertNil(app.tabClosedToast)
        XCTAssertEqual(app.agentRuns.count, 2)
        let secondRunIDs = Set(try XCTUnwrap(app.recentlyClosed.first).addedHistoryRunIDs)

        // The person deletes the second tab's run from History before reopening: a no-op, nothing else touched.
        for id in secondRunIDs { app.deleteAgentRun(id: id) }
        XCTAssertEqual(app.agentRuns.count, 1)
        let reopenedSecond = try XCTUnwrap(app.reopenClosedTab(id: second.id))
        XCTAssertEqual(reopenedSecond.agentSession.runs.first?.assistantText, "Summary two.")
        XCTAssertEqual(app.agentRuns.count, 1, "Only a run the close archived is removed.")

        let reopenedFirst = try XCTUnwrap(app.reopenClosedTab(id: first.id))
        XCTAssertEqual(reopenedFirst.agentSession.runs.first?.assistantText, "Summary one.")
        XCTAssertTrue(app.agentRuns.isEmpty, "Reopening long after the toast still removes the archived runs.")
        XCTAssertTrue(app.recentlyClosed.isEmpty)
    }

    func testCloseReopenCloseAgainFilesTheRunOnceAndClearKeepsHistory() async throws {
        let tab = try await openTabWithConversation("/tall/1", reply: "Summary.")
        XCTAssertTrue(app.closeTabWithUndo(id: tab.id))
        let firstIDs = try XCTUnwrap(app.recentlyClosed.first).addedHistoryRunIDs
        XCTAssertFalse(firstIDs.isEmpty)
        XCTAssertNotNil(app.reopenClosedTab(id: tab.id))
        XCTAssertTrue(app.agentRuns.isEmpty)

        XCTAssertTrue(app.closeTabWithUndo(id: tab.id))
        let secondIDs = try XCTUnwrap(app.recentlyClosed.first).addedHistoryRunIDs
        XCTAssertEqual(app.agentRuns.map(\.id), secondIDs)
        XCTAssertEqual(firstIDs, secondIDs, "A saved run keeps its id, which its task record has too.")

        app.clearRecentlyClosed()
        XCTAssertTrue(app.recentlyClosed.isEmpty)
        XCTAssertEqual(app.agentRuns.count, 1, "Clearing the list does not touch History.")
    }

    func testReopenRefusesAtThirtyTabsAndKeepsTheEntry() throws {
        let closing = try openBackgroundTab()
        XCTAssertTrue(app.closeTabWithUndo(id: closing.id))
        while app.tabs.canOpenTab { _ = app.tabs.openTab(inFront: false) }
        XCTAssertNil(app.reopenClosedTab(id: closing.id))
        XCTAssertEqual(app.recentlyClosed.map(\.savedTab.id), [closing.id])
    }

    func testReopeningTheOnlyClosedTabReplacesTheBlankHomeTab() throws {
        let only = app.tabs.currentTab
        XCTAssertTrue(app.closeTabWithUndo(id: only.id))
        XCTAssertEqual(app.tabs.tabs.count, 1)
        XCTAssertNotEqual(app.tabs.currentTabID, only.id)
        XCTAssertEqual(app.reopenClosedTab(id: only.id)?.id, only.id)
        XCTAssertEqual(app.tabs.tabs.map(\.id), [only.id])
    }

    // MARK: Recently Closed menu rows (RC2)

    private func closedEntry(title: String, url: String?, hadConversation: Bool) -> ClosedBrowserTabSnapshot {
        ClosedBrowserTabSnapshot(
            savedTab: SavedBrowserTab(id: "t9", url: url.flatMap(URL.init(string:)), title: title, conversationID: UUID()),
            index: 0,
            wasCurrent: false,
            snapshot: nil,
            conversation: SavedAgentConversation(messages: [], runs: [], tokenUsage: .zero, history: []),
            hadConversation: hadConversation,
            addedHistoryRunIDs: [],
            replacementHomeTabID: nil
        )
    }

    func testRecentlyClosedRowSubtitleAndTitleFallback() {
        XCTAssertEqual(RecentlyClosedRow(closedEntry(title: "Ferries", url: "https://www.news.example.com/a", hadConversation: false)).subtitle, "news.example.com")
        XCTAssertEqual(
            RecentlyClosedRow(closedEntry(title: "Ferries", url: "https://news.example.com/a", hadConversation: true)).subtitle,
            "news.example.com · With conversation"
        )
        let home = RecentlyClosedRow(closedEntry(title: "", url: nil, hadConversation: true))
        XCTAssertEqual(home.subtitle, "With conversation", "A Home tab has no host.")
        XCTAssertEqual(home.title, "New Tab")
    }

    func testRecentlyClosedMenuListsNewestFirstThenClearAndIsAbsentWhenEmpty() throws {
        XCTAssertNil(BrowserTabsButton.recentlyClosedMenu(for: app), "No row while nothing is closed.")
        let first = try openBackgroundTab("/tall/1")
        let second = try openBackgroundTab("/tall/2")
        XCTAssertTrue(app.closeTabWithUndo(id: first.id))
        XCTAssertTrue(app.closeTabWithUndo(id: second.id))

        let menu = try XCTUnwrap(BrowserTabsButton.recentlyClosedMenu(for: app))
        XCTAssertEqual(menu.title, "Recently Closed")
        let rows = menu.children.compactMap { $0 as? UIAction }
        XCTAssertEqual(rows.count, 2)
        XCTAssertEqual(rows.map(\.title), app.recentlyClosedRows.map(\.title))
        XCTAssertEqual(app.recentlyClosedRows.map(\.id), [second.id, first.id], "Newest first.")
        let clear = try XCTUnwrap((menu.children.last as? UIMenu)?.children.first as? UIAction)
        XCTAssertEqual(clear.title, "Clear Recently Closed")
        XCTAssertTrue(clear.attributes.contains(.destructive))

        let rootSections = BrowserTabsButton.buildMenuElements(for: app)
        XCTAssertEqual(rootSections.count, 3, "New Tab section, Recently Closed, open tabs.")
        XCTAssertEqual((rootSections[1] as? UIMenu)?.title, "Recently Closed")

        app.clearRecentlyClosed()
        XCTAssertNil(BrowserTabsButton.recentlyClosedMenu(for: app))
        XCTAssertEqual(BrowserTabsButton.buildMenuElements(for: app).count, 2)
    }

    func testRecentlyClosedRowsAreDisabledWithTheLimitSubtitleAtThirtyTabs() throws {
        let closing = try openBackgroundTab()
        XCTAssertTrue(app.closeTabWithUndo(id: closing.id))
        while app.tabs.canOpenTab { _ = app.tabs.openTab(inFront: false) }
        let row = try XCTUnwrap(BrowserTabsButton.recentlyClosedMenu(for: app)?.children.first as? UIAction)
        XCTAssertTrue(row.attributes.contains(.disabled))
        XCTAssertEqual(row.subtitle, "30 tabs open. Close one to open another")
        XCTAssertEqual(app.recentlyClosed.map(\.savedTab.id), [closing.id], "The entry stays in the list.")
    }

    // MARK: Clear paths (RC1 closes the privacy gap)

    func testClearAllSavedDataEmptiesRecentlyClosedAndNoReopenFocusesAnUnrelatedTab() throws {
        let closing = try openBackgroundTab()
        XCTAssertTrue(app.closeTabWithUndo(id: closing.id))
        XCTAssertFalse(app.reopenableClosedTabs.isEmpty)

        app.clearAllSavedData()
        XCTAssertTrue(app.recentlyClosed.isEmpty)
        XCTAssertTrue(app.reopenableClosedTabs.isEmpty)

        // Tab numbering restarted: the fresh Home tab reuses the closed tab's id.
        XCTAssertEqual(app.tabs.currentTabID, closing.id)
        let current = app.tabs.currentTabID
        XCTAssertNil(app.reopenClosedTab(id: closing.id))
        XCTAssertEqual(app.tabs.currentTabID, current)
    }

    func testReopenRefusesAndDropsAnEntryWhoseIDIsInUse() throws {
        let closing = try openBackgroundTab()
        XCTAssertTrue(app.closeTabWithUndo(id: closing.id))
        app.tabs.resetToSingleHomeTab() // numbering restarts without the model clearing the list
        XCTAssertEqual(app.tabs.currentTabID, closing.id, "The fresh Home tab reuses the closed tab's id.")
        let current = app.tabs.currentTabID
        XCTAssertNil(app.reopenClosedTab(id: closing.id))
        XCTAssertEqual(app.tabs.currentTabID, current)
        XCTAssertTrue(app.recentlyClosed.isEmpty, "The clashing entry is dropped.")
    }

    func testClearSavedDataForOneSiteDropsOnlyThatSitesEntries() throws {
        let siteA = try XCTUnwrap(AppModel.origin(ofPage: server.url("/tall/1").absoluteString))
        let onA = try openBackgroundTab("/tall/1")
        let onB = try XCTUnwrap(app.tabs.openTab(url: URL(string: "https://other.example/page"), inFront: false))
        XCTAssertTrue(app.closeTabWithUndo(id: onA.id))
        XCTAssertTrue(app.closeTabWithUndo(id: onB.id))

        app.clearSavedData(forSiteURL: siteA)
        XCTAssertEqual(app.recentlyClosed.map(\.savedTab.id), [onB.id])
    }

    func testClearSavedDataForOneSiteDropsAnEntryWhoseArchivedRunBelongsToThatSite() async throws {
        let tab = try await openTabWithConversation("/tall/1", reply: "Summary.")
        XCTAssertTrue(app.closeTabWithUndo(id: tab.id))
        let runSite = try XCTUnwrap(app.agentRuns.first).siteURL
        app.clearSavedData(forSiteURL: "https://unrelated.example")
        XCTAssertEqual(app.recentlyClosed.count, 1)
        app.clearSavedData(forSiteURL: runSite)
        XCTAssertTrue(app.recentlyClosed.isEmpty)
    }

    // MARK: - PZ1: unloaded and killed tabs

    /// Loads a tall page in `tab` and scrolls it to `y` (0: the top).
    private func loadTall(_ n: Int, in tab: BrowserTab, scrolledTo y: Int = 0) async throws {
        tab.browser.load(server.url("/tall/\(n)"))
        try await waitForTall(n, in: tab)
        guard y > 0 else { return }
        _ = try await tab.browser.webView.evaluateJavaScript("window.scrollTo(0, \(y));")
        try await waitUntil(description: "scrolled to \(y)") { abs(tab.browser.scrollPosition.y - CGFloat(y)) < 3 }
    }

    private func waitForTall(_ n: Int, in tab: BrowserTab, scrolledTo y: Int? = nil) async throws {
        var seen = "nothing"
        try await waitUntil(description: "/tall/\(n) shown\(y.map { " at \($0)" } ?? ""), last seen: \(seen)") {
            let web = tab.browser.existingWebView
            seen = "url \(web?.url?.path ?? "none"), loading \(web?.isLoading == true)/\(tab.browser.isLoading), "
                + "progress \(web?.estimatedProgress ?? 0), saved y \(tab.browser.scrollPosition.y), "
                + "asked \(self.server.requestedPaths.suffix(4))"
            guard let webView = web, webView.url == self.server.url("/tall/\(n)"),
                  !webView.isLoading, !tab.browser.isLoading else { return false }
            let state = try? await webView.evaluateJavaScript("document.title + '|' + Math.round(window.scrollY)")
            seen += ", page \(state ?? "no answer")"
            guard let parts = (state as? String)?.split(separator: "|"), parts.first == "Tall Tab \(n)" else { return false }
            return y.map { abs((Int(parts[1]) ?? -100) - $0) < 5 } ?? true
        }
    }

    /// Tells the tab its web content process ended. (Killing the real one with
    /// `_killWebContentProcess` does not reliably call the delegate on a simulator.)
    private func endWebProcess(of tab: BrowserTab) throws {
        tab.browser.webViewWebContentProcessDidTerminate(try XCTUnwrap(tab.browser.existingWebView))
    }

    func testClosingTheCurrentTabLoadsTheUnloadedTabItLandsOn() async throws {
        let first = app.tabs.currentTab
        try await loadTall(1, in: first)
        let second = try XCTUnwrap(app.tabs.openTab(url: server.url("/tall/2")))
        try await waitForTall(2, in: second)
        first.unloadWebView()

        XCTAssertTrue(app.tabs.closeTab(id: second.id))

        try await waitForTall(1, in: first)
        XCTAssertEqual(first.url, server.url("/tall/1"))
    }

    func testClosingOrMovingTheCurrentTabLeavesOtherUnloadedTabsAlone() async throws {
        let first = app.tabs.currentTab
        try await loadTall(1, in: first)
        let second = try XCTUnwrap(app.tabs.openTab(url: server.url("/tall/2")))
        let third = try XCTUnwrap(app.tabs.openTab(url: server.url("/tall/3")))
        try await waitForTall(3, in: third)

        first.unloadWebView()
        XCTAssertTrue(app.tabs.moveTab(id: third.id, to: 0))
        XCTAssertNil(first.browser.existingWebView, "Moving the current tab built another tab's web view")

        XCTAssertTrue(app.tabs.moveTab(id: third.id, to: 2))
        XCTAssertTrue(app.tabs.closeTab(id: third.id))
        XCTAssertEqual(app.tabs.currentTabID, second.id)
        try await waitForTall(2, in: second)
        XCTAssertNil(first.browser.existingWebView, "Closing the current tab built another tab's web view")
    }

    func testKilledHiddenPageStaysUnloadedUntilShownAndKeepsItsPlace() async throws {
        let hidden = app.tabs.currentTab
        try await loadTall(1, in: hidden)
        try await loadTall(2, in: hidden, scrolledTo: 900)
        let front = try XCTUnwrap(app.tabs.openTab(url: server.url("/tall/3")))
        try await waitForTall(3, in: front)
        server.resetRequestLog()

        try endWebProcess(of: hidden)
        try await waitUntil(description: "killed hidden tab unloaded") { !hidden.isWebViewLoaded }
        try await Task.sleep(for: .seconds(1))
        XCTAssertNil(hidden.browser.existingWebView, "A hidden tab must not come back by itself")
        XCTAssertEqual(server.requestedPaths, [])
        XCTAssertEqual(hidden.browser.scrollPosition.y, 900, accuracy: 3)

        XCTAssertTrue(app.tabs.switchToTab(id: hidden.id))
        try await waitForTall(2, in: hidden, scrolledTo: 900)
        XCTAssertTrue(hidden.browser.canGoBack)
    }

    func testTerminationQueuedBeforeAnUnloadDoesNotRebuildThePage() async throws {
        let hidden = app.tabs.currentTab
        try await loadTall(1, in: hidden)
        let front = try XCTUnwrap(app.tabs.openTab(url: server.url("/tall/2")))
        try await waitForTall(2, in: front)
        let webView = try XCTUnwrap(hidden.browser.existingWebView)

        hidden.browser.webViewWebContentProcessDidTerminate(webView)
        hidden.unloadWebView()

        try await Task.sleep(for: .seconds(1))
        XCTAssertNil(hidden.browser.existingWebView)
        XCTAssertFalse(hidden.isWebViewLoaded)
    }

    func testKilledFrontPageReturnsToItsScrollPosition() async throws {
        let front = app.tabs.currentTab
        try await loadTall(1, in: front, scrolledTo: 2000)
        server.resetRequestLog()

        try endWebProcess(of: front)

        try await waitUntil(description: "the front page reloaded") { self.server.requestedPaths == ["/tall/1"] }
        try await waitForTall(1, in: front, scrolledTo: 2000)

        // A second death shows the banner; its Reload keeps the place too.
        try endWebProcess(of: front)
        try await waitUntil(description: "crash banner") { front.browser.showsCrashNotice }
        front.browser.retryAfterCrash()
        try await waitForTall(1, in: front, scrolledTo: 2000)
    }

    /// A dead page's scroll view can fall back to the top: that is not the person's place, and Reload goes back to it.
    func testCrashBannerReloadKeepsThePlaceWhenTheDeadPageScrollsToTheTop() async throws {
        let front = app.tabs.currentTab
        try await loadTall(1, in: front, scrolledTo: 2000)
        let webView = try XCTUnwrap(front.browser.existingWebView)

        // The first reload finishes, restore and all; a second death right after shows the banner.
        var reloaded = false
        let finished = front.browser.onDidFinishPageLoad
        front.browser.onDidFinishPageLoad = { finished?(); reloaded = true }
        front.browser.handleWebContentTermination()
        try await waitUntil(description: "the reload") { reloaded }
        front.browser.handleWebContentTermination()
        XCTAssertTrue(front.browser.showsCrashNotice)
        var moved = false
        let observation = webView.scrollView.observe(\.contentOffset) { _, _ in moved = true }
        webView.scrollView.contentOffset = CGPoint(x: 0, y: -webView.scrollView.adjustedContentInset.top)
        try await waitUntil(description: "the dead page at the top") { moved }
        observation.invalidate()
        await Task.yield() // the model records on a task of its own
        front.browser.refreshScrollPositionFromWebView() // as a tab switch does

        XCTAssertEqual(front.browser.scrollPosition.y, 2000, accuracy: 3)
        // Closing the banner leaves the page just as dead.
        front.browser.dismissCrashNotice()
        front.browser.refreshScrollPositionFromWebView()
        XCTAssertEqual(front.browser.scrollPosition.y, 2000, accuracy: 3)
        front.browser.retryAfterCrash()
        try await waitForTall(1, in: front, scrolledTo: 2000)
    }

    /// Kills the real web content process: the dead page's url, offset and
    /// in-flight scripts behave as they do after jetsam.
    private func killWebProcess(of tab: BrowserTab) async throws {
        let heard = tab.browser.contentTerminations.count
        let webView = try XCTUnwrap(tab.browser.existingWebView)
        // The signal itself where it may be sent: `_killWebContentProcess` only asks, and a simulator may refuse
        // and report nothing. A device's sandbox forbids signalling another process, so there WebKit is asked.
        let pid = try XCTUnwrap(webView.value(forKey: "_webProcessIdentifier") as? Int32)
        XCTAssertGreaterThan(pid, 0)
        if kill(pid, SIGKILL) != 0 {
            XCTAssertEqual(errno, EPERM)
            webView.perform(NSSelectorFromString("_killWebContentProcess"))
        }
        try await waitUntil(description: "the killed process reported") { tab.browser.contentTerminations.count != heard }
    }

    func testReallyKilledFrontPageKeepsItsAddressAndPlace() async throws {
        let front = app.tabs.currentTab
        try await loadTall(1, in: front, scrolledTo: 2000)

        try await killWebProcess(of: front)
        try await waitForTall(1, in: front, scrolledTo: 2000)
        try await waitUntil(description: "place settled") { abs(front.browser.scrollPosition.y - 2000) < 3 }

        // A second death right after, with the page's probe likely still running.
        try await killWebProcess(of: front)
        try await waitUntil(description: "crash banner") { front.browser.showsCrashNotice }
        XCTAssertEqual(front.url, server.url("/tall/1"))
        front.browser.retryAfterCrash()
        try await waitForTall(1, in: front, scrolledTo: 2000)
    }

    /// The page has its place back before the view has drawn it: until that frame the view reports the top, and a second
    /// death (or a tab switch) then must not save it.
    func testPageKilledBeforeItsRestoredPlaceIsDrawnKeepsThePlace() async throws {
        let front = app.tabs.currentTab
        try await loadTall(1, in: front)
        let webView = try XCTUnwrap(front.browser.existingWebView)
        let screen = try XCTUnwrap(webHostView.superview)
        webHostView.removeFromSuperview() // no frames, however fast the machine is
        try await waitUntil(description: "the page to stop drawing") {
            try await webView.evaluateJavaScript("document.visibilityState") as? String == "hidden"
        }

        await front.browser.restoreScrollPosition(CGPoint(x: 0, y: 2000), in: webView)
        XCTAssertLessThanOrEqual(webView.scrollView.contentOffset.y, 0, "this test needs the view still at the top")
        front.browser.refreshScrollPositionFromWebView()
        XCTAssertEqual(front.browser.scrollPosition.y, 2000, accuracy: 3)

        try await killWebProcess(of: front)
        screen.addSubview(webHostView)
        try await waitForTall(1, in: front, scrolledTo: 2000)
        // The view has shown the place: the top counts again.
        try await waitUntil(description: "drawn") { webView.scrollView.contentOffset.y > 1000 }
        _ = try await webView.evaluateJavaScript("window.scrollTo(0, 0);")
        try await waitUntil(description: "the top saved") { front.browser.scrollPosition.y == 0 }
    }

    /// A reloaded page's scroll view still reports the floored viewport size as its content size when the restore runs.
    func testRestoreDoesNotClampTheOffsetToAStaleContentSize() async throws {
        let front = app.tabs.currentTab
        try await loadTall(1, in: front)
        let webView = try XCTUnwrap(front.browser.existingWebView)

        webView.scrollView.contentSize = webView.bounds.size
        await front.browser.restoreScrollPosition(CGPoint(x: 0, y: 2000), in: webView)
        for _ in 0..<20 { await Task.yield() } // the model records the offset on a task of its own

        XCTAssertEqual(front.browser.scrollPosition.y, 2000, accuracy: 3)
        try await waitForTall(1, in: front, scrolledTo: 2000)
    }

    func testPageKilledWhileItsProbeRunsKeepsItsAddress() async throws {
        let front = app.tabs.currentTab
        try await loadTall(1, in: front)
        let webView = try XCTUnwrap(front.browser.existingWebView)
        server.resetRequestLog()

        // Hold the page's main thread, then have the app probe it: the probe is in flight at the kill.
        webView.evaluateJavaScript("setTimeout(() => { const end = Date.now() + 3000; while (Date.now() < end) {} }, 0)", completionHandler: nil)
        try await Task.sleep(for: .milliseconds(200))
        front.browser.webView(webView, didFinish: nil)
        try await Task.sleep(for: .milliseconds(200))
        try await killWebProcess(of: front)

        try await waitUntil(description: "the page reloaded") { self.server.requestedPaths == ["/tall/1"] }
        XCTAssertEqual(front.url, server.url("/tall/1"))
    }

    func testFrontPageKilledWhileOutOfTheWebHostLoadsWhenTheHostReturns() async throws {
        let front = app.tabs.currentTab
        try await loadTall(1, in: front)
        let webView = try XCTUnwrap(front.browser.existingWebView)
        webHostView.removeFromSuperview()
        webView.removeFromSuperview()

        front.browser.webViewWebContentProcessDidTerminate(webView)
        try await waitUntil(description: "unloaded without a host") { !front.isWebViewLoaded }
        mountTabsWebHost(for: app)

        try await waitForTall(1, in: front)
    }

    func testUnloadedTabKeepsBackForwardAndScroll() async throws {
        let tab = app.tabs.currentTab
        try await loadTall(1, in: tab)
        try await loadTall(2, in: tab)
        try await loadTall(3, in: tab)
        tab.browser.goBack()
        try await waitForTall(2, in: tab)
        _ = try await tab.browser.webView.evaluateJavaScript("window.scrollTo(0, 700);")
        try await waitUntil(description: "scrolled") { abs(tab.browser.scrollPosition.y - 700) < 3 }

        // As a memory warning does it: in the background, then shown again.
        let front = try XCTUnwrap(app.tabs.openTab(url: server.url("/tab-b")))
        try await waitUntil(description: "other tab loaded") { front.browser.pageTitle == "Beta Page" && !front.browser.isLoading }
        tab.unloadWebView()
        XCTAssertTrue(app.tabs.switchToTab(id: tab.id))

        try await waitForTall(2, in: tab, scrolledTo: 700)
        XCTAssertTrue(tab.browser.canGoBack)
        XCTAssertTrue(tab.browser.canGoForward)
        tab.browser.goBack()
        try await waitForTall(1, in: tab)
    }

    /// A step over an address that the page set itself loads nothing; the page loaded after it must count as the
    /// current one all the same.
    func testAPageLoadedAfterSteppingOverAnInPageRouteIsNoticed() async throws {
        let tab = app.tabs.currentTab
        let browser = tab.browser
        let web = browser.webView
        func shows(_ path: String) async throws {
            try await waitUntil(description: "\(path) shown, last seen: \(web.url?.path ?? "none")") {
                try await web.evaluateJavaScript("location.pathname") as? String == path && web.url?.path == path
            }
        }
        let steps: [(name: String, act: () async throws -> Void)] = [
            ("Back", { browser.goBack() }),
            ("the list of pages", { browser.go(to: try XCTUnwrap(web.backForwardList.backItem)) }),
            ("Forward", {
                // The web page itself goes back, so that only Forward is the app's step.
                _ = try await web.evaluateJavaScript("history.back(); 0")
                try await shows("/tall/1")
                try await self.waitUntil(description: "a page to go forward to") { web.canGoForward }
                browser.goForward()
            }),
        ]
        for step in steps {
            try await loadTall(1, in: tab)
            _ = try await web.evaluateJavaScript("history.pushState(0, '', '/tall/route'); 0")
            try await waitUntil(description: "\(step.name): the route is a step of its own") {
                browser.canGoBack && web.url == self.server.url("/tall/route")
            }
            try await step.act()
            try await shows(step.name == "Forward" ? "/tall/route" : "/tall/1")

            var finished = 0
            let noticed = browser.onDidFinishPageLoad
            browser.onDidFinishPageLoad = { finished += 1; noticed?() }
            _ = try await web.evaluateJavaScript("location.href = '/tall/2'; 0")
            try await waitForTall(2, in: tab)
            try await waitUntil(timeout: 5, description: "\(step.name): the next page's load went unnoticed") { finished == 1 }
            browser.onDidFinishPageLoad = noticed
        }
    }

    /// The iPhone bar has no Back button: VoiceOver goes back and forward with actions on the address and on the pill.
    func testVoiceOverActionsGoBackAndForwardOnlyWithAPageThere() async throws {
        let tab = app.tabs.currentTab
        func actions(progress: CGFloat) throws -> [UIAccessibilityCustomAction] {
            try barActions(progress == 0 ? "browserTitle" : "browserChromeStrip", progress: progress)
        }
        func expect(_ names: [String], _ message: String, line: UInt = #line) throws {
            for progress in [CGFloat(0), 1] {
                XCTAssertEqual(try actions(progress: progress).map(\.name), names, "\(message), p \(progress)", line: line)
            }
        }

        try await loadTall(1, in: tab)
        try expect([], "No history")
        try await loadTall(2, in: tab)
        try await waitUntil(description: "a page to go back to") { tab.browser.canGoBack }
        try expect(["Back"], "One page behind")

        let back = try XCTUnwrap(try actions(progress: 0).first)
        XCTAssertEqual(back.actionHandler?(back), true)
        try await waitForTall(1, in: tab)
        try await waitUntil(description: "a page to go forward to") { tab.browser.canGoForward }
        try expect(["Forward"], "One page ahead")

        tab.browser.showForumsHome()
        XCTAssertEqual(try actions(progress: 0).map(\.name), ["Back"], "Home over a page: only back to it")
    }

    /// Voice's actions for people who can't slide: on the ring's place and on the pill, only while voice runs.
    func testVoiceOverActionsMuteEndAndOpenTheChat() async throws {
        app.voice.useScriptedSession = true
        app.voice.microphoneDenied = { false }
        app.allowAllAIProviders()
        var gemini = app.settings.configuration(for: .gemini)
        gemini.apiKey = "voice-key"
        app.settings.setConfiguration(gemini, for: .gemini)
        app.settings.voiceEnabled = true
        defer { app.voice.end() }
        try await loadTall(1, in: app.tabs.currentTab)

        var chatOpened = 0
        func actions(_ name: String) throws -> [UIAccessibilityCustomAction] {
            try barActions(name, progress: name == "aiButton" ? 0 : 1) { chatOpened += 1 }
        }
        func perform(_ action: String, on name: String) throws {
            let found = try XCTUnwrap(try actions(name).first { $0.name == action }, "\(action) on \(name)")
            XCTAssertEqual(found.actionHandler?(found), true)
        }
        XCTAssertEqual(try actions("browserChromeStrip").map(\.name), [], "Voice is off")

        app.voice.start()
        XCTAssertTrue(app.voice.isActive)
        // On the ring's place a tap opens the chat.
        XCTAssertEqual(Set(try actions("aiButton").map(\.name)), ["Mute", "End voice"])
        XCTAssertEqual(Set(try actions("browserChromeStrip").map(\.name)), ["Open chat", "Mute", "End voice"])

        try perform("Open chat", on: "browserChromeStrip")
        XCTAssertEqual(chatOpened, 1)
        XCTAssertTrue(app.voice.isActive, "The chat opens over voice")
        for name in ["aiButton", "browserChromeStrip"] {
            try perform("Mute", on: name)
            XCTAssertEqual(app.voice.session?.isMuted, true, name)
            try perform("Unmute", on: name)
            XCTAssertEqual(app.voice.session?.isMuted, false, name)
        }
        try perform("End voice", on: "browserChromeStrip")
        XCTAssertFalse(app.voice.isActive)
        app.voice.start()
        try perform("End voice", on: "aiButton")
        XCTAssertFalse(app.voice.isActive)
    }

    /// The custom actions VoiceOver finds on one element of the iPhone bar.
    private func barActions(_ name: String, progress: CGFloat, openAssistant: @escaping () -> Void = {}) throws -> [UIAccessibilityCustomAction] {
        // SwiftUI builds its accessibility elements only while an assistive technology or automation is on.
        typealias Switch = @convention(c) (Int32) -> Void
        let library = dlopen("/usr/lib/libAccessibility.dylib", RTLD_NOW)
        let setAutomation = unsafeBitCast(try XCTUnwrap(dlsym(library, "_AXSSetAutomationEnabled")), to: Switch.self)
        setAutomation(1)
        defer { setAutomation(0) }

        // SwiftUI's elements have an identifier but do not conform to `UIAccessibilityIdentification`.
        func accessibilityElement(in object: NSObject) -> NSObject? {
            if object.isAccessibilityElement, object.responds(to: #selector(getter: UIView.accessibilityIdentifier)),
               object.value(forKey: "accessibilityIdentifier") as? String == name { return object }
            let children = (object.accessibilityElements ?? []) + ((object as? UIView)?.subviews ?? [])
            return children.lazy.compactMap { ($0 as? NSObject).flatMap { accessibilityElement(in: $0) } }.first
        }

        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        var actions = BrowserActions(addForum: {}, openForum: { _ in }, showForumsHome: {})
        actions.openAssistant = openAssistant
        let bar = PhoneMorphingBar(
            app: app, browser: app.tabs.currentTab.browser, browserAgent: app.browserAgent, scriptStore: app.scriptStore,
            voice: app.voice,
            actions: actions,
            position: .bottom, containerWidth: 390, safeAreaBottom: 34, isLandscape: false,
            progress: progress, reduceMotion: false, reduceTransparency: false, increasedContrast: false, onEdit: {}
        )
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 390, height: 844)
        let host = UIHostingController(rootView: bar)
        window.rootViewController = host
        window.isHidden = false
        defer { window.isHidden = true }
        host.view.frame = window.bounds
        host.view.layoutIfNeeded()
        return try XCTUnwrap(accessibilityElement(in: host.view), name).accessibilityCustomActions ?? []
    }

    /// Runs `start` and returns once the load it begins has ended.
    private func awaitLoadEnd(of browser: ForumBrowserModel, _ start: () -> Void) async throws {
        var states: [Bool] = []
        let sink = browser.$isLoading.dropFirst().sink { states.append($0) }
        defer { sink.cancel() }
        start()
        try await waitUntil(description: "the load ended, isLoading \(states)") { states.suffix(2) == [true, false] }
    }

    /// Edge cases: a failed first load of a restored tab and of an unloaded one (their two load paths, a URL load and
    /// the kept back/forward list); a load started from Home still ends with no address (HomeTests); a link tapped
    /// before the load event, or an address the page sets itself; a drag or a status bar tap before it, and a drag on
    /// the still-blank view. Not covered: another address that
    /// also fails offline brings the saved one back at the top; a saved address that redirects loses its offset;
    /// keyboard scrolling is not seen.
    func testRestoredTabThatFailsToLoadOfflineKeepsItsAddressAndTitleAndReloads() async throws {
        let url = server.url("/tall/1")
        server.isOffline = true
        let browser = ForumBrowserModel(
            startsUnloaded: true, restoredURL: url, restoredTitle: "Saved Title",
            restoredScrollPosition: CGPoint(x: 0, y: 900)
        )
        defer { browser.existingWebView?.removeFromSuperview() }

        var titles: Set<String> = []
        let sink = browser.$pageTitle.sink { titles.insert($0) }
        defer { sink.cancel() }
        try await awaitLoadEnd(of: browser) { browser.loadIfNeeded() }
        XCTAssertEqual(titles, ["Saved Title"], "A quit while the load hangs saves the title too")

        XCTAssertEqual(browser.currentURL, url)
        XCTAssertEqual(browser.pageTitle, "Saved Title")
        XCTAssertFalse(browser.showsForumsHome)

        server.isOffline = false
        let web = browser.webView
        web.frame = webHostView.bounds
        webHostView.addSubview(web)
        var finished = false
        browser.onDidFinishPageLoad = { finished = true }
        _ = try await browser.agentReload(timeout: 15) // the Agent's reload_page
        try await waitUntil(description: "reloaded") { finished }
        XCTAssertEqual(web.url, url)
        // The saved place is put back after the load event, so wait for it instead of reading once.
        var y = -1.0
        try await waitUntil(description: "scrolled back to the saved place, last seen: \(y)") {
            y = try await web.evaluateJavaScript("window.scrollY") as? Double ?? -1
            return abs(y - 900) <= 3
        }
    }

    func testUnloadedTabShownOfflineIsSavedWithItsAddressTitleAndPlaceAndReloads() async throws {
        let tab = app.tabs.currentTab
        try await loadTall(1, in: tab)
        try await loadTall(2, in: tab, scrolledTo: 900)
        _ = try XCTUnwrap(app.tabs.openTab(inFront: true))
        tab.unloadWebView()
        server.isOffline = true

        try await awaitLoadEnd(of: tab.browser) { _ = app.tabs.switchToTab(id: tab.id) }

        let saved = tab.exportSavedTab()
        XCTAssertEqual(saved.url, server.url("/tall/2"))
        XCTAssertEqual(saved.title, "Tall Tab 2")
        XCTAssertEqual(saved.scrollPosition.y, 900, accuracy: 3)

        server.isOffline = false
        tab.browser.reload()
        try await waitForTall(2, in: tab, scrolledTo: 900)
        tab.browser.goBack()
        try await waitForTall(1, in: tab)
    }

    func testSavedScrollPositionIsDroppedOnAnotherPageOrOnceTheUserScrolls() async throws {
        let held = server.url("/tall/held")
        let drag = { (browser: ForumBrowserModel) in
            browser.barMorph.scrollViewWillBeginDragging(browser.webView.scrollView)
        }
        let rows: [(name: String, dragsBlankView: Bool, act: (ForumBrowserModel, WKWebView) async throws -> Void, path: String, y: Double)] = [
            ("a link tapped before the load event", false, { _, web in
                _ = try await web.evaluateJavaScript("location.href = '/tall/2'; 0")
            }, "/tall/2", 0),
            ("the user scrolls before the load event", false, { browser, web in
                drag(browser)
                _ = try await web.evaluateJavaScript("window.scrollTo(0, 100); 0")
                try await self.waitUntil(description: "the view took the scroll") {
                    abs(web.scrollView.contentOffset.y + web.scrollView.adjustedContentInset.top - 100) < 3
                }
                self.server.releaseHeld()
            }, "/tall/held", 100),
            ("the page changes its own address before the load event", false, { _, web in
                _ = try await web.evaluateJavaScript("history.pushState(0, '', '/tall/2'); 0")
                self.server.releaseHeld()
            }, "/tall/2", 0),
            ("a status bar tap before the load event", false, { browser, web in
                _ = browser.barMorph.scrollViewShouldScrollToTop(web.scrollView)
                self.server.releaseHeld()
            }, "/tall/held", 0),
            ("a drag on the view before the page shows", true, { _, _ in self.server.releaseHeld() }, "/tall/held", 900),
        ]
        for row in rows {
            server.resetRequestLog()
            let browser = ForumBrowserModel(
                startsUnloaded: true, restoredURL: held, restoredScrollPosition: CGPoint(x: 0, y: 900)
            )
            let web = browser.webView
            web.frame = webHostView.bounds
            webHostView.addSubview(web)
            defer { web.removeFromSuperview() }
            var finished = false
            browser.onDidFinishPageLoad = { finished = true }
            // `webView` already built it, so `loadIfNeeded` would not load.
            browser.load(held, restoringScroll: browser.scrollPosition)
            if row.dragsBlankView { drag(browser) }
            try await waitUntil(description: "\(row.name): the page shown, its image held") {
                // Painted, too, as a page a person scrolls is: the text above makes WebKit commit the first frame before
                // the load ends, and a scroll made before that frame can be lost to the view's own offset 0.
                guard self.server.requestedPaths.contains("/hold"), web.url == held,
                      web.scrollView.contentSize.height > 3000 else { return false }
                return (try? await web.evaluateJavaScript("document.body.scrollHeight")) as? Int ?? 0 > 3000
            }

            try await row.act(browser, web)

            try await waitUntil(description: "\(row.name): loaded") { finished }
            XCTAssertEqual(web.url?.path, row.path, row.name)
            let y = try await web.evaluateJavaScript("window.scrollY") as? Double
            XCTAssertEqual(y ?? -1, row.y, accuracy: 3, row.name)
            browser.stopLoading()
        }
    }

    func testAnAddressLoadedInAnUnloadedTabIsNotReplacedByItsOldPage() async throws {
        let tab = app.tabs.currentTab
        try await loadTall(1, in: tab)
        tab.unloadWebView()

        tab.browser.load(server.url("/tall/2"))
        try await waitForTall(2, in: tab)
        tab.loadIfNeeded()
        try await Task.sleep(for: .milliseconds(500))
        try await waitForTall(2, in: tab)
    }
}

// MARK: - Page dialogs (alert, confirm, prompt)

/// Edge cases: each of the three answers both ways; the tab closes, unloads, navigates or goes to the background
/// while a dialog is open; the alert goes away without a tap; a page that keeps asking; a tab an Agent run drives
/// (also one it only opened); a very long message.
extension BrowserTabsTests {
    /// Which layer a stuck dialog test stopped in: the page never asked, the app did not present, or UIKit is slow.
    private var dialogState: String {
        guard let dialogs = app?.tabs.currentTab.browser.pageDialogs else { return "" }
        return "dialogs asked: \(dialogs.count), unanswered: \(dialogs.reply?.isWaiting == true), "
            + "alert: \(dialogs.alert.map { $0.presentingViewController == nil ? "not presented" : "presented" } ?? "none")"
    }

    private var shownDialog: UIAlertController? {
        var top = hostWindow.rootViewController
        while let next = top?.presentedViewController, !next.isBeingDismissed { top = next }
        return top as? UIAlertController
    }

    private func loadForDialogs() async throws -> BrowserTab {
        let tab = app.tabs.currentTab
        tab.browser.load(server.url("/tab-a"))
        try await waitUntil(description: "page loaded") {
            tab.browser.pageTitle == "Alpha Page" && !tab.browser.isLoading
        }
        return tab
    }

    /// `evaluateJavaScript` never returns while the page waits on a dialog, so an unanswered one must fail the test
    /// here instead of hanging it.
    private func js(_ webView: WKWebView, _ script: String) async throws -> String? {
        final class Reply {
            var arrived = false
            var text: String?
        }
        let reply = Reply()
        webView.evaluateJavaScript(script) { value, _ in
            reply.text = value as? String
            reply.arrived = true
        }
        try await waitUntil(description: "the page to run \(script)") { reply.arrived }
        return try XCTUnwrap(reply.arrived ? reply : nil, "the page is stuck on a dialog").text
    }

    /// Runs `expression` after the caller returns and keeps its value in `window.answer`.
    private func ask(_ webView: WKWebView, _ expression: String) async throws {
        _ = try await js(
            webView, "window.answer = 'waiting'; setTimeout(() => { window.answer = String(\(expression)); }, 0); ''"
        )
    }

    private func answer(_ webView: WKWebView) async throws -> String {
        try await waitUntil(description: "the page got its answer") {
            try await js(webView, "window.answer") != "waiting"
        }
        return try await js(webView, "window.answer") ?? ""
    }

    /// No time limit: a prompt brings up the keyboard, and the first one of the process can hold the main thread for
    /// half a minute on a busy Mac. The wait ends when the dialog is up, or when the page went on without one.
    private func waitForDialog() async throws -> UIAlertController {
        final class Page {
            var isAsked = false
            var answer = "waiting"
        }
        let page = Page()
        let webView = app.tabs.currentTab.browser.webView
        while page.answer == "waiting" {
            // Not before it is up: UIKit holds a dismissal until then, and nobody can tap it sooner.
            if let alert = shownDialog, !alert.isBeingPresented { return alert }
            if !page.isAsked {
                page.isAsked = true
                // A page that waits on a dialog replies only once that is answered.
                webView.evaluateJavaScript("window.answer") { value, error in
                    page.answer = value as? String ?? "no answer: \(String(describing: error))"
                    page.isAsked = false
                }
            }
            try await Task.sleep(for: .milliseconds(50))
        }
        return try XCTUnwrap(nil, "no dialog is shown, the page got \(page.answer); \(dialogState)")
    }

    /// What a tap does: UIKit takes the alert down, then runs the action's handler.
    private func tap(_ title: String, in alert: UIAlertController) async throws {
        let action = try XCTUnwrap(alert.actions.first { $0.title == title }, "no \(title) button")
        alert.dismiss(animated: false)
        try await waitUntil(description: "the alert is down") { alert.presentingViewController == nil }
        typealias Handler = @convention(block) (UIAlertAction) -> Void
        let block = try XCTUnwrap(action.value(forKey: "handler"))
        unsafeBitCast(block as AnyObject, to: Handler.self)(action)
    }

    func testPageDialogsReturnWhatThePersonChose() async throws {
        let webView = try await loadForDialogs().browser.webView

        for (button, expected) in [("OK", "true"), ("Cancel", "false")] {
            try await ask(webView, "confirm('Delete this?')")
            let alert = try await waitForDialog()
            XCTAssertEqual(alert.title, "127.0.0.1")
            XCTAssertEqual(alert.message, "Delete this?")
            try await tap(button, in: alert)
            let result = try await answer(webView)
            XCTAssertEqual(result, expected)
        }

        try await ask(webView, "alert('x'.repeat(100000))")
        let long = try await waitForDialog()
        XCTAssertLessThanOrEqual(long.message?.count ?? 0, 2_001)
        XCTAssertEqual(long.actions.map(\.title), ["OK", "Block dialogs on this page"], "third dialog of this page load")
        try await tap("OK", in: long)
        var result = try await answer(webView)
        XCTAssertEqual(result, "undefined")

        for (button, expected) in [("OK", "typed"), ("Cancel", "null")] {
            try await ask(webView, "prompt('Name?', 'Ada')")
            let alert = try await waitForDialog()
            XCTAssertEqual(alert.textFields?.first?.text, "Ada")
            alert.textFields?.first?.text = "typed"
            try await tap(button, in: alert)
            result = try await answer(webView)
            XCTAssertEqual(result, expected)
        }
    }

    func testDialogIsAnsweredCancelWhenItGoesAwayWithoutATap() async throws {
        let tab = try await loadForDialogs()
        let webView = tab.browser.webView

        // Another presentation takes the alert down.
        try await ask(webView, "confirm('one')")
        _ = try await waitForDialog()
        shownDialog?.dismiss(animated: false)
        var result = try await answer(webView)
        XCTAssertEqual(result, "false")

        // Home covers the page (as at launch): a page nobody can see doesn't ask over it.
        tab.browser.showForumsHome()
        try await ask(webView, "confirm('under Home')")
        try await Task.sleep(for: .milliseconds(500))
        XCTAssertNil(shownDialog, "asked over Home")
        shownDialog?.dismiss(animated: false)
        result = try await answer(webView)
        XCTAssertEqual(result, "false")
        // Another page, so the wait below can't pass before the load has started.
        tab.browser.load(server.url("/tab-b"))
        try await waitUntil(description: "page back") {
            !tab.browser.showsForumsHome && !tab.browser.isLoading && tab.browser.pageTitle == "Beta Page"
        }

        // The tab goes to the background, which then asks again.
        try await ask(webView, "confirm('two')")
        _ = try await waitForDialog()
        let other = try XCTUnwrap(app.tabs.openTab(url: server.url("/tab-b"), inFront: false))
        XCTAssertTrue(app.tabs.switchToTab(id: other.id))
        result = try await answer(webView)
        XCTAssertEqual(result, "false")
        try await waitUntil(description: "dialog gone") { shownDialog == nil }
        try await ask(webView, "confirm('from the background')")
        result = try await answer(webView)
        XCTAssertEqual(result, "false")
        XCTAssertNil(shownDialog)

        // Closing the tab mid-dialog.
        XCTAssertTrue(app.tabs.switchToTab(id: tab.id))
        try await ask(webView, "confirm('three')")
        _ = try await waitForDialog()
        XCTAssertTrue(app.tabs.closeTab(id: tab.id))
        result = try await answer(webView)
        XCTAssertEqual(result, "false")
        try await waitUntil(description: "dialog gone") { shownDialog == nil }
    }

    /// A tab can be left while its alert is still on the way up: the page is answered and the alert still goes.
    func testCancellingADialogStillBeingPresentedTakesItDown() async throws {
        let tab = try await loadForDialogs()
        hostWindow.layer.speed = 0.1 // a long presentation, to cancel in the middle of it
        try await ask(tab.browser.webView, "confirm('early')")
        try await waitUntil(description: "dialog") { shownDialog != nil }
        XCTAssertEqual(shownDialog?.isBeingPresented, true, "this test needs the alert still on its way up")
        tab.browser.cancelPageDialog()
        let result = try await answer(tab.browser.webView)
        XCTAssertEqual(result, "false")
        try await waitUntil(description: "dialog gone") { shownDialog == nil }
    }

    func testUnloadingOrLeavingThePageMidDialogDoesNotCrash() async throws {
        let tab = try await loadForDialogs()

        try await ask(tab.browser.webView, "confirm('navigating')")
        _ = try await waitForDialog()
        tab.browser.load(server.url("/tab-b"))
        try await waitUntil(description: "left the page") {
            tab.browser.pageTitle == "Beta Page" && shownDialog == nil
        }

        try await ask(tab.browser.webView, "confirm('process died')")
        _ = try await waitForDialog()
        tab.browser.webViewWebContentProcessDidTerminate(tab.browser.webView)
        try await waitUntil(description: "dialog gone and the page reloaded") {
            shownDialog == nil && !tab.browser.isLoading && tab.browser.pageTitle == "Beta Page"
        }

        try await ask(tab.browser.webView, "confirm('unloading')")
        _ = try await waitForDialog()
        tab.browser.unloadWebView()
        try await waitUntil(description: "dialog gone") { shownDialog == nil }
    }

    func testAPageThatKeepsAskingCanBeBlockedUntilItIsLeft() async throws {
        let tab = try await loadForDialogs()
        let webView = tab.browser.webView
        for number in 1...2 {
            try await ask(webView, "confirm('\(number)')")
            let alert = try await waitForDialog()
            XCTAssertEqual(alert.actions.count, 2)
            try await tap("OK", in: alert)
            _ = try await answer(webView)
        }
        try await ask(webView, "confirm('3')")
        let third = try await waitForDialog()
        try await tap("Block dialogs on this page", in: third)
        var result = try await answer(webView)
        XCTAssertEqual(result, "false")

        // The page can't lift the block by changing its address without a new document.
        _ = try await js(webView, "location.hash = 'again'; history.pushState({}, '', '/elsewhere'); ''")
        try await ask(webView, "confirm('4')")
        try await Task.sleep(for: .milliseconds(500))
        XCTAssertNil(shownDialog, "the page lifted the block by itself")
        // Left up it would hang the next line; taking it down answers Cancel.
        shownDialog?.dismiss(animated: false)
        result = try await answer(webView)
        XCTAssertEqual(result, "false")

        // Another page, here one the page itself goes to, may ask again.
        _ = try await js(webView, "location.assign('/tab-b'); ''")
        try await waitUntil(description: "next page") {
            tab.browser.pageTitle == "Beta Page" && !tab.browser.isLoading
        }
        try await ask(webView, "confirm('new page')")
        let fresh = try await waitForDialog()
        XCTAssertEqual(fresh.actions.count, 2)
        try await tap("OK", in: fresh)
        result = try await answer(webView)
        XCTAssertEqual(result, "true")
    }

    func testDuringAYourStepThePersonIsAskedNotCancelled() async throws {
        let tab = try await loadForDialogs()
        let client = TabBoundAgentClient(step2DestinationURL: server.url("/tab-b").absoluteString)
        tab.agentSession.configureDebugModelClient(client)
        tab.agentSession.send("Do it")
        try await waitUntil(timeout: 5, description: "the run is going") { tab.agentSession.isRunning }
        let webView = tab.browser.webView
        try await ask(webView, "confirm('driven')")
        var result = try await answer(webView)
        XCTAssertEqual(result, "false")
        XCTAssertNil(shownDialog)

        // The run hands a step over: now the person is the one acting in the page.
        let step = Task { try await tab.confirmations.askToContinue(tool: "run_js", kind: .handover) }
        try await waitUntil(description: "the run handed the step over") { !tab.confirmations.pending.isEmpty }
        try await ask(webView, "confirm('Really?')")
        try await tap("OK", in: try await waitForDialog())
        result = try await answer(webView)
        XCTAssertEqual(result, "true")

        tab.agentSession.stop()
        tab.confirmations.cancelAll()
        step.cancel()
    }

    func testAgentDrivenTabAnswersCancelAndTellsTheModel() async throws {
        let tab = try await loadForDialogs()
        func call(_ id: String, _ name: String, _ arguments: [String: JSONValue]) -> Result<AgentModelTurnResponse, Error> {
            .success(AgentModelTurnResponse(
                text: "", toolCalls: [AgentModelToolCall(id: id, name: name, arguments: arguments)], stopReason: "tool_use"
            ))
        }
        // A tab restored unloaded: reading it loads it, and its alert runs while the run drives it.
        let asking = try XCTUnwrap(app.tabs.openTab(url: server.url("/asks"), inFront: false))
        try await waitUntil(description: "asking tab loaded") {
            asking.browser.pageTitle == "Asking Page" && !asking.browser.isLoading
        }
        asking.browser.unloadWebView()
        tab.agentSession.configureDebugModelClient(RecordedModelClient([
            call("c1", "run_js", ["code": .string("return confirm('Proceed?');")]),
            call("c2", "tabs", ["action": .string("read"), "tab_id": .string(asking.id)]),
            .success(AgentModelTurnResponse(text: "Done."))
        ]))
        tab.agentSession.send("Check the page")
        try await waitUntil(timeout: 30, description: "the run ended") { !tab.agentSession.isRunning }
        XCTAssertTrue(tab.confirmations.pending.isEmpty, "waiting on: \(tab.confirmations.pending.map(\.tool))")

        let results = tab.agentSession.toolCalls.map(\.resultText)
        XCTAssertEqual(results.count, 2)
        guard results.count == 2 else { return tab.agentSession.stop() }
        XCTAssertTrue(results[0].contains("false"), results[0])
        XCTAssertTrue(results[0].contains("Proceed?"), results[0])
        XCTAssertTrue(results.dropFirst().joined().contains("Asked while loading"), results.joined(separator: "\n"))
        XCTAssertNil(shownDialog)
    }
}
