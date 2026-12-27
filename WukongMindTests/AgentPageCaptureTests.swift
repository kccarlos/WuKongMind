import Foundation
import Network
import UIKit
import WebKit
import XCTest
@testable import WukongMind

@MainActor
private final class RecordingHost: UIView {
    var onAdd: ((UIView) -> Void)?
    override func didAddSubview(_ subview: UIView) {
        super.didAddSubview(subview)
        onAdd?(subview)
    }
}

/// M3 task 2 tests: `screenshot`, `network_log`, page-world `consoleLog`, and
/// before/after warning screenshots on a real `WKWebView` over loopback HTTP.
@MainActor
final class AgentPageCaptureTests: XCTestCase {
    private final class CaptureFixtureServer: @unchecked Sendable {
        private static let slowStreamPayload = Data("delayed body payload".utf8)
        private let listener: NWListener
        private let queue = DispatchQueue(label: "AgentPageCaptureTests.Server")
        private var heldSlowStreams: [NWConnection] = []
        private var slowStreamReleased = false
        private(set) var port: UInt16 = 0

        init() throws {
            let params = NWParameters.tcp
            params.requiredLocalEndpoint = NWEndpoint.hostPort(host: "127.0.0.1", port: .any)
            listener = try NWListener(using: params)
        }

        var baseURL: URL { URL(string: "http://127.0.0.1:\(port)")! }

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
                listener.newConnectionHandler = { [weak self] conn in self?.handle(conn) }
                listener.start(queue: queue)
            }
            // Prove the loopback listener answers before a page depends on it.
            let probeSession = URLSession(configuration: .ephemeral)
            defer { probeSession.invalidateAndCancel() }
            _ = try await probeSession.data(from: baseURL.appendingPathComponent("__ready"))
        }

        func stop() {
            queue.async { [weak self] in
                guard let self else { return }
                for conn in self.heldSlowStreams {
                    conn.cancel()
                }
                self.heldSlowStreams.removeAll()
            }
            listener.cancel()
        }

        private static func finishSlowStream(_ connection: NWConnection, on queue: DispatchQueue) {
            connection.send(
                content: slowStreamPayload,
                contentContext: .defaultMessage,
                isComplete: true,
                completion: .contentProcessed { _ in
                    connection.send(
                        content: nil,
                        contentContext: .finalMessage,
                        isComplete: true,
                        completion: .contentProcessed { _ in
                            queue.asyncAfter(deadline: .now() + .milliseconds(250)) {
                                connection.cancel()
                            }
                        }
                    )
                }
            )
        }

        private func handle(_ connection: NWConnection) {
            connection.start(queue: queue)
            receiveRequest(on: connection, buffer: Data())
        }

        /// Reads until the request headers and any `Content-Length` body are in. Answering (and
        /// later closing) with part of a POST body still unread makes the kernel send a TCP RST
        /// instead of a clean close, which fails the page's fetch.
        private func receiveRequest(on connection: NWConnection, buffer: Data) {
            connection.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { [weak self] data, _, isComplete, error in
                guard let self else { connection.cancel(); return }
                var buffer = buffer
                if let data { buffer.append(data) }
                guard let headEnd = buffer.range(of: Data("\r\n\r\n".utf8)) else {
                    if error != nil || isComplete { connection.cancel() } else { self.receiveRequest(on: connection, buffer: buffer) }
                    return
                }
                let head = String(decoding: buffer[..<headEnd.lowerBound], as: UTF8.self)
                let contentLength = head.split(separator: "\r\n").dropFirst().compactMap { line -> Int? in
                    let kv = line.split(separator: ":", maxSplits: 1)
                    guard kv.count == 2, kv[0].lowercased() == "content-length" else { return nil }
                    return Int(kv[1].trimmingCharacters(in: .whitespaces))
                }.first ?? 0
                if buffer.count - headEnd.upperBound < contentLength, error == nil, !isComplete {
                    self.receiveRequest(on: connection, buffer: buffer)
                    return
                }
                let parts = (head.split(separator: "\r\n").first ?? "").split(separator: " ")
                self.respond(to: parts.count > 1 ? String(parts[1]) : "/", on: connection)
            }
        }

        private func respond(to path: String, on connection: NWConnection) {
            var status = "200 OK"
            var contentType = "text/html; charset=utf-8"
            var extra = "Set-Cookie: sid=super-secret-cookie-999; Path=/\r\n"
            let body: String
            switch path {
            case "/capture":
                body = """
                <!doctype html><html><head><meta charset="utf-8"><title>Capture Fixture</title></head><body>
                <script>
                console.log('page boot', { ok: true });
                console.warn('long-' + 'x'.repeat(620));
                (async () => {
                  await fetch('/api/items?tag=alpha', {
                    method: 'POST',
                    headers: { 'Authorization': 'Bearer secret-fetch-token-123', 'Content-Type': 'application/json' },
                    body: '{"q":"hello"}'
                  });
                  await new Promise((resolve, reject) => {
                    const xhr = new XMLHttpRequest();
                    xhr.open('GET', '/api/xhr-notes');
                    xhr.setRequestHeader('Authorization', 'Bearer secret-xhr-token-456');
                    xhr.onload = () => resolve(xhr.status);
                    xhr.onerror = () => reject(new Error('xhr failed'));
                    xhr.send();
                  });
                  document.body.setAttribute('data-ready', '1');
                })();
                </script></body></html>
                """
            case "/api/items?tag=alpha":
                contentType = "application/json"
                extra += "Set-Cookie: resp_cookie=never-leak-789; Path=/\r\n"
                body = #"{"ok":true,"pad":"\#(String(repeating: "A", count: 2_400))"}"#
            case "/api/xhr-notes":
                contentType = "text/plain; charset=utf-8"
                extra += "Set-Cookie: xhr_cookie=never-leak-000; Path=/\r\n"
                body = "xhr body note"
            case "/slow-stream":
                let head = "HTTP/1.1 200 OK\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: \(Self.slowStreamPayload.count)\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n"
                connection.send(content: Data(head.utf8), isComplete: false, completion: .contentProcessed { [weak self] _ in
                    guard let self else {
                        connection.cancel()
                        return
                    }
                    if self.slowStreamReleased {
                        Self.finishSlowStream(connection, on: self.queue)
                    } else {
                        self.heldSlowStreams.append(connection)
                        self.queue.asyncAfter(deadline: .now() + .seconds(15)) { [weak self] in
                            guard let self else { return }
                            if let idx = self.heldSlowStreams.firstIndex(where: { $0 === connection }) {
                                self.heldSlowStreams.remove(at: idx)
                                Self.finishSlowStream(connection, on: self.queue)
                            }
                        }
                    }
                })
                return
            case "/release-slow-stream":
                contentType = "text/plain; charset=utf-8"
                extra = ""
                body = "released"
                slowStreamReleased = true
                let waiting = heldSlowStreams
                heldSlowStreams.removeAll()
                for held in waiting {
                    Self.finishSlowStream(held, on: queue)
                }
            case "/tall":
                let bands = (1...10).map { i in
                    #"<div style="height:300px;background:hsl(\#(i * 33),70%,35%);color:#fff;font:bold 28px sans-serif">Band \#(i)</div>"#
                }.joined()
                // Without a viewport the page lays out 980 pt wide and shrinks, so its bands are not 300 pt on screen.
                body = "<!doctype html><html><head><meta name='viewport' content='width=device-width'></head><body style='margin:0'>\(bands)</body></html>"
            case "/tall-phone":
                let bands = (1...10).map { i in
                    #"<div style="height:900px;background:hsl(\#(i * 33),70%,35%);color:#fff;font:bold 28px sans-serif">Phone Band \#(i)</div>"#
                }.joined()
                body = "<!doctype html><html><head><meta name='viewport' content='width=device-width'></head><body style='margin:0'>\(bands)</body></html>"
            case "/bands", "/bands-no-viewport":
                let bands = AgentPageCaptureTests.bandColours.map { #"<div style="height:300px;background:rgb(\#($0.r),\#($0.g),\#($0.b))"></div>"# }.joined()
                let viewport = path == "/bands" ? "<meta name='viewport' content='width=device-width'>" : ""
                body = "<!doctype html><html><head>\(viewport)</head><body style='margin:0'>\(bands)</body></html>"
            case "/article":
                let prose = String(repeating: "Readable forum article paragraph with plenty of words for page feedback. ", count: 20)
                body = """
                <!doctype html><html><body style="margin:0;padding:24px;background:#1e3a8a;color:#fef08a;font:20px sans-serif">
                <h1>Forum Thread Title</h1><p>\(prose)</p>
                <nav><a href="/a">1</a> <a href="/b">2</a> <a href="/c">3</a> <a href="/d">4</a></nav></body></html>
                """
            default:
                status = "404 Not Found"; body = "Not found"
            }
            let bodyData = Data(body.utf8)
            let header = "HTTP/1.1 \(status)\r\nContent-Type: \(contentType)\r\nContent-Length: \(bodyData.count)\r\n"
                + "\(extra)Cache-Control: no-store\r\nConnection: close\r\n\r\n"
            let closeQueue = queue
            connection.send(content: Data(header.utf8) + bodyData, contentContext: .finalMessage, isComplete: true, completion: .contentProcessed { _ in
                closeQueue.asyncAfter(deadline: .now() + .seconds(2)) {
                    connection.cancel()
                }
            })
        }
    }

    private nonisolated static let bandColours: [(r: Int, g: Int, b: Int)] = [
        (200, 40, 40), (40, 160, 40), (40, 40, 200), (180, 140, 20), (140, 40, 160), (20, 150, 160), (90, 60, 30)
    ]
    private static let sharedDataStore = WKWebsiteDataStore.nonPersistent()
    private var server: CaptureFixtureServer!
    private var browser: ForumBrowserModel!
    private var window: UIWindow?
    private var sandbox: URL!

    override func setUp() async throws {
        try await super.setUp()
        server = try CaptureFixtureServer()
        try await server.start()
        sandbox = FileManager.default.temporaryDirectory.appendingPathComponent("AgentPageCapture-\(UUID().uuidString)", isDirectory: true)
        browser = ForumBrowserModel(contentRules: ContentRuleLibrary(store: nil, directory: nil), websiteDataStore: Self.sharedDataStore)
        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
        let win = scene.map(UIWindow.init(windowScene:)) ?? UIWindow(frame: CGRect(x: 0, y: 0, width: 390, height: 844))
        win.frame = CGRect(x: 0, y: 0, width: 390, height: 844)
        let root = UIViewController()
        root.view.frame = win.bounds
        root.view.addSubview(browser.webView)
        browser.webView.frame = root.view.bounds
        win.rootViewController = root
        win.makeKeyAndVisible()
        win.layoutIfNeeded()
        window = win
    }

    override func tearDown() async throws {
        browser?.stopLoading()
        browser?.webView.removeFromSuperview()
        window?.isHidden = true
        window?.rootViewController = nil
        window?.windowScene = nil
        window = nil
        browser = nil
        server?.stop()
        server = nil
        if let sandbox { try? FileManager.default.removeItem(at: sandbox) }
        try await super.tearDown()
    }

    private func makeRegistry(supportsImageInput: Bool) -> ToolRegistry {
        ToolRegistry.m3(context: AgentToolContext(
            bridge: browser.agentBridge,
            workspace: AgentWorkspace(root: sandbox.appendingPathComponent("Documents", isDirectory: true)),
            scriptStore: ScriptStore(directoryURL: sandbox.appendingPathComponent("Scripts", isDirectory: true)),
            settings: AgentToolSettings(supportsImageInput: supportsImageInput)
        ))
    }

    func testScreenshotToolIsHiddenWhenSupportsImageInputIsFalse() {
        let vision = makeRegistry(supportsImageInput: true).definitions.map(\.name)
        let textOnly = makeRegistry(supportsImageInput: false).definitions.map(\.name)
        XCTAssertTrue(vision.contains("screenshot") && vision.contains("network_log"))
        XCTAssertFalse(textOnly.contains("screenshot"))
        XCTAssertTrue(textOnly.contains("network_log"))
    }

    func testNetworkLogAndConsoleCaptureFetchAndXHRWithoutCookieOrAuthHeaders() async throws {
        let registry = makeRegistry(supportsImageInput: true)
        var outcome = try await browser.agentBridge.load(server.baseURL.appendingPathComponent("capture"), wait: true, timeout: 30)
        var ready = try await browser.agentBridge.waitFor(selector: "body[data-ready='1']", milliseconds: 15_000)
        if outcome.failure != nil || outcome.timedOut || !ready.matched {
            // A cold WebKit.Networking process on a loaded runner can miss the first load; reload once.
            outcome = try await browser.agentBridge.load(server.baseURL.appendingPathComponent("capture"), wait: true, timeout: 45)
            ready = try await browser.agentBridge.waitFor(selector: "body[data-ready='1']", milliseconds: 15_000)
        }
        // Say why when the fixture page never finished (a failed load or a slow runner) instead of
        // reporting only an empty log.
        XCTAssertTrue(ready.matched, "Fixture page never became ready. load: \(outcome)")

        let all = try await registry.dispatch(toolName: "network_log", arguments: [:])
        XCTAssertEqual(all.resultSummary, "2")
        let lines = all.output.split(separator: "\n").map(String.init)
        XCTAssertEqual(lines.count, 2)
        guard lines.count == 2 else {
            XCTFail("Network log has \(lines.count) entries, expected 2; output: \(all.output)")
            return
        }
        let newest = try JSONValue.parseObjectJSON(lines[0])
        let older = try JSONValue.parseObjectJSON(lines[1])
        XCTAssertEqual(newest["kind"], .string("xhr"))
        XCTAssertEqual(newest["status"], .int(200))
        XCTAssertNil(newest["response_preview"])
        XCTAssertEqual(older["kind"], .string("fetch"))
        XCTAssertEqual(older["method"], .string("POST"))
        XCTAssertNil(older["response_preview"])

        let filtered = try await registry.dispatch(toolName: "network_log", arguments: ["url_filter": .string("TAG=ALPHA")])
        XCTAssertEqual(filtered.resultSummary, "1")
        XCTAssertTrue(filtered.output.contains("/api/items?tag=alpha"))

        let limited = try await registry.dispatch(toolName: "network_log", arguments: ["limit": .int(1)])
        XCTAssertEqual(limited.output.split(separator: "\n").count, 1)
        XCTAssertTrue(limited.output.contains("/api/xhr-notes"))

        let withBodies = try await registry.dispatch(toolName: "network_log", arguments: ["include_bodies": .bool(true)])
        let bodyLines = withBodies.output.split(separator: "\n").map(String.init)
        XCTAssertEqual(bodyLines.count, 2)
        guard bodyLines.count == 2 else { return }
        XCTAssertEqual(try JSONValue.parseObjectJSON(bodyLines[0])["response_preview"], .string("xhr body note"))
        XCTAssertEqual(try JSONValue.parseObjectJSON(bodyLines[1])["response_preview"]?.stringValue?.count, 2_000)

        for forbidden in ["Authorization", "secret-fetch-token", "secret-xhr-token", "Cookie", "Set-Cookie", "super-secret-cookie", "never-leak"] {
            XCTAssertFalse(withBodies.output.contains(forbidden), "Leaked '\(forbidden)'")
        }

        let consoleEntries = try await browser.agentBridge.consoleLog()
        XCTAssertEqual(consoleEntries.count, 2)
        guard consoleEntries.count == 2 else { return }
        XCTAssertEqual(consoleEntries[0].level, "warn")
        XCTAssertEqual(consoleEntries[0].text.count, 500)
        XCTAssertTrue(consoleEntries[1].text.contains("page boot"))

        // Fetch must resolve as soon as headers arrive — while the server still holds the
        // response body and while readClonePreview's background preview promise is still pending.
        let ordering = try await browser.agentBridge.runJS(
            code: """
            const order = [];
            const r = await fetch('/slow-stream');
            order.push('fetch_resolved:' + r.status);
            const entryBeforeRelease = JSON.parse(window.__wukongPageCapture.networkJSON())
              .find((e) => e.url.endsWith('/slow-stream'));
            order.push('preview_before_release:' + String(entryBeforeRelease ? entryBeforeRelease.response_preview : 'missing'));
            const previewState = await Promise.race([
              window.__wukongPageCapture.networkJSONWithBodies().then(() => 'preview_already_settled'),
              Promise.resolve().then(() => Promise.resolve().then(() => 'preview_still_pending'))
            ]);
            order.push(previewState);
            const bodyPromise = r.text().then((t) => {
              order.push('body_read:' + t);
              return t;
            });
            order.push('releasing_body');
            await fetch('/release-slow-stream');
            await bodyPromise;
            return order.join('|');
            """,
            environment: .page,
            timeout: 15
        )
        let sequence = (ordering.valueJSON ?? "")
            .trimmingCharacters(in: CharacterSet(charactersIn: "\""))
            .split(separator: "|")
            .map(String.init)
        XCTAssertEqual(
            sequence,
            [
                "fetch_resolved:200",
                "preview_before_release:null",
                "preview_still_pending",
                "releasing_body",
                "body_read:delayed body payload"
            ],
            "fetch() must resolve on headers before body delivery or preview completion"
        )
    }

    func testScreenshotScalesToAtMost1280PxAndCapsFullPageAtEightScreens() async throws {
        let registry = makeRegistry(supportsImageInput: true)

        // At 390x844 pt (@3x on iPhone), 8 screens is 6,752 pt (20,256 native px); pixel height must stay <= 8,000.
        let phoneRect = CGRect(x: 0, y: 0, width: 390, height: 844)
        window?.frame = phoneRect
        window?.rootViewController?.view.frame = phoneRect
        browser.webView.frame = phoneRect
        browser.webView.layoutIfNeeded()
        _ = try await browser.agentBridge.load(server.baseURL.appendingPathComponent("tall-phone"), wait: true, timeout: 10)
        try await Task.sleep(for: .milliseconds(100))

        let phoneFull = try await registry.dispatch(toolName: "screenshot", arguments: ["area": .string("full_page")])
        XCTAssertEqual(phoneFull.resultSummary, "390×6752 pt")
        XCTAssertTrue(phoneFull.output.contains("390×6752 pt, full page") && phoneFull.output.contains("capped at 8 screen heights"), phoneFull.output)
        let phoneData = try XCTUnwrap(Data(base64Encoded: phoneFull.images[0].data))
        let phoneCG = try XCTUnwrap(UIImage(data: phoneData)?.cgImage)
        XCTAssertLessThanOrEqual(phoneCG.width, 1_280)
        XCTAssertLessThanOrEqual(phoneCG.height, 8_000)
        XCTAssertEqual(Double(phoneCG.height) / Double(phoneCG.width), 6752.0 / 390.0, accuracy: 0.08)

        let wideRect = CGRect(x: 0, y: 0, width: 700, height: 300)
        window?.frame = wideRect
        window?.rootViewController?.view.frame = wideRect
        browser.webView.frame = wideRect
        browser.webView.layoutIfNeeded()

        _ = try await browser.agentBridge.load(server.baseURL.appendingPathComponent("tall"), wait: true, timeout: 10)
        try await Task.sleep(for: .milliseconds(100))

        let visible = try await registry.dispatch(toolName: "screenshot", arguments: [:])
        XCTAssertEqual(visible.resultSummary, "700×300 pt")
        XCTAssertTrue(visible.output.contains("700×300 pt, visible"), visible.output)
        let visibleData = try XCTUnwrap(Data(base64Encoded: visible.images[0].data))
        XCTAssertEqual([UInt8](visibleData.prefix(2)), [0xFF, 0xD8])
        let visibleCG = try XCTUnwrap(UIImage(data: visibleData)?.cgImage)
        XCTAssertLessThanOrEqual(visibleCG.width, 1_280)
        XCTAssertLessThanOrEqual(visibleCG.height, 8_000)

        let fullPage = try await registry.dispatch(toolName: "screenshot", arguments: ["area": .string("full_page")])
        XCTAssertEqual(fullPage.resultSummary, "700×2400 pt")
        XCTAssertTrue(fullPage.output.contains("700×2400 pt, full page") && fullPage.output.contains("capped at 8 screen heights"), fullPage.output)
        let fullData = try XCTUnwrap(Data(base64Encoded: fullPage.images[0].data))
        let fullCG = try XCTUnwrap(UIImage(data: fullData)?.cgImage)
        XCTAssertLessThanOrEqual(fullCG.width, 1_280)
        XCTAssertLessThanOrEqual(fullCG.height, 8_000)
        XCTAssertEqual(Double(fullCG.height) / Double(fullCG.width), 2400.0 / 700.0, accuracy: 0.05)
    }

    /// A full-page capture scrolls the page under a still picture of it and leaves the web view as it was.
    /// Rows: the picture goes in directly above the web view before the first scroll; a capture cancelled
    /// after that takes it off at once (a failed one is the same exit); a finished one fades it away; a coloured
    /// view laid over the web view does not enter the capture (`takeSnapshot` reads the web content only) and
    /// every band of the page is in it.
    func testFullPageCaptureCoversThePageEveryExitTakesItOffAndTheCaptureHasNoCover() async throws {
        let rect = CGRect(x: 0, y: 0, width: 700, height: 300)
        window?.frame = rect
        let host = RecordingHost(frame: rect)
        window?.rootViewController?.view.frame = rect
        window?.rootViewController?.view.addSubview(host)
        host.addSubview(browser.webView)
        browser.webView.frame = rect
        browser.webView.layoutIfNeeded()
        let load = try await browser.agentBridge.load(server.baseURL.appendingPathComponent("tall"), wait: true, timeout: 10)
        let magenta = UIView(frame: rect)
        magenta.backgroundColor = UIColor(red: 1, green: 0, blue: 1, alpha: 1)
        host.addSubview(magenta)
        let before = host.subviews
        let restingOffset = browser.webView.scrollView.contentOffset
        let registry = makeRegistry(supportsImageInput: true)

        var laid: [(isPicture: Bool, aboveWebView: Bool, offset: CGPoint)] = []
        var capture: Task<ToolDispatchResult?, Never>?
        var cancelsWhenLaid = true
        host.onAdd = { [unowned self] added in
            laid.append((
                added is UIImageView,
                host.subviews.firstIndex(of: added) == host.subviews.firstIndex(of: browser.webView).map { $0 + 1 },
                browser.webView.scrollView.contentOffset
            ))
            if cancelsWhenLaid { capture?.cancel() }
        }
        capture = Task { try? await registry.dispatch(toolName: "screenshot", arguments: ["area": .string("full_page")]) }
        let started = ContinuousClock.now
        let first = await capture?.value
        XCTAssertEqual(laid.count, 1, "the capture laid no picture, or more than one; it said \(first?.output ?? "nothing") after \(started.duration(to: .now)); \(load)")
        XCTAssertEqual(host.subviews, before, "a cancelled capture left its picture on the web view")

        laid = []
        cancelsWhenLaid = false
        let shot = try await registry.dispatch(toolName: "screenshot", arguments: ["area": .string("full_page")])
        XCTAssertEqual(laid.count, 1)
        XCTAssertTrue(laid.allSatisfy { $0.isPicture && $0.aboveWebView && $0.offset == restingOffset }, "\(laid)")
        let data = try XCTUnwrap(Data(base64Encoded: shot.images[0].data))
        let picture = XCTAttachment(data: data, uniformTypeIdentifier: "public.jpeg")
        picture.name = "full-page"
        add(picture)
        let image = try XCTUnwrap(UIImage(data: data)?.cgImage)
        let pixels = try XCTUnwrap(image.dataProvider?.data as Data?)
        let bytesPerPixel = image.bitsPerPixel / 8
        func rgb(atRow row: Int) -> (r: Int, g: Int, b: Int) {
            let offset = row * image.bytesPerRow + (image.width / 2) * bytesPerPixel
            return (Int(pixels[offset]), Int(pixels[offset + 1]), Int(pixels[offset + 2]))
        }
        let bands = 8 // the fixture has 10 bands of 300 pt; a capture stops at 8 screens of 300 pt
        // hsl(h, 70%, 35%) as the fixture paints each band.
        func expected(_ band: Int) -> (r: Int, g: Int, b: Int) {
            let hue = Double(band * 33) / 60
            let chroma = 0.49, m = 0.105
            let x = chroma * (1 - abs(hue.truncatingRemainder(dividingBy: 2) - 1))
            let sector: (Double, Double, Double) = switch Int(hue) % 6 {
            case 0: (chroma, x, 0)
            case 1: (x, chroma, 0)
            case 2: (0, chroma, x)
            case 3: (0, x, chroma)
            case 4: (x, 0, chroma)
            default: (chroma, 0, x)
            }
            return (Int((sector.0 + m) * 255), Int((sector.1 + m) * 255), Int((sector.2 + m) * 255))
        }
        for band in 1...bands {
            let got = rgb(atRow: Int((Double(band) - 0.5) / Double(bands) * Double(image.height)))
            let want = expected(band)
            XCTAssertLessThan(abs(got.r - want.r) + abs(got.g - want.g) + abs(got.b - want.b), 45, "band \(band) is not the page's: \(got) vs \(want)")
        }

        let deadline = ContinuousClock.now + .seconds(10)
        while host.subviews != before, ContinuousClock.now < deadline {
            try await Task.sleep(for: .milliseconds(20))
        }
        XCTAssertEqual(host.subviews, before, "the capture's cover stayed on the web view")
    }

    /// A page without a viewport tag is laid out 980 px wide and shown smaller. Its capture is as tall as the page on
    /// screen, holds every band to the last one, and leaves the page where it was, like that of a page with the tag.
    func testFullPageCaptureEndsWithThePageWithAndWithoutAViewportTag() async throws {
        let rect = CGRect(x: 0, y: 0, width: 700, height: 300)
        window?.frame = rect
        window?.rootViewController?.view.frame = rect
        browser.webView.frame = rect
        browser.webView.layoutIfNeeded()
        let registry = makeRegistry(supportsImageInput: true)
        let scroll = browser.webView.scrollView
        for (path, height) in [("bands", 2_100), ("bands-no-viewport", 1_500)] {
            let load = try await browser.agentBridge.load(server.baseURL.appendingPathComponent(path), wait: true, timeout: 60)
            guard load.failure == nil, !load.timedOut else { return XCTFail("\(path) did not load: \(load)") }
            let deadline = ContinuousClock.now + .seconds(30)
            while abs(scroll.contentSize.height - CGFloat(height)) > 2 {
                guard ContinuousClock.now < deadline else { return XCTFail("\(path) is \(scroll.contentSize) on screen") }
                try await Task.sleep(for: .milliseconds(20))
            }
            scroll.setContentOffset(CGPoint(x: 0, y: 200), animated: false)

            let shot = try await registry.dispatch(toolName: "screenshot", arguments: ["area": .string("full_page")])
            XCTAssertEqual(shot.resultSummary, "700×\(height) pt", path)
            guard let jpeg = shot.images.first else { XCTFail("\(path): \(shot.output)"); continue }
            let image = try XCTUnwrap(UIImage(data: XCTUnwrap(Data(base64Encoded: jpeg.data)))?.cgImage)
            let pixels = try XCTUnwrap(image.dataProvider?.data as Data?)
            // The first, middle and last tenth of each band.
            for (band, want) in Self.bandColours.enumerated() {
                for part in [0.1, 0.5, 0.9] {
                    let row = Int((Double(band) + part) / Double(Self.bandColours.count) * Double(image.height))
                    let at = row * image.bytesPerRow + image.width / 2 * (image.bitsPerPixel / 8)
                    let got = (r: Int(pixels[at]), g: Int(pixels[at + 1]), b: Int(pixels[at + 2]))
                    XCTAssertLessThan(abs(got.r - want.r) + abs(got.g - want.g) + abs(got.b - want.b), 45, "\(path) band \(band + 1) at \(part): \(got) vs \(want)")
                }
            }
            // A snapshot comes after the scroll back has reached the view.
            _ = try await registry.dispatch(toolName: "screenshot", arguments: [:])
            XCTAssertEqual(scroll.contentOffset.y, 200, accuracy: 1, "\(path) was not left where it was")
        }
    }

    /// The cover blocks touches under it and is not laid for a web view that is not on screen.
    func testTheCaptureCoverBlocksTouchesAndSkipsAWebViewOffScreen() throws {
        defer { browser.webView.alpha = 1; browser.webView.isHidden = false }
        let webView = browser.webView
        let host = try XCTUnwrap(webView.superview)
        let cover = try XCTUnwrap(PageCaptureCover.lay(over: webView, image: UIImage()))
        XCTAssertEqual(host.subviews.last, cover.view)
        XCTAssertTrue(host.hitTest(CGPoint(x: 10, y: 10), with: nil) === cover.view, "a tap reached the page under the cover")
        cover.removeNow()
        XCTAssertNil(cover.view.superview)
        XCTAssertTrue(host.hitTest(CGPoint(x: 10, y: 10), with: nil) !== cover.view)

        // A background tab's web view stays in the host at alpha 0, as the host parks it.
        webView.alpha = 0
        XCTAssertNil(PageCaptureCover.lay(over: webView, image: UIImage()))
        webView.alpha = 1
        webView.isHidden = true
        XCTAssertNil(PageCaptureCover.lay(over: webView, image: UIImage()))
        webView.isHidden = false
        webView.removeFromSuperview()
        XCTAssertNil(PageCaptureCover.lay(over: webView, image: UIImage()))
    }

    func testWarningCarriesBeforeAndAfterImagesOnlyWhenModelSupportsImages() async throws {
        try await loadArticle()

        let visionRegistry = makeRegistry(supportsImageInput: true)
        let benign = try await visionRegistry.dispatch(toolName: "run_js", arguments: ["code": .string("document.title = 'Retitled'; return 'ok';")])
        XCTAssertEqual(benign.pageFeedback?.isWarning, false)
        XCTAssertTrue(benign.images.isEmpty)

        let broken = try await visionRegistry.dispatch(
            toolName: "run_js",
            arguments: ["code": .string("document.body.innerHTML = ''; document.body.style.background = '#ffffff'; return 'wiped';")]
        )
        XCTAssertEqual(broken.pageFeedback?.isWarning, true)
        guard broken.images.count == 2 else { return XCTFail("No before and after images: \(broken.images.count)") }
        XCTAssertNotEqual(broken.images[0].data, broken.images[1].data)

        try await loadArticle()
        let brokenTextOnly = try await makeRegistry(supportsImageInput: false).dispatch(
            toolName: "run_js",
            arguments: ["code": .string("document.body.innerHTML = ''; return 'wiped';")]
        )
        XCTAssertEqual(brokenTextOnly.pageFeedback?.isWarning, true)
        XCTAssertTrue(brokenTextOnly.images.isEmpty)
    }

    /// Loads the article and waits until it is there. A load that reports "timed out" leaves the tools
    /// on a blank page: on a CI runner WebContent alone took 8 of its 10 seconds to launch.
    private func loadArticle() async throws {
        _ = try await browser.agentBridge.load(server.baseURL.appendingPathComponent("article"), wait: false, timeout: 10)
        let deadline = Date().addingTimeInterval(60)
        while true {
            let text = await browser.agentBridge.pageSnapshot()?.textLength ?? 0
            if !browser.isLoading, text >= 1_000 { return }
            guard Date() < deadline else { return XCTFail("The article did not load.") }
            try await Task.sleep(for: .milliseconds(50))
        }
    }
}
