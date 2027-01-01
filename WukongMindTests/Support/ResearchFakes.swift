import Foundation
import Network
@testable import WukongMind

/// Pages of a research without a web view.
@MainActor
final class FakeResearchPages: ResearchPaging {
    var isGone = false
    var isOpen = false
    var visits: [String: ResearchVisit] = [:]
    var opened: [String] = []
    /// Runs at the start of a visit.
    var onVisit: ((URL) async throws -> Void)?

    func open() throws { isOpen = true }
    func close() { isOpen = false }

    func visit(_ url: URL, forLinks: Bool) async throws -> ResearchVisit {
        opened.append(url.absoluteString)
        try await onVisit?(url)
        return visits[url.absoluteString] ?? ResearchVisit(url: url.absoluteString, title: "Page", status: 200, text: "Text of \(url.absoluteString)")
    }
}

/// A web server on this device. A path it does not know gives 404; one in `silent` never answers.
final class ResearchTestServer: @unchecked Sendable {
    struct Page {
        var status = "200 OK"
        var type = "text/html; charset=utf-8"
        var body: Data

        init(_ html: String, status: String = "200 OK") {
            self.status = status
            body = Data(html.utf8)
        }

        init(pdf: Data) { type = "application/pdf"; body = pdf }
    }

    private let listener: NWListener
    private let queue = DispatchQueue(label: "ResearchTestServer")
    private let lock = NSLock()
    private var pages: [String: Page] = [:]
    private var silent: Set<String> = []
    private var asked: [String] = []
    private var kept: [NWConnection] = []
    private(set) var port: UInt16 = 0

    init() throws {
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        listener = try NWListener(using: parameters)
    }

    var requests: [String] { lock.withLock { asked } }
    func set(_ path: String, _ page: Page) { lock.withLock { pages[path] = page } }
    func keepSilent(on path: String) { lock.withLock { _ = silent.insert(path) } }
    func answer(_ path: String, _ page: Page) { lock.withLock { silent.remove(path); pages[path] = page } }
    func url(_ path: String) -> URL { URL(string: "http://127.0.0.1:\(port)\(path)")! }

    func start() async throws {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            nonisolated(unsafe) var done = false
            listener.stateUpdateHandler = { [weak self] state in
                guard !done, let self else { return }
                switch state {
                case .ready:
                    done = true
                    port = listener.port?.rawValue ?? 0
                    continuation.resume()
                case .failed(let error):
                    done = true
                    continuation.resume(throwing: error)
                default: break
                }
            }
            listener.newConnectionHandler = { [weak self] in self?.answer($0) }
            listener.start(queue: queue)
        }
    }

    func stop() {
        listener.cancel()
        lock.withLock { kept.forEach { $0.cancel() }; kept = [] }
    }

    private func answer(_ connection: NWConnection) {
        connection.start(queue: queue)
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { [weak self] data, _, _, _ in
            guard let self, let data, let line = String(data: data, encoding: .utf8)?.split(separator: "\r\n").first else { return connection.cancel() }
            let target = line.split(separator: " ").dropFirst().first.map(String.init) ?? "/"
            let path = target.split(separator: "?").first.map(String.init) ?? "/"
            let page: Page? = self.lock.withLock {
                if path != "/favicon.ico" { self.asked.append(target) }
                if self.silent.contains(path) { self.kept.append(connection); return nil }
                return self.pages[path] ?? Page("<h1>No such page</h1>", status: "404 Not Found")
            }
            guard let page else { return }
            let head = "HTTP/1.1 \(page.status)\r\nContent-Type: \(page.type)\r\nContent-Length: \(page.body.count)\r\nConnection: close\r\n\r\n"
            connection.send(content: Data(head.utf8) + page.body, completion: .contentProcessed { _ in connection.cancel() })
        }
    }
}
