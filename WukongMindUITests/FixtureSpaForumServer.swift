import Foundation
import Network
import UIKit
import XCTest

/// A local non-Discourse single-page forum, a plain page, a PDF and the crawl fixture, served on `127.0.0.1`.
final class FixtureSpaForumServer: @unchecked Sendable {
    static let thread101OP = "OP: Calm tools respect your attention and stay out of the way."
    static let thread101Reply1 = "Reply by Liam: Completely agree, fewer popups means deeper focus."
    static let thread101Reply2 = "Reply by Noah: How do you handle urgent alerts without noise?"

    static let thread102OP = "OP: Offline reading on the subway works great with cached pages."
    static let thread102Reply1 = "Reply by Ava: Cached threads make commutes way better."
    static let thread102Reply2 = "Reply by Sam: Syncing read state when back online is key."

    private let queue = DispatchQueue(label: "fixture-spa-forum")
    private let lock = NSLock()
    private var listener: NWListener?
    private var activeConnections: [ObjectIdentifier: NWConnection] = [:]
    private var pathCounts: [String: Int] = [:]
    private var htmlLoads = 0
    private(set) var port: UInt16 = 0
    private var holdsPlain = false
    private var heldPlain: [() -> Void] = []

    /// The `/plain` page's answer waits until `releasePlain`.
    func holdPlain() { lock.withLock { holdsPlain = true } }

    func releasePlain() {
        let held = lock.withLock { () -> [() -> Void] in
            holdsPlain = false
            defer { heldPlain = [] }
            return heldPlain
        }
        held.forEach { queue.async(execute: $0) }
    }

    var baseURL: String { "http://127.0.0.1:\(port)" }
    var thread101URL: String { "\(baseURL)/threads/101" }
    var thread102URL: String { "\(baseURL)/threads/102" }
    /// A bare page that is not a forum.
    var plainURL: String { "\(baseURL)/plain" }

    func requestCount(forPath path: String) -> Int {
        lock.withLock { pathCounts[path, default: 0] }
    }

    func start() throws {
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        let listener = try NWListener(using: parameters)
        let ready = DispatchSemaphore(value: 0)
        var didBecomeReady = false
        var didSignal = false
        listener.stateUpdateHandler = { [weak self] state in
            guard let self else { return }
            let shouldSignal: Bool = self.lock.withLock {
                guard !didSignal else { return false }
                switch state {
                case .ready:
                    didBecomeReady = true
                    didSignal = true
                    return true
                case .failed, .cancelled:
                    didSignal = true
                    return true
                default:
                    return false
                }
            }
            if shouldSignal { ready.signal() }
        }
        listener.newConnectionHandler = { [weak self] connection in
            self?.handle(connection)
        }
        listener.start(queue: queue)
        let waitResult = ready.wait(timeout: .now() + 5)
        let isReady = lock.withLock { didBecomeReady }
        guard waitResult == .success, isReady, let port = listener.port?.rawValue, port != 0 else {
            listener.cancel()
            throw URLError(.cannotConnectToHost)
        }
        self.listener = listener
        self.port = port
    }

    func stop() {
        listener?.cancel()
        listener = nil
        let connections = lock.withLock {
            let values = Array(activeConnections.values)
            activeConnections.removeAll()
            return values
        }
        for connection in connections {
            connection.cancel()
        }
    }

    private func handle(_ connection: NWConnection) {
        let id = ObjectIdentifier(connection)
        lock.withLock { activeConnections[id] = connection }
        connection.start(queue: queue)
        receive(connection, buffer: Data())
    }

    private func finish(_ connection: NWConnection) {
        let id = ObjectIdentifier(connection)
        lock.withLock { _ = activeConnections.removeValue(forKey: id) }
        connection.cancel()
    }

    private func waitForPeerClose(_ connection: NWConnection) {
        // Wait for the peer (WKWebView's networking process) to finish reading the
        // response and close its end instead of calling `connection.cancel()` right
        // inside `.contentProcessed`, which can send a TCP RST on a loaded VM before
        // WebKit drains the loopback socket buffer.
        connection.receive(minimumIncompleteLength: 1, maximumLength: 1024) { [weak self] _, _, isComplete, error in
            guard let self else {
                connection.cancel()
                return
            }
            if isComplete || error != nil {
                self.finish(connection)
            } else {
                self.waitForPeerClose(connection)
            }
        }
    }

    private func receive(_ connection: NWConnection, buffer: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { [weak self] data, _, isComplete, error in
            guard let self else {
                connection.cancel()
                return
            }
            var buffer = buffer
            if let data { buffer.append(data) }
            if let path = Self.parseRequestPath(buffer) {
                let payload = self.response(forPath: path)
                let send = { connection.send(
                    content: payload,
                    contentContext: .finalMessage,
                    isComplete: true,
                    completion: .contentProcessed { [weak self] sendError in
                        guard let self else {
                            connection.cancel()
                            return
                        }
                        if sendError != nil {
                            self.finish(connection)
                        } else {
                            self.waitForPeerClose(connection)
                        }
                    }
                ) }
                let held = self.lock.withLock { () -> Bool in
                    guard self.holdsPlain, path == "/plain" else { return false }
                    self.heldPlain.append(send)
                    return true
                }
                if !held { send() }
            } else if isComplete || error != nil {
                self.finish(connection)
            } else {
                self.receive(connection, buffer: buffer)
            }
        }
    }

    private static func parseRequestPath(_ data: Data) -> String? {
        guard let split = data.range(of: Data("\r\n\r\n".utf8)),
              let head = String(data: data[..<split.lowerBound], encoding: .utf8),
              let firstLine = head.components(separatedBy: "\r\n").first
        else {
            return nil
        }
        let parts = firstLine.split(separator: " ")
        guard parts.count >= 2 else { return nil }
        let target = String(parts[1])
        return URLComponents(string: target)?.path ?? target
    }

    private func response(forPath path: String) -> Data {
        lock.withLock { pathCounts[path, default: 0] += 1 }
        if path == "/favicon.ico" {
            let headers = "HTTP/1.1 204 No Content\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            return Data(headers.utf8)
        }

        if path == "/fixture.pdf" {
            let renderer = UIGraphicsPDFRenderer(bounds: CGRect(x: 0, y: 0, width: 612, height: 792))
            let pdf = renderer.pdfData { context in
                context.beginPage()
                "Fixture PDF page".draw(at: CGPoint(x: 72, y: 72), withAttributes: [.font: UIFont.systemFont(ofSize: 24)])
            }
            let head = [
                "HTTP/1.1 200 OK", "Content-Type: application/pdf", "Cache-Control: no-store",
                "Content-Length: \(pdf.count)", "Connection: close", "", ""
            ].joined(separator: "\r\n")
            return Data(head.utf8) + pdf
        }

        if path == "/plain" {
            let page = Data("<!doctype html><html><head><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"><title>Plain page</title></head><body><p>Just a page.</p><p><a href=\"twitter://timeline\">Open Twitter app</a></p><p><a href=\"mailto:a@example.org\">Write mail</a></p></body></html>".utf8)
            let head = [
                "HTTP/1.1 200 OK", "Content-Type: text/html; charset=utf-8", "Cache-Control: no-store",
                "Content-Length: \(page.count)", "Connection: close", "", ""
            ].joined(separator: "\r\n")
            return Data(head.utf8) + page
        }

        if path.hasPrefix("/crawl/page-"), let page = Self.crawlPage(path) {
            let head = [
                "HTTP/1.1 200 OK", "Content-Type: text/html; charset=utf-8", "Cache-Control: no-store",
                "Content-Length: \(page.count)", "Connection: close", "", ""
            ].joined(separator: "\r\n")
            return Data(head.utf8) + page
        }

        guard path == "/threads/101" || path == "/threads/102" || path == "/" else {
            let headers = "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            return Data(headers.utf8)
        }

        let initialThreadID = path.hasSuffix("/102") ? 102 : 101
        let loadNumber: Int = lock.withLock {
            htmlLoads += 1
            return htmlLoads
        }

        let body = Data(Self.pageHTML(initialThreadID: initialThreadID, loadNumber: loadNumber).utf8)
        let head = [
            "HTTP/1.1 200 OK",
            "Content-Type: text/html; charset=utf-8",
            "Cache-Control: no-store",
            "Content-Length: \(body.count)",
            "Connection: close",
            "",
            ""
        ].joined(separator: "\r\n")
        return Data(head.utf8) + body
    }

    /// The 25-page crawl fixture (M3 acceptance check 1), read from the checked-in files.
    private static func crawlPage(_ path: String) -> Data? {
        let name = String(path.dropFirst("/crawl/".count))
        guard name.range(of: #"^page-(0[1-9]|1[0-9]|2[0-5])\.html$"#, options: .regularExpression) != nil else { return nil }
        let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("WukongMindTests/Fixtures/CrawlForum/\(name)")
        return try? Data(contentsOf: url)
    }

    private static func pageHTML(initialThreadID: Int, loadNumber: Int) -> String {
        """
        <!doctype html>
        <html lang="en">
        <head>
          <meta charset="utf-8">
          <meta name="viewport" content="width=device-width, initial-scale=1">
          <title>IndieBoard · Thread #\(initialThreadID)</title>
          <style>
            * { box-sizing: border-box; }
            body {
              margin: 0;
              font-family: -apple-system, BlinkMacSystemFont, sans-serif;
              background: #f8fafc;
              color: #0f172a;
              line-height: 1.5;
            }
            header.site-bar {
              display: flex;
              align-items: center;
              justify-content: space-between;
              padding: 12px 16px;
              background: #ffffff;
              border-bottom: 1px solid #e2e8f0;
            }
            .brand { font-weight: 700; font-size: 0.95rem; }
            .stamps { display: flex; gap: 8px; font-size: 0.78rem; color: #475569; }
            .stamp-pill {
              padding: 2px 8px;
              border-radius: 999px;
              background: #f1f5f9;
              border: 1px solid #cbd5e1;
            }
            main.board {
              max-width: 680px;
              margin: 0 auto;
              padding: 16px;
            }
            h1#thread-title {
              margin: 0 0 10px;
              font-size: 1.25rem;
            }
            nav.thread-switcher {
              margin-bottom: 14px;
            }
            a.spa-link {
              display: inline-block;
              padding: 7px 12px;
              border-radius: 8px;
              background: #eff6ff;
              border: 1px solid #bfdbfe;
              color: #1d4ed8;
              font-size: 0.88rem;
              font-weight: 600;
              text-decoration: none;
            }
            .posts-list {
              display: flex;
              flex-direction: column;
              gap: 10px;
            }
            article.forum-post {
              background: #ffffff;
              border: 1px solid #e2e8f0;
              border-radius: 10px;
              padding: 12px 14px;
            }
            article.forum-post.op-post {
              border-left: 4px solid #2563eb;
            }
            .post-header {
              display: flex;
              align-items: center;
              gap: 8px;
              margin-bottom: 6px;
              font-size: 0.84rem;
            }
            .author-name { font-weight: 600; }
            .role-badge {
              padding: 1px 7px;
              border-radius: 999px;
              font-size: 0.74rem;
              font-weight: 600;
            }
            .op-badge {
              background: #dbeafe;
              color: #1e40af;
            }
            .reply-badge {
              background: #f1f5f9;
              color: #475569;
            }
            .post-number {
              margin-left: auto;
              color: #64748b;
            }
            p.post-body {
              margin: 0;
              font-size: 0.94rem;
            }
          </style>
        </head>
        <body>
          <header class="site-bar">
            <span class="brand">IndieBoard</span>
            <div class="stamps">
              <span id="http-load-stamp" class="stamp-pill">Load #\(loadNumber)</span>
              <span id="spa-route-stamp" class="stamp-pill">Thread #\(initialThreadID) · SPA route #1</span>
            </div>
          </header>
          <main class="board">
            <h1 id="thread-title"></h1>
            <nav class="thread-switcher">
              <a id="spa-next-thread" class="spa-link" href="/threads/102">Next thread: Offline Reading</a>
            </nav>
            <section id="thread-posts" class="posts-list"></section>
          </main>
          <script>
            const THREADS = {
              101: {
                title: "Why calm tools last longer",
                nextId: 102,
                nextLabel: "Next thread: Offline Reading",
                posts: [
                  {
                    role: "op",
                    author: "Maya Chen",
                    badge: "Original Poster",
                    number: "#1",
                    body: \(jsString(thread101OP))
                  },
                  {
                    role: "reply",
                    author: "Liam Patel",
                    badge: "Reply",
                    number: "#2",
                    body: \(jsString(thread101Reply1))
                  },
                  {
                    role: "reply",
                    author: "Noah Kim",
                    badge: "Reply",
                    number: "#3",
                    body: \(jsString(thread101Reply2))
                  }
                ]
              },
              102: {
                title: "Offline reading on the subway",
                nextId: 101,
                nextLabel: "Previous thread: Calm Tools",
                posts: [
                  {
                    role: "op",
                    author: "Elena Rostova",
                    badge: "Original Poster",
                    number: "#1",
                    body: \(jsString(thread102OP))
                  },
                  {
                    role: "reply",
                    author: "Ava Brooks",
                    badge: "Reply",
                    number: "#2",
                    body: \(jsString(thread102Reply1))
                  },
                  {
                    role: "reply",
                    author: "Sam Rivera",
                    badge: "Reply",
                    number: "#3",
                    body: \(jsString(thread102Reply2))
                  }
                ]
              }
            };

            let spaRouteCount = 1;

            function renderThread(threadId) {
              const thread = THREADS[threadId] || THREADS[101];
              document.title = "IndieBoard · Thread #" + threadId;
              document.getElementById("thread-title").textContent = thread.title;
              document.getElementById("spa-route-stamp").textContent =
                "Thread #" + threadId + " · SPA route #" + spaRouteCount;

              const nextLink = document.getElementById("spa-next-thread");
              nextLink.href = "/threads/" + thread.nextId;
              nextLink.textContent = thread.nextLabel;
              nextLink.dataset.targetThread = String(thread.nextId);

              const container = document.getElementById("thread-posts");
              container.replaceChildren();
              for (const post of thread.posts) {
                const isOp = post.role === "op";
                const article = document.createElement("article");
                article.className = "forum-post " + (isOp ? "op-post" : "reply-post");
                article.setAttribute("data-role", post.role);
                article.setAttribute("data-is-op", isOp ? "true" : "false");

                const header = document.createElement("div");
                header.className = "post-header";

                const author = document.createElement("span");
                author.className = "author-name";
                author.textContent = post.author;

                const badge = document.createElement("span");
                badge.className = "role-badge " + (isOp ? "op-badge" : "reply-badge");
                badge.textContent = post.badge;

                const num = document.createElement("span");
                num.className = "post-number";
                num.textContent = post.number;

                header.append(author, badge, num);

                const body = document.createElement("p");
                body.className = "post-body";
                body.textContent = post.body;

                article.append(header, body);
                container.appendChild(article);
              }
            }

            document.getElementById("spa-next-thread").addEventListener("click", (event) => {
              event.preventDefault();
              const target = Number(event.currentTarget.dataset.targetThread || "102");
              spaRouteCount += 1;
              history.pushState({ threadId: target }, "", "/threads/" + target);
              renderThread(target);
            });

            window.addEventListener("popstate", () => {
              const match = window.location.pathname.match(/\\/threads\\/(\\d+)/);
              const target = match ? Number(match[1]) : 101;
              spaRouteCount += 1;
              renderThread(target);
            });

            renderThread(\(initialThreadID));
          </script>
        </body>
        </html>
        """
    }

    private static func jsString(_ value: String) -> String {
        let data = try? JSONSerialization.data(withJSONObject: [value])
        let arrayJSON = data.flatMap { String(data: $0, encoding: .utf8) } ?? "[\"\"]"
        return String(arrayJSON.dropFirst().dropLast())
    }
}
