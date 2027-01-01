import Network
import WebKit
import XCTest
@testable import WukongMind

/// Page actions that take their own page away, in the real browser with real loads from a loopback server.
@MainActor
final class PageActionNavigationTests: XCTestCase {
    /// `/start` and `/next` are pages, `/file` is a download, `/none` has no content, `/held` gets no answer.
    private final class Server: @unchecked Sendable {
        private let listener: NWListener
        private let queue = DispatchQueue(label: "PageActionNavigationTests.Server")
        private var held: [NWConnection] = []
        private var paths: [String] = []
        private(set) var port: UInt16 = 0

        init() throws {
            let parameters = NWParameters.tcp
            parameters.requiredLocalEndpoint = NWEndpoint.hostPort(host: "127.0.0.1", port: .any)
            listener = try NWListener(using: parameters)
        }

        func start() async throws {
            try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
                nonisolated(unsafe) var resumed = false
                listener.stateUpdateHandler = { [weak self] state in
                    guard !resumed, let self else { return }
                    if case .ready = state {
                        resumed = true
                        self.port = self.listener.port?.rawValue ?? 0
                        continuation.resume()
                    } else if case .failed(let error) = state {
                        resumed = true
                        continuation.resume(throwing: error)
                    }
                }
                listener.newConnectionHandler = { [weak self] in self?.answer($0) }
                listener.start(queue: queue)
            }
        }

        func stop() {
            listener.cancel()
            queue.sync { held.forEach { $0.cancel() }; held.removeAll() }
        }

        func requests(for path: String) -> Int { queue.sync { paths.filter { $0 == path }.count } }

        private func answer(_ connection: NWConnection) {
            connection.start(queue: queue)
            connection.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { [weak self] data, _, _, _ in
                guard let self, let request = data.flatMap({ String(data: $0, encoding: .utf8) }) else { return connection.cancel() }
                let words = request.split(separator: " ")
                let path = words.count > 1 ? words[1].split(separator: "?").first.map(String.init) ?? "/" : "/"
                self.paths.append(path)
                var status = "200 OK", more = "", body = ""
                switch path {
                case "/held": return self.held.append(connection)
                case "/none": status = "204 No Content"
                case "/file": (more, body) = ("Content-Disposition: attachment; filename=a.bin\r\n", "file")
                case "/next": body = "<!doctype html><title>Next</title><h1>Arrived</h1><button>Again</button>"
                default: body = Self.startPage(port: self.port)
                }
                let head = "HTTP/1.1 \(status)\r\nContent-Type: text/html\r\n\(more)Content-Length: \(body.utf8.count)\r\nConnection: close\r\n\r\n"
                connection.send(content: Data((head + body).utf8), contentContext: .finalMessage, isComplete: true, completion: .contentProcessed { _ in })
            }
        }

        private static func startPage(port: UInt16) -> String {
            """
            <!doctype html><meta name="viewport" content="width=device-width"><title>Start</title>
            <style>a, button { display: block; margin: 12px; height: 30px }</style>
            <a href="/next">Plain link</a>
            <a href="http://localhost:\(port)/next">Other origin</a>
            <form action="/next"><input type="hidden" name="q" value="1"><button>Submit form</button></form>
            <button onclick="history.pushState({}, '', '/pushed')">Push state</button>
            <button onclick="window.clicks = (window.clicks || 0) + 1">Opens nothing</button>
            <a href="/held">Slow page</a>
            <button onclick="location.href = '/held'; setTimeout(() => window.stop(), 50)">Cancelled load</button>
            <a href="/none">No content</a>
            <a href="/file">Download</a>
            <button onclick="window.open('/next'); location.href = '/next'">Window and page</button>
            <script>
            document.modelContext?.registerTool({ name: "leave", execute: async () => {
              document.querySelector("a").click();
              await new Promise(() => {});
            } });
            </script>
            """
        }
    }

    private var server: Server!
    private var windows: [UIWindow] = []

    override func setUp() async throws {
        guard #available(iOS 27.0, *) else { throw XCTSkip("the page actions need iOS 27") }
        server = try Server()
        try await server.start()
    }

    override func tearDown() async throws {
        windows.forEach { $0.isHidden = true; $0.rootViewController = nil }
        windows = []
        server?.stop()
        server = nil
    }

    private func openStart() async throws -> ForumBrowserModel {
        let browser = ForumBrowserModel(contentRules: ContentRuleLibrary(store: nil, directory: nil), websiteDataStore: .nonPersistent())
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 390, height: 844))
        let controller = UIViewController()
        browser.webView.frame = window.bounds
        controller.view.addSubview(browser.webView)
        window.rootViewController = controller
        window.makeKeyAndVisible()
        windows.append(window)
        try await load("/start", in: browser)
        return browser
    }

    private func load(_ path: String, in browser: ForumBrowserModel) async throws {
        let url = try XCTUnwrap(URL(string: "http://127.0.0.1:\(server.port)\(path)"))
        let outcome = try await browser.agentBridge.load(url, wait: true, timeout: 30)
        XCTAssertNil(outcome.failure)
        XCTAssertFalse(outcome.timedOut)
    }

    private func waitUntil(_ what: String, _ isTrue: () -> Bool) async throws {
        let deadline = ContinuousClock.now + .seconds(20)
        while !isTrue() {
            guard ContinuousClock.now < deadline else { XCTFail("not in time: \(what)"); throw CancellationError() }
            try await Task.sleep(for: .milliseconds(10))
        }
    }

    /// The arguments of a judged click on the element whose line holds `text`.
    private func judged(_ text: String, in browser: ForumBrowserModel) async throws -> [String: JSONValue] {
        let content = try await browser.agentBridge.readPage(mode: .interactive, selector: nil, maxLength: nil)
        let line = try XCTUnwrap(content.split(separator: "\n").first { $0.contains(text) && $0.contains("]<") }, "no \(text) in\n\(content)")
        let ref = try XCTUnwrap(line.firstMatch(of: #/\[(\d+)\]/#).flatMap { Int64($0.1) })
        let judgement = try await browser.agentBridge.pageAction("judge", arguments: ["ref": .int(ref), "act": .string("click")])
        let judged = try XCTUnwrap(judgement.judgement, judgement.content)
        return ["ref": .int(ref), "target": .string(judged.target), "pageUrl": .string(judged.pageUrl)]
    }

    private func click(_ text: String, in browser: ForumBrowserModel) async throws -> PageActionReply {
        try await browser.agentBridge.pageAction("click", arguments: judged(text, in: browser))
    }

    /// The old page answers if it still can (a new page that is slow to come), else the page that took its place does.
    func testAClickThatOpensAPageIsAnswered() async throws {
        for (name, host) in [("Plain link", "127.0.0.1"), ("Other origin", "localhost"), ("Submit form", "127.0.0.1")] {
            let browser = try await openStart()
            let before = server.requests(for: "/next")
            let reply = try await click(name, in: browser)
            if !reply.content.contains("dispatched: yes") {
                XCTAssertTrue(reply.content.contains("the page navigated away before the receipt came back"), "\(name): \(reply.content)")
                XCTAssertTrue(reply.url?.hasPrefix("http://\(host):\(server.port)/next") == true, "\(name): \(reply.url ?? "")")
            }
            try await waitUntil("\(name) is open") { browser.webView.url?.path == "/next" && !browser.webView.isLoading }
            XCTAssertEqual(server.requests(for: "/next"), before + 1, "\(name): clicked once")
        }
    }

    /// Nothing here takes the document away, so the page's own receipt is waited for.
    func testANavigationThatLeavesTheDocumentDoesNotEndTheWait() async throws {
        for name in ["Push state", "Opens nothing", "Slow page", "Cancelled load", "No content", "Download"] {
            let browser = try await openStart()
            let reply = try await click(name, in: browser)
            XCTAssertTrue(reply.content.contains("dispatched: yes"), "\(name): \(reply.content)")
        }
    }

    /// WebKit can report a new document just after a call was sent into it: that document still answers.
    /// Another tab's new document ends nothing either.
    func testOnlyTheDocumentThatGotTheActionCounts() async throws {
        let browser = try await openStart()
        let other = try await openStart()
        let arguments = try await judged("Opens nothing", in: browser)
        let action = Task { try await browser.agentBridge.pageAction("click", arguments: arguments) }
        while browser.agentBridge.pageCalls.isEmpty { await Task.yield() }
        browser.agentBridge.documentCommitted()
        try await load("/next", in: other)
        let reply = try await action.value
        XCTAssertTrue(reply.content.contains("dispatched: yes"), reply.content)
        XCTAssertTrue(browser.agentBridge.pageCalls.isEmpty)
    }

    /// Back on the first page its old call may still answer: the next click gets its own answer, and nothing runs twice.
    func testAnOldAnswerIsNotTakenForTheNextOne() async throws {
        let browser = try await openStart()
        _ = try await click("Plain link", in: browser)
        try await waitUntil("the next page is open") { browser.webView.url?.path == "/next" && !browser.webView.isLoading }
        browser.webView.goBack()
        try await waitUntil("the first page is back") { browser.webView.canGoForward && !browser.webView.isLoading }
        let reply = try await click("Push state", in: browser)
        XCTAssertTrue(reply.content.contains("dispatched: yes") && reply.url?.hasSuffix("/pushed") == true, reply.content)
        XCTAssertEqual(server.requests(for: "/next"), 1)
    }

    // MARK: Scripts, waits and page tools

    private func open(_ text: String) -> String {
        "[...document.querySelectorAll('a, button')].find(e => e.textContent === '\(text)').click();"
    }

    /// The script waits for something on a page that is gone: it gets no answer from there, and is not sent to the next page.
    func testAScriptThatOpensAPageEndsWithIt() async throws {
        for (name, world) in [("Plain link", AgentExecutionEnvironment.isolated), ("Plain link", .page), ("Other origin", .isolated), ("Submit form", .isolated)] {
            let browser = try await openStart()
            let before = server.requests(for: "/next")
            let result = try await browser.agentBridge.runAgentJS(code: "\(open(name)) await new Promise(() => {});", environment: world, timeout: 60)
            XCTAssertTrue(result.pageReplaced, "\(name), \(world): \(result)")
            XCTAssertNil(result.error, "\(name), \(world)")
            XCTAssertEqual(browser.webView.url?.path, "/next", "\(name), \(world)")
            XCTAssertFalse(browser.webView.isLoading, "\(name), \(world): the new page is ready to be read")
            XCTAssertEqual(server.requests(for: "/next"), before + 1, "\(name), \(world): run once")
            XCTAssertTrue(browser.agentBridge.pageCalls.isEmpty)
        }
    }

    func testTheModelIsToldThatTheResultIsLost() async throws {
        let browser = try await openStart()
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("PageActionNavigation-\(UUID().uuidString)", isDirectory: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: folder) }
        let registry = ToolRegistry.m3(context: AgentToolContext(
            bridge: browser.agentBridge, workspace: nil, scriptStore: ScriptStore(directoryURL: folder),
            settings: AgentToolSettings(confirmBeforeWrites: false)
        ))
        let result = try await registry.dispatch(toolName: "run_js", arguments: [
            "code": .string("\(open("Plain link")) await new Promise(() => {});"), "timeout": .int(60)
        ])
        XCTAssertFalse(result.isError)
        XCTAssertTrue(result.modelContent.hasPrefix("\(ToolNote.label) \(ToolNote.pageReplaced.text)"), result.modelContent)
    }

    /// Here the document stays, or the script is over before the page is: its own value counts.
    func testAScriptKeepsItsValueWhileItsPageStays() async throws {
        for (name, world) in [("Push state", AgentExecutionEnvironment.isolated), ("No content", .page), ("Cancelled load", .isolated)] {
            let browser = try await openStart()
            let result = try await browser.agentBridge.runAgentJS(
                code: "\(open(name)) await new Promise(r => setTimeout(r, 300)); return document.title;", environment: world, timeout: 60
            )
            XCTAssertEqual(result.valueJSON, "\"Start\"", "\(name): \(result)")
        }
        let browser = try await openStart()
        let call = Task { try await browser.agentBridge.runAgentJS(code: "await new Promise(r => setTimeout(r, 300)); return 1;", timeout: 60) }
        while browser.agentBridge.pageCalls.isEmpty { await Task.yield() }
        browser.agentBridge.documentCommitted()
        let result = try await call.value
        XCTAssertEqual(result.valueJSON, "1", "a call sent into the new document goes on")
    }

    /// A wait only looks, so it goes on in the page that came.
    func testWaitForGoesOnInTheNextPage() async throws {
        let browser = try await openStart()
        let wait = Task { try await browser.agentBridge.waitFor(selector: "h1", milliseconds: 20_000) }
        // The page runs its calls in the order they were sent: the wait is there before the link opens.
        while browser.agentBridge.pageCalls.isEmpty { await Task.yield() }
        _ = try await browser.agentBridge.runJS(code: "setTimeout(() => { \(open("Plain link")) }, 0);")
        let result = try await wait.value
        XCTAssertTrue(result.matched)
        XCTAssertEqual(browser.webView.url?.path, "/next")
    }

    func testAPageToolThatOpensAPageEndsWithIt() async throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("PageActionNavigation-\(UUID().uuidString)", isDirectory: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: folder) }
        let browser = try await openStart()
        let tools = PageToolBridge(webView: browser.webView)
        let scripts = ScriptWebController(
            webView: browser.webView, store: ScriptStore(directoryURL: folder), agentBridge: browser.agentBridge, pageToolBridge: tools
        )
        try await load("/start", in: browser)
        let before = server.requests(for: "/next")
        let outcome = await tools.callSiteTool(name: "leave")
        guard case .failure(let failure) = outcome else { return XCTFail("\(outcome)") }
        XCTAssertEqual(failure.code, .pageReplaced, failure.message)
        XCTAssertEqual(server.requests(for: "/next"), before + 1, "run once")
        withExtendedLifetime(scripts) {}
    }
}
