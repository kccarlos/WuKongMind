import SwiftUI

// An Agent run in a tab that is not in front waits for the person or has ended: a row above the bar says so, and a tap
// goes to that tab and opens its chat. The tab in front has its own rows (Dock.swift).

struct OtherTabNews: Equatable {
    let tabID: String
    /// `needsYou`, `done` or `failed`.
    let state: AgentRingState
    /// The site of that tab, if it has one.
    let host: String?

    /// One at a time: a tab that waits first, then the order of the tabs.
    static func first(of all: [OtherTabNews]) -> OtherTabNews? {
        all.first { $0.state == .needsYou } ?? all.first { $0.state == .done || $0.state == .failed }
    }

    var symbol: String {
        switch state {
        case .needsYou: "questionmark.circle.fill"
        case .failed: "exclamationmark.triangle.fill"
        default: "checkmark.circle.fill"
        }
    }

    var place: String {
        host ?? String(localized: "Another tab", comment: "Row above the browser bar, before what the Agent's run in a tab without a site needs")
    }

    var text: String { "\(place) · \(state.accessibilityValue ?? "")" }

    /// For VoiceOver, which does not see that the row leads away from this tab.
    var spoken: String {
        guard host != nil else { return text }
        return String(localized: "In another tab, \(place): \(state.accessibilityValue ?? "")", comment: "VoiceOver label of the row about an Agent run in another tab: the site, then for example Answer ready")
    }
}

extension AppModel {
    /// What the other tabs' runs have to say.
    var otherTabNews: OtherTabNews? {
        OtherTabNews.first(of: tabs.tabs.compactMap { tab in
            guard tab.id != tabs.currentTabID else { return nil }
            let session = tab.agentSession
            return OtherTabNews(
                tabID: tab.id,
                state: AgentRingState.resolve(
                    isAvailable: true,
                    hasPendingConfirmation: !tab.confirmations.pending.isEmpty || session.awaitingConsentProvider != nil,
                    runState: session.runState,
                    lastRunID: session.runs.last?.id,
                    seenRunID: session.seenRunID
                ),
                host: (tab.browser.currentURL ?? tab.browser.pageContext.url).flatMap { HistoryHost.of($0.absoluteString) }
            )
        })
    }

    func openOtherTab(_ news: OtherTabNews) {
        guard let tab = tabs.tab(id: news.tabID) else { return }
        selectTabFromOverview(id: news.tabID)
        // An empty tab with a chat has no page: its chat opens over Home.
        if tab.browser.currentURL != nil { tab.browser.hideForumsHome() }
        assistantMode = .browserAgent
        panelRoute = .topic
        requestAssistant()
    }
}
