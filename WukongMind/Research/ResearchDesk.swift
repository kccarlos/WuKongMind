import Combine
import Foundation

/// The research of one tab's chat: the plan, the limits, and what the Agent may do while it goes on. The Agent's three
/// research tools only call this.
@MainActor
final class ResearchDesk: ObservableObject {
    /// Why no more pages are opened.
    enum End: Equatable {
        case pageLimit, tokenLimit, tabClosed
        /// The person pressed Write now.
        case person
    }

    enum Phase: Equatable {
        case none
        case reading
        /// Only the report is left to write.
        case writing(End)
    }

    /// What the app gives for one run.
    struct Turn {
        /// Also the record's id, and the saved answer's.
        var id: String
        var earlier: [String] = []
        var pageURL = ""
        /// Nothing of a page is in the chat yet, so a plan's words can come from no page.
        var startsClean = true
        var model = ""
        var isLocalModel = false
        var ask: @Sendable (String, String) async throws -> AgentModelTurnResponse
    }

    @Published private(set) var run: ResearchRun?
    @Published private(set) var phase = Phase.none

    /// One research at a time in the whole app.
    var isBusyElsewhere: () -> Bool = { false }
    /// The gate every address goes through, also the ones this opens itself.
    private var gate: CrossSiteGate?
    /// Called after each page and each change of the limits.
    var onChange: ((ResearchSummary?) -> Void)?

    let searchRule: ResearchFeature.SearchRule
    private let store: ResearchStore
    private let confirmations: AgentConfirmationGate
    private let crossSite: () -> AgentRunCrossSiteState?
    private let engine: () -> SearchEngine
    private let searchURL: (String) -> URL?
    private let makePages: () -> ResearchPaging
    private let scrub: @MainActor (String, URL) async -> String
    private var turn: Turn?
    /// Ends the page or search under way, for Write now.
    private var cancelStep: (() -> Void)?
    /// Tokens of the Agent's last request: the report needs about two more like it.
    private var lastRequest = 0
    /// Estimates the request now under way.
    private var sent: (() -> Int)?
    /// Searches the person said no to on the one card: they are not asked about again.
    private var refused: Set<String> = []
    /// Another tool ran in this run, also one that failed: the plan's words can come from it.
    private var hasUsedTools = false

    init(
        store: ResearchStore, confirmations: AgentConfirmationGate, searchRule: ResearchFeature.SearchRule = ResearchFeature.searchRule,
        crossSite: @escaping () -> AgentRunCrossSiteState?, engine: @escaping () -> SearchEngine, searchURL: ((String) -> URL?)? = nil,
        pages: @escaping () -> ResearchPaging, scrub: @escaping @MainActor (String, URL) async -> String = { text, _ in text }
    ) {
        self.store = store
        self.confirmations = confirmations
        self.searchRule = searchRule
        self.crossSite = crossSite
        self.engine = engine
        self.searchURL = searchURL ?? { engine().searchURL(for: $0) }
        makePages = pages
        self.scrub = scrub
    }

    var isGoing: Bool { phase != .none || isResuming }
    /// Holds the place while the notes come from disk.
    private var isResuming = false
    /// A card of this tab waits for the person.
    var isAsking: Bool { confirmations.current != nil }

    // MARK: The run around it

    /// A run of the Agent starts.
    func begin(_ turn: Turn) {
        close()
        self.turn = turn
    }

    /// The run is over, however it ended. What was read stays on disk.
    func end(answered: Bool) {
        if answered, phase != .none { run?.finish() }
        close()
    }

    private func close() {
        run?.pages.close()
        if phase != .none { phase = .none }
        if run != nil { run = nil }
        turn = nil
        lastRequest = 0
        sent = nil
        refused = []
        hasUsedTools = false
    }

    // MARK: The report

    /// The Agent's text with its unread addresses marked.
    func marked(_ text: String) -> String {
        guard let run, phase != .none else { return text }
        return ResearchReport.marked(text, pages: run.record.summary.pages)
    }

    /// Another reading tool read this (a forum thread, the person's page): a source like the others.
    func noteRead(tool: String, row: BrowserAgentToolCallRow, pageURL: String) {
        guard let run, phase != .none, !row.isError else { return }
        switch tool {
        case "read_page": run.add(read: pageURL, title: "")
        case "read_topic", "summarize_topic":
            if case .thread(let thread)? = row.shape { run.add(read: thread.url, title: thread.title) }
        default: return
        }
        if phase == .reading, run.record.summary.pages.count >= run.record.summary.pageLimit { phase = .writing(.pageLimit) }
        onChange?(run.record.summary)
    }

    // MARK: Write now, and Continue

    /// The report comes from what is there; the page being opened is left.
    func writeNow() {
        guard phase == .reading else { return }
        phase = .writing(.person)
        cancelStep?()
    }

    /// Runs one page or one search so that Write now can end it. Nil when it did.
    private func untilWriteNow<Value: Sendable>(_ work: @escaping @MainActor () async throws -> Value) async throws -> Value? {
        let task = Task { try await work() }
        cancelStep = task.cancel
        defer { cancelStep = nil }
        do {
            return try await withTaskCancellationHandler { try await task.value } onCancel: { task.cancel() }
        } catch {
            // A request that is cancelled ends with `URLError(.cancelled)`.
            if !Task.isCancelled, phase == .writing(.person), AgentLoop.isCancellation(error) { return nil }
            throw error
        }
    }

    /// Goes on with a research in the run that `begin` named: its pages are not opened again. Gives what the Agent has to
    /// know, or nil when the notes are gone; then it has to plan anew. `ids` are the runs that may hold the record, newest
    /// first: a run that was stopped in here has it or not.
    func resume(_ ids: [String]) async -> String? {
        guard let turn, !isBusyElsewhere() else { onChange?(nil); return nil }
        isResuming = true
        defer { isResuming = false }
        var moved: ResearchRecord?
        for id in ids where moved == nil {
            moved = await store.move(id, to: turn.id, earlier: turn.earlier)
            // Stopped meanwhile: the run keeps the summary it began with, so Continue is still offered.
            guard self.turn?.id == turn.id else { return nil }
        }
        guard var record = moved else { onChange?(nil); return nil }
        let isSpent = record.summary.tokens + ResearchFeature.reportTokens >= record.summary.tokenLimit
        // The person asks for the report: it gets its tokens, also when all were used.
        record.summary.tokenLimit = max(record.summary.tokenLimit, record.summary.tokens + 2 * ResearchFeature.reportTokens)
        let tab = makePages()
        let hasTab = (try? tab.open()) != nil
        let run = makeRun(record, pages: tab, turn: turn)
        self.run = run
        phase = hasTab ? .reading : .writing(.tabClosed)
        if record.summary.pages.count >= record.summary.pageLimit { phase = .writing(.pageLimit) }
        if isSpent { phase = .writing(.tokenLimit) }
        crossSite()?.offer(addresses: record.given)
        await run.save()
        onChange?(record.summary)
        return Self.resumed(record)
    }

    /// The notes again: older tool results may have left the chat, and the last ones may never have reached it.
    private static func resumed(_ record: ResearchRecord) -> String {
        let pages = record.summary.pages.map { text(of: $0, notes: record.notes[$0.asked]) }
        let searches = record.searches.map { "- \($0)" }.joined(separator: "\n")
        return "The research goes on: \(record.question)\nThe searches the user agreed to:\n\(searches)\n"
            + "\(record.summary.pages.count) of \(record.summary.pageLimit) pages are opened already. Do not open them again. Their notes:\n"
            + UntrustedWebContent.wrap(pages.isEmpty ? "None yet." : pages.joined(separator: "\n\n"), toolName: ResearchTool.read)
    }

    private func makeRun(_ record: ResearchRecord, pages: ResearchPaging, turn: Turn) -> ResearchRun {
        ResearchRun(
            record: record, pages: pages, store: store,
            notes: ResearchNoteTaker(textLimit: turn.isLocalModel ? ResearchNoteTaker.localTextLimit : ResearchNoteTaker.textLimit, ask: turn.ask), scrub: scrub
        )
    }

    // MARK: What the run may do

    private static let readingTools: Set<String> = [
        ResearchTool.plan, ResearchTool.read, "read_page", "file_read", "file_list", "search_forum", "search_comments", "list_latest", "read_topic", "summarize_topic"
    ]

    /// Every tool call of the run comes here first. Gives why it may not run, or nil.
    func check(_ tool: String) -> String? {
        if tool != ResearchTool.plan { hasUsedTools = true }
        return refusal(of: tool)
    }

    /// A research only reads: why this tool may not run now, or nil.
    func refusal(of tool: String) -> String? {
        switch phase {
        case .none: nil
        case .reading where Self.readingTools.contains(tool): nil
        case .reading: "A research only reads: '\(tool)' is off until it is done. Go on with \(ResearchTool.read), or write the report."
        case .writing(let end): "\(Self.note(end)) Write the report now as your final message, from the notes you have."
        }
    }

    private static func note(_ end: End) -> String {
        switch end {
        case .pageLimit: "The page limit of this research is reached."
        case .tokenLimit: "The token limit of this research is reached."
        case .person: "The user wants the report now."
        case .tabClosed: "The user closed the Research tab, so no more pages are read."
        }
    }

    // MARK: The token limit

    /// Before each request of the Agent: throws when nothing is left.
    func checkBeforeRequest() throws {
        guard let run, phase != .none else { return }
        if run.record.summary.tokens >= run.record.summary.tokenLimit { throw ResearchStopped() }
        endIfSpent()
    }

    func willSend(system: String, history: [AgentModelTurn], tools: [AgentToolDefinition]) {
        sent = phase == .none ? nil : { Self.tokens(system: system, history: history, tools: tools) }
    }

    /// Only for a provider that gives no numbers.
    private static func tokens(system: String, history: [AgentModelTurn], tools: [AgentToolDefinition]) -> Int {
        let turns = (try? JSONEncoder().encode(AgentHistoryPruner.withoutImages(AgentHistoryPruner.prune(history))))?.count ?? 0
        return ResearchNoteTaker.estimate(system) + turns / 4 + tools.count * 150
    }

    /// After it.
    func count(_ response: AgentModelTurnResponse) {
        guard let run, phase != .none else { return }
        let tokens = response.usage.totalTokens > 0 ? response.usage.totalTokens : (sent?() ?? 0) + ResearchNoteTaker.estimate(response.text)
        lastRequest = tokens
        run.add(tokens: tokens)
        endIfSpent()
        onChange?(run.record.summary)
    }

    /// Starts the report while there are tokens for it.
    private func endIfSpent() {
        guard let run, phase == .reading else { return }
        let summary = run.record.summary
        let reserve = max(ResearchFeature.reportTokens, 2 * lastRequest + ResearchFeature.tokensPerPage)
        // A small limit still reads something.
        if summary.tokens + min(reserve, summary.tokenLimit / 2) >= summary.tokenLimit { phase = .writing(.tokenLimit) }
    }

    // MARK: research_plan

    private static let busy = ResearchToolError("Another research is going on in another tab. Tell the user to wait for it or stop it. Do not retry.")

    func plan(question: String, searches: [String], pages: Int?) async throws -> ToolExecutionOutput {
        guard let turn else { throw ResearchToolError("There is no run to plan for.") }
        guard run == nil else { throw ResearchToolError("This research has its plan already. Go on with \(ResearchTool.read).") }
        guard !isBusyElsewhere() else { throw Self.busy }
        // Nothing may be read before the yes, so the tab limit is found out first.
        let tab = makePages()
        do { try tab.open() } catch { throw ResearchToolError("The research needs a tab of its own. \(error.localizedDescription). Tell the user to close one, and do not retry.") }
        var started = false
        defer { if !started { tab.close() } }

        let plan = ResearchPlan(question: question, searches: searches, pages: min(pages ?? ResearchFeature.pageLimit, ResearchFeature.pageLimit), engine: engine().displayName, model: turn.model)
        let clean = turn.startsClean && !hasUsedTools && crossSite()?.hasRead != true
        guard try await confirmations.askResearch(plan) else {
            return ToolExecutionOutput(
                content: "The user chose not to start this research. Do not search or plan again: ask in one sentence what to change, or answer from what you know and say so.",
                summary: String(localized: "Not started", comment: "Tool row: the person said no to the plan of a research"), isError: true
            )
        }
        guard !tab.isGone, self.turn?.id == turn.id else { throw ResearchToolError("The Research tab was closed. Ask the user whether to start again.") }
        // Two tabs can show their plan at once: the first yes has the place. Nothing waits from here to `phase = .reading`.
        guard !isBusyElsewhere() else { throw Self.busy }
        started = true
        if searchRule == .planIsApproval, clean { crossSite()?.offer(addresses: plan.searches.compactMap { searchURL($0)?.absoluteString }) }
        let now = Date(timeIntervalSince1970: Date().timeIntervalSince1970.rounded(.down))
        let record = ResearchRecord(
            id: turn.id, earlier: turn.earlier, question: question, createdAt: now, updatedAt: now, pageURL: turn.pageURL, searches: plan.searches,
            summary: ResearchSummary(pageLimit: plan.pages, tokenLimit: plan.tokenLimit)
        )
        let run = makeRun(record, pages: tab, turn: turn)
        self.run = run
        phase = .reading
        await run.save()
        onChange?(record.summary)
        return ToolExecutionOutput(
            content: "The user agreed to these searches:\n" + plan.searches.map { "- \($0)" }.joined(separator: "\n") + "\nAt most \(plan.pages) pages. Start with \(ResearchTool.read).",
            summary: String(localized: "\(plan.searches.count) searches", comment: "Tool row: how many searches the plan of a research has")
        )
    }

    // MARK: research_read

    func read(searches: [String], urls: [String], gate: CrossSiteGate) async throws -> ToolExecutionOutput {
        guard let run, phase != .none else { throw ResearchToolError("Show the plan first with \(ResearchTool.plan).") }
        guard phase == .reading else { throw ResearchToolError(refusal(of: ResearchTool.read) ?? "") }
        self.gate = gate
        var parts: [String] = [], touched: [String] = []
        if !searches.isEmpty {
            try await askTogether(for: searches)
            for search in searches where phase == .reading {
                guard let (text, url) = try await untilWriteNow({ try await self.search(search, run: run) }) else { break }
                parts.append("Search: \(search)\n\(text)")
                if let url { touched.append(url) }
            }
        }
        for url in urls {
            guard phase == .reading else { parts.append("\(url)\nNot opened."); continue }
            guard let (text, landed) = try await untilWriteNow({ try await self.page(url, run: run) }) else { parts.append("\(url)\nNot opened."); continue }
            parts.append(text)
            touched += landed
        }
        let summary = run.record.summary
        var note = "Read \(summary.readCount) pages, \(summary.pages.count) of \(summary.pageLimit) opened. \(summary.tokens) of \(summary.tokenLimit) tokens used."
        if case .writing(let end) = phase { note += " \(Self.note(end)) Write the report now." }
        parts.append(note)
        return ToolExecutionOutput(
            content: parts.joined(separator: "\n\n"),
            summary: searches.isEmpty ? Self.pagesRead(summary.pages.count, summary.pageLimit) : ToolExecutionOutput.defaultSummary(for: searches.joined(separator: " · "), maxChars: 56),
            touchedURLs: touched
        )
    }

    static func pagesRead(_ count: Int, _ limit: Int) -> String {
        String(localized: "\(count) of \(limit) pages", comment: "How many pages a research has opened, and how many it may open")
    }

    /// With the plan as approval: the searches that were not on it, in one card.
    private func askTogether(for searches: [String]) async throws {
        guard searchRule == .planIsApproval, let state = crossSite() else { return }
        let page = await gate?.pageURL() ?? ""
        let new = searches.filter { search in searchURL(search).map { !state.context(pageURL: page).offeredURL($0.absoluteString) } ?? false }
        guard !new.isEmpty else { return }
        let question = String(localized: "Search \(engine().displayName) for this too?", comment: "Confirmation card of a research: more searches than the plan had. The placeholder is the search engine; the words are listed under it")
        if try await confirmations.ask(tool: ResearchTool.read, question: question, detail: new.joined(separator: "\n")) {
            state.offer(addresses: new.compactMap { searchURL($0)?.absoluteString })
        } else {
            refused.formUnion(new)
        }
    }

    private func isAllowed(_ url: URL) async throws -> Bool {
        guard let gate else { return false }
        return try await gate.check(tool: "navigate", args: ["url": .string(url.absoluteString)]) != nil
    }

    private func search(_ words: String, run: ResearchRun) async throws -> (text: String, url: String?) {
        guard let url = searchURL(words) else { return ("No search words.", nil) }
        guard !refused.contains(words), try await isAllowed(url) else { return ("The user did not allow this search.", nil) }
        var result = try await run.search(url)
        if result == .asksThePerson {
            try await confirmations.askToContinue(
                tool: ResearchTool.read, kind: .handover,
                label: String(localized: "\(engine().displayName) asks whether you are a person. Open the Research tab and answer it", comment: "Your step card heading: the search engine shows a robot check. The placeholder is the search engine")
            )
            result = try await run.search(url)
        }
        crossSite()?.noteRead([url.absoluteString])
        noteTab(run)
        switch result {
        case .hits(let hits):
            crossSite()?.offer(addresses: hits.map(\.url.absoluteString))
            guard !hits.isEmpty else { return ("No results.", url.absoluteString) }
            return (hits.enumerated().map { "\($0.offset + 1). \($0.element.text)\n   \($0.element.url.absoluteString)" }.joined(separator: "\n"), url.absoluteString)
        case .asksThePerson: return ("The search engine did not show results.", url.absoluteString)
        case .failed(let problem): return ("The search page did not open (\(problem.rawValue)).", nil)
        }
    }

    private func page(_ raw: String, run: ResearchRun) async throws -> (text: String, touched: [String]) {
        guard let url = URL(string: raw), ResearchLinks.isPage(url) else { return ("\(raw)\nNot a web page address.", []) }
        if run.known(url) == nil {
            guard run.record.summary.pages.count < run.record.summary.pageLimit else {
                phase = .writing(.pageLimit)
                return ("\(raw)\nNot opened.", [])
            }
            guard try await isAllowed(url) else { return ("\(raw)\nThe user did not allow this address.", []) }
        }
        let page = try await run.read(url)
        crossSite()?.noteRead([page.asked, page.url])
        noteTab(run)
        endIfSpent()
        if phase == .reading, run.record.summary.pages.count >= run.record.summary.pageLimit { phase = .writing(.pageLimit) }
        onChange?(run.record.summary)
        return (Self.text(of: page, notes: run.notes(of: page)), [page.url])
    }

    private func noteTab(_ run: ResearchRun) {
        if run.pages.isGone, phase == .reading { phase = .writing(.tabClosed) }
    }

    /// One page as the Agent gets it.
    nonisolated static func text(of page: ResearchPage, notes: ResearchNotes?) -> String {
        var lines = [page.asked]
        if !page.title.isEmpty { lines.append("Title: \(page.title)") }
        switch page.outcome {
        case .failed: lines.append("Could not be read: \(page.problem ?? "unknown")")
        case .nothing: lines.append("Says nothing about the question.")
        case .read:
            if let same = page.sameAs { lines.append("The same text as \(same): one source, not two.") }
            lines += (notes?.points ?? []).map { "- \($0)" } + (notes?.quotes ?? []).map { "> \($0)" }
        }
        return lines.joined(separator: "\n")
    }
}

struct ResearchToolError: LocalizedError {
    let message: String
    init(_ message: String) { self.message = message }
    var errorDescription: String? { message }
}

/// The whole budget is gone. The notes stay, and the research can go on from them.
struct ResearchStopped: LocalizedError {
    var errorDescription: String? {
        String(localized: "The research used all its tokens. Its notes are kept.", comment: "Shown when a research stops at its token limit before its report is written")
    }
}
