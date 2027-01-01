import Foundation

/// Why a page of a research could not be read. Kept by its raw value in `ResearchPage.problem`.
enum ResearchProblem: String, Sendable {
    case signIn, refused, notFound, serverError, slow, noConnection, empty, wall, movedOn, notAPage
    /// The page opened, but the model gave no notes of it.
    case noAnswer

    /// Worth a second try when it is asked for again.
    var mayPass: Bool { [.slow, .noConnection, .movedOn, .noAnswer].contains(self) }
}

/// What one page showed.
struct ResearchVisit: Equatable, Sendable {
    var url: String
    var title = ""
    var status: Int?
    var text = ""
    var links: [PageLink] = []
    var problem: ResearchProblem?
}

/// The pages of a research, one after the other. Tests stand in for it.
@MainActor
protocol ResearchPaging: AnyObject {
    /// The person closed it, and the research may open no more pages.
    var isGone: Bool { get }
    func open() throws
    /// `forLinks`: a search page, whose links count and not its text.
    func visit(_ url: URL, forLinks: Bool) async throws -> ResearchVisit
    func close()
}

/// The one tab a research reads in. It opens in the background beside the person's tab, in the same group, goes from page
/// to page, and is closed at the end unless the person is looking at it. The person's own page never moves.
@MainActor
final class ResearchTab: ResearchPaging {
    /// A page with less text gets a moment more: many build themselves after they have loaded.
    private static let littleText = 200
    private static let maxLinks = 150

    private let tabs: BrowserTabs
    private let sourceTabID: String
    private let timeout: TimeInterval
    private let foreground: AppForeground
    private(set) var tabID: String?

    init(tabs: BrowserTabs, sourceTabID: String, timeout: TimeInterval = ToolRegistry.navigationTimeout, foreground: AppForeground? = nil) {
        self.tabs = tabs
        self.sourceTabID = sourceTabID
        self.timeout = timeout
        self.foreground = foreground ?? SystemForeground.shared
    }

    var isGone: Bool { tabID.map { tabs.tab(id: $0) == nil } ?? false }

    func open() throws {
        guard tabID == nil else { return }
        let tab = try tabs.openTabForTool(after: sourceTabID).get()
        tab.isForResearch = true
        tabID = tab.id
        tabs.beginAgentBackgroundAttachment(tabID: tab.id)
    }

    func close() {
        guard let tabID else { return }
        self.tabID = nil
        tabs.endAgentBackgroundAttachment(tabID: tabID)
        guard let tab = tabs.tab(id: tabID) else { return }
        if tabs.isCurrent(tab) {
            tab.isForResearch = false
        } else {
            tabs.closeTab(id: tabID)
        }
    }

    func visit(_ url: URL, forLinks: Bool) async throws -> ResearchVisit {
        var visit = ResearchVisit(url: url.absoluteString)
        guard ResearchLinks.isPage(url) else { visit.problem = .notAPage; return visit }
        let departures = foreground.departures
        visit = try await load(url, forLinks: forLinks)
        // A load that iOS cut because the person left is not the page's fault: once more, when they are back.
        if visit.problem == .noConnection || visit.problem == .slow, foreground.departures != departures || foreground.isInBackground {
            while foreground.isInBackground { try await Task.sleep(for: .seconds(1)) }
            visit = try await load(url, forLinks: forLinks)
        }
        return visit
    }

    private func load(_ url: URL, forLinks: Bool) async throws -> ResearchVisit {
        try Task.checkCancellation()
        guard let tab = tabID.flatMap(tabs.tab(id:)) else { return ResearchVisit(url: url.absoluteString, problem: .movedOn) }
        let bridge = tab.browser.agentBridge
        let loaded = try await bridge.load(url, wait: true, timeout: timeout)
        // Nothing new came: what the tab shows, and its address, are the page's before.
        guard let document = loaded.document else {
            return ResearchVisit(url: url.absoluteString, problem: loaded.interceptedMessage != nil ? .notAPage : loaded.failure != nil ? .noConnection : loaded.timedOut ? .slow : .movedOn)
        }
        var visit = ResearchVisit(url: loaded.url.isEmpty ? url.absoluteString : loaded.url, title: loaded.title, status: loaded.status)
        if loaded.interceptedMessage != nil { visit.problem = .notAPage; return visit }
        if loaded.failure != nil { visit.problem = .noConnection; return visit }
        // Another document came in the tab, also one of the same site: the person went on in it, and that page is theirs.
        func isReplaced() -> Bool { isGone || bridge.documentNumber != document }
        let movedOn = ResearchVisit(url: visit.url, title: visit.title, problem: .movedOn)
        guard !isReplaced() else { return movedOn }
        // An engine's own error page may be a robot check: the caller looks at the status.
        if !forLinks, let status = loaded.status, let problem = Self.problem(status: status) { visit.problem = problem; return visit }
        do {
            for wait in [0, 700, 1_500, 2_500] {
                if wait > 0 { try await Task.sleep(for: .milliseconds(wait)) }
                guard !isReplaced() else { return movedOn }
                if forLinks {
                    visit.links = ResearchLinks.hits(in: try await bridge.pageLinks(limit: Self.maxLinks), search: url)
                    if !visit.links.isEmpty { break }
                } else {
                    visit.text = try await bridge.readablePageText()
                    if visit.text.count >= Self.littleText { break }
                }
            }
        } catch let error as AgentBridgeError {
            if isReplaced() { return movedOn }
            visit.problem = loaded.timedOut ? .slow : .empty
            return visit
        }
        // The page may have changed its own address on the way (`pushState`): still the same document.
        let now = await bridge.currentPageMetadata()
        guard !isReplaced(), !now.url.isEmpty else { return movedOn }
        visit.url = now.url
        if !now.title.isEmpty { visit.title = now.title }
        if !forLinks, visit.text.isEmpty { visit.problem = loaded.timedOut ? .slow : .empty }
        return visit
    }

    private static func problem(status: Int) -> ResearchProblem? {
        switch status {
        case 401: .signIn
        case 404, 410: .notFound
        case 400..<500: .refused
        case 500...: .serverError
        default: nil
        }
    }
}
