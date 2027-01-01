import Foundation
import UIKit
import Network

/// A made-up WordPress site (and an Ollama-shaped model) served from the UI
/// test process on `127.0.0.1`, so a WordPress test never touches the network.
/// The app under test runs in the same simulator and reaches it over loopback;
/// `ForumSite` accepts http on loopback and ATS exempts IP addresses.
///
/// Serves `/hello-world/` (REST-root link, shortlink, `postid-1001` body class,
/// site name "Fixture Blog"), `/wp-json/`, the post, 250 comments in pages of
/// 100 with `X-WP-Total` / `X-WP-TotalPages`, post search, and `POST /api/chat`.
/// Everything it is asked is logged.
final class FixtureWordPressServer: @unchecked Sendable {
    struct Request {
        var method: String
        var path: String
        var query: [String: String]
        var headers: [String: String]
        var body: Data

        /// `path?query` with the query sorted.
        var line: String {
            let sorted = query.keys.sorted().map { "\($0)=\(query[$0] ?? "")" }.joined(separator: "&")
            return path + (sorted.isEmpty ? "" : "?" + sorted)
        }
    }

    static let postID = 1001
    static let commentCount = 250
    static let summaryMarker = "FIXTURE-SUMMARY-ANSWER"
    static let chatMarker = "FIXTURE-CHAT-ANSWER"
    static let chatQuestion = "What do readers say about the card?"

    var pageStyle = ""
    var pageComments = ""
    /// Comments on the article (a long-thread test raises it).
    var commentCount = FixtureWordPressServer.commentCount
    /// The HTML of comment `index`; nil keeps the one-line default.
    var commentBody: ((Int) -> String)?
    /// The summary the model returns; nil keeps the marker line.
    var summaryReply: String?

    /// When set, a summary streams this long answer a chunk at a time, so a
    /// performance test has a real stream to measure under.
    var streamedSummary: (chunks: [String], interval: TimeInterval)?
    /// Optional override for tool-calling `/api/chat` turns (`body["tools"] != nil`).
    var toolChatHandler: (([[String: Any]]) -> [String: Any])?
    /// More pages of this server, by path, and paths it never answers.
    var pages: [String: String] = [:]
    var silentPaths: Set<String> = []

    private let queue = DispatchQueue(label: "fixture-wordpress")
    private let lock = NSLock()
    private var listener: NWListener?
    private var log: [Request] = []
    private(set) var port: UInt16 = 0

    var baseURL: String { "http://127.0.0.1:\(port)" }
    var postURL: String { baseURL + "/hello-world/" }
    var storyURL: String { baseURL + ReaderFixture.path }

    var requests: [Request] { lock.withLock { log } }

    // MARK: Lifecycle

    func start() throws {
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        let listener = try NWListener(using: parameters)
        let ready = DispatchSemaphore(value: 0)
        listener.stateUpdateHandler = { state in
            if case .ready = state { ready.signal() }
            if case .failed = state { ready.signal() }
        }
        listener.newConnectionHandler = { [weak self] connection in self?.handle(connection) }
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

    // MARK: HTTP

    private func handle(_ connection: NWConnection) {
        connection.start(queue: queue)
        receive(connection, buffer: Data())
    }

    private func receive(_ connection: NWConnection, buffer: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { [weak self] data, _, isComplete, error in
            guard let self else { return }
            var buffer = buffer
            if let data { buffer.append(data) }
            if let request = Self.parse(buffer) {
                self.lock.withLock { self.log.append(request) }
                let requestBody = (try? JSONSerialization.jsonObject(with: request.body)) as? [String: Any]
                if request.path == "/api/chat", requestBody?["tools"] == nil, let streamed = self.streamedSummary {
                    self.stream(streamed.chunks, every: streamed.interval, over: connection)
                    return
                }
                if self.silentPaths.contains(request.path) { return }
                if request.path == "/rack-photos.zip" {
                    self.trickle(over: connection)
                    return
                }
                connection.send(content: self.response(for: request), completion: .contentProcessed { _ in
                    connection.cancel()
                })
            } else if isComplete || error != nil {
                connection.cancel()
            } else {
                self.receive(connection, buffer: buffer)
            }
        }
    }

    /// Ollama's stream with real pacing: no Content-Length, one line per chunk.
    private func stream(_ chunks: [String], every interval: TimeInterval, over connection: NWConnection) {
        let head = "HTTP/1.1 200 OK\r\nContent-Type: application/x-ndjson\r\nConnection: close\r\n\r\n"
        connection.send(content: Data(head.utf8), completion: .contentProcessed { _ in })
        for (index, chunk) in chunks.enumerated() {
            queue.asyncAfter(deadline: .now() + interval * Double(index)) {
                let done = index == chunks.count - 1
                let object: [String: Any] = ["message": ["role": "assistant", "content": chunk], "done": done]
                var line = (try? JSONSerialization.data(withJSONObject: object)) ?? Data()
                line.append(0x0A)
                connection.send(content: line, completion: .contentProcessed { _ in
                    if done { connection.cancel() }
                })
            }
        }
    }

    /// A download that takes a minute, with a known size, so its progress can be watched.
    private func trickle(over connection: NWConnection) {
        let chunk = Data(count: 100_000)
        let head = "HTTP/1.1 200 OK\r\nContent-Type: application/zip\r\nContent-Length: \(chunk.count * 60)\r\nConnection: close\r\n\r\n"
        connection.send(content: Data(head.utf8) + chunk, completion: .contentProcessed { _ in })
        for second in 1..<60 {
            queue.asyncAfter(deadline: .now() + .seconds(second)) {
                connection.send(content: chunk, completion: .contentProcessed { _ in
                    if second == 59 { connection.cancel() }
                })
            }
        }
    }

    /// A complete request (headers and the declared body), else nil.
    private static func parse(_ data: Data) -> Request? {
        guard let split = data.range(of: Data("\r\n\r\n".utf8)),
              let head = String(data: data[..<split.lowerBound], encoding: .utf8)
        else {
            return nil
        }
        var lines = head.components(separatedBy: "\r\n")
        let requestLine = lines.removeFirst().split(separator: " ").map(String.init)
        guard requestLine.count >= 2 else { return nil }
        var headers: [String: String] = [:]
        for line in lines {
            guard let colon = line.firstIndex(of: ":") else { continue }
            headers[line[..<colon].lowercased()] = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
        }
        let body = data[split.upperBound...]
        if body.count < (Int(headers["content-length"] ?? "") ?? 0) { return nil }
        let components = URLComponents(string: requestLine[1])
        var query: [String: String] = [:]
        for item in components?.queryItems ?? [] { query[item.name] = item.value ?? "" }
        return Request(method: requestLine[0], path: components?.path ?? requestLine[1], query: query, headers: headers, body: Data(body))
    }

    private func response(for request: Request) -> Data {
        let (status, type, headers, body) = answer(request)
        var text = "HTTP/1.1 \(status) \(status == 200 ? "OK" : "Error")\r\n"
        text += "Content-Type: \(type)\r\nContent-Length: \(body.count)\r\nConnection: close\r\n"
        // Same-origin pages read every header; a real site lists them too.
        text += "Access-Control-Expose-Headers: X-WP-Total, X-WP-TotalPages\r\n"
        for (name, value) in headers { text += "\(name): \(value)\r\n" }
        return Data(text.utf8) + Data("\r\n".utf8) + body
    }

    // MARK: Site

    private typealias Answer = (Int, String, [String: String], Data)

    private func json(_ object: Any, headers: [String: String] = [:], status: Int = 200) -> Answer {
        (status, "application/json", headers, (try? JSONSerialization.data(withJSONObject: object)) ?? Data())
    }

    private func answer(_ request: Request) -> Answer {
        if let html = pages[request.path] { return (200, "text/html; charset=utf-8", [:], Data(html.utf8)) }
        switch (request.method, request.path) {
        case ("POST", "/api/chat"):
            return chat(request)
        case (_, "/hello-world/"), (_, "/"):
            return (200, "text/html; charset=utf-8", [:], Data(page.utf8))
        case (_, ReaderFixture.path):
            return (200, "text/html; charset=utf-8", [:], Data(ReaderFixture.page.utf8))
        case (_, ReaderFixture.nextPath):
            return (200, "text/html; charset=utf-8", [:], Data(ReaderFixture.nextPage.utf8))
        case (_, ReaderFixture.picturePath), (_, ReaderFixture.pixelPath):
            return (200, "image/png", ["Cache-Control": "max-age=600"], ReaderFixture.picture(isPixel: request.path == ReaderFixture.pixelPath))
        case (_, "/desk"):
            return (200, "text/html; charset=utf-8", [:], Data(deskPage.utf8))
        case (_, "/zoom"):
            return (200, "text/html; charset=utf-8", [:], Data(zoomPage.utf8))
        case (_, "/redirect"):
            return (302, "text/plain", ["Location": baseURL + "/zoom"], Data())
        case (_, "/file2"):
            return (200, "application/octet-stream", [:], Data("bytes".utf8))
        case (_, "/file"):
            return (200, "application/octet-stream", [:], Data("bytes".utf8))
        case (_, "/report.txt"):
            return (200, "text/plain", ["Content-Disposition": "attachment"], Data("Q3 rack power audit\nUPS notes: runtime 14 minutes.\n".utf8))
        case (_, "/power-budget.xlsx"):
            return (500, "application/octet-stream", ["Content-Disposition": "attachment"], Data("no".utf8))
        case (_, "/report.pdf"):
            return (200, "application/pdf", [:], Self.report)
        case (_, "/approval/"):
            return (200, "text/html; charset=utf-8", [:], Data(approvalPage.utf8))
        case (_, "/message/"):
            return (200, "text/html; charset=utf-8", [:], Data(messagePage(elsewhere: request.query["to"] != nil).utf8))
        case (_, "/hafen/"):
            return (200, "text/html; charset=utf-8", [:], Data(germanPage(
                title: "Der alte Hafen",
                text: "Die Fähre fährt jeden Morgen um acht Uhr hinaus auf das Meer, und am Abend kommt sie mit den Fischern zurück.",
                link: ("/markt/", "Weiter zum Markt")
            ).utf8))
        case (_, "/markt/"):
            return (200, "text/html; charset=utf-8", [:], Data(germanPage(
                title: "Der Markt",
                text: "Auf dem Markt gibt es jeden Samstag frischen Fisch, warmes Brot und viele Blumen aus den Gärten der Umgebung.",
                link: ("/hafen/", "Zurück zum Hafen")
            ).utf8))
        case (_, "/checkout/"):
            return (200, "text/html; charset=utf-8", [:], Data(checkoutPage.utf8))
        case (_, "/wp-json/"), (_, "/wp-json"):
            return json([
                "name": "Fixture Blog",
                "home": baseURL,
                "namespaces": ["wp/v2"]
            ])
        case (_, "/wp-json/wp/v2/posts/\(Self.postID)"):
            return json(article)
        case (_, "/wp-json/wp/v2/comments"):
            return comments(request)
        case (_, "/wp-json/wp/v2/posts"):
            return paged([article].map { post in
                ["id": post["id"]!, "title": post["title"]!, "link": post["link"]!, "date_gmt": post["date_gmt"]!,
                 "categories": [Int](), "excerpt": ["rendered": "<p>The fixture article.</p>"]]
            }, request)
        case (_, "/wp-json/wp/v2/categories"):
            return paged([[String: Any]](), request)
        default:
            return json(["code": "rest_no_route"], status: 404)
        }
    }

    /// No viewport meta: its layout width follows the content mode (mobile or desktop), not the device width.
    private var deskPage: String {
        """
        <!doctype html><html><head><meta charset="utf-8"><title>Desk</title></head>
        <body style="font: 17px -apple-system"><p id="w"></p><p id="p"></p>
        <script>function report() { document.getElementById('w').textContent = 'width=' + innerWidth }
        report(); addEventListener('resize', report)
        document.getElementById('p').textContent = 'platform=' + navigator.platform</script>
        </body></html>
        """
    }

    /// Reports its layout width (a text size or desktop mode changes it) and links to another host and to a file the web view cannot show.
    private var zoomPage: String {
        """
        <!doctype html><html><head><meta charset="utf-8"><title>Zoom</title>
        <meta name="viewport" content="width=device-width, initial-scale=1"></head>
        <body style="font: 17px -apple-system"><p id="w"></p>
        <script>function report() { document.getElementById('w').textContent = 'width=' + innerWidth }
        report(); addEventListener('resize', report)</script>
        <p><a href="http://localhost:\(port)/zoom">otherSite</a></p><p><a href="/zoom" target="_blank">sameSiteTab</a></p><p><a href="http://localhost:\(port)/file">downloadFile</a></p><p><a href="http://localhost:\(port)/file2">downloadFile2</a></p>
        <p><a href="/rack-photos.zip">slowDownload</a></p><p><a href="/report.txt">textDownload</a></p><p><a href="/power-budget.xlsx">brokenDownload</a></p>
        </body></html>
        """
    }

    /// A page in German, for Translate.
    private func germanPage(title: String, text: String, link: (path: String, words: String)) -> String {
        """
        <!doctype html><html lang="de"><head><meta charset="utf-8"><title>\(title)</title>
        <meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark"></head>
        <body style="font: 19px/1.5 -apple-system; padding: 70px 16px 0"><main>
        <h1 style="font-size: 28px">\(title)</h1><p>\(text)</p><p><a href="\(link.path)">\(link.words)</a></p></main></body></html>
        """
    }

    /// A checkout page: the Agent's `run_js` on it is a Your step, and its card field is where the person types.
    private var checkoutPage: String {
        """
        <!doctype html><html><head><meta charset="utf-8"><title>Checkout - Fixture Shop</title>
        <meta name="viewport" content="width=device-width, initial-scale=1"></head>
        <body style="font: 17px -apple-system; padding: 16px">
        <h1>Payment</h1>
        <p><label for="cc">Card number</label><br>
        <input id="cc" type="text" autocomplete="cc-number" aria-label="Card number" style="width: 90%; font-size: 17px; height: 36px"></p>
        </body></html>
        """
    }

    /// A written message and its Send button. The page counts what is sent; nothing leaves it.
    private func messagePage(elsewhere: Bool) -> String {
        """
        <!doctype html><html><head><meta charset="utf-8"><title>Message - Fixture</title>
        <meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark"></head>
        <body style="font: 17px -apple-system; padding: 70px 16px 0">
        <p id="state">Not sent yet</p>
        <form action="\(elsewhere ? "http://localhost:1/in" : "/in")">
        <textarea aria-label="Message Ada" rows="3" style="font: inherit; width: 100%">See you at noon.\nBring the notes.</textarea>
        <p><button style="font: inherit">Send</button></p></form>
        <script>let sent = 0; document.forms[0].onsubmit = event => { event.preventDefault(); sent += 1; document.getElementById("state").textContent = `Sent ${sent} time`; }</script>
        </body></html>
        """
    }

    /// A long page with a link near its top: it stays readable above an approval card, and can be left.
    private var approvalPage: String {
        """
        <!doctype html><html><head><meta charset="utf-8"><title>Trip notes - Fixture</title>
        <meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark"></head>
        <body style="font: 17px -apple-system; padding: 70px 16px 0">
        <h1 style="font-size: 24px">Trip notes</h1><p><a href="/checkout/">Next page</a></p>
        \((1...30).map { "<p>Day \($0): walk to the harbour, then the market.</p>" }.joined())
        </body></html>
        """
    }

    /// Three pages of text.
    private static let report = UIGraphicsPDFRenderer(bounds: CGRect(x: 0, y: 0, width: 612, height: 792)).pdfData { context in
        for (number, text) in ["Harbour report", "The night ferry sails on Thursdays.", "Bikes travel free."].enumerated() {
            context.beginPage()
            ("\(number + 1)\n\n\(text)" as NSString).draw(
                in: CGRect(x: 60, y: 60, width: 490, height: 600), withAttributes: [.font: UIFont.systemFont(ofSize: 34)]
            )
        }
    }

    private var page: String {
        """
        <!doctype html><html><head><meta charset="utf-8"><title>Sample Cards - Fixture Blog</title>
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <meta property="og:site_name" content="Fixture Blog">
        <link rel="https://api.w.org/" href="\(baseURL)/wp-json/">
        <link rel="shortlink" href="\(baseURL)/?p=\(Self.postID)">
        </head><body class="post-template-default single single-post postid-\(Self.postID)" style="\(pageStyle)">
        <h1>Sample Cards</h1><p>The opening article of the fixture blog. Readers leave comments below.</p>
        \(pageComments)
        </body></html>
        """
    }

    private var article: [String: Any] {
        [
            "id": Self.postID,
            "date_gmt": "2026-05-14T16:00:00",
            "modified_gmt": "2026-05-14T16:00:00",
            "link": "\(baseURL)/hello-world/",
            "title": ["rendered": "Sample Cards"],
            "content": ["rendered": "<p>The opening article of the fixture blog. Readers leave comments below.</p>"],
            "excerpt": ["rendered": "<p>The fixture article.</p>"],
            "comment_status": "open",
            "_embedded": ["author": [["name": "alice"]]]
        ]
    }

    private func comments(_ request: Request) -> Answer {
        let all = (1...commentCount).map { index -> [String: Any] in
            [
                "id": 5000 + index, "post": Self.postID, "parent": 0,
                "author_name": "user\(index)",
                "date_gmt": String(format: "2026-05-%02dT%02d:%02d:05", 14 + (index / 840) % 14, 10 + (index / 60) % 14, index % 60),
                "content": ["rendered": commentBody?(index) ?? "<p>Comment number \(index) is worth it.</p>"]
            ]
        }
        let search = (request.query["search"] ?? "").lowercased()
        let matching = search.isEmpty ? all : all.filter { (($0["content"] as? [String: Any])?["rendered"] as? String ?? "").lowercased().contains(search) }
        return paged(matching, request)
    }

    private func paged(_ items: [[String: Any]], _ request: Request) -> Answer {
        let perPage = max(1, Int(request.query["per_page"] ?? "") ?? 10)
        let page = Int(request.query["page"] ?? "") ?? 1
        let totalPages = (items.count + perPage - 1) / perPage
        if page > max(totalPages, 1) {
            return json(["code": "rest_post_invalid_page_number", "message": "The page number requested is larger than the number of pages available."], status: 400)
        }
        return json(
            Array(items.dropFirst((page - 1) * perPage).prefix(perPage)),
            headers: ["X-WP-Total": String(items.count), "X-WP-TotalPages": String(totalPages)]
        )
    }

    // MARK: Model

    /// Ollama's `/api/chat`: newline-delimited JSON. A request that carries the
    /// UI test's question is the chat; anything else is the summary.
    private func chat(_ request: Request) -> Answer {
        let body = (try? JSONSerialization.jsonObject(with: request.body)) as? [String: Any]
        let messages = body?["messages"] as? [[String: Any]] ?? []
        if body?["tools"] != nil {
            if let toolChatHandler {
                return json(toolChatHandler(messages))
            }
            if messages.contains(where: { ($0["role"] as? String) == "tool" }) {
                return json(["message": ["role": "assistant", "content": "Summarized above."], "done": true, "done_reason": "stop"])
            }
            let call: [String: Any] = ["id": "call_wp_1", "function": ["name": "summarize_topic", "arguments": ["topic_id": String(Self.postID)]]]
            return json(["message": ["role": "assistant", "content": "", "tool_calls": [call]], "done": true, "done_reason": "stop"])
        }
        let lastUser = messages.last { ($0["role"] as? String) == "user" }?["content"] as? String ?? ""
        let reply = lastUser.contains(Self.chatQuestion) ? Self.chatMarker : (summaryReply ?? Self.summaryMarker)
        // A request without tools that is not streamed: a research's notes of one page.
        if body?["stream"] as? Bool == false {
            return json(["message": ["role": "assistant", "content": reply], "done": true, "done_reason": "stop"])
        }
        let lines = [
            ["message": ["role": "assistant", "content": reply + " "], "done": false],
            ["message": ["role": "assistant", "content": "Readers liked it."], "done": true]
        ].compactMap { try? JSONSerialization.data(withJSONObject: $0) }
        let text = lines.map { String(decoding: $0, as: UTF8.self) }.joined(separator: "\n") + "\n"
        return (200, "application/x-ndjson", [:], Data(text.utf8))
    }

    /// The text of every model request: the system prompt and each message.
    var modelRequests: [String] {
        requests.filter { $0.path == "/api/chat" }.map { request in
            let body = (try? JSONSerialization.jsonObject(with: request.body)) as? [String: Any]
            let messages = body?["messages"] as? [[String: Any]] ?? []
            return messages.compactMap { $0["content"] as? String }.joined(separator: "\n---\n")
        }
    }

    /// Comment requests of the app's two read paths: the in-page `fetch()`
    /// sends a `Referer` (the shown page), `URLSession` does not.
    var commentRequests: [Request] {
        requests.filter { $0.path == "/wp-json/wp/v2/comments" }
    }
}
