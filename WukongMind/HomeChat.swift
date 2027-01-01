import SwiftUI

/// Asking the Agent from Home (docs/wukongmind/design-motion.md section 3, "Asking from the empty tab").
///
/// An empty tab may have a chat: the run starts without a page, and the first page it opens lands in that tab.
/// Home over a page is about that page's tab, so a question asked there gets a tab of its own.
extension AppModel {
    /// The tab in front is empty, and has a chat or was just asked something. The drawer, the split panel and the
    /// bar's ring treat it like a page. Home over a page never counts: its chat is the covered page's.
    var homeHasChat: Bool {
        guard browser.currentURL == nil else { return false }
        return router.homeChatTabID == tabs.currentTabID || !browserAgent.runs.isEmpty
    }

    /// Before a question asked in the address bar starts: an empty tab is marked as having a chat; over a page a new
    /// tab comes forward, so neither the covered page nor its chat goes along. False with 30 tabs open: nothing is
    /// sent and the field keeps the text.
    func prepareHomeForQuestion(in browser: ForumBrowserModel) -> Bool {
        guard browser.showsForumsHome else { return true }
        if browser.currentURL != nil {
            guard openNewTabFromUI() != nil else {
                presentToast(TabClosedToastState(message: BrowserTabs.personTabLimitMessage))
                return false
            }
        }
        router.homeChatTabID = tabs.currentTabID
        return true
    }
}

/// What the tab in front shows, for the drawer and the split panel (`AIDrawerCoordinator`).
enum AIViewPlace: Equatable {
    case page
    /// Home with nothing to chat about: the AI view goes away.
    case home
    /// An empty tab with a chat.
    case homeChat

    @MainActor
    init(_ app: AppModel) {
        self = app.homeHasChat ? .homeChat : app.browser.showsForumsHome ? .home : .page
    }

    /// The split panel's mode after moving here. The panel is collapsed on Home and shown on pages by default; an
    /// empty tab with a chat keeps what the reader saw (a first page that failed to load leaves the answer up).
    func panelMode(from last: AIViewPlace?, mode: SplitPanelMode) -> SplitPanelMode {
        guard self == .homeChat else { return .auto }
        return last == .page && mode == .auto ? .shown : mode
    }
}

/// A run without a page: the tools that act on the open page say so, before any card or question about them.
enum NoPageGate {
    /// Tools that read or change the page in this tab. `navigate`, `tabs`, `http_request`, files and scripts need none.
    static let tools: Set<String> = [
        "read_page", "run_js", "inject_css", "wait_for", "screenshot", "network_log", "scroll", "click", "type",
        "select_option", "reload_page", "page_tools_list", "page_tool_call"
    ]

    static let message = "No page is open in this tab. Open one with `navigate` first."
}

extension AddressInput {
    /// On Home the Ask row stands below the search for anything that could be a question: a question by
    /// `looksLikeQuestion`, two or more words, or six or more characters of Chinese or Japanese, which has no spaces.
    /// A plain word only searches.
    static func couldBeQuestion(_ text: String) -> Bool {
        if text.split(maxSplits: 1, whereSeparator: \.isWhitespace).count > 1 || looksLikeQuestion(text) { return true }
        return text.unicodeScalars.lazy.filter { (0x3040...0x30FF).contains($0.value) || (0x3400...0x9FFF).contains($0.value) }.prefix(6).count == 6
    }
}
