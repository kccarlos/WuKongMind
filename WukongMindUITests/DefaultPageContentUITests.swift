import Network
import XCTest

/// In the default configuration the app adds nothing to a page a person opens: no user scripts,
/// folds, overlays, and no script or style bootstrap. Only the app's own infrastructure may show
/// (route observer, page error counter, network capture, page-tool shim), and it is listed here.
/// The fixture page compares itself with a pristine same-origin frame (the app injects only into
/// the main frame) and prints what differs.
final class DefaultPageContentUITests: DCUITestCase {
    func testDefaultConfigurationAddsNothingToTheLoadedPage() throws {
        let server = CleanPageFixture()
        try server.start()
        defer { server.stop() }

        let app = launch(["-dc-open", server.pageURL])
        let result = app.webViews.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'RESULT:'")).firstMatch
        XCTAssertTrue(waitOrDump(result, timeout: 30, in: app), "The fixture page did not report.")
        // The page reports twice, at load and after 1.5 s, so late overlays and folds count too.
        let settled = wait(timeout: 10) { result.label.hasSuffix("(late)") }
        XCTAssertTrue(settled, "The fixture page's late check did not run: \(result.label)")
        XCTAssertEqual(result.label, "RESULT: clean (late)", "The app added to the page: \(result.label)")
    }
}

/// Serves one page on 127.0.0.1 that reports what differs from a pristine frame.
private final class CleanPageFixture: @unchecked Sendable {
    private let queue = DispatchQueue(label: "default-page-content-fixture")
    private var listener: NWListener?
    private(set) var port: UInt16 = 0
    var pageURL: String { "http://127.0.0.1:\(port)/page" }

    static let html = """
    <!doctype html><html><head><meta charset="utf-8"><title>Plain page</title></head>
    <body><h1>Plain page</h1><p id="out">RESULT: pending</p><iframe id="ref" src="/blank" style="display:none"></iframe>
    <script>
    const baseline = { html: document.documentElement.attributes.length, head: document.head.children.length };
    function check(tag) {
      const issues = [];
      const ref = document.getElementById('ref').contentWindow;
      const mine = Object.getOwnPropertyNames(window), pristine = new Set(Object.getOwnPropertyNames(ref));
      const allowed = k => ['__dcRouteObserverInstalled', '__wukongPageErrorCount', '__wukongPageCapture'].includes(k) || k.startsWith('__wukong_ptb_');
      const extra = mine.filter(k => !pristine.has(k) && !/^\\d+$/.test(k) && k !== 'check' && k !== 'baseline' && !allowed(k));
      if (extra.length) issues.push('globals=' + extra.join(','));
      // fetch and XMLHttpRequest are wrapped by the network capture (network_log); that is allowed.
      const added = document.querySelectorAll('style, link, script:not(:last-of-type), body > *:not(h1):not(p):not(iframe):not(script)');
      if (added.length) issues.push('elements=' + added.length);
      if (document.documentElement.attributes.length !== baseline.html) issues.push('html attributes changed');
      if (document.head.children.length !== baseline.head) issues.push('head changed');
      if (document.adoptedStyleSheets.length) issues.push('adopted styles');
      document.getElementById('out').textContent = 'RESULT: ' + (issues.length ? issues.join('; ') : 'clean') + ' (' + tag + ')';
    }
    window.addEventListener('load', () => { check('load'); setTimeout(() => check('late'), 1500); });
    </script></body></html>
    """

    func start() throws {
        let params = NWParameters.tcp
        params.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        let listener = try NWListener(using: params)
        let ready = DispatchSemaphore(value: 0)
        listener.stateUpdateHandler = { state in
            if case .ready = state { ready.signal() }
            if case .failed = state { ready.signal() }
        }
        listener.newConnectionHandler = { [weak self] conn in self?.handle(conn) }
        listener.start(queue: queue)
        _ = ready.wait(timeout: .now() + 5)
        guard let port = listener.port?.rawValue else {
            listener.cancel()
            throw URLError(.cannotConnectToHost)
        }
        self.listener = listener
        self.port = port
    }

    func stop() {
        listener?.cancel()
        listener = nil
    }

    private func handle(_ conn: NWConnection) {
        conn.start(queue: queue)
        conn.receive(minimumIncompleteLength: 1, maximumLength: 16_384) { data, _, _, _ in
            let request = data.flatMap { String(data: $0, encoding: .utf8) } ?? ""
            let target = request.split(separator: " ").dropFirst().first.map(String.init) ?? "/"
            let body = target.hasPrefix("/blank") ? "<!doctype html><title>blank</title>" : Self.html
            let payload = Data(body.utf8)
            let head = "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: \(payload.count)\r\nConnection: close\r\n\r\n"
            conn.send(content: Data(head.utf8) + payload, completion: .contentProcessed { _ in conn.cancel() })
        }
    }
}
