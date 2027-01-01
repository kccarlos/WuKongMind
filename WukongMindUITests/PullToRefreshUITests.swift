import Network
import XCTest

/// Pull down at the top of a page to load it again. Every page shows how often the server sent it.
final class PullToRefreshUITests: DCUITestCase {
    override var disablesAnimations: Bool { false }
    private var server: CountingServer!

    override func setUpWithError() throws {
        try super.setUpWithError()
        server = try CountingServer()
    }

    override func tearDown() {
        server?.stop()
        super.tearDown()
    }

    private func open(_ path: String) -> XCUIApplication {
        let app = launch(["-dc-open", server.url(path), "-dc-browse-debug", "-dc-bar", "automatic", "-dc-drawer-first-run", "-dc-seed-open-tabs", "1"])
        XCTAssertTrue(waitOrDump(text("Loaded 1", in: app), timeout: Self.webKitLimit, in: app), "The page did not load.")
        return app
    }

    private func text(_ text: String, in app: XCUIApplication) -> XCUIElement { app.webViews.staticTexts[text].firstMatch }

    private func pull(in app: XCUIApplication) {
        let page = app.webViews.firstMatch
        page.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.25))
            .press(forDuration: 0.05, thenDragTo: page.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.8)))
    }

    /// The bar's numbers without the offset's fraction: progress, insets and place on the page.
    private func bar(in app: XCUIApplication) -> String { any(app, "browserBarDebugState").label }

    func testAPullAtTheTopLoadsThePageAgainAndLeavesTheBarAsItWas() throws {
        let app = open("/long")
        XCTAssertTrue(wait(timeout: 20) { bar(in: app).contains("atRest=1") && bar(in: app).contains(" offsetY=0 ") })
        let before = bar(in: app)
        pull(in: app)
        XCTAssertTrue(waitOrDump(text("Loaded 2", in: app), timeout: Self.webKitLimit, in: app), "The pull did not load the page again.")
        XCTAssertTrue(wait(timeout: 20) { bar(in: app) == before }, "The bar changed: \(before) became \(bar(in: app))")

        // Away from the top a drag down only scrolls.
        let page = app.webViews.firstMatch
        page.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.8))
            .press(forDuration: 0.05, thenDragTo: page.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.1)), withVelocity: .fast, thenHoldForDuration: 0)
        XCTAssertTrue(wait(timeout: 20) { bar(in: app).contains("atRest=1") && !bar(in: app).contains(" offsetY=0 ") }, "The page did not scroll.")
        let middle = page.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.4))
        middle.press(forDuration: 0.05, thenDragTo: middle.withOffset(CGVector(dx: 0, dy: 80)), withVelocity: .slow, thenHoldForDuration: 0.3)
        XCTAssertTrue(wait(timeout: 20) { bar(in: app).contains("atRest=1") })
        XCTAssertEqual(server.count("/long"), 2, "A drag in the middle of the page loaded it again.")
    }

    func testAShortPageCanBePulledAndAPartThatScrollsByItselfCannot() throws {
        let app = open("/short")
        pull(in: app)
        XCTAssertTrue(waitOrDump(text("Loaded 2", in: app), timeout: Self.webKitLimit, in: app), "The pull did not load the short page again.")
        app.terminate()

        let inner = open("/inner")
        pull(in: inner)
        pull(in: inner)
        // A reload would have asked the server by the time the next page is there.
        inner.webViews.links["Next"].firstMatch.tap()
        XCTAssertTrue(waitOrDump(text("The end", in: inner), timeout: Self.webKitLimit, in: inner))
        XCTAssertEqual(server.count("/inner"), 1, "A pull inside a part that scrolls by itself loaded the page again.")
    }
}

private final class CountingServer: @unchecked Sendable {
    private let listener: NWListener
    private let queue = DispatchQueue(label: "PullToRefreshUITests.server")
    private let lock = NSLock()
    private var counts: [String: Int] = [:]

    init() throws {
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        listener = try NWListener(using: parameters)
        let ready = DispatchSemaphore(value: 0)
        listener.stateUpdateHandler = { if case .ready = $0 { ready.signal() } }
        listener.newConnectionHandler = { [weak self] in self?.answer($0) }
        listener.start(queue: queue)
        guard ready.wait(timeout: .now() + 20) == .success else { throw CocoaError(.fileReadUnknown) }
    }

    func stop() { listener.cancel() }
    func url(_ path: String) -> String { "http://127.0.0.1:\(listener.port?.rawValue ?? 0)\(path)" }
    func count(_ path: String) -> Int { lock.withLock { counts[path] ?? 0 } }

    private func answer(_ connection: NWConnection) {
        connection.start(queue: queue)
        connection.receive(minimumIncompleteLength: 1, maximumLength: 16_384) { [self] data, _, _, _ in
            guard let data, let path = String(decoding: data, as: UTF8.self).split(separator: " ").dropFirst().first.map(String.init) else {
                return connection.cancel()
            }
            let n = lock.withLock { counts[path, default: 0] += 1; return counts[path]! }
            let lines = (1...120).map { "<p>Line \($0)</p>" }.joined()
            let body = switch path {
            case "/long": "<p>Loaded \(n)</p>\(lines)"
            case "/short": "<p>Loaded \(n)</p>"
            case "/inner": "<p>Loaded \(n)</p><a href='/end'>Next</a><div style='height:75vh;overflow-y:scroll'>\(lines)</div>"
            default: "<p>The end</p>"
            }
            let html = "<!doctype html><meta charset=utf-8><meta name=viewport content='width=device-width, initial-scale=1'><title>Pull</title><body>\(body)</body>"
            let head = "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nCache-Control: no-store\r\nContent-Length: \(html.utf8.count)\r\nConnection: close\r\n\r\n"
            connection.send(content: Data((head + html).utf8), completion: .contentProcessed { _ in connection.cancel() })
        }
    }
}
