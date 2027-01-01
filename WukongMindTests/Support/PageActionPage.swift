import UIKit
import WebKit
import XCTest
@testable import WukongMind

/// Pages a click can really go to: `fixture-page://next/<words>` shows the words.
private final class NextPage: NSObject, WKURLSchemeHandler {
    static let scheme = "fixture-page"
    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        guard let url = task.request.url else { return }
        task.didReceive(URLResponse(url: url, mimeType: "text/html", expectedContentLength: -1, textEncodingName: "utf-8"))
        task.didReceive(Data("<!doctype html><title>Next</title><h1>\(url.lastPathComponent)</h1>".utf8))
        task.didFinish()
    }
    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {}
}

/// A real WKWebView in a window holding one fixture page, driven through `AgentBridge` as the Agent's tools do.
@MainActor
final class PageActionPage: NSObject, WKNavigationDelegate {
    let webView: WKWebView
    let bridge: AgentBridge
    private let window: UIWindow
    private var continuation: CheckedContinuation<Void, Error>?

    init(_ body: String, url: String = "https://shop.fixture.local/page", size: CGSize = CGSize(width: 390, height: 700)) async throws {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.setURLSchemeHandler(NextPage(), forURLScheme: NextPage.scheme)
        webView = WKWebView(frame: CGRect(origin: .zero, size: size), configuration: configuration)
        bridge = AgentBridge(webView: webView)
        window = UIWindow(frame: webView.frame)
        super.init()
        webView.navigationDelegate = self
        let controller = UIViewController()
        controller.view.addSubview(webView)
        window.rootViewController = controller
        window.makeKeyAndVisible()
        try await load(body, url: url)
    }

    /// `fits` false: a page made for a wide screen, which the phone shows zoomed out.
    func load(_ body: String, url: String = "https://shop.fixture.local/page", fits: Bool = true) async throws {
        let html = "<!doctype html><html><head>\(fits ? "<meta name=\"viewport\" content=\"width=device-width\">" : "")</head><body>\(body)</body></html>"
        try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
            continuation = cont
            webView.loadHTMLString(html, baseURL: URL(string: url))
        }
    }

    func close() {
        webView.navigationDelegate = nil
        window.isHidden = true
    }

    /// Runs code as the page's own scripts do.
    func page(_ code: String) async throws -> Any? {
        try await webView.callAsyncJavaScript(code, arguments: [:], in: nil, contentWorld: .page)
    }

    func read() async throws -> String { try await bridge.readPage(mode: .interactive, selector: nil, maxLength: nil) }

    /// The ref of the line holding `text` in a fresh interactive read.
    func ref(_ text: String) async throws -> Int {
        let content = try await read()
        let line = try XCTUnwrap(content.split(separator: "\n").first { $0.contains(text) && $0.contains("]<") }, "no line with \(text) in\n\(content)")
        return try XCTUnwrap(line.firstMatch(of: #/\[(\d+)\]/#).flatMap { Int($0.1) })
    }

    nonisolated func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        MainActor.assumeIsolated { bridge.documentCommitted() }
    }

    nonisolated func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        MainActor.assumeIsolated { continuation?.resume(); continuation = nil }
    }

    nonisolated func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        MainActor.assumeIsolated { continuation?.resume(throwing: error); continuation = nil }
    }
}

/// The table the extension's tests run too: docs/wukongmind/page-action-cases.json.
struct PageActionCases: Decodable {
    struct Tool: Decodable {
        let name: String
        let description: String
        let appLeavesOut: [String]
        let inputSchema: [String: JSONValue]?
    }

    struct Read: Decodable {
        let name: String
        let html: String
        let shows: [String]
        let hides: [String]
    }

    /// What must happen before an act on the element with id `t`.
    struct Judge: Decodable {
        let name: String
        let html: String
        let act: String
        let url: String
        let step: String?
        let leaves: Bool
        let grantSite: String
        let receivers: [String]?
        let sends: String?
        let submit: Bool?
        let readBeyondPage: Bool?
    }

    /// What the element with id `t` would send or delete; nil is not found.
    struct Facts: Decodable {
        let name: String
        let html: String
        let target: String?
        let text: String?
    }

    let tools: [Tool]
    let reads: [Read]
    let judges: [Judge]
    let facts: [Facts]

    static func load() throws -> PageActionCases {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let data = try Data(contentsOf: root.appendingPathComponent("docs/wukongmind/page-action-cases.json"))
        return try JSONDecoder().decode(PageActionCases.self, from: data)
    }
}
