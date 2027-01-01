import Foundation
import Network
import UIKit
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

/// A scripted model for a research: the Agent's turns in order, and an answer for each small request, which it knows by
/// its empty tool list.
final class ResearchModel: AgentModelClient, @unchecked Sendable {
    struct Request { var system: String; var messages: [AgentModelTurn]; var tools: [String]; var provider: AIProvider; var model: String }

    private let lock = NSLock()
    private var turns: [Result<AgentModelTurnResponse, Error>]
    private var all: [Request] = []
    /// From the page's text, wrapped as it is sent.
    var notes: @Sendable (String) async throws -> String = { _ in "- A fact" }
    /// Before the Agent's turn with this number (from 1) is answered.
    var onTurn: (@Sendable (Int) async -> Void)?
    var noteTokens = 1_000

    init(_ turns: [AgentModelTurnResponse]) { self.turns = turns.map { .success($0) } }

    func add(_ turn: Result<AgentModelTurnResponse, Error>) { lock.withLock { turns.append(turn) } }

    var agentRequests: [Request] { lock.withLock { all.filter { !$0.tools.isEmpty } } }
    var noteRequests: [Request] { lock.withLock { all.filter(\.tools.isEmpty) } }

    /// The results of the Agent's tool calls, newest last.
    var results: [AgentModelToolResult] {
        (agentRequests.last?.messages ?? []).flatMap { turn -> [AgentModelToolResult] in
            if case .toolResults(let results) = turn { results } else { [] }
        }
    }

    static func call(_ name: String, _ arguments: [String: JSONValue], tokens: Int = 500) -> AgentModelTurnResponse {
        AgentModelTurnResponse(
            text: "", toolCalls: [AgentModelToolCall(id: UUID().uuidString, name: name, arguments: arguments)], stopReason: "tool_use",
            usage: AgentTokenUsage(inputTokens: tokens, outputTokens: 0)
        )
    }

    static func say(_ text: String) -> AgentModelTurnResponse {
        AgentModelTurnResponse(text: text, stopReason: "end_turn", usage: AgentTokenUsage(inputTokens: 500, outputTokens: 0))
    }

    static func plan(_ searches: [String], pages: Int = 20) -> AgentModelTurnResponse {
        call(ResearchTool.plan, ["question": "Which tablet is best?", "searches": .array(searches.map { .string($0) }), "pages": .int(Int64(pages))])
    }

    static func read(searches: [String] = [], urls: [String] = [], tokens: Int = 500) -> AgentModelTurnResponse {
        call(ResearchTool.read, searches.isEmpty ? ["urls": .array(urls.map { .string($0) })] : ["searches": .array(searches.map { .string($0) })], tokens: tokens)
    }

    func completeToolTurn(
        system: String, messages: [AgentModelTurn], tools: [AgentToolDefinition], configuration: ProviderConfiguration, provider: AIProvider, maxTokens: Int
    ) async throws -> AgentModelTurnResponse {
        let number = lock.withLock {
            all.append(Request(system: system, messages: messages, tools: tools.map(\.name), provider: provider, model: configuration.model))
            return all.count { !$0.tools.isEmpty }
        }
        if tools.isEmpty {
            guard case .user(let text)? = messages.last else { return Self.say("NOTHING") }
            return AgentModelTurnResponse(text: try await notes(text), usage: AgentTokenUsage(inputTokens: noteTokens, outputTokens: 0))
        }
        await onTurn?(number)
        try Task.checkCancellation()
        return try lock.withLock { turns.isEmpty ? .success(Self.say("Done.")) : turns.removeFirst() }.get()
    }
}

/// An app with one page open, whose Agent may do a research with fake pages and a scripted model.
@MainActor
final class ResearchApp {
    private struct NoOpBackgroundGrace: BackgroundGracing {
        func begin(name: String, expiration: @escaping () -> Void) -> UIBackgroundTaskIdentifier { .invalid }
        func end(_ id: UIBackgroundTaskIdentifier) {}
    }

    let folder: URL
    let app: AppModel
    let pages = FakeResearchPages()
    /// Every card, in order, and what the person answers (Start, Allow, Continue: true).
    var cards: [AgentConfirmation] = []
    var answer: (AgentConfirmation) -> Bool = { _ in true }

    var session: BrowserAgentSession { app.tabs.tabs[0].agentSession }
    var desk: ResearchDesk { session.research! }
    var asked: [String] { cards.map { $0.research != nil ? "plan" : $0.kind != nil ? "step" : $0.sendsTo ?? $0.question } }

    init(folder: URL? = nil, isOn: Bool = true, rule: ResearchFeature.SearchRule = .askEachTime, realPages: Bool = false, model: ResearchModel) {
        ResearchFeature.forced = isOn
        self.folder = folder ?? FileManager.default.temporaryDirectory.appendingPathComponent("Research-\(UUID().uuidString)", isDirectory: true)
        try? FileManager.default.createDirectory(at: self.folder, withIntermediateDirectories: true)
        app = AppModel(
            store: PersistentStore(fileURL: self.folder.appendingPathComponent("state.json"), keys: InMemoryProviderKeyStore()),
            browser: nil,
            websiteDataStore: .nonPersistent(),
            cloudSync: CloudSyncController(transport: nil, files: nil, defaults: nil, schedulesAutomatically: false),
            podcastDirectory: self.folder.appendingPathComponent("Podcasts", isDirectory: true),
            workspaceDirectory: self.folder.appendingPathComponent("Workspace", isDirectory: true),
            spotlightIndex: FakeSpotlightIndex(),
            topicActivityDonor: FakeTopicActivityDonor(),
            backgroundGrace: NoOpBackgroundGrace()
        )
        app.allowAllAIProviders()
        var anthropic = app.settings.configuration(for: .anthropic)
        anthropic.apiKey = "test-key"
        anthropic.model = "claude-haiku-5-5"
        app.settings.setConfiguration(anthropic, for: .anthropic)
        app.settings.setModel(ModelSelection(provider: .anthropic, model: "claude-haiku-5-5"), for: .browserAgent)
        session.configureDebugModelClient(model)
        let tab = app.tabs.tabs[0]
        tab.browser.hideForumsHome()
        tab.browser.loadSamplePage("<title>Home</title><p>Hello</p>", at: URL(string: "https://start.example/")!)
        tab.confirmations.onAsk = { [weak self, weak tab] item in
            guard let self, let tab else { return }
            cards.append(item)
            if answer(item) { tab.confirmations.resolve(item.id, allow: true) } else if item.kind == nil { tab.confirmations.resolve(item.id, allow: false) }
        }
        if !realPages {
            let pages = pages
            let desk = ResearchDesk(
                store: app.researchStore, confirmations: tab.confirmations, searchRule: rule,
                crossSite: { [weak session] in session?.crossSite }, engine: { .google }, pages: { pages }
            )
            desk.isBusyElsewhere = session.research!.isBusyElsewhere
            session.research = desk
        }
    }

    /// A search page with these links, for these words.
    func results(_ words: String, _ links: [String]) {
        let url = SearchEngine.google.searchURL(for: words)!.absoluteString
        pages.visits[url] = ResearchVisit(url: url, status: 200, links: links.map { PageLink(text: "Result", url: URL(string: $0)!, host: URL(string: $0)!.host!) })
    }

    func close() {
        ResearchFeature.forced = nil
        for tab in app.tabs.tabs { tab.agentSession.stop(); tab.browser.stopLoading() }
        try? FileManager.default.removeItem(at: folder)
    }
}
